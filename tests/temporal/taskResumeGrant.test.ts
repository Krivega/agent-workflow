import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { digest } from '../../src/adapters/artifacts/files.js';
import { nativeTaskSource } from '../../src/adapters/codex/nativeTaskSource.js';
import {
  makeTaskExecutionCommand,
  nativeTaskResumeAuthority,
  prepareTaskResumeGrant,
} from '../../src/client/taskExecution.js';
import { taskControlTarget } from '../../src/policy/taskContinuation.js';
import { localTaskActivities } from '../../src/activities/localTask.js';
import { captureTaskBudget } from '../../src/worker/taskBudget.js';
import { taskHumanLocalFixture } from './taskHumanLocalFixture.js';
import { preparedTaskCliFixture } from './preparedTaskCliFixture.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture() {
  const human = 'Пользователь видит результат';
  const f = await preparedTaskCliFixture(
    '# Задача\n\n## Критерии приёмки\n\n- [ ] K1: Проверить вычисление\n- [ ] ' + human + '\n',
    human,
  );
  const target = {
    ...taskControlTarget(f.input),
    roleId: 'task' as const,
    requirementsRevision: 2,
  };
  const issuer = {
    sessionsRoot: dirname(f.transcript),
    chatWorkspace: f.workspace,
    threadId: f.threadId,
    owner: target.owner,
  };
  const declaration = {
    target,
    runId: 'dedicated-run',
    card: f.input.admission.preparation.card,
    planPath: f.input.admission.plan.path,
    paths: ['owner.cjs'],
    limit: 9,
    principal: f.admitted.admission.principal,
  };
  const grant = await prepareTaskResumeGrant(f.store, issuer, declaration);
  const authority = nativeTaskResumeAuthority(f.store, issuer, grant);
  const source = authority.source(f.transcript, 'prepared-start-turn');
  const command = makeTaskExecutionCommand({
    schemaVersion: 2,
    commandId: 'retry-after-timeout',
    action: 'resume',
    author: target.owner,
    target,
    attempt: 1,
    expectedRevision: 0,
    payload: f.admitted.ref,
    source,
  });
  const context = {
    runId: 'dedicated-run',
    card: f.input.admission.preparation.card,
    planPath: f.input.admission.plan.path,
    paths: ['owner.cjs'],
    budget: { limit: 9, used: 2, manifest: f.admitted.ref },
  };
  function observe(
    notice: string,
    overrides: Record<string, unknown> = {},
    envelope: Record<string, unknown> = {},
  ) {
    appendFileSync(
      f.transcript,
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          thread_id: f.threadId,
          turn_id: 'prepared-start-turn',
          ...envelope,
          item: {
            type: 'CommandExecution',
            cwd: f.workspace,
            exit_code: 0,
            status: 'completed',
            aggregated_output: notice,
            ...overrides,
          },
        },
      }) + '\n',
    );
  }
  return { f, issuer, declaration, source, command, context, authority, observe, grant };
}

it('uses a single natural-text approval for issued resume commands', async () => {
  const { f, authority, command, context, observe, grant } = await fixture();
  expect(authority.matches(command.source)).toBe(true);
  expect(authority.matches(f.admitted.ref)).toBe(false);
  const notice = authority.issue(command);
  await expect(authority.verify(command, context)).rejects.toThrow('task-resume-grant-issuance');
  observe(notice, {}, { thread_id: 'untrusted-thread' });
  observe(notice, { exit_code: 1 });
  await expect(authority.verify(command, context)).rejects.toThrow('task-resume-grant-issuance');
  observe(notice);
  const proof = await authority.verify(command, context);
  const bytes = f.store.read(proof);
  expect(digest(bytes)).toBe(proof.sha256);
  expect(JSON.parse(bytes.toString())).toMatchObject({
    grant,
    commandHash: command.hash,
    runId: context.runId,
  });
  observe('later tool output');
  expect(await authority.verify(command, context)).toEqual(proof);

  const next = makeTaskExecutionCommand({
    ...command,
    commandId: 'next-retry',
    attempt: 2,
    expectedRevision: 1,
    target: { ...command.target, requirementsRevision: command.target.requirementsRevision + 1 },
  });
  observe(authority.issue(next));
  await expect(authority.verify(next, context)).resolves.not.toEqual(proof);
});

it('rejects another run, file scope, plan, card or model limit', async () => {
  const { authority, command, context, observe } = await fixture();
  observe(authority.issue(command));
  for (const change of [
    { runId: 'another-run' },
    { paths: ['extra.cjs'] },
    { card: 'cards/other.md' },
    { planPath: 'other-plan.json' },
    { budget: { ...context.budget, limit: 10 } },
    { budget: { ...context.budget, used: 10 } },
  ]) {
    await expect(authority.verify(command, { ...context, ...change })).rejects.toThrow(
      'task-resume-grant-scope',
    );
  }
});

it('keeps pause and other targets outside the grant and rejects untrusted sources', async () => {
  const { f, authority, command, context, observe, source } = await fixture();
  observe(authority.issue(command), { cwd: '/another-workspace' });
  await expect(authority.verify(command, context)).rejects.toThrow('task-resume-grant-issuance');
  for (const changed of [
    { action: 'pause' as const },
    { target: { ...command.target, hostId: 'other-host' } },
    { target: { ...command.target, requirementsRevision: 1 } },
    { source: f.admitted.ref },
  ]) {
    expect(() => authority.issue(makeTaskExecutionCommand({ ...command, ...changed }))).toThrow(
      'task-resume-grant',
    );
  }
  const value = JSON.parse(f.store.read(source).toString()) as Record<string, unknown>;
  const other = f.store.publish(Buffer.from(JSON.stringify({ ...value, grant: f.admitted.ref })));
  expect(authority.matches(other)).toBe(false);
});

it('verifies same-chat approval in a pinned linked worktree and dispatch in the original checkout', async () => {
  const { f, issuer, declaration, command, context, observe } = await fixture();
  const approvalWorkspace = join(f.root, 'linked');
  const foreign = join(f.root, 'foreign');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd });
  git(
    f.workspace,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--quiet',
    '--allow-empty',
    '-m',
    'root',
  );
  git(f.workspace, 'worktree', 'add', '--quiet', '--detach', approvalWorkspace, 'HEAD');
  mkdirSync(foreign);
  git(foreign, 'init', '--quiet');

  const turnId = 'linked-approval-turn';
  const message = 'Разрешаю общий лимит в 30 ходов.';
  const row = (type: string, payload: unknown) => JSON.stringify({ type, payload }) + '\n';
  const approved = row('response_item', {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: message }],
    internal_chat_message_metadata_passthrough: {
      turn_id: turnId,
      create_time: 2,
      content_item_kinds: ['user.text'],
      content_item_metadata: [{ provenance: { type: 'user' } }],
    },
  });
  appendFileSync(
    f.transcript,
    [
      row('event_msg', { type: 'task_started', turn_id: turnId }),
      row('turn_context', { turn_id: turnId, cwd: approvalWorkspace }),
      approved,
      row('event_msg', {
        type: 'item_completed',
        thread_id: f.threadId,
        turn_id: turnId,
        item: {
          type: 'UserMessage',
          content: [{ type: 'text', text: message, text_elements: [] }],
        },
      }),
    ].join(''),
  );
  const native = nativeTaskSource(f.store, issuer, approvalWorkspace);
  const line = native.read(f.transcript).rows.findIndex(({ raw }) => raw === approved) + 1;
  const primary = { transcript: f.transcript, turnId, user: { line, sha256: digest(approved) } };
  await expect(nativeTaskSource(f.store, issuer).issue(primary)).rejects.toThrow(
    'task-native-delegated',
  );
  const principal = await native.issue(primary);
  const enlarged = { ...declaration, limit: 30, principal };
  await expect(prepareTaskResumeGrant(f.store, issuer, enlarged)).rejects.toThrow(
    'task-native-delegated',
  );
  for (const untrusted of ['linked', approvalWorkspace + '/../linked', foreign]) {
    await expect(
      prepareTaskResumeGrant(f.store, issuer, { ...enlarged, approvalWorkspace: untrusted }),
    ).rejects.toThrow('task-native-approval-workspace');
  }
  const grant = await prepareTaskResumeGrant(f.store, issuer, { ...enlarged, approvalWorkspace });
  const authority = nativeTaskResumeAuthority(f.store, issuer, grant);
  const execution = { workflowId: declaration.target.workflowId, runId: declaration.runId };
  await expect(
    authority.verifyRevisionPrincipal(f.admitted.admission.principal, execution),
  ).resolves.toBe(false);
  for (const other of [
    undefined,
    { ...execution, runId: 'another-run' },
    { ...execution, workflowId: 'another-workflow' },
  ]) {
    await expect(authority.verifyRevisionPrincipal(principal, other)).rejects.toThrow(
      'task-resume-grant-run',
    );
  }
  await expect(authority.verifyRevisionPrincipal(principal, execution)).resolves.toBe(true);
  const next = makeTaskExecutionCommand({
    ...command,
    source: authority.source(f.transcript, turnId),
  });
  const budget = { ...context.budget, limit: 30 };
  const notice = authority.issue(next);
  observe(notice, { cwd: approvalWorkspace }, { turn_id: turnId });
  await expect(authority.verify(next, { ...context, budget })).rejects.toThrow(
    'task-resume-grant-issuance',
  );
  observe(notice, {}, { turn_id: turnId });
  await expect(authority.verify(next, { ...context, budget })).resolves.toBeDefined();
});

it('uses the live held Run ID and budget before retaining a granted transition', async () => {
  const f = await taskHumanLocalFixture();
  const { input } = f;
  const source = f.save({ kind: 'test-resume-grant-command' });
  const verify = vi.fn(async () => f.proof);
  const ordinary = vi.fn(async () => {
    throw new Error('ordinary authority called for delegated command');
  });
  const service = localTaskActivities(
    f.registration,
    {
      ...f.host,
      authority: { verify: ordinary },
      resumeGrant: {
        matches: (candidate) => candidate.sha256 === source.sha256,
        verify,
      },
    },
    f.rpc,
    f.profile,
    () => {},
    {
      instance: 'resume-grant-host',
      admitted: vi.fn(),
      budget: (_input, prior) => captureTaskBudget(f.budgetDirectory, f.store, prior),
    },
  );
  const activity = <T>(name: string, run: () => Promise<T>) => f.runHuman(name, run) as Promise<T>;
  const seal = await activity('prepareTaskExecution', () =>
    service.executionControls.prepareTaskExecution(input),
  );
  const stopped = await activity('stopLocalTask', () => service.controls.stopLocalTask(input));
  const held = await activity('holdTaskExecution', () =>
    service.executionControls.holdTaskExecution(
      input,
      { phase: 'admitting', snapshot: null, planning: null, records: [seal] },
      stopped,
      'retry after confirmed timeout',
      null,
    ),
  );
  if (held.status !== 'held') throw new Error('expected held task');
  const heldRef = held.held;
  const command = makeTaskExecutionCommand({
    schemaVersion: 2,
    commandId: 'grant-retry',
    action: 'resume',
    target: taskControlTarget(input),
    author: input.admission.preparation.owner,
    attempt: 1,
    expectedRevision: 0,
    source,
    payload: f.save({
      schemaVersion: 2,
      kind: 'task-execution-resume',
      held: heldRef,
      admission: input.admission,
      startAdmission: input.startAdmission,
    }),
  });
  async function run() {
    return activity('resumeTaskExecution', () =>
      service.executionControls.resumeTaskExecution(input, heldRef, command, 0),
    );
  }
  const resumed = await run();
  expect(resumed.input.continuation.attempt).toBe(1);
  expect(verify).toHaveBeenCalledExactlyOnceWith(command, {
    runId: 'synthetic-run',
    card: input.admission.preparation.card,
    planPath: input.admission.plan.path,
    paths: f.proposal.paths,
    budget: captureTaskBudget(f.budgetDirectory, f.store, null),
  });
  expect(await run()).toEqual(resumed);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(ordinary).not.toHaveBeenCalled();
});
