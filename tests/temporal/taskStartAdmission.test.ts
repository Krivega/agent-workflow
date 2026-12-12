import {
  ServiceError,
  WorkflowFailedError,
  WorkflowNotFoundError,
  type Client,
} from '@temporalio/client';
import proto from '@temporalio/proto';
import type * as temporalClient from '@temporalio/client';
import {
  defaultPayloadConverter,
  RetryState,
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
} from '@temporalio/common';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { revocationPreview } from '../../src/client/taskStartRevocation.js';
import {
  requestPreparedChat,
  type PreparedChatRequest,
  type PreparedChatResult,
} from '../../src/client/preparedHostChannel.js';
import { requestStartRevocation } from '../../src/client/taskStartRevocationDelivery.js';
import { inspect as inspectError, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:net';
import { EventEmitter, once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as https from 'node:https';
import * as http2 from 'node:http2';
import { TLSSocket } from 'node:tls';
import {
  appendFileSync,
  cpSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  RouteStep,
  TaskRouteRun,
  TaskRouteStoredOutput,
} from '../../src/contracts/taskTemplates.js';
import { runTaskTemplatePhase } from '../../src/workflows/taskTemplateRoute.js';

import type { HumanManagedTaskInput } from '../../src/contracts/localTask.js';
import type {
  PreparationInput,
  ArtifactRef,
  LocalProjectRegistration,
  TaskDispatchEndpoint,
  PrivateTlsFiles,
} from '../../src/contracts/preparation.js';
import type {
  TaskStartAdmission,
  TaskStartDeclaration,
} from '../../src/contracts/taskStartAdmission.js';
import {
  parseTaskStartAdmission,
  parseTaskStartPrincipal,
  taskStartConsentText,
  taskStartTarget,
} from '../../src/policy/taskStartAdmission.js';
import { taskHumanCanonical } from '../../src/policy/taskHuman.js';
import { parseLocalTask } from '../../src/policy/localTask.js';
import { resolveTaskTemplate } from '../../src/policy/taskTemplates.js';
import {
  desktopTurn,
  desktopPin,
  pinnedDesktopHeader,
  line as desktopLine,
} from './pinnedDesktopFixture.js';
import { pinnedPreparedTaskSource, inspectPreparedChatScope } from '../../src/worker/host.js';
import { nativeTaskSource } from '../../src/adapters/codex/nativeTaskSource.js';
import {
  taskTemplateRouteOutputs,
  observeTemplateApproval,
  observeTemplateHost,
  signObservedTemplateApproval,
  createTemplateApprovalServer,
  publishTemplateApproval,
  publishTaskTemplateCatalog,
} from '../../src/adapters/project/taskTemplates.js';
import { digest } from '../../src/adapters/artifacts/files.js';
import * as artifactFiles from '../../src/adapters/artifacts/files.js';
import { artifactStore } from '../../src/client/taskExecution.js';
import {
  historicalTaskBackendV1,
  hostPreparationDirectory,
  pinPreparedTask,
  requireTaskBackend,
  reserveTaskBackendOnHost,
  taskBackendHome,
  taskDispatchOriginPath,
} from '../../src/adapters/project/taskBackend.js';
import type * as backendAdapter from '../../src/adapters/project/taskBackend.js';
import {
  bindTaskBackendClient,
  checkTaskStartAdmission,
  prepareTaskStartAdmission,
  requireClientTaskBackend,
  reserveNewTaskBackend,
} from '../../src/client/taskBackend.js';
import type { TaskBackendRegistration } from '../../src/client/taskBackend.js';
import type * as taskBackendClient from '../../src/client/taskBackend.js';
import {
  parsePreparedTaskRegistration,
  startLocalTask,
  startPreparedLocalTask,
  previewPreparedLocalTask,
  prepareTemplatedLocalTask,
  approveTemplatedLocalTask,
  readDispatchedLocalTask,
  readTaskDispatchOrigin,
} from '../../src/client/localTask.js';
import {
  fixedAssignment,
  assignedInstance,
  preparedOwner,
  preparedWithdrawal,
  readPreparedHistory,
} from '../../src/client/preparedTaskJournal.js';
import { selectPreparedTaskOrigin } from '../../src/client/preparedTaskOrigin.js';
import { readPreparedLocalTask } from '../../src/client/localTaskRead.js';
import * as dispatchClient from '../../src/client/taskDispatch.js';
import { registerHostTask } from '../../src/worker/hostTaskRegistration.js';
import {
  pinDispatchInstance,
  type DispatchInstanceState,
} from '../../src/worker/dispatchInstance.js';
import { registrationsSha256 } from '../../src/worker/hostIdentity.js';
import { hostQueues } from '../../src/worker/hostQueues.js';
import * as polling from '../../src/worker/observePollers.js';
import { capturePreparedRun } from '../../src/worker/capturePreparedRun.js';
import { readPreparedRetention } from '../../src/client/preparedRunEvidence.js';
import * as reports from '../../src/worker/hostStartReport.js';
import { inspectHostPreparation } from '../../src/worker/hostStartPreparation.js';
import {
  createTaskDispatchService,
  hostStartAdmission,
  quiesceTaskDispatch,
  reopenTaskDispatch,
} from '../../src/worker/taskDispatch.js';
import { parseTaskTemplateCatalog } from '../../src/policy/taskTemplates.js';
import { declareBackendFixture, pinBackendFixture } from '../backendPolicyFixture.js';
import { preparedTaskCliFixture } from './preparedTaskCliFixture.js';
import { tokenEvidence } from './taskTokenEvidenceFixture.js';
import { runTemporalTaskChat } from '../../cli/temporalStart.js';
import type { PreparedWithdrawal } from '../../src/contracts/preparedWithdrawal.js';

function withdrawalEvents(withdrawal: PreparedWithdrawal) {
  const { EventType: E } = proto.temporal.api.enums.v1;
  const payloads = (value: unknown) => ({ payloads: [defaultPayloadConverter.toPayload(value)] });
  return [
    {
      eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED,
      workflowExecutionSignaledEventAttributes: {
        signalName: 'preparedWithdrawalV1',
        identity: 'preparedWithdrawalV1',
        requestId: digest(JSON.stringify(withdrawal)),
        input: payloads(withdrawal),
      },
    },
    {
      eventType: E.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED,
      workflowTaskScheduledEventAttributes: {},
    },
    {
      eventType: E.EVENT_TYPE_WORKFLOW_TASK_STARTED,
      workflowTaskStartedEventAttributes: { scheduledEventId: 3 },
    },
    {
      eventType: E.EVENT_TYPE_WORKFLOW_TASK_COMPLETED,
      workflowTaskCompletedEventAttributes: { scheduledEventId: 3, startedEventId: 4 },
    },
    {
      eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED,
      workflowExecutionCompletedEventAttributes: {
        workflowTaskCompletedEventId: 5,
        result: payloads({ status: 'held-run-ended', withdrawal }),
      },
    },
  ].map((event, index) =>
    proto.temporal.api.history.v1.HistoryEvent.fromObject({
      ...event,
      eventId: index + 2,
      eventTime: { seconds: 110, nanos: 0 },
    }),
  );
}

describe('prepared withdrawal proof', () => {
  const command: PreparedWithdrawal = {
    version: 1,
    workflowId: 'aw/task/example/card',
    runId: 'original',
    reservation: '2-' + 'a'.repeat(64),
    startNonce: 'b'.repeat(64),
    withdrawalSha256: 'c'.repeat(64),
  };
  const { EventType: E } = proto.temporal.api.enums.v1;
  const first = {
    eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED,
    workflowExecutionStartedEventAttributes: {},
  };
  function history(...events: object[]) {
    return [first, ...events].map((event, i) =>
      proto.temporal.api.history.v1.HistoryEvent.fromObject({ ...event, eventId: i + 1 }),
    );
  }
  it('accepts only exact withdrawal commands', async () => {
    const { isPreparedWithdrawal } = await import('../../src/contracts/preparedWithdrawal.js');
    expect(isPreparedWithdrawal(command)).toBe(true);
    for (const value of [
      null,
      false,
      [],
      {},
      { ...command, extra: true },
      { ...command, version: 2 },
      { ...command, workflowId: '' },
      { ...command, runId: '' },
      { ...command, reservation: '2' },
      { ...command, startNonce: 0 },
      { ...command, withdrawalSha256: 'A'.repeat(64) },
    ])
      expect(isPreparedWithdrawal(value)).toBe(false);
  });

  it('separates receipt in history from completion by a later Workflow Task', async () => {
    const { withdrawalDelivery } = await import('../../src/client/preparedWithdrawal.js');
    const events = history(...withdrawalEvents(command));
    expect(withdrawalDelivery(events.slice(0, 1), command)).toBe('absent');
    for (let length = 2; length < events.length; length++)
      expect(withdrawalDelivery(events.slice(0, length), command)).toBe('received');
    expect(withdrawalDelivery(events, command)).toBe('held-run-ended');
    expect(withdrawalDelivery(events, { ...command, runId: 'foreign' })).toBe('unknown');
  });

  it('rejects duplicate, foreign and ambiguous signals and unexpected work', async () => {
    const { withdrawalDelivery } = await import('../../src/client/preparedWithdrawal.js');
    const [signal, ...rest] = withdrawalEvents(command);
    const original = signal!.workflowExecutionSignaledEventAttributes!;
    const altered = (fields: object) => ({
      eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED,
      workflowExecutionSignaledEventAttributes: { ...original, ...fields },
    });
    for (const fields of [
      { signalName: 'foreign' },
      { identity: 'other' },
      { requestId: '' },
      { requestId: 'foreign' },
      { externalWorkflowExecution: { workflowId: 'parent' } },
      { skipGenerateWorkflowTask: true },
      { header: { fields: { extra: {} } } },
      { input: null },
      { input: { payloads: [] } },
      {
        input: {
          payloads: [defaultPayloadConverter.toPayload({ ...command, startNonce: 'wrong' })],
        },
      },
    ])
      expect(withdrawalDelivery(history(altered(fields), ...rest), command)).toBe('unknown');
    const activity = {
      eventType: E.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED,
      activityTaskScheduledEventAttributes: {},
    };
    const events = history(signal!, ...rest);
    for (const candidate of [
      [],
      events.slice(1),
      events.slice(0, 1).concat(events.slice(2)),
      history(first),
      history(signal!, signal!),
      history(activity, signal!),
      history({ ...signal!, activityTaskScheduledEventAttributes: {} }),
      history(signal!, { eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW }),
    ])
      expect(withdrawalDelivery(candidate, command)).toBe('unknown');
  });

  it('requires the exact completion from a task that could consume the signal', async () => {
    const { withdrawalDelivery } = await import('../../src/client/preparedWithdrawal.js');
    const tail = withdrawalEvents(command);
    const signal = tail[0]!,
      scheduled = tail[1]!,
      started = tail[2]!,
      completed = tail[3]!,
      end = tail[4]!;
    const ending = (fields: object) => ({
      eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED,
      workflowExecutionCompletedEventAttributes: {
        ...end.workflowExecutionCompletedEventAttributes!,
        ...fields,
      },
    });
    for (const fields of [
      { workflowTaskCompletedEventId: 2 },
      { newExecutionRunId: 'successor' },
      { result: null },
      { result: { payloads: [defaultPayloadConverter.toPayload(command)] } },
    ]) {
      expect(withdrawalDelivery(history(...tail.slice(0, -1), ending(fields)), command)).toBe(
        'unknown',
      );
    }
    const taskStarted = (scheduledEventId: number) => ({
      eventType: E.EVENT_TYPE_WORKFLOW_TASK_STARTED,
      workflowTaskStartedEventAttributes: { scheduledEventId },
    });
    const taskCompleted = (scheduledEventId: number, startedEventId: number) => ({
      eventType: E.EVENT_TYPE_WORKFLOW_TASK_COMPLETED,
      workflowTaskCompletedEventAttributes: { scheduledEventId, startedEventId },
    });
    for (const invalid of [
      [...tail, scheduled],
      [scheduled, scheduled],
      [started],
      [completed],
      [scheduled, started],
      [signal, scheduled, started, started],
      [signal, scheduled, taskCompleted(3, 0)],
      [signal, scheduled, started, taskCompleted(2, 4)],
      [signal, scheduled, started, taskCompleted(3, 2)],
      [scheduled, taskStarted(2), signal, taskCompleted(2, 3), end],
      [scheduled, taskStarted(2), taskCompleted(2, 3), signal, end],
    ])
      expect(withdrawalDelivery(history(...invalid), command)).toBe('unknown');
    // The sticky queue can time out while the original Worker is offline.
    const resumed = history(
      scheduled,
      taskStarted(2),
      taskCompleted(2, 3),
      signal,
      scheduled,
      {
        eventType: E.EVENT_TYPE_WORKFLOW_TASK_TIMED_OUT,
        workflowTaskTimedOutEventAttributes: { scheduledEventId: 6 },
      },
      scheduled,
      taskStarted(8),
      taskCompleted(8, 9),
      ending({ workflowTaskCompletedEventId: 10 }),
    );
    expect(withdrawalDelivery(resumed, command)).toBe('held-run-ended');
  });
});

vi.mock(
  '@krivega/agent-workflow/task-execution',
  () => import('../../src/client/taskExecution.js'),
);

vi.mock('@krivega/agent-workflow/local-task', () => import('../../src/client/localTask.js'));

const transport = vi.hoisted(() => ({
  lazy: vi.fn(),
  trial: vi.fn(),
  client: vi.fn(),
  start: vi.fn(),
  close: vi.fn(async () => {}),
  handle: vi.fn(),
  describe: vi.fn(),
  history: vi.fn(),
  query: vi.fn(),
  result: vi.fn(),
}));
vi.mock('node:fs', { spy: true });
vi.mock('node:https', { spy: true });
const realFs = await vi.importActual<typeof fs>('node:fs');

function onJournalRead(path: string, run: () => void) {
  const { dev, ino } = lstatSync(path);
  return vi.spyOn(fs, 'readFileSync').mockImplementation(((file: unknown, ...args: unknown[]) => {
    const bytes: unknown = Reflect.apply(realFs.readFileSync, fs, [file, ...args]);
    if (typeof file === 'number') {
      const observed = realFs.fstatSync(file);
      if (observed.dev === dev && observed.ino === ino) run();
    }
    return bytes;
  }) as typeof fs.readFileSync);
}
vi.mock('@temporalio/client', async (importOriginal) => ({
  ...(await importOriginal<typeof temporalClient>()),
  Connection: { lazy: transport.lazy },
  Client: class {
    readonly connection: unknown;
    constructor(readonly options: { connection: unknown; namespace: string }) {
      this.connection = options.connection;
      transport.client(options);
      Object.assign(this, transport.trial(options));
    }
    readonly workflow = { start: transport.start, getHandle: transport.handle };
  },
}));
vi.mock('../../src/client/taskBackend.js', async (importOriginal) => {
  const actual = await importOriginal<typeof taskBackendClient>();
  const startOnTaskBackend: typeof actual.startOnTaskBackend = async (
    client,
    preparation,
    workflow,
    options,
    beforeSend,
    possible,
  ) => {
    const input = workflow === 'LocalTaskWorkflow' ? parseLocalTask(options.args?.[0]) : undefined;
    actual.requireClientTaskBackend(
      client,
      preparation,
      options.taskQueue,
      workflow,
      input?.schemaVersion === 12 && input.templateRoute !== undefined ? input : undefined,
    );
    beforeSend?.();
    possible?.();
    return client.workflow.start(workflow, options);
  };
  return { ...actual, startOnTaskBackend };
});
vi.mock('../../src/adapters/project/taskBackend.js', async (importOriginal) => {
  const actual = await importOriginal<typeof backendAdapter>();
  return { ...actual, reserveTaskBackend: actual.reserveTaskBackendOnHost };
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return { ...actual, homedir: vi.fn(actual.homedir) };
});

const roots: string[] = [];
const templateServers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    templateServers
      .splice(0)
      .map((server) => new Promise<void>((complete) => server.close(() => complete()))),
  );
  transport.trial.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const technical = 'K1: Проверить вычисление';
const human = 'Ребёнок понимает результат без подсказки';
const card = `# Задача\r\n\r\n## Критерии приёмки\r\n\r\n- [ ] ${technical}\r\n- [x] ${human}\r\n`;
function fixture(content = card) {
  const root = realpathSync(mkdtempSync(join(os.tmpdir(), 'aw-start-admission-')));
  roots.push(root);
  const workspace = join(root, 'workspace'),
    artifactRoot = join(root, 'artifacts');
  mkdirSync(join(workspace, 'tasks'), { recursive: true });
  mkdirSync(artifactRoot);
  execFileSync('git', ['init', '--quiet'], { cwd: workspace });
  const input: PreparationInput = {
    schemaVersion: 1,
    taskId: 'task',
    project: {
      schemaVersion: 1,
      projectId: 'project',
      workspaceId: 'workspace',
      rules: ['rule.md'],
      cardRoot: 'tasks',
      roles: [{ id: 'reviewer', profile: 'reviewer.md' }],
      checks: ['validate'],
    },
    hostId: 'host',
    owner: 'owner',
    generation: 1,
    revision: 1,
    card: 'tasks/one.md',
  };
  const registration: LocalProjectRegistration = {
    project: input.project,
    hostId: input.hostId,
    owner: input.owner,
    generation: input.generation,
    workspaceRoot: workspace,
    artifactRoot,
    commands: {},
  };
  const cardPath = join(workspace, input.card);
  writeFileSync(cardPath, content);
  const store = artifactStore(artifactRoot, { existingOnly: true });
  const principal = {
    owner: 'owner',
    threadId: 'thread',
    turnId: 'turn',
    source: { locator: '/synthetic/native.jsonl#L2', hash: 'b'.repeat(64) },
    proof: store.publish(Buffer.from('synthetic native principal proof')),
  };
  const authority = {
    issue: vi.fn(async () => structuredClone(principal)),
    verify: vi.fn(async (value: unknown) => {
      expect(value).toEqual(principal);
    }),
  };
  const declaration: TaskStartDeclaration = {
    preparation: input,
    previous: null,
    human: content === card ? [human] : [],
    inapplicable: [],
  };
  const prepare = () => prepareTaskStartAdmission(registration, authority, declaration);
  const home = taskBackendHome(workspace);
  const route = { address: '127.0.0.1:7233', namespace: 'default', taskQueue: 'queue' };
  function policy(version = 3, newTasks = 'temporal') {
    if (version === 3) {
      pinBackendFixture(
        workspace,
        join(root, 'pin.json'),
        { ...route, registration },
        input,
        newTasks,
      );
      return;
    }
    declareBackendFixture(workspace);
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'backend-policy.json'),
      JSON.stringify({
        schemaVersion: version,
        newTasks,
        ...(version === 2 ? { startAdmission: 'task-start-admission/1' } : {}),
      }),
    );
  }
  function reserve(ref: ArtifactRef) {
    return reserveTaskBackendOnHost(
      workspace,
      {
        schemaVersion: 2,
        projectId: input.project.projectId,
        taskId: input.taskId,
        backend: 'temporal',
        cardName: 'one.md',
        origin: digest(readFileSync(cardPath)),
        startAdmission: ref,
        route,
      },
      { registration, authority, preparation: input },
    );
  }
  function forged(value: TaskStartAdmission) {
    const parsed = parseTaskStartAdmission(value),
      ref = store.publish(Buffer.from(JSON.stringify(parsed)));
    store.publish(
      Buffer.from(
        taskHumanCanonical({
          schemaVersion: 1,
          kind: 'task-human-gate-manifest',
          target: parsed.target,
          card: parsed.card,
          requirements: parsed.requirements,
          declaration: ref,
          criteria: parsed.criteria,
        }),
      ),
    );
    return ref;
  }
  function task(ref: ArtifactRef): HumanManagedTaskInput {
    const accepted = store.publish(Buffer.from('accepted existing technical inputs'));
    return {
      schemaVersion: 12,
      startAdmission: ref,
      admission: {
        schemaVersion: 3,
        preparation: input,
        plan: { path: 'plan.json', sha256: 'c'.repeat(64) },
        planning: accepted,
        acceptance: accepted,
      },
      executor: { path: 'executor.md', sha256: 'd'.repeat(64) },
      baseline: 'baseline',
      continuation: { attempt: 0, previous: null },
    };
  }
  return {
    root,
    workspace,
    artifactRoot,
    input,
    registration,
    cardPath,
    route,
    store,
    principal,
    authority,
    declaration,
    prepare,
    home,
    policy,
    reserve,
    forged,
    task,
  };
}

it('retains the complete origin inventory, raw CRLF bytes, principal and declaration before planning', async () => {
  const f = fixture(),
    prepared = await f.prepare();
  expect(prepared.admission.card).toEqual({
    path: f.input.card,
    sha256: digest(card),
    bytes: Buffer.byteLength(card),
  });
  expect(prepared.admission.requirements).toEqual({
    sha256: digest(card),
    bytes: Buffer.byteLength(card),
  });
  expect(prepared.admission.criteria.map((row) => [row.id, row.kind, row.applicable])).toEqual([
    ['K1', 'check', true],
    [human, 'human', true],
  ]);
  expect(prepared.manifest.manifest.declaration).toEqual(prepared.ref);
  expect(prepared.admission).not.toHaveProperty('manifest');
  expect(f.store.read(prepared.manifest.ref).toString()).toBe(
    taskHumanCanonical(prepared.manifest.manifest),
  );
  expect(f.authority.issue).toHaveBeenCalledTimes(2);
  expect(f.authority.verify).toHaveBeenCalledWith(f.principal);
});
it('requires an explicit retained empty declaration even when the origin has no criteria', async () => {
  const f = fixture('# Task without declared human criteria\n');
  const result = await f.prepare();
  expect(result.admission.criteria).toEqual([]);
  expect(result.ref.bytes).toBeGreaterThan(0);
  expect(result.manifest.manifest.criteria).toEqual([]);
});
it('preserves opaque long human IDs and owner applicability reasons', async () => {
  const criterion = '  Полный критерий ' + 'я'.repeat(30000);
  const f = fixture(`## Критерии\n- [ ] ${criterion}\n`);
  const normalized = criterion.trim();
  f.declaration.human = [normalized];
  f.declaration.inapplicable = [{ criterion: normalized, reason: 'Не входит в текущую редакцию' }];
  const result = await f.prepare();
  expect(result.admission.criteria).toEqual([
    {
      id: normalized,
      text: normalized,
      kind: 'human',
      applicable: false,
      reason: 'Не входит в текущую редакцию',
    },
  ]);
});
it.each(['partial', 'extra', 'order', 'id', 'text', 'reason'])(
  'rejects a later incomplete or changed inventory even with fresh content hashes: %s',
  async (kind) => {
    const f = fixture(),
      prepared = await f.prepare(),
      value = structuredClone(prepared.admission);
    if (kind === 'partial') value.criteria.pop();
    if (kind === 'extra')
      value.criteria.push({ ...value.criteria[0]!, id: 'extra', text: 'Undeclared' });
    if (kind === 'order') value.criteria.reverse();
    if (kind === 'id') value.criteria[0]!.id = 'changed';
    if (kind === 'text') value.criteria[0]!.text += ' changed';
    if (kind === 'reason') value.criteria[0]!.reason = 'Changed interpretation after retention';
    await expect(
      checkTaskStartAdmission(f.registration, f.authority, f.forged(value), f.input),
    ).rejects.toThrow('task-start-incomplete-criteria');
  },
);
it.each([
  'unknown-human',
  'duplicate-human',
  'unknown-applicability',
  'duplicate-applicability',
  'empty-reason',
  'duplicate-id',
  'encoding',
])('refuses invalid initial declarations before issuance or publication: %s', async (kind) => {
  const f = fixture(),
    before = readdirSync(f.artifactRoot);
  if (kind === 'unknown-human') f.declaration.human = ['foreign'];
  if (kind === 'duplicate-human') f.declaration.human.push(human);
  if (kind === 'unknown-applicability')
    f.declaration.inapplicable = [{ criterion: 'foreign', reason: 'outside' }];
  if (kind === 'duplicate-applicability')
    f.declaration.inapplicable = [
      { criterion: human, reason: 'outside' },
      { criterion: human, reason: 'outside' },
    ];
  if (kind === 'empty-reason') f.declaration.inapplicable = [{ criterion: human, reason: '' }];
  if (kind === 'duplicate-id') {
    writeFileSync(f.cardPath, '## Критерии\n- [ ] C: first\n- [ ] C: second\n');
    f.declaration.human = [];
  }
  if (kind === 'encoding') writeFileSync(f.cardPath, Buffer.from([0xff]));
  await expect(f.prepare()).rejects.toThrow();
  expect(f.authority.issue).not.toHaveBeenCalled();
  expect(readdirSync(f.artifactRoot)).toEqual(before);
});
it.each(['owner', 'principal-race', 'card-race'])(
  'rechecks real issuance scope before artifact writes: %s',
  async (kind) => {
    const f = fixture(),
      before = readdirSync(f.artifactRoot);
    if (kind === 'owner') f.authority.issue.mockResolvedValue({ ...f.principal, owner: 'foreign' });
    if (kind === 'principal-race')
      f.authority.issue
        .mockResolvedValueOnce(f.principal)
        .mockResolvedValue({ ...f.principal, turnId: 'next-turn' });
    if (kind === 'card-race')
      f.authority.issue
        .mockImplementationOnce(async () => f.principal)
        .mockImplementation(async () => {
          writeFileSync(f.cardPath, card + '\nchanged');
          return f.principal;
        });
    await expect(f.prepare()).rejects.toThrow();
    expect(readdirSync(f.artifactRoot)).toEqual(before);
  },
);
it('retained reads preserve immutable source checks while allowing STOP after a card projection', async () => {
  const f = fixture(),
    prepared = await f.prepare();
  writeFileSync(f.cardPath, '# Completed projection\n');
  await expect(
    checkTaskStartAdmission(f.registration, f.authority, prepared.ref, f.input),
  ).rejects.toThrow('task-start-card-changed');
  expect(
    await checkTaskStartAdmission(f.registration, f.authority, prepared.ref, f.input, undefined, {
      card: 'retained',
    }),
  ).toEqual(prepared);
  f.authority.verify.mockRejectedValue(new Error('native-source-unconfirmed'));
  await expect(
    checkTaskStartAdmission(f.registration, f.authority, prepared.ref, f.input, undefined, {
      card: 'retained',
    }),
  ).rejects.toThrow('native-source-unconfirmed');
});
it('binds an initial declaration once and keeps the immutable origin through a full next revision', async () => {
  const f = fixture(),
    initial = await f.prepare();
  f.policy();
  const client = {} as Client;
  bindTaskBackendClient(client, f.registration, f.authority);
  const assignment = await reserveNewTaskBackend(client, f.input, initial.ref);
  expect(assignment).toMatchObject({
    schemaVersion: 2,
    origin: initial.admission.card.sha256,
    startAdmission: initial.ref,
  });
  expect(await reserveNewTaskBackend(client, f.input, initial.ref)).toEqual(assignment);
  writeFileSync(f.cardPath, `## Критерии\n- [ ] Новый полный критерий\n`);
  f.input.revision = 2;
  f.declaration.previous = initial.ref;
  f.declaration.human = ['Новый полный критерий'];
  const next = await f.prepare();
  expect(next.initial).toEqual({ ref: initial.ref, admission: initial.admission });
  expect(next.admission.criteria).toHaveLength(1);
  expect(
    await checkTaskStartAdmission(f.registration, f.authority, next.ref, f.input, assignment),
  ).toEqual(next);
  const saved = readFileSync(join(f.home, 'backend-assignments/project/task.json'));
  expect((JSON.parse(saved.toString()) as { origin: unknown }).origin).toBe(
    initial.admission.card.sha256,
  );
  await expect(reserveNewTaskBackend(client, f.input, next.ref)).rejects.toThrow();
  expect(readFileSync(join(f.home, 'backend-assignments/project/task.json'))).toEqual(saved);
});
it.each(['same-revision', 'skip-revision', 'foreign-task'])(
  'refuses invalid previous declaration transitions before issuance or publication: %s',
  async (kind) => {
    const f = fixture(),
      initial = await f.prepare(),
      before = readdirSync(f.artifactRoot);
    f.declaration.previous = initial.ref;
    f.input.revision = kind === 'skip-revision' ? 3 : kind === 'same-revision' ? 1 : 2;
    if (kind === 'foreign-task') f.input.taskId = 'foreign-task';
    f.authority.issue.mockClear();
    await expect(f.prepare()).rejects.toThrow('task-start-revision-chain');
    expect(f.authority.issue).not.toHaveBeenCalled();
    expect(readdirSync(f.artifactRoot)).toEqual(before);
  },
);
it('refuses card changes during prior verification before issuing a new proof', async () => {
  const f = fixture(),
    initial = await f.prepare(),
    before = readdirSync(f.artifactRoot);
  f.input.revision = 2;
  f.declaration.previous = initial.ref;
  f.authority.issue.mockClear();
  f.authority.verify.mockImplementationOnce(async () => {
    writeFileSync(f.cardPath, card + '\nchanged');
  });
  await expect(f.prepare()).rejects.toThrow('task-start-card-changed');
  expect(f.authority.issue).not.toHaveBeenCalled();
  expect(readdirSync(f.artifactRoot)).toEqual(before);
});
it.each(['origin', 'ref', 'card', 'task', 'project'])(
  'checks immutable assignment identity against the initial admission: %s',
  async (kind) => {
    const f = fixture(),
      prepared = await f.prepare();
    const assignment = {
      projectId: 'project',
      taskId: 'task',
      cardName: 'one.md',
      origin: prepared.admission.card.sha256,
      startAdmission: prepared.ref,
    };
    if (kind === 'origin') assignment.origin = 'f'.repeat(64);
    if (kind === 'ref') assignment.startAdmission = f.principal.proof;
    if (kind === 'card') assignment.cardName = 'other.md';
    if (kind === 'task') assignment.taskId = 'other-task';
    if (kind === 'project') assignment.projectId = 'other-project';
    await expect(
      checkTaskStartAdmission(f.registration, f.authority, prepared.ref, f.input, assignment),
    ).rejects.toThrow('task-start-assignment');
  },
);
it('rejects policy2 downgrade before allocating assignment directories and preserves an existing v1 row', () => {
  const f = fixture();
  const row = {
    schemaVersion: 1 as const,
    projectId: 'project',
    taskId: 'task',
    backend: 'temporal' as const,
    cardName: 'one.md',
    origin: digest(card),
  };
  f.policy(1);
  const directory = join(f.home, 'backend-assignments/project');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'task.json'), JSON.stringify(row));
  const bytes = readFileSync(join(f.home, 'backend-assignments/project/task.json'));
  f.policy();
  expect(reserveTaskBackendOnHost(f.workspace, row)).toEqual(row);
  expect(readFileSync(join(f.home, 'backend-assignments/project/task.json'))).toEqual(bytes);
  expect(() =>
    reserveTaskBackendOnHost(f.workspace, { ...row, projectId: 'new-project', taskId: 'new-task' }),
  ).toThrow('task-start-admission-required');
  expect(existsSync(join(f.home, 'backend-assignments/new-project'))).toBe(false);
});
it('checks real store/source before low-level schema2 reservation', async () => {
  const f = fixture(),
    initial = await f.prepare();
  f.policy();
  const row = {
    schemaVersion: 2 as const,
    projectId: 'project',
    taskId: 'task',
    backend: 'temporal' as const,
    cardName: 'one.md',
    origin: digest(card),
    startAdmission: initial.ref,
    route: f.route,
  };
  f.authority.verify.mockRejectedValue(new Error('actual-principal-source-refused'));
  await expect(
    reserveTaskBackendOnHost(f.workspace, row, {
      registration: f.registration,
      authority: f.authority,
      preparation: f.input,
    }),
  ).rejects.toThrow('actual-principal-source-refused');
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
});
it.each([
  ['absent', 'task-start-policy-required'],
  ['version1', 'task-start-policy-required'],
  ['version2', 'backend-registration-binding'],
  ['blocked', 'backend-new-tasks-blocked'],
])('rejects a new direct schema2 assignment under %s policy', async (policy, reason) => {
  const f = fixture(),
    initial = await f.prepare();
  if (policy === 'version1') f.policy(1);
  if (policy === 'version2') f.policy(2);
  if (policy === 'blocked') f.policy(2, 'blocked');
  f.authority.verify.mockClear();
  await expect(Promise.resolve().then(() => f.reserve(initial.ref))).rejects.toThrow(reason);
  expect(f.authority.verify).not.toHaveBeenCalled();
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
});
it('rechecks the new-task policy after awaiting the verified principal', async () => {
  const f = fixture(),
    initial = await f.prepare();
  f.policy();
  f.authority.verify.mockImplementationOnce(async () => f.policy(2, 'blocked'));
  await expect(f.reserve(initial.ref)).rejects.toThrow('backend-new-tasks-blocked');
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
});
it('rechecks the policy when a new start is blocked during the locked assignment scan', async () => {
  const f = fixture(),
    initial = await f.prepare();
  const prior = {
    schemaVersion: 1 as const,
    projectId: f.input.project.projectId,
    taskId: 'prior',
    backend: 'legacy' as const,
    cardName: 'prior.md',
    origin: digest('Prior card'),
  };
  const priorCard = 'tasks/prior.md';
  writeFileSync(join(f.workspace, priorCard), 'Prior card');
  f.policy(1);
  mkdirSync(join(f.home, 'backend-assignments/project'), { recursive: true });
  writeFileSync(join(f.home, 'backend-assignments/project/prior.json'), JSON.stringify(prior));
  f.policy();
  const directory = join(f.home, 'backend-assignments/project'),
    existing = join(directory, 'prior.json'),
    lock = join(directory, 'assignment-lock'),
    read = artifactFiles.readPrivateFile;
  let blocked = false;
  vi.spyOn(artifactFiles, 'readPrivateFile').mockImplementation((path) => {
    if (path === existing && existsSync(lock)) {
      f.policy(2, 'blocked');
      blocked = true;
    }
    return read(path);
  });
  await expect(f.reserve(initial.ref)).rejects.toThrow('backend-new-tasks-blocked');
  expect(blocked).toBe(true);
  expect(readdirSync(directory)).toEqual(['prior.json']);
  expect(readFileSync(existing, 'utf8')).toBe(JSON.stringify(prior));
});
it('preserves a previously assigned schema2 route during a new-start block', async () => {
  const f = fixture(),
    initial = await f.prepare();
  f.policy();
  const assigned = await f.reserve(initial.ref);
  const path = join(f.home, 'backend-assignments/project/task.json'),
    bytes = readFileSync(path);
  f.policy(2, 'blocked');
  expect(await f.reserve(initial.ref)).toEqual(assigned);
  expect(readFileSync(path)).toEqual(bytes);
  f.policy(2, 'temporal');
  const start = vi.fn();
  const client = { workflow: { start } } as unknown as Client;
  bindTaskBackendClient(client, f.registration, f.authority);
  await expect(startLocalTask(client, f.task(initial.ref), f.route.taskQueue)).rejects.toThrow(
    'backend-registration-binding',
  );
  expect(start).not.toHaveBeenCalled();
  expect(readFileSync(path)).toEqual(bytes);
});
it('starts v12 only through the bound port and refuses missing/degraded input before SDK RPC', async () => {
  const f = fixture(),
    initial = await f.prepare(),
    input = f.task(initial.ref);
  f.policy();
  const handle = { query: vi.fn(async () => input) },
    start = vi.fn(async (_name: string, _options: unknown) => handle),
    client = {
      workflow: { start },
      connection: { options: { address: f.route.address } },
      options: { namespace: f.route.namespace },
    } as unknown as Client;
  bindTaskBackendClient(client, f.registration, f.authority);
  await reserveNewTaskBackend(client, f.input, initial.ref);
  expect(() => reserveNewTaskBackend(client, f.input)).toThrow('task-start-admission-required');
  const { startAdmission: _ref, ...missing } = input;
  await expect(startLocalTask(client, missing, 'queue')).rejects.toThrow();
  await expect(startLocalTask(client, { ...missing, schemaVersion: 11 }, 'queue')).rejects.toThrow(
    'task-start-admission-required',
  );
  expect(start).not.toHaveBeenCalled();
  expect(await startLocalTask(client, input, 'queue')).toBe(handle);
  expect(start).toHaveBeenCalledTimes(1);
  expect(start.mock.calls[0]?.[1]).toMatchObject({ args: [parseLocalTask(input)] });
});
it('rejects a replaced assignment after awaiting principal verification and before SDK RPC', async () => {
  const f = fixture();
  const initial = await f.prepare();
  f.policy();
  const start = vi.fn();
  const client = {
    workflow: { start },
    connection: { options: { address: f.route.address } },
    options: { namespace: f.route.namespace },
  } as unknown as Client;
  bindTaskBackendClient(client, f.registration, f.authority);
  const assigned = await reserveNewTaskBackend(client, f.input, initial.ref);
  const path = join(f.home, 'backend-assignments/project/task.json');
  f.authority.verify.mockImplementationOnce(async () => {
    writeFileSync(path, JSON.stringify({ ...assigned, origin: '7'.repeat(64) }));
  });
  await expect(startLocalTask(client, f.task(initial.ref), 'queue')).rejects.toThrow(
    'backend-assignment-binding-conflict',
  );
  expect(start).not.toHaveBeenCalled();
});
it('detects workspace replacement during a historical principal check, even for retained reads', async () => {
  const f = fixture(),
    initial = await f.prepare();
  f.authority.verify.mockImplementation(async () => {
    renameSync(f.workspace, f.workspace + '-prior');
    mkdirSync(f.workspace);
  });
  await expect(
    checkTaskStartAdmission(f.registration, f.authority, initial.ref, f.input, undefined, {
      card: 'retained',
    }),
  ).rejects.toThrow('task-start-workspace-changed');
});
it.each(['version', 'extra', 'duplicate', 'principal-source'])(
  'parses exact admission and principal structures: %s',
  async (kind) => {
    const f = fixture(),
      initial = await f.prepare(),
      value = structuredClone(initial.admission);
    if (kind === 'version') Object.assign(value, { schemaVersion: 2 });
    if (kind === 'extra') Object.assign(value, { complete: true });
    if (kind === 'duplicate') value.criteria.push(value.criteria[0]!);
    if (kind === 'principal-source') value.principal.source.hash = 'invalid';
    expect(() => parseTaskStartAdmission(value)).toThrow();
  },
);
it('refuses a self-attested or absent principal binding', () => {
  expect(() => parseTaskStartPrincipal({ verified: true })).toThrow();
});
it('requires the configured issuance port before new policy2 reservation', async () => {
  const f = fixture(),
    initial = await f.prepare();
  f.policy();
  const client = {} as Client;
  bindTaskBackendClient(client, f.registration);
  expect(() => reserveNewTaskBackend(client, f.input)).toThrow('task-start-admission-required');
  expect(() => reserveNewTaskBackend(client, f.input, initial.ref)).toThrow(
    'task-start-admission-required',
  );
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  const registrationWithoutArtifactRoot: TaskBackendRegistration = { ...f.registration };
  delete registrationWithoutArtifactRoot.artifactRoot;
  expect(() =>
    bindTaskBackendClient({} as Client, registrationWithoutArtifactRoot, f.authority),
  ).toThrow('task-start-artifact-root-required');
});
it('refuses a new policy1 start without allocating the future artifact root', async () => {
  const f = fixture(),
    initial = await f.prepare(),
    { startAdmission: _ref, ...fields } = f.task(initial.ref),
    input = { ...fields, schemaVersion: 11 as const };
  f.policy(1);
  const handle = { query: vi.fn(async () => input) },
    start = vi.fn(async () => handle),
    client = {
      workflow: { start },
      connection: { options: { address: f.route.address } },
      options: { namespace: f.route.namespace },
    } as unknown as Client;
  bindTaskBackendClient(client, {
    ...f.registration,
    artifactRoot: join(f.root, 'not-yet-created'),
  });
  expect(() => reserveNewTaskBackend(client, f.input)).toThrow('backend-registration-binding');
  expect(() => reserveNewTaskBackend(client, f.input, initial.ref)).toThrow(
    'task-start-policy-required',
  );
  await expect(startLocalTask(client, input, 'queue')).rejects.toThrow(
    'backend-assignment-required',
  );
  expect(start).not.toHaveBeenCalled();
  expect(existsSync(join(f.root, 'not-yet-created'))).toBe(false);
});
it('refuses external v12 continuation starts and substituted admission hashes before RPC', async () => {
  const f = fixture(),
    initial = await f.prepare(),
    input = f.task(initial.ref);
  f.policy();
  const start = vi.fn(),
    client = {
      workflow: { start },
      connection: { options: { address: f.route.address } },
      options: { namespace: f.route.namespace },
    } as unknown as Client;
  bindTaskBackendClient(client, f.registration, f.authority);
  await reserveNewTaskBackend(client, f.input, initial.ref);
  await expect(
    startLocalTask(
      client,
      { ...input, continuation: { attempt: 1, previous: initial.ref } },
      'queue',
    ),
  ).rejects.toThrow('task-continuation-start-forbidden');
  await expect(
    startLocalTask(client, { ...input, startAdmission: f.principal.proof }, 'queue'),
  ).rejects.toThrow();
  expect(start).not.toHaveBeenCalled();
});
it('does not publish a declaration after its trusted registration changes during issuance', async () => {
  const f = fixture(),
    before = readdirSync(f.artifactRoot);
  f.authority.issue
    .mockImplementationOnce(async () => f.principal)
    .mockImplementation(async () => {
      f.registration.generation++;
      return f.principal;
    });
  await expect(f.prepare()).rejects.toThrow('preparation-grant-mismatch');
  expect(readdirSync(f.artifactRoot)).toEqual(before);
});

async function preparedStartFixture(content = card) {
  const f = await preparedTaskCliFixture(content, human);
  transport.lazy.mockReset().mockImplementation((options: unknown) => ({
    options,
    close: transport.close,
  }));
  transport.client.mockClear();
  transport.start.mockReset();
  transport.close.mockClear();
  return f;
}

it('starts a prepared task through the SDK under one immutable assignment and Workflow identity', async () => {
  const f = await preparedStartFixture(),
    assignment = join(f.home, 'backend-assignments/neutral/one.json'),
    artifacts = readdirSync(f.config.registration.artifactRoot),
    query = vi.fn(async () => f.input);
  const admitted = await checkTaskStartAdmission(
    f.config.registration,
    { verify: f.verify },
    f.input.startAdmission,
    f.input.admission.preparation,
  );
  expect(admitted.initial.ref).toEqual(f.input.startAdmission);
  expect(readdirSync(f.config.registration.artifactRoot)).toEqual(artifacts);
  expect(existsSync(assignment)).toBe(false);
  expect(transport.start).not.toHaveBeenCalled();
  transport.start.mockImplementation(async () => {
    expect(JSON.parse(readFileSync(assignment, 'utf8'))).toMatchObject({
      schemaVersion: 2,
      projectId: 'neutral',
      taskId: 'one',
      backend: 'temporal',
      origin: digest(card),
      startAdmission: f.input.startAdmission,
      route: {
        address: f.config.address,
        namespace: f.config.namespace,
        taskQueue: f.config.taskQueue,
      },
    });
    return { workflowId: 'aw/task/neutral/one', firstExecutionRunId: 'existing-run', query };
  });
  await expect(startPreparedLocalTask(f.workspace, f.input, f.config)).resolves.toEqual({
    status: 'accepted',
    backend: 'temporal',
    workflowId: 'aw/task/neutral/one',
  });
  const first = readFileSync(assignment);
  await startPreparedLocalTask(f.workspace, f.input, f.config);
  expect(readFileSync(assignment)).toEqual(first);
  expect(readdirSync(f.config.registration.artifactRoot)).toEqual(artifacts);
  expect(transport.lazy).toHaveBeenCalledWith({ address: f.config.address });
  expect(transport.client).toHaveBeenCalledWith({
    connection: { options: { address: f.config.address }, close: transport.close },
    namespace: f.config.namespace,
  });
  expect(transport.start.mock.calls).toEqual(
    Array.from({ length: 2 }, () => [
      'LocalTaskWorkflow',
      {
        args: [f.input],
        taskQueue: f.config.taskQueue,
        workflowId: 'aw/task/neutral/one',
        workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      },
    ]),
  );
  expect(query.mock.calls).toEqual([['localTaskInput'], ['localTaskInput']]);
  expect(transport.close).toHaveBeenCalledTimes(2);
});

it('rechecks rejected prepared starts after closing the outer SDK connection', async () => {
  const f = await preparedStartFixture();
  const workflowId = 'aw/task/neutral/one';
  const failure = new Error('private earlier failure');
  transport.start.mockResolvedValue({
    workflowId,
    query: async () => {
      throw failure;
    },
  });
  const start = () => startPreparedLocalTask(f.workspace, f.input, f.config);
  await expect(start()).rejects.toBe(failure);
  transport.close.mockImplementationOnce(async () => {
    mkdirSync(join(f.home, 'backend-assignments', '.prepared-neutral', 'archive-one'), {
      recursive: true,
    });
  });
  await expect(start()).rejects.toMatchObject({
    message: 'task-dispatch-origin-unknown',
    status: 'unknown',
    workflowId,
  });
});

it('binds the start to the checked preview and leaves changed input unassigned', async () => {
  const f = await preparedStartFixture();
  const preview = await previewPreparedLocalTask(f.workspace, f.input, f.config);
  expect(await previewPreparedLocalTask(f.workspace, f.input, f.config)).toEqual(preview);
  expect(preview.summary).not.toHaveProperty('reportAvailability');
  expect(preview).toMatchObject({
    status: 'preview',
    workflowId: 'aw/task/neutral/one',
    summary: { workspaceRoot: f.workspace },
  });
  expect(transport.lazy).not.toHaveBeenCalled();
  const options = { previewDigest: preview.previewDigest };
  await expect(
    startPreparedLocalTask(f.workspace, f.input, { ...f.config, taskQueue: 'changed' }, options),
  ).rejects.toThrow('backend-registration-binding');
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  transport.start.mockResolvedValue({ workflowId: preview.workflowId, query: async () => f.input });
  await expect(
    startPreparedLocalTask(f.workspace, f.input, f.config, options),
  ).resolves.toMatchObject({ status: 'accepted', workflowId: preview.workflowId });
});

it('records possible submission only once the client is about to call Temporal', async () => {
  const f = await preparedStartFixture(),
    onSubmit = vi.fn(),
    checkFiles = vi.fn();
  checkFiles.mockImplementationOnce(() => {
    throw Error('input-changed');
  });
  await expect(
    startPreparedLocalTask(f.workspace, f.input, f.config, { onSubmit, checkFiles }),
  ).rejects.toThrow('input-changed');
  expect(onSubmit).not.toHaveBeenCalled();
  expect(transport.start).not.toHaveBeenCalled();
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  transport.start.mockImplementationOnce(async () => {
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith('aw/task/neutral/one');
    throw Error('response-lost');
  });
  await expect(
    startPreparedLocalTask(f.workspace, f.input, f.config, { onSubmit }),
  ).rejects.toThrow('response-lost');
  expect(transport.start).toHaveBeenCalledOnce();
  expect(existsSync(join(f.home, 'backend-assignments/neutral/one.json'))).toBe(true);
});

it('binds a primary consent to the exact ordinary task and revision', async () => {
  const f = await preparedStartFixture();
  const { principal, previous, target, card: boundCard } = f.admitted.admission;
  await expect(
    f.verify(principal, { workspace: f.workspace, target, card: boundCard, previous }),
  ).resolves.toBeUndefined();
  await expect(
    f.verify(principal, {
      workspace: f.workspace,
      target: { ...target, requirementsRevision: target.requirementsRevision + 1 },
      card: boundCard,
      previous,
    }),
  ).rejects.toThrow('task-start-consent');
});

async function preparedReadFixture() {
  const f = await preparedStartFixture();
  const workflowId = 'aw/task/neutral/one',
    runId = 'current-run';
  transport.start.mockResolvedValue({ workflowId, query: async () => f.input });
  await startPreparedLocalTask(f.workspace, f.input, f.config);
  transport.start.mockClear();
  vi.stubEnv('CODEX_THREAD_ID', 'unrelated-thread');
  transport.lazy.mockImplementation((options: { address: string }) => ({
    options: { address: options.address === '127.0.0.1' ? '127.0.0.1:7233' : options.address },
    close: transport.close,
    withDeadline: async (_deadline: number, run: () => Promise<unknown>) => run(),
    workflowService: { getWorkflowExecutionHistory: transport.history },
  }));
  transport.handle.mockReset().mockReturnValue({
    describe: transport.describe,
    query: transport.query,
    result: transport.result,
  });
  const description = (name: string) => ({
    workflowId,
    runId,
    type: 'LocalTaskWorkflow',
    taskQueue: f.config.taskQueue,
    status: { name },
  });
  const history = (input: unknown) => ({
    history: {
      events: [
        {
          workflowExecutionStartedEventAttributes: {
            input: { payloads: [defaultPayloadConverter.toPayload(input)] },
          },
        },
      ],
    },
  });
  transport.history.mockReset().mockResolvedValue(history(f.input));
  transport.describe.mockReset().mockResolvedValue(description('RUNNING'));
  transport.query.mockReset().mockResolvedValue({ phase: 'baseline', runId });
  transport.result.mockReset();
  return {
    ...f,
    workflowId,
    runId,
    description,
    history,
    read: (action: 'status' | 'result' = 'status') =>
      readPreparedLocalTask(f.workspace, f.config, workflowId, action),
  };
}

async function dispatchedReadFixture() {
  const f = await preparedReadFixture();
  return installArchive(f);
}

function installArchive<
  T extends {
    workspace: string;
    workflowId: string;
    runId: string;
    input: unknown;
    config: { taskQueue: string };
  },
>(f: T) {
  const input = parseLocalTask(f.input);
  const path = taskDispatchOriginPath(f.workspace, f.workflowId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const startNonce = 'retained-nonce';
  const origin = {
    config: f.config,
    workflowId: f.workflowId,
    argumentsHash: digest(JSON.stringify([input])),
    startNonce,
  };
  writeFileSync(path + '.json', JSON.stringify(origin), { mode: 0o600 });
  writeFileSync(path + '.run.json', JSON.stringify({ runId: f.runId }), { mode: 0o600 });
  const fetchHistory = vi.fn(async () => ({
    events: [
      {
        eventId: 1,
        eventType: proto.temporal.api.enums.v1.EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED,
        workflowExecutionStartedEventAttributes: {
          originalExecutionRunId: f.runId,
          firstExecutionRunId: f.runId,
          workflowType: { name: 'LocalTaskWorkflow' },
          taskQueue: { name: f.config.taskQueue },
          memo: {
            fields: { agentWorkflowDispatch: defaultPayloadConverter.toPayload(startNonce) },
          },
          input: { payloads: [defaultPayloadConverter.toPayload(input)] },
        },
      },
    ],
  }));
  transport.handle.mockReturnValue({
    describe: transport.describe,
    fetchHistory,
    query: transport.query,
    result: transport.result,
  });
  const read = (action: 'status' | 'result' | 'start' = 'status') =>
    readDispatchedLocalTask(f.workspace, f.config, f.workflowId, action);
  return { ...f, path, read, origin, fetchHistory };
}

it.each(['prepared', 'dispatched'])(
  'withholds a legacy %s observation when preparation appears before close',
  async (reader) => {
    const f = await dispatchedReadFixture();
    const unknown = {
      status: 'unknown',
      reason: 'task-dispatch-origin-unknown',
      workflowId: f.workflowId,
    };
    await expect(
      readPreparedLocalTask(f.workspace, f.config, f.workflowId, 'result', 'foreign'),
    ).resolves.toEqual(unknown);
    await expect(
      readDispatchedLocalTask(f.workspace, f.config, f.workflowId, 'result', undefined, 'foreign'),
    ).resolves.toEqual(unknown);
    await expect(
      readDispatchedLocalTask(f.workspace, f.config, f.workflowId, 'start', undefined, 'foreign'),
    ).rejects.toThrow(/origin-unknown/);
    transport.close.mockImplementationOnce(async () => {
      mkdirSync(join(f.home, 'backend-assignments', '.prepared-neutral', 'archive-one'), {
        recursive: true,
      });
    });
    const read = reader === 'prepared' ? readPreparedLocalTask : readDispatchedLocalTask;
    await expect(read(f.workspace, f.config, f.workflowId, 'result')).resolves.toEqual(unknown);
  },
);

it('preserves legacy archive selection without live policy or registration files', async () => {
  const f = await dispatchedReadFixture();
  unlinkSync(join(f.home, 'backend-policy.json'));
  unlinkSync(f.registrationPath);
  const load = vi.fn(() => {
    throw new Error('registration unavailable');
  });
  await expect(selectPreparedTaskOrigin(f.workspace, load, f.workflowId)).resolves.toBeNull();
  await expect(
    selectPreparedTaskOrigin(f.workspace, load, f.workflowId, 'foreign'),
  ).rejects.toThrow(/origin-unknown/);
  expect(load).not.toHaveBeenCalled();
  await expect(f.read()).resolves.toMatchObject({ status: 'running', runId: f.runId });
});

it('loads the pinned TLS identity for ordinary and archived status reads', async () => {
  const f = await dispatchedReadFixture();
  const tlsFile = join(f.root, 'read-tls');
  const bytes = Buffer.from('registered TLS fixture');
  writeFileSync(tlsFile, bytes, { mode: 0o600 });
  const config = {
    ...f.config,
    registration: {
      ...f.config.registration,
      temporalReadTls: { ca: tlsFile, cert: tlsFile, key: tlsFile },
    },
  };
  const expected = {
    tls: { serverRootCACertificate: bytes, clientCertPair: { crt: bytes, key: bytes } },
  };
  rmSync(f.path + '.run.json');
  rmSync(f.path + '.json');
  f.pin(config);
  expect(await readPreparedLocalTask(f.workspace, config, f.workflowId, 'status')).toMatchObject({
    status: 'running',
  });
  expect(transport.lazy).toHaveBeenLastCalledWith(expect.objectContaining(expected));
  writeFileSync(f.path + '.json', JSON.stringify({ ...f.origin, config }), { mode: 0o600 });
  expect(await readDispatchedLocalTask(f.workspace, config, f.workflowId, 'status')).toMatchObject({
    status: 'running',
    runId: f.runId,
  });
  expect(transport.lazy).toHaveBeenLastCalledWith(expect.objectContaining(expected));
});

it('keeps the v2 preview read-only and requires a pinned registration for templates', async () => {
  const f = await preparedStartFixture();
  writeFileSync(
    join(f.home, 'backend-policy.json'),
    JSON.stringify({
      schemaVersion: 2,
      newTasks: 'temporal',
      startAdmission: 'task-start-admission/1',
    }),
  );
  await expect(previewPreparedLocalTask(f.workspace, f.input, f.config)).resolves.toMatchObject({
    status: 'preview',
  });
  await expect(
    previewPreparedLocalTask(
      f.workspace,
      {
        schemaVersion: 1,
        kind: 'templated-task-start',
        input: f.input,
        result: f.proof,
      },
      f.config,
    ),
  ).rejects.toThrow('backend-registration-binding');
  expect(transport.start).not.toHaveBeenCalled();
});

it('requires a v3 binding even for an ordinary card when a catalog is configured', async () => {
  const f = await templatedStartFixture(false);
  writeFileSync(
    join(f.home, 'backend-policy.json'),
    JSON.stringify({
      schemaVersion: 2,
      newTasks: 'temporal',
      startAdmission: 'task-start-admission/1',
    }),
  );
  await expect(previewPreparedLocalTask(f.workspace, f.input, f.config)).rejects.toThrow(
    'backend-registration-binding',
  );
  expect(transport.start).not.toHaveBeenCalled();
});

it('retains the archived route, distinguishes completed results, and returns UNKNOWN for damaged evidence', async () => {
  const f = await dispatchedReadFixture();
  expect(await f.read()).toMatchObject({
    status: 'running',
    workflowId: f.workflowId,
    runId: f.runId,
  });
  const retry = vi.fn();
  await expect(
    startPreparedLocalTask(f.workspace, f.input, f.config, {
      registrationPath: f.registrationPath,
      checkFiles: retry,
    }),
  ).resolves.toMatchObject({ status: 'accepted', workflowId: f.workflowId });
  expect(retry).toHaveBeenCalledOnce();
  expect(transport.start).not.toHaveBeenCalled();
  await expect(
    readDispatchedLocalTask(f.workspace, f.config, f.workflowId, 'start', {
      ...f.input,
      startAdmission: f.proof,
    }),
  ).rejects.toThrow('backend-assignment-conflict');
  transport.describe.mockResolvedValue(f.description('COMPLETED'));
  transport.result.mockResolvedValue({
    status: 'done',
    result: f.proof,
    projection: f.proof,
    checkpoint: null,
    history: [],
    commands: [],
  });
  const closedStatus = await f.read('status');
  expect(closedStatus).toMatchObject({ status: 'done', runId: f.runId });
  expect(closedStatus).not.toHaveProperty('tokenUsage');
  expect(await f.read('result')).toMatchObject({
    status: 'done',
    runId: f.runId,
    tokenUsage: { complete: false, total: null },
    evidence: { result: f.proof },
  });
  rmSync(f.path + '.json');
  expect(await f.read()).toMatchObject({ status: 'unknown', workflowId: f.workflowId });
  writeFileSync(f.path + '.json', '{', { mode: 0o600 });
  expect(await f.read()).toMatchObject({ status: 'unknown', workflowId: f.workflowId });
});

it('withholds archived status and result on either a broken transfer or a foreign checkpoint producer', async () => {
  const f = await dispatchedReadFixture();
  const first = (await f.fetchHistory()).events[0]!;
  const nextId = 'continued-run';
  const { EventType, ContinueAsNewInitiator } = proto.temporal.api.enums.v1;
  function input(producerRun: string) {
    const checkpoint = f.save({
      schemaVersion: 2,
      producer: { workflowId: f.workflowId, runId: producerRun },
      initial: f.input,
      input: f.input,
    });
    return {
      payloads: [f.input, checkpoint].map((value) => defaultPayloadConverter.toPayload(value)),
    };
  }
  const local = input(f.runId),
    foreign = input('foreign');
  const close = {
    workflowType: first.workflowExecutionStartedEventAttributes.workflowType,
    taskQueue: first.workflowExecutionStartedEventAttributes.taskQueue,
    newExecutionRunId: nextId,
    input: local,
  };
  const next = {
    ...first.workflowExecutionStartedEventAttributes,
    originalExecutionRunId: nextId,
    continuedExecutionRunId: f.runId,
    initiator: ContinueAsNewInitiator.CONTINUE_AS_NEW_INITIATOR_WORKFLOW,
    input: local,
  };
  transport.handle.mockImplementation((_id: string, run: string) =>
    run === f.runId
      ? {
          describe: async () => f.description('CONTINUED_AS_NEW'),
          fetchHistory: async () => ({
            events: [
              first,
              {
                eventId: 2,
                eventType: EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW,
                workflowExecutionContinuedAsNewEventAttributes: close,
              },
            ],
          }),
        }
      : {
          describe: async () => ({ ...f.description('RUNNING'), runId: nextId }),
          fetchHistory: async () => ({
            events: [{ ...first, workflowExecutionStartedEventAttributes: next }],
          }),
          query: transport.query,
          result: transport.result,
        },
  );
  transport.query.mockResolvedValue({ phase: 'waiting-human', runId: nextId, held: f.proof });
  expect(await f.read('result')).toMatchObject({
    status: 'pending',
    runId: nextId,
    evidence: { held: f.proof },
  });
  transport.query.mockClear();
  close.input = foreign;
  for (const received of [local, foreign]) {
    next.input = received;
    for (const action of ['status', 'result'] as const) {
      expect(await f.read(action)).toEqual({
        status: 'unknown',
        reason: 'task-start-origin-unknown',
        workflowId: f.workflowId,
      });
    }
  }
  expect(transport.query).not.toHaveBeenCalled();
  expect(transport.result).not.toHaveBeenCalled();
});

it('observes an archived task through a bounded retry when the Run continues during a query', async () => {
  const f = await dispatchedReadFixture();
  transport.describe
    .mockResolvedValueOnce(f.description('RUNNING'))
    .mockResolvedValueOnce(f.description('CONTINUED_AS_NEW'))
    .mockResolvedValueOnce(f.description('RUNNING'))
    .mockResolvedValueOnce(f.description('CONTINUED_AS_NEW'));
  transport.query
    .mockRejectedValueOnce(new Error('old Run was closed'))
    .mockResolvedValueOnce({ phase: 'baseline', runId: f.runId });
  expect(await f.read()).toMatchObject({ status: 'unknown', workflowId: f.workflowId });
  expect(transport.query).toHaveBeenCalledTimes(2);
  transport.query.mockRejectedValueOnce(new Error('query failed without a successor'));
  transport.close.mockRejectedValueOnce(new Error('close failed'));
  expect(await f.read()).toMatchObject({ status: 'unknown', workflowId: f.workflowId });
});

it('does not reissue an archived SDK start with incomplete endpoint evidence', async () => {
  const f = await dispatchedReadFixture();
  const client = {
    workflow: { start: transport.start },
    connection: { options: { address: f.config.address } },
    options: { namespace: f.config.namespace },
  } as unknown as Client;
  bindTaskBackendClient(client, f.config.registration, { verify: f.verify });
  expect(requireClientTaskBackend(client, f.input.admission.preparation)?.schemaVersion).toBe(2);
  transport.close.mockRejectedValueOnce(new Error('close also failed'));
  await expect(startLocalTask(client, f.input, f.config.taskQueue)).rejects.toMatchObject({
    message: 'task-start-origin-unknown',
    status: 'unknown',
    workflowId: f.workflowId,
  });
  expect(transport.start).not.toHaveBeenCalled();
});

it('retains the original SDK handle when archived receipt repair fails', async () => {
  const f = await dispatchedReadFixture();
  const config = {
    ...f.config,
    registration: {
      ...f.config.registration,
      taskDispatch: {
        url: 'https://127.0.0.1:1/',
        ca: '/unused',
        cert: '/unused',
        key: '/unused',
        serverFingerprint: 'a'.repeat(64),
      },
    },
  };
  writeFileSync(
    f.path + '.json',
    JSON.stringify({ ...f.origin, config, optionsHash: 'a'.repeat(64) }),
  );
  rmSync(f.path + '.run.json');
  const reconcile = vi.fn(async () => {
    throw new Error('receipt store unavailable');
  });
  const sender = vi.spyOn(dispatchClient, 'connectTaskDispatch').mockReturnValue({
    issue: vi.fn(),
    send: vi.fn(),
    reconcile,
  });
  const client = {
    workflow: { start: transport.start },
    connection: { options: { address: f.config.address } },
    options: { namespace: f.config.namespace },
  } as unknown as Client;
  bindTaskBackendClient(client, f.config.registration, { verify: f.verify });
  try {
    const handle = await startLocalTask(client, f.input, 'changed-queue');
    expect(handle.firstExecutionRunId).toBe(f.runId);
    expect(reconcile).toHaveBeenCalledOnce();
    expect(transport.start).not.toHaveBeenCalled();
  } finally {
    sender.mockRestore();
  }
});

it('observes running and waiting phases and follows the current run without modifying the task', async () => {
  const f = await preparedReadFixture();
  const assignment = join(f.home, 'backend-assignments/neutral/one.json'),
    original = readFileSync(assignment);
  transport.describe.mockResolvedValueOnce({
    ...f.description('CONTINUED_AS_NEW'),
    runId: 'old-run',
  });
  expect(await f.read()).toMatchObject({
    runId: f.runId,
    phase: 'baseline',
    status: 'running',
    reason: null,
  });
  await expect(
    readPreparedLocalTask(
      f.workspace,
      { ...f.config, address: '127.0.0.1' },
      f.workflowId,
      'status',
    ),
  ).resolves.toMatchObject({ runId: f.runId, phase: 'baseline' });
  transport.query.mockResolvedValue({ phase: 'waiting-human-gates', runId: f.runId, error: '' });
  const pending = await f.read('result');
  expect(pending).toMatchObject({
    phase: 'waiting-human-gates',
    status: 'pending',
    reason: 'task-human-decision-required',
  });
  expect(await f.read('result')).toEqual(pending);
  expect(transport.describe).toHaveBeenCalledTimes(5);
  expect(transport.query).toHaveBeenCalledWith('localTaskStatus');
  expect(transport.handle).toHaveBeenCalledWith(f.workflowId, f.runId);
  expect(transport.history).toHaveBeenCalledWith({
    namespace: f.config.namespace,
    execution: { workflowId: f.workflowId, runId: f.runId },
    maximumPageSize: 1,
  });
  expect(readFileSync(assignment)).toEqual(original);
  expect(transport.start).not.toHaveBeenCalled();
  expect(transport.result).not.toHaveBeenCalled();
});

it.each(['direct', 'archived'] as const)(
  'exposes the held receipt only in the waiting result through the %s SDK and CLI',
  async (route) => {
    const f = route === 'direct' ? await preparedReadFixture() : await dispatchedReadFixture();
    const check = f.save({ kind: 'task-checks', status: 'FAIL' });
    const held = f.save({
      kind: 'task-execution-held',
      input: f.input,
      progress: { phase: 'candidate-checks', records: [check] },
    });
    const state = { phase: 'waiting-human', runId: f.runId, held };
    transport.query.mockResolvedValue(state);
    const result = await f.read('result');
    expect(result).toMatchObject({
      status: 'pending',
      reason: 'task-execution-held',
      evidence: { held },
    });
    expect(await f.read('status')).not.toHaveProperty('evidence');
    const lines: string[] = [];
    expect(
      await runTemporalTaskChat(
        ['result', '--workflow-id', f.workflowId, '--temporal-registration', f.registrationPath],
        f.workspace,
        (line) => lines.push(line),
        (line) => {
          throw new Error(line);
        },
      ),
    ).toBe(0);
    expect(JSON.parse(lines[0]!)).toMatchObject(result!);
    for (const other of [
      { ...state, held: null },
      { phase: state.phase, runId: f.runId },
      { ...state, phase: 'waiting-human-gates' },
    ]) {
      transport.query.mockResolvedValue(other);
      expect(await f.read('result')).not.toHaveProperty('evidence');
    }
    transport.query.mockResolvedValue({ ...state, held: { ...held, sha256: 'invalid' } });
    if (route === 'direct')
      await expect(f.read('result')).rejects.toThrow('reader-control-proof-invalid');
    else expect(await f.read('result')).toMatchObject({ status: 'unknown' });
    expect(transport.result).not.toHaveBeenCalled();
    expect(transport.start).not.toHaveBeenCalled();
  },
);

it('returns the same retained token report through direct SDK and CLI result reads only', async () => {
  const f = await preparedReadFixture();
  const result = tokenEvidence(f.input, f.save).result();
  transport.describe.mockResolvedValue(f.description('COMPLETED'));
  transport.result.mockResolvedValue({
    status: 'done',
    result,
    projection: f.proof,
    history: [],
    commands: [],
    checkpoint: null,
  });
  const before = readdirSync(f.config.registration.artifactRoot).sort();
  const sdk = await f.read('result');
  expect(sdk).toMatchObject({
    status: 'done',
    tokenUsage: {
      complete: true,
      gaps: [],
      total: { input: 53, cached: 7, output: 7, total: 60 },
      retries: { total: 0 },
      stages: { planning: { total: 10 }, execution: { total: 20 }, acceptance: { total: 30 } },
    },
  });
  expect(await f.read()).not.toHaveProperty('tokenUsage');
  const cli = async (action: 'status' | 'result') => {
    const lines: string[] = [];
    const code = await runTemporalTaskChat(
      [action, '--workflow-id', f.workflowId, '--temporal-registration', f.registrationPath],
      f.workspace,
      (line) => lines.push(line),
      (line) => {
        throw new Error(line);
      },
    );
    expect(code).toBe(0);
    return JSON.parse(lines[0]!) as unknown;
  };
  expect(await cli('result')).toEqual({ ...sdk, next_action: null });
  expect(await cli('status')).not.toHaveProperty('tokenUsage');
  expect(await f.read('result')).toEqual(sdk);
  expect(readdirSync(f.config.registration.artifactRoot).sort()).toEqual(before);
  expect(transport.query).not.toHaveBeenCalled();
});

it('reads closed outcomes from history without querying a Worker', async () => {
  const f = await preparedReadFixture(),
    ref = f.input.startAdmission;
  transport.describe.mockResolvedValue(f.description('COMPLETED'));
  const summary = { history: [ref], commands: [ref], checkpoint: ref };
  transport.result.mockResolvedValueOnce({
    ...summary,
    status: 'done',
    result: ref,
    projection: ref,
  });
  expect(await f.read('result')).toMatchObject({
    status: 'done',
    reason: null,
    evidence: { ...summary, result: ref, projection: ref },
    tokenUsage: { complete: false, total: null },
  });
  transport.result.mockResolvedValueOnce({
    ...summary,
    checkpoint: null,
    status: 'cancelled',
    stop: ref,
    held: ref,
    error: 'baseline-failed',
  });
  expect(await f.read()).toMatchObject({
    status: 'cancelled',
    reason: 'baseline-failed',
    evidence: { ...summary, checkpoint: null, stop: ref, held: ref },
  });
  transport.result.mockResolvedValueOnce({
    ...summary,
    status: 'cancelled',
    stop: ref,
    held: null,
  });
  expect(await f.read()).toMatchObject({
    status: 'cancelled',
    reason: 'task-cancelled',
    evidence: { held: null },
  });
  transport.result.mockResolvedValueOnce({
    ...summary,
    status: 'cancelled',
    stop: ref,
    held: null,
    error: '',
    stopFailure: 'stop-failure',
  });
  expect(await f.read()).toMatchObject({ status: 'cancelled', reason: 'stop-failure' });
  transport.describe.mockResolvedValueOnce(f.description('CANCELLED'));
  transport.result.mockRejectedValueOnce(
    new WorkflowFailedError('cancelled', undefined, RetryState.CANCEL_REQUESTED),
  );
  expect(await f.read()).toMatchObject({ status: 'cancelled', reason: 'cancelled' });
  transport.describe.mockResolvedValue(f.description('FAILED'));
  const failure = new WorkflowFailedError(
    'workflow failed',
    Error('failed activity'),
    RetryState.NON_RETRYABLE_FAILURE,
  );
  transport.result.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
  const failed = await f.read();
  expect(failed).toMatchObject({ status: 'failed', reason: 'failed activity' });
  expect(failed).not.toHaveProperty('tokenUsage');
  expect(await f.read('result')).toMatchObject({
    status: 'failed',
    reason: 'failed activity',
    tokenUsage: { complete: false, total: null },
  });
  transport.result.mockResolvedValueOnce({ ...summary, status: 'invalid' });
  await expect(f.read()).rejects.toThrow('task-chat-temporal-result-invalid');
  expect(transport.query).not.toHaveBeenCalled();
  expect(transport.handle).toHaveBeenCalledWith(f.workflowId, f.runId, { followRuns: false });
});

it('distinguishes missing, unavailable, foreign and inconsistent Temporal observations', async () => {
  const f = await preparedReadFixture();
  const reason = 'task-chat-temporal-read-registration';
  const missing = 'aw/task/neutral/missing';
  await expect(readPreparedLocalTask(f.workspace, f.config, 'invalid', 'status')).rejects.toThrow(
    'task-chat-temporal-workflow-id',
  );
  await expect(
    readPreparedLocalTask(f.workspace, f.config, 'aw/task/foreign/one', 'status'),
  ).rejects.toThrow(reason);
  await expect(
    readPreparedLocalTask(
      f.workspace,
      { ...f.config, taskQueue: 'foreign' },
      f.workflowId,
      'status',
    ),
  ).rejects.toThrow(reason);
  await expect(
    readPreparedLocalTask(
      f.workspace,
      { ...f.config, registration: { ...f.config.registration, owner: 'foreign' } },
      f.workflowId,
      'status',
    ),
  ).rejects.toThrow(reason);
  transport.describe.mockRejectedValueOnce(
    new WorkflowNotFoundError('missing', missing, undefined),
  );
  await expect(readPreparedLocalTask(f.workspace, f.config, missing, 'result')).rejects.toThrow(
    'task-chat-temporal-task-not-found',
  );
  for (const code of [4, 14, 7]) {
    const grpc = Object.assign(Error('backend-detail'), { code, details: 'private', metadata: {} });
    transport.describe.mockRejectedValueOnce(new ServiceError('transport', { cause: grpc }));
    await expect(f.read()).rejects.toThrow(
      code === 7 ? 'transport' : 'task-chat-temporal-server-unavailable',
    );
  }
  await expect(readPreparedLocalTask(f.workspace, f.config, missing, 'status')).rejects.toThrow(
    reason,
  );
  for (const replacement of [
    { workflowId: missing },
    { type: 'foreign' },
    { taskQueue: 'foreign' },
  ]) {
    transport.describe.mockResolvedValueOnce({ ...f.description('RUNNING'), ...replacement });
    await expect(f.read()).rejects.toThrow(reason);
  }
  transport.history.mockResolvedValueOnce({});
  await expect(f.read()).rejects.toThrow('task-chat-temporal-read-history');
  transport.history.mockResolvedValueOnce(f.history(f.substantialInput));
  await expect(f.read()).rejects.toThrow(reason);
  for (const replacement of [
    { taskId: 'foreign' },
    { card: 'tasks/foreign.md' },
    { generation: 999 },
  ]) {
    transport.history.mockResolvedValueOnce(
      f.history({
        ...f.input,
        admission: {
          ...f.input.admission,
          preparation: { ...f.input.admission.preparation, ...replacement },
        },
      }),
    );
    await expect(f.read()).rejects.toThrow(
      /task-chat-temporal-read-registration|preparation-grant-mismatch/,
    );
  }
  transport.history.mockResolvedValueOnce(f.history({ ...f.input, startAdmission: f.proof }));
  await expect(f.read()).rejects.toThrow(reason);
  transport.describe
    .mockResolvedValueOnce(f.description('CONTINUED_AS_NEW'))
    .mockResolvedValueOnce(f.description('CONTINUED_AS_NEW'));
  await expect(f.read()).rejects.toThrow('task-chat-temporal-continuing');
  transport.describe.mockResolvedValueOnce(f.description('UNKNOWN'));
  await expect(f.read()).rejects.toThrow('task-chat-temporal-status-unknown');
  transport.query
    .mockResolvedValueOnce({ phase: 'baseline', runId: 'old' })
    .mockResolvedValueOnce({ runId: f.runId });
  await expect(f.read()).rejects.toThrow('task-chat-temporal-status-binding');
  await expect(f.read()).rejects.toThrow('task-chat-temporal-status-binding');
  transport.describe.mockResolvedValueOnce(f.description('PAUSED'));
  transport.query.mockResolvedValueOnce({
    phase: 'stop-unknown',
    runId: f.runId,
    stopFailure: 'stop-detail',
  });
  expect(await f.read()).toMatchObject({ phase: 'stop-unknown', reason: 'stop-detail' });
  rmSync(join(f.home, 'backend-policy.json'));
  await expect(f.read()).rejects.toThrow('backend-policy-required');
});

it('refuses to redirect an existing start to another address, namespace, or queue', async () => {
  const f = await preparedStartFixture(),
    assignment = join(f.home, 'backend-assignments/neutral/one.json'),
    query = vi.fn(async () => f.input);
  transport.start.mockResolvedValue({ workflowId: 'aw/task/neutral/one', query });
  await startPreparedLocalTask(f.workspace, f.input, f.config);
  const before = readFileSync(assignment),
    artifacts = readdirSync(f.config.registration.artifactRoot);
  for (const replacement of [
    { address: '127.0.0.1:17233' },
    { namespace: 'foreign-namespace' },
    { taskQueue: 'foreign-tasks' },
  ]) {
    await expect(
      startPreparedLocalTask(f.workspace, f.input, { ...f.config, ...replacement }),
    ).rejects.toThrow('backend-registration-binding');
    const route = { ...f.config, ...replacement };
    const client = {
      workflow: { start: transport.start },
      connection: { options: { address: route.address } },
      options: { namespace: route.namespace },
    } as unknown as Client;
    bindTaskBackendClient(client, f.config.registration, { verify: f.verify });
    await expect(startLocalTask(client, f.input, route.taskQueue)).rejects.toThrow(
      'task-start-route-conflict',
    );
    expect(readFileSync(assignment)).toEqual(before);
    expect(readdirSync(f.config.registration.artifactRoot)).toEqual(artifacts);
  }
  expect(transport.start).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledTimes(1);
});

it.each([1, 2])(
  'refuses a plan removed during native proof verification %s without a new assignment or Workflow',
  async (verification) => {
    const f = await preparedStartFixture(),
      plan = join(f.workspace, f.input.admission.plan.path);
    let verified = 0;
    onJournalRead(f.transcript, () => {
      if (++verified === verification) rmSync(plan);
    });
    const before = readdirSync(f.config.registration.artifactRoot);
    await expect(startPreparedLocalTask(f.workspace, f.input, f.config)).rejects.toThrow();
    expect(verified).toBeGreaterThanOrEqual(verification);
    expect(existsSync(plan)).toBe(false);
    expect(readdirSync(f.config.registration.artifactRoot)).toEqual(before);
    expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
    expect(transport.start).not.toHaveBeenCalled();
  },
);

it.each([
  'missing-plan',
  'missing-review',
  'missing-role',
  'foreign-root',
  'missing-queue',
  'foreign-thread',
  'missing-default-session-root',
])('refuses incomplete or mismatched inputs before assigning or connecting: %s', async (fault) => {
  const f = await preparedStartFixture();
  if (fault === 'missing-plan') rmSync(join(f.workspace, f.input.admission.plan.path));
  if (fault === 'missing-review') rmSync(f.store.path(f.input.admission.acceptance));
  if (fault === 'missing-role')
    f.input.admission.planning = f.save({
      ...f.request,
      phase: 'planning',
      roles: f.request.roles.slice(1),
    });
  if (fault === 'foreign-root') f.config.registration.workspaceRoot = f.root;
  if (fault === 'missing-queue') Reflect.deleteProperty(f.config, 'taskQueue');
  if (fault === 'foreign-thread') vi.stubEnv('CODEX_THREAD_ID', 'unrelated-thread');
  if (fault === 'missing-default-session-root') {
    vi.stubEnv('CODEX_HOME', undefined);
    vi.mocked(os.homedir).mockReturnValueOnce(f.root);
  }
  const before = readdirSync(f.config.registration.artifactRoot);
  await expect(startPreparedLocalTask(f.workspace, f.input, f.config)).rejects.toThrow();
  expect(readdirSync(f.config.registration.artifactRoot)).toEqual(before);
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  expect(transport.lazy).not.toHaveBeenCalled();
  expect(transport.client).not.toHaveBeenCalled();
  expect(transport.start).not.toHaveBeenCalled();
});

async function templatedStartFixture(
  withTemplate = true,
  publishCatalog = true,
  alternate = false,
  options: {
    offline?: boolean;
    criterion?: { id: string; text: string };
    phase?: RouteStep['phase'];
  } = {},
) {
  const { criterion = { id: 'K1', text: 'Проверить вычисление' }, phase = 'planning' } = options;
  const selection = {
    template: { name: 'api', version: 1 },
    ...(alternate
      ? {
          route: { name: 'audit', version: 1 },
          assignments: [{ role: 'reviewer', task: 'Audit API' }],
        }
      : {}),
  };
  const f = await preparedStartFixture(
    withTemplate ? card + '\n```task-template\n' + JSON.stringify(selection) + '\n```\n' : card,
  );
  const { preparation } = f.input.admission;
  const role = preparation.project.roles[0]!;
  const templatePath = 'catalog/templates/api/1.json';
  const routePath = 'catalog/routes/standard/1.json';
  function writeDefinition(path: string, value: unknown) {
    const file = join(f.workspace, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  }
  const definition = {
    schemaVersion: 1,
    projectId: preparation.project.projectId,
    name: 'api',
    version: 1,
    routes: {
      default: { name: 'standard', version: 1 },
      alternatives: [{ name: 'audit', version: 1 }],
    },
    assignments: [{ role: role.id, task: 'Inspect API', allowedTasks: ['Audit API'] }],
    checks: ['validate'],
    criteria: [criterion],
  };
  writeDefinition(templatePath, definition);
  const baseRoute = {
    schemaVersion: 1,
    projectId: preparation.project.projectId,
    name: 'standard',
    version: 1,
    steps: [
      {
        id: 'inspect',
        role: role.id,
        phase,
        task: 'Inspect API',
        optional: false,
        outputs: [],
        inputs: [],
      },
    ],
  };
  writeDefinition(routePath, baseRoute);
  const auditPath = 'catalog/routes/audit/1.json';
  writeDefinition(auditPath, {
    ...baseRoute,
    name: 'audit',
    steps: baseRoute.steps.map((step) => ({ ...step, id: 'audit', task: 'Audit API' })),
  });
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: f.workspace, encoding: 'utf8' }).trim();
  git(['add', '--', templatePath, routePath, auditPath]);
  git([
    '-c',
    'user.name=Template Test',
    '-c',
    'user.email=template@example.test',
    'commit',
    '-qm',
    'Pin catalog',
  ]);
  const directory = realpathSync(
    mkdtempSync(options.offline ? join(f.root, 'approval-') : '/tmp/aw-approval-'),
  );
  roots.push(directory);
  const socketPath = join(directory, 'socket');
  const observer = generateKeyPairSync('ed25519');
  const publisher = generateKeyPairSync('ed25519');
  const encode = (pair: typeof observer) =>
    pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const initial = readFileSync(f.transcript);
  const stat = lstatSync(f.transcript);
  const approvals = {
    socket: socketPath,
    threadId: f.threadId,
    observerKey: encode(observer),
    publisherKey: encode(publisher),
    journal: {
      sessionsRoot: dirname(f.transcript),
      path: f.transcript,
      uid: stat.uid,
      device: stat.dev,
      inode: stat.ino,
      prefix: { sha256: digest(initial), bytes: initial.length },
    },
  };
  const config = {
    ...f.config,
    registration: {
      ...f.config.registration,
      taskTemplates: { path: 'catalog', commit: git(['rev-parse', 'HEAD']), approval: approvals },
    },
  };
  const rejections: string[] = [];
  const authority = nativeTaskSource(f.store, {
    sessionsRoot: dirname(f.transcript),
    chatWorkspace: f.workspace,
    threadId: f.threadId,
    owner: f.config.registration.owner,
  });
  const observationSocket = join(directory, 'observation.sock');
  const desktop = createTemplateApprovalServer((request) =>
    observeTemplateHost(
      config.registration,
      authority,
      request,
      observer.privateKey,
      approvals.journal,
    ),
  );
  if (!options.offline) {
    desktop.listen(observationSocket);
    await once(desktop, 'listening');
    templateServers.push(desktop);
  }
  type ApprovalRequest = Parameters<typeof observeTemplateApproval>[2];
  let controlled: ((request: ApprovalRequest) => Promise<unknown>) | undefined;
  const issuer = createTemplateApprovalServer((request) =>
    controlled !== undefined && request.kind === 'observe-template-approval'
      ? controlled(request)
      : publishTemplateApproval(
          request,
          observationSocket,
          approvals.observerKey,
          publisher.privateKey,
          directory,
          () => {},
        ),
  );
  if (!options.offline) {
    issuer.listen(socketPath);
    await once(issuer, 'listening');
    templateServers.push(issuer);
  }
  async function serveApproval<T>(
    run: () => Promise<T>,
    response: (signed: Awaited<ReturnType<typeof signObservedTemplateApproval>>) => unknown = (
      signed,
    ) => signed,
    beforeSigning?: () => void,
  ) {
    controlled = async (request) => {
      const observe = (input: ApprovalRequest) =>
        observeTemplateApproval(
          config.registration,
          authority,
          input,
          observer.privateKey,
          approvals.journal,
        );
      try {
        const evidence = await observe(request);
        beforeSigning?.();
        return response(
          await signObservedTemplateApproval(
            evidence,
            approvals.observerKey,
            publisher.privateKey,
            request,
            directory,
            observe,
            () => {},
          ),
        );
      } catch (failure) {
        rejections.push(failure instanceof Error ? failure.message : String(failure));
        throw failure;
      }
    };
    try {
      return await run();
    } finally {
      controlled = undefined;
    }
  }
  const registrationPath = join(f.root, 'registration-v3.json');
  const configBytes = Buffer.from(JSON.stringify(config));
  writeFileSync(registrationPath, configBytes, { mode: 0o600 });
  writeFileSync(
    join(f.home, 'backend-policy.json'),
    JSON.stringify({
      schemaVersion: 3,
      newTasks: 'temporal',
      startAdmission: 'task-start-admission/1',
      bindings: [
        {
          projectId: preparation.project.projectId,
          workspaceId: preparation.project.workspaceId,
          workspaceRoot: f.workspace,
          taskId: preparation.taskId,
          card: preparation.card,
          registration: {
            path: registrationPath,
            sha256: digest(configBytes),
            bytes: configBytes.length,
          },
        },
      ],
    }),
    { mode: 0o600 },
  );
  const policyPath = join(f.home, 'backend-policy.json');
  // Existing v2 policy fixtures are created with the process umask.
  chmodSync(policyPath, 0o600);
  if (publishCatalog)
    publishTaskTemplateCatalog(config.registration, config.registration.taskTemplates);
  function show(text: string, phase = 'final_answer') {
    appendFileSync(
      f.transcript,
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          thread_id: f.threadId,
          turn_id: 'prepared-start-turn',
          item: { type: 'AgentMessage', phase, content: [{ type: 'Text', text }] },
        },
      }) + '\n',
    );
  }
  function agree(text: string, turnId = 'approval-turn') {
    const row = (type: string, payload: unknown) => JSON.stringify({ type, payload }) + '\n';
    const user = row('response_item', {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text }],
      internal_chat_message_metadata_passthrough: {
        turn_id: turnId,
        create_time: 2,
        content_item_kinds: ['user.text'],
        content_item_metadata: [{ provenance: { type: 'user' } }],
      },
    });
    const existing = readFileSync(f.transcript, 'utf8').split('\n').length - 1;
    appendFileSync(
      f.transcript,
      row('event_msg', { type: 'task_started', turn_id: turnId }) +
        row('turn_context', { turn_id: turnId, cwd: f.workspace }) +
        user +
        row('event_msg', {
          type: 'item_completed',
          thread_id: f.threadId,
          turn_id: turnId,
          item: { type: 'UserMessage', content: [{ type: 'text', text, text_elements: [] }] },
        }),
    );
    return { transcript: f.transcript, turnId, user: { line: existing + 3, sha256: digest(user) } };
  }
  return {
    ...f,
    config,
    registrationPath,
    configBytes,
    templatePath,
    definition,
    show,
    agree,
    git,
    serveApproval,
    ordinaryConfig: f.config,
    signOffline: async (
      preview: ApprovalRequest['preview'],
      source: ApprovalRequest['challenge']['source'],
    ) => {
      const request: ApprovalRequest = {
        schemaVersion: 2,
        kind: 'observe-template-approval',
        preview,
        challenge: {
          nonce: digest(preview.publicationText),
          previewDigest: preview.previewDigest,
          publicationDigest: digest(preview.publicationText),
          approvalDigest: digest(preview.approvalText),
          source,
        },
      };
      const observe = (input: ApprovalRequest) =>
        observeTemplateApproval(
          config.registration,
          authority,
          input,
          observer.privateKey,
          approvals.journal,
        );
      const signed = await signObservedTemplateApproval(
        await observe(request),
        approvals.observerKey,
        publisher.privateKey,
        request,
        directory,
        observe,
        () => {},
      );
      return f.store.publish(Buffer.from(JSON.stringify(signed)));
    },
    rejections,
  };
}

it('uses a pinned catalog and admits only the workflow input bound to the approved preview', async () => {
  const f = await templatedStartFixture();
  const prepared = await prepareTemplatedLocalTask(f.workspace, f.input, f.config, {
    registrationPath: f.registrationPath,
  });
  const preview = await previewPreparedLocalTask(f.workspace, prepared, f.config);
  expect(preview.summary).not.toHaveProperty('reportAvailability');
  expect(preview.summary).toMatchObject({
    taskTemplate: {
      template: { name: 'api', version: 1 },
      route: { name: 'standard', version: 1 },
      assignments: [{ effective: { task: 'Inspect API' } }],
    },
  });
  writeFileSync(join(f.workspace, f.templatePath), JSON.stringify({ ...f.definition, checks: [] }));
  expect(await previewPreparedLocalTask(f.workspace, prepared, f.config)).toEqual(preview);
  await expect(startPreparedLocalTask(f.workspace, prepared, f.config)).rejects.toThrow(
    'task-template-approval-required',
  );
  const alternate = f.registrationPath + '.copy';
  writeFileSync(alternate, f.configBytes, { mode: 0o600 });
  await expect(
    previewPreparedLocalTask(f.workspace, prepared, f.config, { registrationPath: alternate }),
  ).rejects.toThrow('backend-registration-binding');
  await expect(
    previewPreparedLocalTask(f.workspace, prepared, { ...f.config, taskQueue: 'foreign' }),
  ).rejects.toThrow('backend-registration-binding');

  f.show(preview.publicationText!, 'commentary');
  f.show(preview.publicationText!, 'unconfirmed');
  await expect(
    f.serveApproval(() =>
      approveTemplatedLocalTask(f.workspace, prepared, f.config, f.agree('Да')),
    ),
  ).rejects.toThrow('task-template-approval-transport');
  expect(f.rejections).toEqual(['task-template-approval-text']);
  const source = f.agree(preview.approvalText!, 'correct-approval');
  const approval = await approveTemplatedLocalTask(f.workspace, prepared, f.config, source);
  const artifacts = readdirSync(f.config.registration.artifactRoot);
  await expect(
    startPreparedLocalTask(f.workspace, prepared, f.config, { templateApproval: approval }),
  ).rejects.toThrow('task-chat-temporal-preview-digest');
  await expect(
    startPreparedLocalTask(f.workspace, prepared, f.config, {
      previewDigest: '0'.repeat(64),
      templateApproval: approval,
    }),
  ).rejects.toThrow('task-chat-temporal-preview-changed');
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  expect(transport.lazy).not.toHaveBeenCalled();
  expect(transport.start).not.toHaveBeenCalled();
  const workflowId = 'aw/task/neutral/one';
  const submittedInput = {
    ...prepared.input,
    templateRoute: {
      schemaVersion: 1,
      prepared: prepared.result,
      approval,
      previewDigest: preview.previewDigest,
    },
  };
  const sdk = {
    connection: { options: { address: f.config.address } },
    options: { namespace: f.config.namespace },
    workflow: { start: transport.start },
  } as unknown as Client;
  bindTaskBackendClient(sdk, f.config.registration, { verify: f.verify });
  const denied = {
    ...submittedInput,
    templateRoute: { ...submittedInput.templateRoute, approval: f.proof },
  } as HumanManagedTaskInput;
  await expect(
    reserveNewTaskBackend(sdk, f.input.admission.preparation, f.input.startAdmission, {
      taskQueue: f.config.taskQueue,
      checkInputs() {},
      templateInput: denied,
    }),
  ).rejects.toThrow();
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  transport.start.mockResolvedValueOnce({ workflowId, query: async () => submittedInput });
  await expect(
    startPreparedLocalTask(f.workspace, prepared, f.config, {
      templateApproval: approval,
      previewDigest: preview.previewDigest,
    }),
  ).resolves.toEqual({ status: 'accepted', backend: 'temporal', workflowId });
  expect(transport.start).toHaveBeenCalledExactlyOnceWith(
    'LocalTaskWorkflow',
    expect.objectContaining({ args: [submittedInput], workflowId }),
  );
  expect(
    JSON.parse(readFileSync(join(f.home, 'backend-assignments/neutral/one.json'), 'utf8')),
  ).toMatchObject({ templateInputHash: digest(JSON.stringify(parseLocalTask(submittedInput))) });
  await expect(startLocalTask(sdk, denied, f.config.taskQueue)).rejects.toThrow(
    'task-template-input-binding',
  );
  expect(transport.start).toHaveBeenCalledOnce();
  expect(readdirSync(f.config.registration.artifactRoot)).toEqual(artifacts);
});

it('refuses a prepared template whose criterion is outside the actual task scope', async () => {
  const f = await templatedStartFixture(true, true, false, {
    criterion: { id: 'K1', text: 'A different criterion' },
  });
  const prepared = await prepareTemplatedLocalTask(f.workspace, f.input, f.config);
  await expect(previewPreparedLocalTask(f.workspace, prepared, f.config)).rejects.toThrow(
    'task-template-execution-scope-mismatch',
  );
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  expect(transport.start).not.toHaveBeenCalled();
});

describe('files of a role selected by the template route', () => {
  async function fixture(phase: RouteStep['phase'], planned: boolean) {
    const f = await templatedStartFixture(true, true, false, { phase });
    const path = 'new-review-input.cjs';
    const review = f.save({
      ...f.request,
      phase,
      roles: f.request.roles.map((role) =>
        role.roleId === 'reviewer' ? { ...role, applies: false, paths: [path] } : role,
      ),
    });
    const admission = { ...f.input.admission, [phase]: review };
    if (planned) {
      const plan = Buffer.from(
        JSON.stringify({ ...f.proposal, paths: [...f.proposal.paths, path] }),
      );
      writeFileSync(join(f.workspace, admission.plan.path), plan);
      admission.plan = { ...admission.plan, sha256: digest(plan) };
    }
    const prepared = await prepareTemplatedLocalTask(
      f.workspace,
      { ...f.input, admission },
      f.config,
    );
    const preview = () => previewPreparedLocalTask(f.workspace, prepared, f.config);
    return { ...f, path, preview };
  }

  it.each([
    { phase: 'planning', planned: true, reason: 'planning needs the file before work begins' },
    { phase: 'acceptance', planned: false, reason: 'the plan omits the output' },
  ] as const)(
    'refuses a missing individual file of a route role when $reason',
    async ({ phase, planned }) => {
      const f = await fixture(phase, planned);
      const artifacts = readdirSync(f.config.registration.artifactRoot);
      await expect(f.preview()).rejects.toThrow('task-template-route-review-file');
      expect(readdirSync(f.config.registration.artifactRoot)).toEqual(artifacts);
      expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
      expect(transport.lazy).not.toHaveBeenCalled();
    },
  );

  it('accepts a future output for the route role when the plan will create it before acceptance', async () => {
    const f = await fixture('acceptance', true);
    expect(existsSync(join(f.workspace, f.path))).toBe(false);
    await expect(f.preview()).resolves.toMatchObject({
      status: 'preview',
      summary: {
        taskTemplate: {
          steps: [{ id: 'inspect', role: 'reviewer', phase: 'acceptance' }],
        },
        stages: { acceptance: { roles: [{ roleId: 'tester' }] } },
      },
    });
    expect(existsSync(join(f.workspace, f.path))).toBe(false);
    expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
    expect(transport.lazy).not.toHaveBeenCalled();
  });
});

function queues(roleQueues: NonNullable<TaskDispatchEndpoint['roleQueues']>) {
  return {
    url: 'https://127.0.0.1:1/',
    ca: '/unused',
    cert: '/unused',
    key: '/unused',
    serverFingerprint: 'a'.repeat(64),
    roleQueues,
  };
}

it('checks the signed template at the host before reservation and again before transmission', async () => {
  const f = await templatedStartFixture();
  const prepared = await prepareTemplatedLocalTask(f.workspace, f.input, f.config);
  const preview = await previewPreparedLocalTask(f.workspace, prepared, f.config);
  f.show(preview.publicationText!);
  const approved = await approveTemplatedLocalTask(
    f.workspace,
    prepared,
    f.config,
    f.agree(preview.approvalText!),
  );
  const input = {
    ...prepared.input,
    templateRoute: {
      schemaVersion: 1 as const,
      prepared: prepared.result,
      approval: approved,
      previewDigest: preview.previewDigest,
    },
  };
  const fingerprint = 'a'.repeat(64);
  const { address, namespace, taskQueue } = f.config;
  const connection = {
    options: { address },
    withDeadline: async (_deadline: number, run: () => Promise<unknown>) => run(),
    close: transport.close,
  };
  const client = {
    connection,
    options: { namespace },
    workflow: { start: transport.start, getHandle: transport.handle },
  } as unknown as Client;
  let handleRequest!: (request: IncomingMessage, response: ServerResponse) => void;
  const capture = vi.spyOn(https, 'createServer').mockImplementation(((
    _options: https.ServerOptions,
    listener: typeof handleRequest,
  ) => {
    handleRequest = listener;
    return {};
  }) as unknown as typeof https.createServer);
  const other = {
    ...f.config.registration,
    project: { ...input.admission.preparation.project, projectId: 'other' },
    taskDispatch: queues({ ReviewWorkflow: taskQueue + '.control' }),
  };
  try {
    createTaskDispatchService({
      tls: {},
      client,
      taskQueue,
      localTaskQueues: 'readerHost',
      root: join(f.root, 'dispatch-journal'),
      projects: [
        { registration: f.config.registration, authority: { verify: f.verify } },
        { registration: other, authority: { verify: f.verify } },
      ],
      rights: () => [{ fingerprint, projectId: 'neutral', start: true, terminate: false }],
    });
  } finally {
    capture.mockRestore();
  }
  const socket = Object.assign(Object.create(TLSSocket.prototype) as object, {
    authorized: true,
    getPeerCertificate: () => ({ fingerprint256: fingerprint }),
  });
  function dispatch(url: string, value: unknown) {
    return new Promise<{ status: number; body: Record<string, unknown> }>((resolve) => {
      const response = {
        statusCode: 200,
        destroyed: false,
        end(body: string) {
          resolve({
            status: response.statusCode,
            body: JSON.parse(body) as Record<string, unknown>,
          });
        },
      };
      const request = {
        method: 'POST',
        url,
        socket,
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(JSON.stringify(value));
        },
      };
      handleRequest(request as unknown as IncomingMessage, response as unknown as ServerResponse);
    });
  }
  const preparation = input.admission.preparation;
  const route = { address, namespace, taskQueue };
  function reserve(templateInput: HumanManagedTaskInput) {
    const canonical = parseLocalTask(templateInput);
    return dispatch('/reserve', {
      preparation,
      card: preparation.card,
      templateInput: canonical,
      assignment: {
        schemaVersion: 2,
        projectId: 'neutral',
        taskId: 'one',
        backend: 'temporal',
        cardName: preparation.card.split('/').at(-1),
        origin: digest(readFileSync(join(f.workspace, preparation.card))),
        startAdmission: input.startAdmission,
        route,
        templateInputHash: digest(JSON.stringify(canonical)),
      },
    });
  }
  const forged = { ...input, templateRoute: { ...input.templateRoute, approval: f.proof } };
  expect((await reserve(forged)).status).toBe(403);
  const otherPreview = {
    ...input,
    templateRoute: { ...input.templateRoute, previewDigest: '0'.repeat(64) },
  };
  expect(await reserve(otherPreview)).toEqual({
    status: 403,
    body: { error: 'task-chat-temporal-preview-changed' },
  });
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  const sender = join(f.root, 'dispatch-journal');
  const closed = join(sender, 'quiesced');
  const quiesced = { status: 403, body: { error: 'task-dispatch-quiesced' } };
  symlinkSync('missing', closed);
  expect(await reserve(input)).toEqual(quiesced);
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  unlinkSync(closed);
  expect((await reserve(input)).status).toBe(200);

  const workflowId = 'aw/task/neutral/one';
  const workflowType = 'LocalTaskWorkflow';
  const canonical = parseLocalTask(input);
  const options = {
    args: [canonical],
    workflowId,
    taskQueue,
    workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
    workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
  };
  const request = {
    workflowType,
    workflowId,
    route,
    argumentsHash: digest(JSON.stringify(options.args)),
    optionsHash: digest(JSON.stringify({ workflowType, headers: {}, options })),
    target: {
      projectId: 'neutral',
      workspaceId: preparation.project.workspaceId,
      taskId: preparation.taskId,
      hostId: preparation.hostId,
      owner: preparation.owner,
      generation: preparation.generation,
    },
  };
  const payload = { request, input: { workflowType, headers: {}, options } };
  const substituted = { ...payload.input, options: { ...options, args: [parseLocalTask(forged)] } };
  expect(
    await dispatch('/issue-start', {
      request: {
        ...request,
        optionsHash: digest(JSON.stringify(substituted)),
        argumentsHash: digest(JSON.stringify(substituted.options.args)),
      },
      input: substituted,
    }),
  ).toEqual({ status: 403, body: { error: 'task-template-input-binding' } });
  const grant = await dispatch('/issue-start', payload);
  expect(grant.status).toBe(200);
  symlinkSync('missing', closed);
  expect(await dispatch('/issue-start', payload)).toEqual(quiesced);
  expect(await dispatch('/start', { ...payload, grant: grant.body })).toEqual(quiesced);
  expect(transport.start).not.toHaveBeenCalled();
  unlinkSync(closed);
  // A surviving sender record must also stop old grants and the early
  // recovery branch, even if the assignment-side inventory was rolled back.
  const marker = join(sender, 'start-v2-' + digest(JSON.stringify(['neutral', 'one'])) + '.stop');
  writeFileSync(marker, 'retained prohibition');
  const denied = { status: 403, body: { error: 'task-dispatch-refused' } };
  expect(await dispatch('/issue-start', payload)).toEqual(denied);
  expect(await dispatch('/start', { ...payload, grant: grant.body })).toEqual(denied);
  expect(await reserve(input)).toEqual(denied);
  unlinkSync(marker);
  const orphan = marker.slice(0, -5) + '.report';
  mkdirSync(orphan);
  expect(await dispatch('/issue-start', payload)).toEqual(denied);
  expect(await dispatch('/start', { ...payload, grant: grant.body })).toEqual(denied);
  expect(await reserve(input)).toEqual(denied);
  rmSync(orphan, { recursive: true });
  const planPath = join(f.workspace, input.admission.plan.path);
  const plan = readFileSync(planPath);
  writeFileSync(planPath, Buffer.concat([plan, Buffer.from('\n')]));
  expect((await dispatch('/start', { ...payload, grant: grant.body })).status).toBe(403);
  expect(existsSync(taskDispatchOriginPath(f.workspace, workflowId) + '.json')).toBe(false);
  expect(transport.start).not.toHaveBeenCalled();

  writeFileSync(planPath, plan);
  const blocked = await dispatch('/issue-start', payload);
  expect(await dispatch('/start', { ...payload, grant: blocked.body })).toEqual({
    status: 403,
    body: { error: 'task-dispatch-role-queue' },
  });
  expect(readdirSync(sender).some((name) => name.endsWith('.intent.json'))).toBe(false);
  expect(transport.start).not.toHaveBeenCalled();
  other.taskDispatch = queues({ ReviewWorkflow: 'review' });
  const freshGrant = await dispatch('/issue-start', payload);
  expect(freshGrant.status).toBe(200);
  const runId = 'route-run';
  transport.start.mockImplementationOnce(
    async (
      _workflow: string,
      submitted: {
        memo: { agentWorkflowDispatch: string };
        args: unknown[];
      },
    ) => {
      transport.handle.mockReturnValue({
        describe: async () => ({
          workflowId,
          runId,
          type: workflowType,
          taskQueue,
          status: { name: 'RUNNING' },
        }),
        fetchHistory: async () => ({
          events: [
            {
              eventId: 1,
              eventType:
                proto.temporal.api.enums.v1.EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED,
              workflowExecutionStartedEventAttributes: {
                originalExecutionRunId: runId,
                firstExecutionRunId: runId,
                workflowType: { name: workflowType },
                taskQueue: { name: taskQueue },
                memo: {
                  fields: {
                    agentWorkflowDispatch: defaultPayloadConverter.toPayload(
                      submitted.memo.agentWorkflowDispatch,
                    ),
                  },
                },
                input: {
                  payloads: submitted.args.map((arg) => defaultPayloadConverter.toPayload(arg)),
                },
              },
            },
          ],
        }),
      });
      return { firstExecutionRunId: runId };
    },
  );
  expect(await dispatch('/start', { ...payload, grant: freshGrant.body })).toEqual({
    status: 200,
    body: { request, runId },
  });
  expect(transport.start).toHaveBeenCalledExactlyOnceWith(
    workflowType,
    expect.objectContaining({ args: [canonical] }),
  );
  other.taskDispatch = queues({ ReviewWorkflow: taskQueue + '.control' });
  const receipt = join(
    sender,
    readdirSync(sender).find((name) => name.endsWith('.run.json'))!,
  );
  const recover = async () => {
    const retry = await dispatch('/issue-start', payload);
    expect(retry.status).toBe(200);
    expect(await dispatch('/start', { ...payload, grant: retry.body })).toEqual({
      status: 200,
      body: { request, runId },
    });
  };
  symlinkSync('missing', closed);
  await recover();
  const recorded = readFileSync(receipt);
  unlinkSync(receipt);
  await recover();
  expect(transport.start).toHaveBeenCalledOnce();
  unlinkSync(closed);
  expect(readFileSync(receipt)).toEqual(recorded);
  transport.lazy.mockReturnValue(connection);
  writeFileSync(planPath, Buffer.concat([plan, Buffer.from('\n')]));
  const assignment = join(f.home, 'backend-assignments/neutral/one.json');
  const previous = lstatSync(assignment);
  await expect(
    startPreparedLocalTask(f.workspace, prepared, f.config, {
      previewDigest: preview.previewDigest,
      templateApproval: approved,
    }),
  ).resolves.toEqual({ status: 'accepted', backend: 'temporal', workflowId });
  expect(lstatSync(assignment).ino).toBe(previous.ino);
  expect(transport.start).toHaveBeenCalledOnce();
});

it('prepares and previews two routes through the package CLI and verifies its shown text before start', async () => {
  const exec = promisify(execFile);
  const entry = fileURLToPath(new URL('../../cli/entry.mjs', import.meta.url));
  async function run(
    clone: Awaited<ReturnType<typeof templatedStartFixture>>,
    args: string[],
    status = 0,
  ) {
    const reply = await exec(process.execPath, [entry, 'task-chat', ...args], {
      cwd: clone.workspace,
      timeout: 10000,
      env: { ...process.env, CODEX_HOME: clone.root, CODEX_THREAD_ID: clone.threadId },
    }).then(
      ({ stdout }) => ({ status: 0, stdout }),
      ({ stdout, code }: { stdout: string; code: unknown }) => ({ status: code, stdout }),
    );
    expect(reply.status, reply.stdout).toBe(status);
    return JSON.parse(reply.stdout) as Record<string, unknown>;
  }
  for (const alternate of [false, true]) {
    const f = await templatedStartFixture(true, true, alternate);
    const sourcePath = join(f.root, 'input.json');
    const preparedPath = join(f.root, 'prepared.json');
    writeFileSync(sourcePath, JSON.stringify(f.input), { mode: 0o600 });
    const settings = ['--temporal-registration', f.registrationPath];
    const prepared = await run(f, [
      'prepare-template',
      '--temporal-input',
      sourcePath,
      ...settings,
    ]);
    writeFileSync(preparedPath, JSON.stringify(prepared), { mode: 0o600 });
    const flags = ['--temporal-input', preparedPath, ...settings];
    const preview = await run(f, ['preview', ...flags]);
    expect(preview).toMatchObject({
      status: 'preview',
      summary: {
        taskTemplate: {
          template: { name: 'api', version: 1 },
          route: { name: alternate ? 'audit' : 'standard', version: 1 },
          assignments: [{ effective: { task: alternate ? 'Audit API' : 'Inspect API' } }],
        },
      },
    });
    f.show(String(preview.publicationText));
    const approval = await approveTemplatedLocalTask(
      f.workspace,
      prepared,
      f.config,
      f.agree(String(preview.approvalText)),
    );
    const receipt = join(f.root, 'approval.json');
    writeFileSync(receipt, JSON.stringify(approval), { mode: 0o600 });
    expect(
      await run(
        f,
        [
          'start',
          ...flags,
          '--preview-digest',
          String(preview.previewDigest),
          '--template-approval',
          receipt,
        ],
        1,
      ),
    ).toMatchObject({ status: 'refused', reason: 'task-dispatch-not-configured' });
    expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  }
}, 15000);

it('rejects a forged publisher signature and replay of an older signed approval', async () => {
  const f = await templatedStartFixture();
  const prepared = await prepareTemplatedLocalTask(f.workspace, f.input, f.config);
  const preview = await previewPreparedLocalTask(f.workspace, prepared, f.config);
  f.show(preview.publicationText!);
  const source = f.agree(preview.approvalText!);
  const approve = () => approveTemplatedLocalTask(f.workspace, prepared, f.config, source);
  await expect(f.serveApproval(approve, () => 'x'.repeat(1024 * 1024))).rejects.toThrow(
    'task-template-approval-transport',
  );
  await expect(
    f.serveApproval(approve, (receipt) => ({
      ...receipt,
      publisherSignature: 'A'.repeat(86) + '==',
    })),
  ).rejects.toThrow('task-template-publisher-signature');
  const valid = await f.serveApproval(approve);
  const old = JSON.parse(f.store.read(valid).toString('utf8')) as unknown;
  await expect(f.serveApproval(approve, () => old)).rejects.toThrow(
    'task-template-approval-mismatch',
  );
  await expect(
    f.serveApproval(approve, (receipt) => {
      const cardPath = join(f.workspace, f.input.admission.preparation.card);
      appendFileSync(cardPath, '\nChanged while the issuer answered.\n');
      return receipt;
    }),
  ).rejects.toThrow('substantial-source-changed');
  expect(transport.start).not.toHaveBeenCalled();
});

it('rechecks current consent in the publisher after the observer has signed', async () => {
  const f = await templatedStartFixture();
  const prepared = await prepareTemplatedLocalTask(f.workspace, f.input, f.config);
  const preview = await previewPreparedLocalTask(f.workspace, prepared, f.config);
  f.show(preview.publicationText!);
  const source = f.agree(preview.approvalText!);
  await expect(
    f.serveApproval(
      () => approveTemplatedLocalTask(f.workspace, prepared, f.config, source),
      undefined,
      () => f.agree('Отзываю согласие', 'later-turn'),
    ),
  ).rejects.toThrow('task-template-approval-transport');
  expect(f.rejections).toEqual(['task-template-approval-superseded']);
});

it('rejects a second Desktop journal and identical bytes on a replacement inode', async () => {
  const f = await templatedStartFixture();
  const prepared = await prepareTemplatedLocalTask(f.workspace, f.input, f.config);
  const preview = await previewPreparedLocalTask(f.workspace, prepared, f.config);
  f.show(preview.publicationText!);
  const source = f.agree(preview.approvalText!);
  const bytes = readFileSync(f.transcript);
  const alternate = f.transcript + '.copy';
  writeFileSync(alternate, bytes, { mode: 0o600 });
  await expect(
    f.serveApproval(() =>
      approveTemplatedLocalTask(f.workspace, prepared, f.config, {
        ...source,
        transcript: alternate,
      }),
    ),
  ).rejects.toThrow('task-template-approval-transport');
  await expect(
    f.serveApproval(
      () => approveTemplatedLocalTask(f.workspace, prepared, f.config, source),
      undefined,
      () => {
        renameSync(f.transcript, f.transcript + '.original');
        renameSync(alternate, f.transcript);
      },
    ),
  ).rejects.toThrow('task-template-approval-transport');
  expect(f.rejections).toEqual([
    'task-template-approval-journal',
    'task-template-approval-journal',
  ]);
  expect(transport.start).not.toHaveBeenCalled();
});

it('parses catalog pins for read-only use without an approval endpoint', () => {
  const pin = { path: 'catalog', commit: 'd'.repeat(40) };
  expect(parseTaskTemplateCatalog(pin)).toEqual(pin);
});

it('drops an oversized, failed or idle approval connection before consulting the observer', () => {
  const request = vi.fn(async () => {});
  const server = createTemplateApprovalServer(request);
  const socket = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn() });
  server.emit('connection', socket);
  const timeout = socket.setTimeout.mock.calls[0]?.[1] as () => void;
  timeout();
  socket.emit('error', new Error('test disconnect'));
  socket.emit('data', Buffer.alloc(1024 * 1024 + 1));
  expect(socket.destroy).toHaveBeenCalledTimes(3);
  expect(request).not.toHaveBeenCalled();
});

it('re-publishes a catalog without writing over existing version receipts', async () => {
  const f = await templatedStartFixture();
  const ledger = join(f.home, 'template-versions/neutral');
  const template = join(ledger, 'template/api/1.json');
  const route = join(ledger, 'route/standard/1.json');
  const previous = [lstatSync(template), lstatSync(route)].map(({ ino, mtimeMs }) => ({
    ino,
    mtimeMs,
  }));
  publishTaskTemplateCatalog(f.config.registration, f.config.registration.taskTemplates);
  expect(
    [lstatSync(template), lstatSync(route)].map(({ ino, mtimeMs }) => ({ ino, mtimeMs })),
  ).toEqual(previous);
});

it('rejects authentic consent without a prior publication and a correctly hashed modified result', async () => {
  const f = await templatedStartFixture();
  const prepared = await prepareTemplatedLocalTask(f.workspace, f.input, f.config);
  const preview = await previewPreparedLocalTask(f.workspace, prepared, f.config);
  const source = f.agree(preview.approvalText!);
  await expect(
    f.serveApproval(() => approveTemplatedLocalTask(f.workspace, prepared, f.config, source)),
  ).rejects.toThrow('task-template-approval-transport');
  expect(f.rejections).toEqual(['task-template-preview-publication']);
  const result = JSON.parse(f.store.read(prepared.result).toString()) as Record<string, unknown>;
  const forged = {
    ...prepared,
    result: f.store.publish(Buffer.from(JSON.stringify({ ...result, checks: [] }))),
  };
  const files = readdirSync(f.config.registration.artifactRoot);
  await expect(previewPreparedLocalTask(f.workspace, forged, f.config)).rejects.toThrow(
    'task-template-result-mismatch',
  );
  await expect(
    startPreparedLocalTask(f.workspace, forged, f.config, {
      templateApproval: f.proof,
      previewDigest: preview.previewDigest,
    }),
  ).rejects.toThrow('task-template-result-mismatch');
  expect(readdirSync(f.config.registration.artifactRoot)).toEqual(files);
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  expect(transport.lazy).not.toHaveBeenCalled();
});

it('requires the pinned registration and route for ordinary v3 assignments', async () => {
  const f = await templatedStartFixture(false);
  await expect(prepareTemplatedLocalTask(f.workspace, f.input, f.config)).rejects.toThrow(
    'task-template-selection-required',
  );
  const preparation = f.input.admission.preparation;
  const route = {
    address: f.config.address,
    namespace: f.config.namespace,
    taskQueue: f.config.taskQueue,
  };
  const context = {
    registration: f.config.registration,
    authority: { verify: f.verify },
    preparation,
  };
  const assignment = {
    schemaVersion: 2 as const,
    projectId: preparation.project.projectId,
    taskId: preparation.taskId,
    backend: 'temporal' as const,
    cardName: 'one.md',
    origin: digest(card),
    startAdmission: f.input.startAdmission,
    route,
  };
  await expect(
    reserveTaskBackendOnHost(
      f.workspace,
      { ...assignment, route: { ...route, taskQueue: 'other' } },
      context,
    ),
  ).rejects.toThrow('task-start-route-conflict');
  const alternateArtifacts = join(f.root, 'different-artifacts');
  await expect(
    reserveTaskBackendOnHost(f.workspace, assignment, {
      ...context,
      registration: { ...context.registration, artifactRoot: alternateArtifacts },
    }),
  ).rejects.toThrow();
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  transport.start.mockResolvedValueOnce({
    workflowId: 'aw/task/neutral/one',
    query: async () => f.input,
  });
  await expect(startPreparedLocalTask(f.workspace, f.input, f.config)).resolves.toMatchObject({
    status: 'accepted',
  });
  expect(existsSync(join(f.home, 'backend-bindings/neutral/one.json'))).toBe(true);
});

it('rejects a non-commit Git pin before preparing a template', async () => {
  const f = await templatedStartFixture();
  const value = f.config.registration.taskTemplates;
  value.commit = '0'.repeat(40);
  const bytes = Buffer.from(JSON.stringify(f.config));
  writeFileSync(f.registrationPath, bytes);
  const policyPath = join(f.home, 'backend-policy.json');
  const policy = JSON.parse(readFileSync(policyPath, 'utf8')) as {
    bindings: { registration: Record<string, unknown> }[];
  };
  Object.assign(policy.bindings[0]!.registration, { sha256: digest(bytes), bytes: bytes.length });
  writeFileSync(policyPath, JSON.stringify(policy));
  await expect(prepareTemplatedLocalTask(f.workspace, f.input, f.config)).rejects.toThrow(
    'task-template-git-commit',
  );
  expect(transport.start).not.toHaveBeenCalled();
});

it('refuses to reuse a published version with different Git bytes after a registration update', async () => {
  const f = await templatedStartFixture();
  const prepared = await prepareTemplatedLocalTask(f.workspace, f.input, f.config);
  expect(await prepareTemplatedLocalTask(f.workspace, f.input, f.config)).toEqual(prepared);
  writeFileSync(join(f.workspace, f.templatePath), JSON.stringify({ ...f.definition, checks: [] }));
  f.git(['add', '--', f.templatePath]);
  f.git([
    '-c',
    'user.name=Template Test',
    '-c',
    'user.email=template@example.test',
    'commit',
    '-qm',
    'Change an existing version',
  ]);
  f.config.registration.taskTemplates.commit = f.git(['rev-parse', 'HEAD']);
  const contents = Buffer.from(JSON.stringify(f.config));
  writeFileSync(f.registrationPath, contents);
  const path = join(f.home, 'backend-policy.json');
  const policy = JSON.parse(readFileSync(path, 'utf8')) as {
    bindings: { registration: Record<string, unknown> }[];
  };
  Object.assign(policy.bindings[0]!.registration, {
    sha256: digest(contents),
    bytes: contents.length,
  });
  writeFileSync(path, JSON.stringify(policy));
  await expect(prepareTemplatedLocalTask(f.workspace, f.input, f.config)).rejects.toThrow(
    'task-template-version-redefined',
  );
  expect(transport.start).not.toHaveBeenCalled();
});

it('requires a published version receipt and preserves the primary submission failure on close', async () => {
  const f = await templatedStartFixture();
  const prepared = await prepareTemplatedLocalTask(f.workspace, f.input, f.config);
  const version = join(f.home, 'template-versions/neutral/route/standard/1.json');
  unlinkSync(version);
  await expect(previewPreparedLocalTask(f.workspace, prepared, f.config)).rejects.toThrow(
    'task-template-version-not-published',
  );

  const ordinary = await preparedStartFixture();
  transport.start.mockRejectedValueOnce(new Error('primary-submission-failure'));
  transport.close.mockRejectedValueOnce(new Error('close-failure'));
  await expect(
    startPreparedLocalTask(ordinary.workspace, ordinary.input, ordinary.config),
  ).rejects.toThrow('primary-submission-failure');
  expect(transport.close).toHaveBeenCalledOnce();
});

it('leaves no result when the version ledger cannot publish and rereads the registration after native verification', async () => {
  const f = await templatedStartFixture(true, false);
  const files = readdirSync(f.config.registration.artifactRoot);
  const publish = artifactFiles.publishFile;
  const mock = vi.spyOn(artifactFiles, 'publishFile').mockImplementation((path, bytes) => {
    if (path.includes('/template-versions/')) throw new Error('catalog-ledger-unavailable');
    return publish(path, bytes);
  });
  expect(() =>
    publishTaskTemplateCatalog(f.config.registration, f.config.registration.taskTemplates),
  ).toThrow('catalog-ledger-unavailable');
  await expect(prepareTemplatedLocalTask(f.workspace, f.input, f.config)).rejects.toThrow(
    'task-template-version-not-published',
  );
  expect(readdirSync(f.config.registration.artifactRoot)).toEqual(files);
  mock.mockRestore();
  publishTaskTemplateCatalog(f.config.registration, f.config.registration.taskTemplates);

  const read = onJournalRead(f.transcript, () => writeFileSync(f.registrationPath, '{}'));
  await expect(
    prepareTemplatedLocalTask(f.workspace, f.input, f.config, {
      registrationPath: f.registrationPath,
    }),
  ).rejects.toThrow('backend-registration-changed');
  expect(readdirSync(f.config.registration.artifactRoot)).toEqual(files);
  read.mockRestore();
});

describe('task template resolution', () => {
  const project = {
    schemaVersion: 1 as const,
    projectId: 'service',
    workspaceId: 'main',
    cardRoot: 'tasks',
    rules: ['AGENTS.md'],
    roles: ['analyst', 'tester', 'architect', 'reviewer'].map((id) => ({
      id,
      profile: 'roles/' + id + '.md',
    })),
    checks: ['validate', 'compat'],
  };
  const reference = (name: string, version = 1) => ({ name, version });
  const output = { name: 'report', kind: 'review', version: 1 };
  const consumes = (step: string) => ({ step, ...output });
  const step = (id: string, role: string) => ({
    id,
    role,
    phase: 'planning',
    task: 'Выполнить ' + id,
    optional: false,
    outputs: [output],
    inputs: [] as ReturnType<typeof consumes>[],
  });
  const fixture = () => ({
    project,
    availableChecks: ['validate', 'compat'],
    selection: {
      template: reference('api'),
      route: reference('mobile'),
      assignments: [{ role: 'analyst', task: 'Только мобильный клиент' }],
      checks: ['compat'],
      criteria: [{ id: 'legacy', text: 'Поддержать старую версию' }],
      steps: [{ id: 'extra', enabled: false, reason: 'Карточка меняет только API' }],
    },
    template: {
      schemaVersion: 1,
      projectId: 'service',
      ...reference('api'),
      routes: { default: reference('default'), alternatives: [reference('mobile')] },
      assignments: [
        {
          role: 'analyst',
          task: 'Все клиенты',
          allowedTasks: ['Только мобильный клиент'],
        },
      ],
      checks: ['validate'],
      criteria: [{ id: 'api', text: 'Сохранить совместимость API' }],
    },
    route: {
      schemaVersion: 1,
      projectId: 'service',
      ...reference('mobile'),
      steps: [
        step('inspect', 'analyst'),
        step('test', 'tester'),
        { ...step('review', 'architect'), inputs: [consumes('inspect'), consumes('test')] },
        { ...step('accept', 'reviewer'), phase: 'acceptance', inputs: [consumes('review')] },
        { ...step('extra', 'reviewer'), optional: true },
      ],
    },
  });

  it('shows the selected versions, initial and effective values, reasons, and parallel inputs', () => {
    const mobile = fixture();
    const resolved = resolveTaskTemplate(mobile);
    expect(resolved.route).toEqual(reference('mobile'));
    expect(resolved.assignments).toEqual([
      {
        source: 'card',
        initial: { role: 'analyst', task: 'Все клиенты' },
        effective: { role: 'analyst', task: 'Только мобильный клиент' },
      },
    ]);
    expect(resolved.checks.map((row) => [row.source, row.initial, row.effective])).toEqual([
      ['template', 'validate', 'validate'],
      ['card', null, 'compat'],
    ]);
    expect(resolved.criteria.at(-1)).toEqual({
      source: 'card',
      initial: null,
      effective: { id: 'legacy', text: 'Поддержать старую версию' },
    });
    expect(resolved.steps.map(({ id, profile }) => [id, profile])).toEqual([
      ['inspect', 'roles/analyst.md'],
      ['test', 'roles/tester.md'],
      ['review', 'roles/architect.md'],
      ['accept', 'roles/reviewer.md'],
    ]);
    expect(resolved.steps[2]?.inputs).toEqual([consumes('inspect'), consumes('test')]);
    expect(resolved.choices).toEqual([
      {
        source: 'card',
        initial: true,
        id: 'extra',
        enabled: false,
        reason: 'Карточка меняет только API',
        affectedSteps: [],
      },
    ]);
    const desktop = fixture();
    const ordinary = resolveTaskTemplate({
      ...desktop,
      selection: { ...desktop.selection, route: reference('default'), assignments: [], steps: [] },
      route: { ...desktop.route, name: 'default' },
    });
    expect(ordinary.template).toEqual(resolved.template);
    expect(ordinary.route).toEqual(reference('default'));
    expect(ordinary.assignments[0]?.effective.task).toBe('Все клиенты');
    expect(ordinary.steps.map(({ id }) => id)).toContain('extra');
  });

  it('shows which other steps are affected by excluding optional work', () => {
    const value = fixture();
    value.route.steps.push({
      ...step('extra-consumer', 'reviewer'),
      optional: true,
      inputs: [consumes('extra')],
    });
    value.selection.steps.push({
      id: 'extra-consumer',
      enabled: false,
      reason: 'Дополнительный отчёт не нужен',
    });
    expect(resolveTaskTemplate(value).choices[0]?.affectedSteps).toEqual(['extra-consumer']);
  });

  it.each([
    [
      'version',
      (f: ReturnType<typeof fixture>) => {
        f.selection.template.version = 2;
      },
    ],
    [
      'route-not-allowed',
      (f: ReturnType<typeof fixture>) => {
        f.selection.route.name = 'unknown';
      },
    ],
    [
      'assignment-not-allowed',
      (f: ReturnType<typeof fixture>) => {
        f.selection.assignments[0]!.task = 'Удалить проверку';
      },
    ],
    [
      'check-not-allowed',
      (f: ReturnType<typeof fixture>) => {
        f.availableChecks.pop();
      },
    ],
    [
      'criterion-conflict',
      (f: ReturnType<typeof fixture>) => {
        f.selection.criteria[0]!.id = 'api';
      },
    ],
    [
      'unknown-role',
      (f: ReturnType<typeof fixture>) => {
        f.route.steps[0]!.role = 'foreign';
      },
    ],
    [
      'task-required',
      (f: ReturnType<typeof fixture>) => {
        f.route.steps[0]!.task = '  ';
      },
    ],
    [
      'task-required',
      (f: ReturnType<typeof fixture>) => {
        f.template.assignments[0]!.allowedTasks.push('  ');
      },
    ],
    [
      'required-step',
      (f: ReturnType<typeof fixture>) => {
        f.selection.steps[0]!.id = 'inspect';
      },
    ],
    [
      'phase-order',
      (f: ReturnType<typeof fixture>) => {
        f.route.steps[3]!.inputs = [];
        f.route.steps[0]!.inputs = [consumes('accept')];
      },
    ],
    [
      'cycle',
      (f: ReturnType<typeof fixture>) => {
        f.route.steps[0]!.inputs = [consumes('review')];
      },
    ],
    [
      'input-output',
      (f: ReturnType<typeof fixture>) => {
        f.route.steps[2]!.inputs[0]!.version = 2;
      },
    ],
    [
      'input-producer',
      (f: ReturnType<typeof fixture>) => {
        f.route.steps[2]!.inputs[0]!.step = 'missing';
      },
    ],
    [
      'input-producer',
      (f: ReturnType<typeof fixture>) => {
        f.route.steps[2]!.inputs.push(consumes('extra'));
      },
    ],
  ] as const)('rejects %s', (error, corrupt) => {
    const value = fixture();
    corrupt(value);
    expect(() => resolveTaskTemplate(value)).toThrow('task-template-' + error);
  });
});

const ref = (hex: string) => ({ sha256: hex.repeat(64), bytes: 42 });
const run: TaskRouteRun = {
  workflowId: 'aw/task/project/task',
  runId: 'original-run',
  projectId: 'project',
  workspaceId: 'workspace',
  taskId: 'task',
  generation: 1,
  revision: 3,
  attempt: 2,
  prepared: ref('a'),
};
const analyst = {
  id: 'analyst',
  role: 'analyst',
  phase: 'planning',
  task: 'Consumers',
  optional: false,
  inputs: [],
  outputs: [{ name: 'consumers', kind: 'api-clients', version: 1 }],
} satisfies RouteStep;
const tester = {
  id: 'tester',
  role: 'tester',
  phase: 'planning',
  task: 'Coverage',
  optional: false,
  inputs: [],
  outputs: [{ name: 'coverage', kind: 'api-checks', version: 1 }],
} satisfies RouteStep;
const architect = {
  id: 'architect',
  role: 'architect',
  phase: 'planning',
  task: 'Check both',
  optional: false,
  inputs: [
    { step: analyst.id, ...analyst.outputs[0]! },
    { step: tester.id, ...tester.outputs[0]! },
  ],
  outputs: [],
} satisfies RouteStep;
function published(step: RouteStep): TaskRouteStoredOutput[] {
  return step.outputs.map((output) => ({
    schemaVersion: 1,
    kind: 'task-route-output',
    run,
    step: step.id,
    output,
    manifest: ref('b'),
    content: ref('c'),
  }));
}
function deferred() {
  let resolve!: (value: TaskRouteStoredOutput[]) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<TaskRouteStoredOutput[]>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const verifyOutput = async () => {};

describe('task template route execution', () => {
  it.each([
    [analyst, tester],
    [tester, analyst],
  ])('waits for both inputs when $id finishes first', async (first, second) => {
    const byStep = new Map([
      [first.id, deferred()],
      [second.id, deferred()],
    ]);
    const execute = vi.fn(
      async (step: RouteStep, _inputs: readonly TaskRouteStoredOutput[]) =>
        byStep.get(step.id)?.promise ?? [],
    );
    const result = runTaskTemplatePhase(run, [architect, analyst, tester], 'planning', [], {
      execute,
      verifyOutput,
    });
    await vi.waitFor(() =>
      expect(execute.mock.calls.map(([step]) => step.id).sort()).toEqual(['analyst', 'tester']),
    );
    byStep.get(first.id)!.resolve(published(first));
    await Promise.resolve();
    expect(execute).toHaveBeenCalledTimes(2);
    byStep.get(second.id)!.resolve(published(second));
    await expect(result).resolves.toEqual([...published(analyst), ...published(tester)]);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenLastCalledWith(architect, [
      ...published(analyst),
      ...published(tester),
    ]);
  });

  it('drains independent steps and blocks a consumer after a producer fails', async () => {
    const coverage = deferred();
    const execute = vi.fn(async (step: RouteStep) => {
      if (step === analyst) throw new Error('producer failed');
      return coverage.promise;
    });
    const result = runTaskTemplatePhase(run, [analyst, tester, architect], 'planning', [], {
      execute,
      verifyOutput,
    });
    const asserted = expect(result).rejects.toThrow('producer failed');
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    coverage.resolve(published(tester));
    await asserted;
    expect(execute.mock.calls.map(([step]) => step.id)).toEqual(['analyst', 'tester']);
  });

  it.each(['missing', 'wrong attempt', 'wrong kind', 'wrong run', 'unexpected'] as const)(
    'blocks consumers on a %s output',
    async (defect) => {
      const [output] = published(analyst);
      const bad: TaskRouteStoredOutput[] = {
        missing: [],
        'wrong attempt': [{ ...output!, run: { ...run, attempt: 1 } }],
        'wrong kind': [{ ...output!, output: { ...output!.output, kind: 'other' } }],
        'wrong run': [{ ...output!, run: { ...run, runId: 'another-run' } }],
        unexpected: [output!, { ...output!, output: { ...output!.output, name: 'extra' } }],
      }[defect];
      const execute = vi.fn(async (step: RouteStep) => (step === analyst ? bad : published(step)));
      await expect(
        runTaskTemplatePhase(run, [analyst, tester, architect], 'planning', [], {
          execute,
          verifyOutput,
        }),
      ).rejects.toThrow('task-template-route-output');
      expect(execute.mock.calls.some(([step]) => step === architect)).toBe(false);
    },
  );

  it('loads prior-phase outputs without rerunning the producers', async () => {
    const accepting = { ...architect, phase: 'acceptance' as const };
    const execute = vi.fn(async () => []);
    await expect(
      runTaskTemplatePhase(
        run,
        [analyst, tester, accepting],
        'acceptance',
        [...published(analyst), ...published(tester)],
        { execute, verifyOutput },
      ),
    ).resolves.toEqual([]);
    expect(execute).toHaveBeenCalledExactlyOnceWith(accepting, [
      ...published(analyst),
      ...published(tester),
    ]);
  });

  it('requires a content check before handing retained outputs to the recipient', async () => {
    const accepting = { ...architect, phase: 'acceptance' as const };
    const execute = vi.fn(async () => []);
    const verifyOutput = vi.fn(async (_producer: RouteStep, output: TaskRouteStoredOutput) => {
      if (output.step === 'tester') throw new Error('artifact-corrupted');
    });
    await expect(
      runTaskTemplatePhase(
        run,
        [analyst, tester, accepting],
        'acceptance',
        [...published(analyst), ...published(tester)],
        { execute, verifyOutput },
      ),
    ).rejects.toThrow('artifact-corrupted');
    expect(verifyOutput).toHaveBeenNthCalledWith(1, analyst, published(analyst)[0]);
    expect(verifyOutput).toHaveBeenNthCalledWith(2, tester, published(tester)[0]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects a cycle or a missing phase input before starting any roles', async () => {
    const execute = vi.fn(async () => []);
    const cycle = { ...analyst, inputs: [{ step: analyst.id, ...analyst.outputs[0]! }] };
    await expect(
      runTaskTemplatePhase(run, [cycle], 'planning', [], { execute, verifyOutput }),
    ).rejects.toThrow('task-template-cycle');
    await expect(
      runTaskTemplatePhase(
        run,
        [analyst, tester, { ...architect, phase: 'acceptance' }],
        'acceptance',
        published(analyst),
        { execute, verifyOutput },
      ),
    ).rejects.toThrow('task-template-route-output');
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('stored task template route outputs', () => {
  it('reuses an immutable step receipt and refuses replublishing different output', () => {
    const root = realpathSync(mkdtempSync(join(os.tmpdir(), 'task-template-route-')));
    try {
      const storage = artifactStore(root, { existingOnly: true });
      const opened = taskTemplateRouteOutputs(root);
      const content = storage.publish(Buffer.from('["client-a"]'));
      const other = storage.publish(Buffer.from('["client-b"]'));
      const values = [{ output: analyst.outputs[0]!, content }];
      const original = opened.publish(run, analyst, values);
      const sync = vi.spyOn(fs, 'fsyncSync');
      sync.mockClear();
      try {
        expect(taskTemplateRouteOutputs(root).read(run, analyst)).toEqual(original);
        expect(sync).toHaveBeenCalledTimes(1);
      } finally {
        sync.mockRestore();
      }
      expect(opened.publish(run, analyst, values)).toEqual(original);
      expect(() => opened.publish(run, analyst, [{ ...values[0]!, content: other }])).toThrow(
        'task-template-route-output-conflict',
      );
      expect(opened.read(run, analyst)).toEqual(original);
      expect(opened.read({ ...run, attempt: run.attempt + 1 }, analyst)).toBeNull();
      expect(() => opened.verify(run, analyst, { ...original[0]!, content: other })).toThrow(
        'task-template-route-output-receipt',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['same receipt committed first', 'filesystem I/O error'])(
    'settles a publication when there is a %s',
    (scenario) => {
      const root = realpathSync(mkdtempSync(join(os.tmpdir(), 'task-template-route-')));
      const ledger = join(root, 'template-route-outputs');
      const linkSync = realFs.linkSync;
      const link = vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
        if (dirname(String(destination)) === ledger) {
          if (scenario === 'filesystem I/O error')
            throw Object.assign(new Error('unavailable'), { code: 'EIO' });
          // A competing Worker won the same atomic publication.
          linkSync(source, destination);
        }
        linkSync(source, destination);
      });
      try {
        const opened = taskTemplateRouteOutputs(root);
        const content = artifactStore(root).publish(Buffer.from('payload'));
        const publish = () =>
          opened.publish(run, analyst, [{ output: analyst.outputs[0]!, content }]);
        if (scenario === 'filesystem I/O error') {
          expect(publish).toThrow('unavailable');
          expect(opened.read(run, analyst)).toBeNull();
        } else {
          const values = publish();
          expect(opened.read(run, analyst)).toEqual(values);
          opened.verify(run, analyst, values[0]!);
        }
      } finally {
        link.mockRestore();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('does not interpret a broken receipt link as an unpublished step', () => {
    const root = realpathSync(mkdtempSync(join(os.tmpdir(), 'task-template-route-')));
    try {
      const ledger = join(root, 'template-route-outputs');
      mkdirSync(ledger, { mode: 0o700 });
      const receipt = join(ledger, digest(Buffer.from(taskHumanCanonical([run, analyst.id]))));
      symlinkSync(join(root, 'missing-receipt'), receipt);
      expect(() => taskTemplateRouteOutputs(root).read(run, analyst)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses missing, changed and incorrectly typed stored content', () => {
    const root = realpathSync(mkdtempSync(join(os.tmpdir(), 'task-template-route-')));
    try {
      const storage = artifactStore(root, { existingOnly: true });
      const opened = taskTemplateRouteOutputs(root);
      const content = storage.publish(Buffer.from('[1]'));
      expect(() =>
        opened.publish(run, analyst, [{ output: { ...analyst.outputs[0]!, version: 2 }, content }]),
      ).toThrow('task-template-route-output-binding');
      expect(() =>
        opened.publish(run, analyst, [{ output: analyst.outputs[0]!, content: ref('0') }]),
      ).toThrow('ENOENT');
      const original = opened.publish(run, analyst, [{ output: analyst.outputs[0]!, content }]);
      writeFileSync(storage.path(content), '[2]');
      expect(() => opened.verify(run, analyst, original[0]!)).toThrow('artifact-corrupted');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it('preserves registered definition files and rejects untrusted derived command fields', async () => {
  const { parsePreparedTaskRegistration } = await import('../../src/client/localTask.js');
  const f = await preparedStartFixture();
  const parse = (extra: object) =>
    parsePreparedTaskRegistration(
      {
        ...f.config,
        registration: {
          ...f.config.registration,
          commands: { validate: { executable: 'yarn', args: ['validate'], ...extra } },
        },
      },
      f.workspace,
    ).registration.commands.validate;
  expect(parse({ definitionFiles: ['scripts/check.mjs'] })).toMatchObject({
    definitionFiles: ['scripts/check.mjs'],
  });
  expect(() => parse({ definitionFiles: ['../outside'] })).toThrow('invalid-relative-path');
  expect(() => parse({ packageScript: 'other' })).toThrow('unexpected-fields');
});

describe('host revocation', () => {
  async function setup(template = false) {
    const f = await preparedStartFixture(
      template ? card + '\n```task-template\n{"template":{"name":"api","version":1}}\n```\n' : card,
    );
    const directory = join(f.root, 'dispatch');
    const source = nativeTaskSource(f.store, {
      sessionsRoot: dirname(f.transcript),
      chatWorkspace: f.workspace,
      threadId: f.threadId,
      owner: f.config.registration.owner,
    });
    const scope = {
      target: f.admitted.admission.target,
      preparationId: 'prep-A',
      consentId: 'consent-A',
      summaryRevision: 2,
      summary: f.store.publish(Buffer.from(template ? 'template' : 'ordinary')),
    };
    const authorize = vi.fn(() => f.input.startAdmission);
    const settings = {
      directory,
      source,
      transcript: f.transcript,
      scope,
      authorize,
    };
    const open = (options: Partial<typeof settings> = {}) =>
      hostStartAdmission({ ...settings, ...options });
    function message(body: string, provenance = 'user') {
      const lines = readFileSync(f.transcript, 'utf8').trimEnd().split('\n').length;
      const turnId = 'turn-' + lines;
      const row = (type: string, payload: unknown) => JSON.stringify({ type, payload }) + '\n';
      const user = row('response_item', {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: body }],
        internal_chat_message_metadata_passthrough: {
          turn_id: turnId,
          create_time: 1,
          content_item_kinds: ['user.text'],
          content_item_metadata: [{ provenance: { type: provenance } }],
        },
      });
      appendFileSync(
        f.transcript,
        [
          row('event_msg', { type: 'task_started', turn_id: turnId }),
          row('turn_context', { turn_id: turnId, cwd: f.workspace }),
          user,
          row('event_msg', {
            type: 'item_completed',
            thread_id: f.threadId,
            turn_id: turnId,
            item: {
              type: 'UserMessage',
              content: [{ type: 'text', text: body, text_elements: [] }],
            },
          }),
        ].join(''),
      );
      return { transcript: f.transcript, turnId, user: { line: lines + 3, sha256: digest(user) } };
    }
    return { f, settings, open, message };
  }

  it.each([false, true])(
    'blocks before and after reservation, including interrupted consent (template %s)',
    async (template) => {
      const { open, settings, message } = await setup(template);
      const a = open(),
        preview = a.registerPreparation();
      expect(preview.warning).toMatch(/до.*приёма.*запуск.*возможен/i);
      expect(preview.warning).toContain('prep-A');
      expect(preview.revoke).toMatch(/^Отзываю запуск [a-f0-9]{32}$/u);
      expect(preview.revoke).not.toContain(settings.transcript);
      expect(preview.warning).toContain('2');
      expect(a.status(75).message).toContain('75 мс');
      expect(a.status(null).message).toMatch(/неизвестна.*нет.*замера ожидания/i);
      const revoke = message(preview.revoke);
      const receipt = a.accept(revoke);
      expect(receipt).toMatchObject({
        startNonce: null,
        mayHaveSent: false,
        delayMs: null,
        source: revoke,
      });
      expect(receipt.prefix).toEqual({
        bytes: readFileSync(settings.transcript).length,
        sha256: digest(readFileSync(settings.transcript)),
      });
      expect(open().accept(revoke)).toEqual(receipt);
      expect(open().status(null)).toMatchObject({ receipt, hold: true });
      expect(open().status(null).message).toMatch(/запуск запрещён/i);
      const send = vi.fn(() => undefined);
      expect(() => open().reserve()).toThrow(/revoked/);
      expect(() => open().send('other', send)).toThrow(/revoked/);
      expect(() =>
        open({
          scope: { ...settings.scope, consentId: 'other', preparationId: 'other' },
        }).registerPreparation(),
      ).toThrow(/conflict/);
      const target = { ...settings.scope.target, taskId: 'two', workflowId: 'aw/task/neutral/two' };
      const b = open({
        scope: { ...settings.scope, target, preparationId: 'prep-B', consentId: 'consent-B' },
      });
      const second = b.registerPreparation();
      const nonce = b.reserve();
      expect(b.reserve()).toEqual(nonce);
      expect(() => b.accept(revoke)).toThrow(/binding/);
      expect(b.accept(message(second.revoke))).toMatchObject({
        startNonce: nonce,
        mayHaveSent: false,
      });
      expect(() => b.send(nonce, send)).toThrow(/revoked/);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'holds effects after possible send and lost response (template %s)',
    async (template) => {
      const { open, settings, message } = await setup(template);
      const a = hostStartAdmission({ ...settings, sourceTimeMs: () => 1000 });
      const preview = a.registerPreparation(),
        nonce = a.reserve();
      const effect = vi.fn(() => undefined);
      expect(() => a.beginEffect(nonce, effect)).toThrow();
      expect(() => a.send('wrong', effect)).toThrow();
      const send = vi.fn(async () => {
        open().beginEffect(nonce, effect);
        const revoke = message(preview.revoke);
        vi.spyOn(Date, 'now').mockReturnValue(1250);
        a.accept(revoke);
        throw new Error('lost response');
      });
      await expect(a.send(nonce, send)).rejects.toThrow('lost response');
      const status = open().status(null);
      expect(status).toMatchObject({
        hold: true,
        receipt: { startNonce: nonce, mayHaveSent: true, delayMs: 250 },
      });
      expect(status.message).toContain('250 мс');
      expect(status.message).toContain(nonce);
      expect(status.message).toMatch(/хост запретил/i);
      expect(status.message).toMatch(/остановка не подтверждена/i);
      expect(() => open().beginEffect(nonce, effect)).toThrow();
      expect(() => open().send(nonce, send)).toThrow();
      expect(effect).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects delegated, foreign, conflicting and changed evidence under the shared lock', async () => {
    const { open, settings, message, f } = await setup();
    const a = open(),
      preview = a.registerPreparation();
    expect(a.registerPreparation()).toEqual(preview);
    expect(() => a.accept(message(preview.revoke, 'agent'))).toThrow(/primary-user/);
    expect(() => a.accept(message('different'))).toThrow(/binding/);
    const valid = message(preview.revoke);
    mkdirSync(join(settings.directory, 'admission-lock'));
    expect(() => a.accept(valid)).toThrow();
    expect(() => a.reserve()).toThrow();
    rmSync(join(settings.directory, 'admission-lock'), { recursive: true });
    const receipt = a.accept(valid);
    expect(() => a.accept(message(preview.revoke))).toThrow(/conflict/);
    unlinkSync(f.transcript);
    expect(open().accept(valid)).toEqual(receipt);
    expect(open().status(null).receipt).toEqual(receipt);
  });

  it('never reissues a possible send, even on synchronous loss or changed admission', async () => {
    const { open, settings, f } = await setup();
    const a = open(),
      send = vi.fn(() => {
        throw new Error('lost');
      });
    expect(() => a.reserve()).toThrow();
    a.registerPreparation();
    expect(() => a.send('other', send)).toThrow();
    const nonce = a.reserve();
    settings.authorize.mockReturnValueOnce(f.store.publish(Buffer.from('different')));
    expect(() => a.send(nonce, send)).toThrow(/conflict/);
    writeFileSync(join(settings.directory, 'quiesced'), '');
    expect(() => a.send(nonce, send)).toThrow(/quiesced/);
    unlinkSync(join(settings.directory, 'quiesced'));
    expect(() => a.send(nonce, send)).toThrow('lost');
    expect(() => open().send(nonce, send)).toThrow(/unknown/);
    expect(() => open().reserve()).toThrow(/unknown/);
    expect(open().status(null)).toMatchObject({ mayHaveSent: true, startNonce: nonce });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps a durable prohibition when timing fails, including receipt recovery after a lost reply', async () => {
    const { settings, open, message } = await setup();
    const a = hostStartAdmission({
      ...settings,
      sourceTimeMs: () => {
        throw new Error('clock unavailable');
      },
    });
    const request = message(a.registerPreparation().revoke);
    expect(a.accept(request)).toMatchObject({ delayMs: null });
    expect(open().status(500).message).toMatch(/неизвестна.*нет подтверждённого замера/i);
    expect(() => open().reserve()).toThrow(/revoked/);
  });
  it('does not reopen a task on loss of mandatory history, a stale head or an incomplete advance', async () => {
    const { settings, open, message } = await setup();
    const a = open(),
      preview = a.registerPreparation(),
      nonce = a.reserve();
    const root = settings.directory;
    const head = join(
      root,
      readdirSync(root).find((x) => x.endsWith('.head'))!,
    );
    const directory = head.slice(0, -5);
    const old = readFileSync(head);
    a.accept(message(preview.revoke));
    const latest = readFileSync(head);
    const send = vi.fn(() => undefined);
    writeFileSync(head, old);
    expect(open().status(30)).toMatchObject({ hold: true, unknown: true });
    expect(() => open().send(nonce, send)).toThrow(/unknown/);
    writeFileSync(head, latest);
    const record = join(directory, readdirSync(directory)[0]!);
    const bytes = readFileSync(record);
    writeFileSync(record, 'damaged');
    expect(() => open().send(nonce, send)).toThrow(/unknown/);
    writeFileSync(record, bytes);
    expect(open().status(null).receipt).not.toBeNull();
    renameSync(directory, directory + '.lost');
    expect(() => open().registerPreparation()).toThrow(/unknown/);
    renameSync(directory + '.lost', directory);
    unlinkSync(head);
    expect(() => open().registerPreparation()).toThrow(/unknown/);
    expect(send).not.toHaveBeenCalled();
  });
  it.each(['.time', '.head.next'])(
    'refuses a partial rollback with surviving %s evidence',
    async (suffix) => {
      const { settings, open, message } = await setup();
      const a = open(),
        preview = a.registerPreparation(),
        nonce = a.reserve();
      a.send(nonce, () => undefined);
      const root = settings.directory;
      const head = join(
        root,
        readdirSync(root).find((x) => x.endsWith('.head'))!,
      );
      const directory = head.slice(0, -5);
      const before = readFileSync(head);
      const request = message(preview.revoke);
      a.accept(request);
      const latest = readFileSync(head, 'utf8');
      const timing = directory + '.time';
      if (suffix === '.head.next') {
        unlinkSync(timing);
        expect(open().status(5)).toMatchObject({
          hold: true,
          unknown: false,
          receipt: { source: request, delayMs: null },
        });
        expect(() => open().send(nonce, () => undefined)).toThrow(/revoked/);
        writeFileSync(head + '.next', latest);
      }
      const surviving = directory + suffix;
      const evidence = readFileSync(surviving);
      unlinkSync(join(directory, latest));
      writeFileSync(head, before);
      const effect = vi.fn(() => undefined);
      expect.soft(open().status(null)).toMatchObject({ hold: true, unknown: true });
      expect.soft(() => open().beginEffect(nonce, effect)).toThrow(/unknown/);
      expect.soft(effect).not.toHaveBeenCalled();
      expect.soft(() => open().preview()).toThrow(/unknown/);
      expect.soft(() => open().registerPreparation()).toThrow(/unknown/);
      expect.soft(() => open().reserve()).toThrow(/unknown/);
      expect.soft(() => open().send(nonce, effect)).toThrow(/unknown/);
      expect.soft(() => open().accept(request)).toThrow(/unknown/);
      rmSync(directory, { recursive: true });
      unlinkSync(head);
      expect(() => open().registerPreparation()).toThrow(/unknown/);
      expect(readFileSync(surviving)).toEqual(evidence);
      expect(existsSync(directory)).toBe(false);
    },
  );

  it('blocks a mixed restore with a genuine preparation snapshot from another task', async () => {
    const { settings, open } = await setup();
    const a = open();
    a.registerPreparation();
    const nonce = a.reserve();
    const root = settings.directory;
    const dirA = join(
      root,
      readdirSync(root).find((name) => !name.endsWith('.head'))!,
    );
    const target = { ...settings.scope.target, taskId: 'two', workflowId: 'aw/task/neutral/two' };
    const b = open({
      scope: { ...settings.scope, target, consentId: 'consent-B', preparationId: 'prep-B' },
    });
    b.registerPreparation();
    const dirB = join(
      root,
      readdirSync(root).find((name) => !name.endsWith('.head') && join(root, name) !== dirA)!,
    );
    const firstB = readdirSync(dirB)[0]!;
    unlinkSync(
      join(
        dirA,
        readdirSync(dirA).find((name) => name.startsWith('0-'))!,
      ),
    );
    writeFileSync(join(dirA, firstB), readFileSync(join(dirB, firstB)));
    const send = vi.fn(() => undefined);
    expect.soft(() => open().send(nonce, send)).toThrow(/unknown/);
    expect.soft(send).not.toHaveBeenCalled();
    expect(open().status(null)).toMatchObject({ unknown: true, hold: true });
    expect(b.reserve()).toBeTruthy();
  });

  it('detects a replaced primary journal and requires an authorized owner and exact revision', async () => {
    const { settings, open, f, message } = await setup();
    const a = open(),
      preview = a.registerPreparation();
    const request = message(preview.revoke);
    expect(() =>
      open({
        scope: { ...settings.scope, target: { ...settings.scope.target, owner: 'foreign' } },
      }),
    ).toThrow();
    expect(() => open({ scope: { ...settings.scope, summaryRevision: 3 } }).reserve()).toThrow(
      /conflict/,
    );
    expect(() => a.accept({ ...request, transcript: 'other' })).toThrow(/conflict/);
    renameSync(f.transcript, f.transcript + '.original');
    writeFileSync(f.transcript, readFileSync(f.transcript + '.original'), { mode: 0o600 });
    expect(() => a.accept(request)).toThrow(/unknown/);
    expect(() => a.reserve()).toThrow(/unknown/);
  });

  it('recovers the prohibition if the final receipt reply is lost and keeps unrelated B available', async () => {
    const { open, settings, message } = await setup();
    const a = open();
    expect(() => a.preview()).toThrow(/unknown/);
    const preview = a.registerPreparation();
    expect(open().preview()).toEqual(preview);
    const request = message(preview.revoke);
    vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
      realFs.renameSync(from, to);
      throw new Error('response lost');
    });
    expect(() => a.accept(request)).toThrow('response lost');
    expect(open().status(100)).toMatchObject({
      hold: true,
      receipt: { source: request, delayMs: null },
    });
    expect(() => open().reserve()).toThrow(/revoked/);
    const target = { ...settings.scope.target, taskId: 'two', workflowId: 'aw/task/neutral/two' };
    const b = open({
      scope: { ...settings.scope, target, consentId: 'consent-B', preparationId: 'prep-B' },
    });
    b.registerPreparation();
    const nonce = b.reserve();
    expect(b.send(nonce, (id) => id)).toBe(nonce);
  });

  it('never retries after losing the sender between the durable mark and the first call', async () => {
    const { open } = await setup();
    const a = open();
    a.registerPreparation();
    const nonce = a.reserve(),
      send = vi.fn(() => undefined);
    vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
      realFs.renameSync(from, to);
      throw new Error('interrupted sender');
    });
    expect(() => a.send(nonce, send)).toThrow('interrupted sender');
    expect(open().status(null).message).toContain(nonce);
    expect(open().status(null).message).toMatch(/без повтор/i);
    expect(() => open().send(nonce, send)).toThrow(/unknown/);
    expect(send).not.toHaveBeenCalled();
  });

  it('stops when the journal changes during authorization and checks the admission again under lock', async () => {
    const { open, settings, message, f } = await setup();
    const a = open(),
      preview = a.registerPreparation(),
      nonce = a.reserve(),
      send = vi.fn(() => undefined);
    settings.authorize.mockImplementationOnce(() => {
      expect(existsSync(join(settings.directory, 'admission-lock'))).toBe(true);
      message(preview.revoke);
      return f.input.startAdmission;
    });
    expect(() => a.send(nonce, send)).toThrow(/unknown/);
    expect(send).not.toHaveBeenCalled();
  });

  it('stores no private transcript and never infers elapsed time from incomparable clocks', async () => {
    const { settings, message } = await setup();
    const a = hostStartAdmission({ ...settings, sourceTimeMs: () => Number.MAX_SAFE_INTEGER });
    const request = message(a.registerPreparation().revoke);
    message('unrelated private text');
    expect(a.accept(request)).toMatchObject({ delayMs: null });
    expect(a.status(-10).message).toMatch(/неизвестна.*нет сопоставимых отметок/i);
    for (const entry of readdirSync(settings.directory, { recursive: true, encoding: 'utf8' })) {
      const file = join(settings.directory, entry);
      if (lstatSync(file).isFile())
        expect(readFileSync(file, 'utf8')).not.toMatch(
          /unrelated private text|internal_chat_message_metadata_passthrough/,
        );
    }
  });
});

describe('host preparation', () => {
  async function setup(
    template: boolean,
    extraCards = 0,
    trial?: { address: string; namespace: string; taskQueue: string },
    endpoint?: LocalProjectRegistration['taskDispatch'],
    readTls?: PrivateTlsFiles,
    successor = false,
  ) {
    const f = await templatedStartFixture(template, true, false, { offline: true });
    if (successor) {
      Object.assign(f.config.registration, { preparedWorkflowVersion: 2 });
      Object.assign(f.ordinaryConfig.registration, { preparedWorkflowVersion: 2 });
    }
    if (readTls) {
      Object.assign(f.config.registration, { temporalReadTls: readTls });
      Object.assign(f.ordinaryConfig.registration, { temporalReadTls: readTls });
    }
    const adapter = await import('../../src/adapters/project/taskTemplates.js');
    vi.spyOn(adapter, 'templateStartPrincipalAuthority').mockReturnValue({ verify: f.verify });
    if (trial !== undefined) {
      Object.assign(f.ordinaryConfig, trial);
      Object.assign(f.config, trial);
      if (template) {
        const file = join(f.home, 'backend-policy.json');
        const policy = JSON.parse(readFileSync(file, 'utf8')) as {
          bindings: { registration: ArtifactRef }[];
        };
        const bytes = Buffer.from(JSON.stringify(f.config));
        writeFileSync(f.registrationPath, bytes);
        Object.assign(policy.bindings[0]!.registration, {
          sha256: digest(bytes),
          bytes: bytes.length,
        });
        writeFileSync(file, JSON.stringify(policy));
      }
    }
    if (endpoint !== undefined)
      Object.assign(f.ordinaryConfig.registration, { taskDispatch: endpoint });
    if (!template) f.pin();
    const value = template
      ? await prepareTemplatedLocalTask(f.workspace, f.input, f.config)
      : f.input;
    const file = join(f.home, 'backend-policy.json');
    const policy = JSON.parse(readFileSync(file, 'utf8')) as {
      bindings: ReturnType<typeof inspectHostPreparation>['policy']['policy']['bindings'];
    };
    const a = policy.bindings[0]!;
    const b = { ...a, taskId: 'two', card: 'tasks/two.md' };
    writeFileSync(join(f.workspace, b.card), 'Independent B');
    for (let i = 0; i < extraCards; i++)
      writeFileSync(join(f.workspace, 'tasks/new' + i + '.md'), 'new' + i);
    const write = (next: unknown) => writeFileSync(file, JSON.stringify(next));
    const add = () => write({ ...policy, bindings: [a, b] });
    const directory = join(f.root, 'dispatch');
    const source = nativeTaskSource(f.store, {
      sessionsRoot: dirname(f.transcript),
      chatWorkspace: f.workspace,
      threadId: f.threadId,
      owner: f.config.registration.owner,
    });
    const identity = {
      target: f.admitted.admission.target,
      preparationId: 'prep-A',
      consentId: 'consent-A',
      summaryRevision: 1,
    };
    const inspect = () => inspectHostPreparation(source, f.transcript, identity, value);
    const { scope, preview } = inspect();
    const authorize = vi.fn(() => {
      expect(existsSync(join(directory, 'admission-lock'))).toBe(true);
      return f.input.startAdmission;
    });
    const base = { directory, source, transcript: f.transcript, scope, authorize };
    let consent: { source: ReturnType<typeof f.agree>; signature?: ArtifactRef };
    const open = () =>
      hostStartAdmission({
        ...base,
        preparation: { readInput: () => value, consent: () => consent },
      });
    async function approve() {
      f.show(preview.publicationText);
      const source = f.agree(preview.approvalText);
      consent = {
        source,
        ...(template ? { signature: await f.signOffline(preview, source) } : {}),
      };
      return consent;
    }
    return {
      f,
      value,
      base,
      inspect,
      preparation: { readInput: () => value, consent: () => consent },
      preview,
      open,
      approve,
      authorize,
      add,
      file,
      policy,
      a,
      b,
      write,
    };
  }

  async function verifiedInputs(
    template: boolean,
    route: { address: string; namespace: string; taskQueue: string },
    threadId?: string,
    readTls?: PrivateTlsFiles,
    sendTls?: PrivateTlsFiles,
    successor = false,
  ) {
    const { taskQueue } = route;
    const t = await setup(template, 0, route, undefined, readTls, successor);
    const { directory } = t.base;
    const { registration } = t.inspect().dispatch.route;
    const entries = [{ route, registration, threadId: threadId ?? t.f.threadId }];
    const configuration = {
      schemaVersion: 1,
      ...route,
      pollers: hostQueues(taskQueue, entries).pollers,
      registrationsSha256: registrationsSha256(entries),
      configurationSha256: digest('settings'),
    };
    const owner = { pid: process.pid, id: randomUUID() };
    const observation =
      JSON.stringify({
        kind: 'worker-update-observation',
        schemaVersion: 1,
        archiveSha256: digest('archive'),
        lockfileSha256: digest('lock'),
        configuration,
        owner,
        identity: polling.pollerIdentity(configuration, owner),
        others: [],
      }) + '\n';
    artifactFiles.privateDirectory(directory);
    writeFileSync(join(directory, 'dispatch-instance.json'), observation, { mode: 0o600 });
    const temporalTls = sendTls ?? {
      ca: join(directory, 'ca'),
      cert: join(directory, 'cert'),
      key: join(directory, 'key'),
    };
    if (!sendTls)
      for (const [name, path] of Object.entries(temporalTls))
        writeFileSync(path, name, { mode: 0o600 });
    const state: DispatchInstanceState = {
      hostId: registration.hostId,
      policyOwner: 'owner',
      operators: ['operator'],
      protection: 'epoch',
      generation: 1,
      previous: null,
      receiptSha256: null,
      observationSha256: digest(observation),
      temporalTls,
      entries,
    };
    const current = vi.fn(() => state);
    const deadline = () => new Date(Date.now() + 30000);
    const host = {
      directory,
      current,
      authenticatedActor: () => 'operator',
      confirm: (_: DispatchInstanceState, hash: string) => {
        state.receiptSha256 = hash;
      },
    };
    return { ...t, host, current, state, deadline, configuration, owner };
  }

  async function verifiedFixture(
    template: boolean,
    taskQueue = 'main',
    threadId?: string,
    readTls?: PrivateTlsFiles,
    successor = false,
  ) {
    const route = { address: '127.0.0.1:7233', namespace: 'default', taskQueue };
    const t = await verifiedInputs(template, route, threadId, readTls, undefined, successor);
    const { host, current, state, deadline, configuration } = t;
    const { directory } = host;
    transport.lazy.mockImplementation((options: unknown) => ({ options, close: transport.close }));
    let count = 0;
    const progress = vi.spyOn(polling, 'observePollerProgress').mockImplementation(async () => {
      expect(existsSync(join(directory, 'admission-lock'))).toBe(false);
      return {
        firstNs: configuration.pollers.map(() => String(++count)),
        lastNs: configuration.pollers.map(() => String(++count)),
      };
    });
    const pin = () => pinDispatchInstance(host, deadline());
    await pin();
    const openVerified = () =>
      hostStartAdmission({ ...t.base, preparation: t.preparation, currentInstance: current });
    const read = () => readPreparedHistory(historyDirectory(directory));
    const reserve = () => openVerified().reserveVerified(deadline());
    return { ...t, openVerified, read, reserve, deadline, current, state, pin, progress };
  }

  it.each([false, true])(
    'requires the verified Worker at reservation and dispatch (template %s)',
    async (template) => {
      const t = await verifiedFixture(template);
      const { revoke } = t.openVerified().registerVerifiedPreparation();
      t.openVerified().registerVerifiedPreparation();
      await t.approve();
      expect(t.read().state.preparation?.version).toBe(4);
      expect(() => t.open().registerPreparation()).toThrow();
      expect(() => t.open().reserve()).toThrow();
      expect(() => t.openVerified().reserve()).toThrow();
      const nonce = await t.reserve();
      const reserved = t.read().state.reservation!.instance!;
      expect(reserved.binding.receiptSha256).toBe(t.state.receiptSha256);
      expect(await t.reserve()).toBe(nonce);
      expect(t.read().state.reservation!.instance).toEqual(reserved);
      const send = vi.fn(() => undefined);
      expect(() => t.open().send(nonce, send)).toThrow();
      expect(() => t.openVerified().send(nonce, send)).toThrow();
      await expect(t.open().sendVerified(nonce, t.deadline(), send)).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
      const result = await t
        .openVerified()
        .sendVerified(nonce, t.deadline(), (id, admission, dispatch, binding) => {
          expect(id).toBe(nonce);
          expect(dispatch.input.startAdmission).toEqual(admission);
          expect(binding).toEqual(reserved.binding);
          expect(Object.isFrozen(binding)).toBe(true);
          expect(t.read().state.mayHaveSent).toBe(true);
          expect(existsSync(join(t.base.directory, 'admission-lock'))).toBe(false);
          return 'sent';
        });
      expect(result).toBe('sent');
      expect(t.progress).toHaveBeenCalledTimes(4);
      const sent = t.read().state;
      expect(sent.reservation!.instance).toEqual(reserved);
      expect(sent.dispatchProgress!.firstNs).not.toEqual(reserved.progress.firstNs);
      await expect(t.openVerified().sendVerified(nonce, t.deadline(), send)).rejects.toThrow();
      expect(() => t.openVerified().beginEffect(nonce, send)).toThrow();
      expect(() => t.open().beginEffect(nonce, send)).toThrow();
      expect(send).not.toHaveBeenCalled();
      t.state.operators = [];
      expect(t.open().preview().revoke).toBe(revoke);
      const receipt = t.open().accept(t.f.agree(revoke, 'withdraw'));
      expect(receipt).toMatchObject({ mayHaveSent: true, independentHold: true });
      expect(t.open().status(null).receipt).toEqual(receipt);
      expect(
        reports.readHostStartReport(t.f.workspace, t.a.projectId, t.a.taskId).messages?.publication,
      ).toBe(t.preview.publicationText);
    },
  );

  it('never infers a verified Worker enrollment or upgrades an earlier reservation', async () => {
    const t = await verifiedFixture(false);
    expect(() => t.open().registerVerifiedPreparation()).toThrow();
    expect(() => t.openVerified().registerPreparation()).toThrow();
    expect(() =>
      hostStartAdmission({ ...t.base, currentInstance: t.current }).registerVerifiedPreparation(),
    ).toThrow();
    expect(readdirSync(t.base.directory).some((name) => name.endsWith('.head'))).toBe(false);
    t.open().registerPreparation();
    await t.approve();
    const nonce = t.open().reserve();
    expect(() => t.openVerified().registerVerifiedPreparation()).toThrow();
    await expect(t.reserve()).rejects.toThrow();
    const send = vi.fn();
    await expect(t.openVerified().sendVerified(nonce, t.deadline(), send)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(t.read().state.preparation?.version).toBe(3);
    expect(t.open().reserve()).toBe(nonce);
  });

  it('keeps the verified Worker reservation closed after a new pin or loss of protection', async () => {
    const t = await verifiedFixture(false);
    t.openVerified().registerVerifiedPreparation();
    await t.approve();
    const nonce = await t.reserve();
    const before = t.read();
    const send = vi.fn();
    const dispatch = () => t.openVerified().sendVerified(nonce, t.deadline(), send);
    t.current.mockImplementationOnce(() => {
      throw new Error('protection lost');
    });
    await expect(dispatch()).rejects.toThrow('protection lost');
    t.state.operators = [];
    await expect(t.reserve()).rejects.toThrow('dispatch-instance-denied');
    t.state.operators = ['operator'];
    t.state.previous = t.state.receiptSha256;
    t.state.receiptSha256 = null;
    t.state.generation++;
    t.state.protection = 'renewed';
    await t.pin();
    await expect(t.reserve()).rejects.toThrow();
    await expect(dispatch()).rejects.toThrow();
    expect(t.read()).toEqual(before);
    expect(send).not.toHaveBeenCalled();
  });

  it('rechecks the verified Worker under admission lock and keeps a failed decision unsent', async () => {
    const t = await verifiedFixture(true);
    t.openVerified().registerVerifiedPreparation();
    await t.approve();
    const nonce = await t.reserve();
    const send = vi.fn();
    const before = t.read();
    t.authorize.mockImplementationOnce(() => {
      expect(existsSync(join(t.base.directory, 'admission-lock'))).toBe(true);
      t.state.operators = [];
      return t.f.input.startAdmission;
    });
    await expect(t.openVerified().sendVerified(nonce, t.deadline(), send)).rejects.toThrow(
      'dispatch-instance-denied',
    );
    expect(t.read()).toEqual(before);
    expect(send).not.toHaveBeenCalled();
  });

  it('accepts withdrawal while the verified Worker observation is pending', async () => {
    const t = await verifiedFixture(false);
    const { revoke } = t.openVerified().registerVerifiedPreparation();
    await t.approve();
    const nonce = await t.reserve();
    const send = vi.fn();
    const observed = t.read().state.reservation!.instance!.progress;
    let resume!: () => void;
    t.progress.mockReturnValueOnce(
      new Promise((resolve) => {
        resume = () => resolve(observed);
      }),
    );
    const dispatch = t.openVerified().sendVerified(nonce, t.deadline(), send);
    expect(t.progress).toHaveBeenCalledTimes(3);
    const receipt = t.open().accept(t.f.agree(revoke, 'withdraw'));
    expect(receipt).toMatchObject({ mayHaveSent: false, independentHold: true });
    resume();
    await expect(dispatch).rejects.toThrow(/revoked/);
    expect(t.read().state.mayHaveSent).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a verified Worker pinned to another source thread', async () => {
    const t = await verifiedFixture(false, 'main', 'other');
    t.openVerified().registerVerifiedPreparation();
    await t.approve();
    await expect(t.reserve()).rejects.toThrow('dispatch-instance-unverified');
    expect(t.read().state.reservation).toBeNull();
  });

  it.each(['progress', 'missing', 'rollback', 'reservation', 'downgrade'] as const)(
    'rejects damaged verified Worker history without losing withdrawal (%s)',
    async (damage) => {
      const t = await verifiedFixture(false);
      const { revoke } = t.openVerified().registerVerifiedPreparation();
      await t.approve();
      const nonce = await t.reserve();
      const reserved = t.read().state;
      await expect(
        t.openVerified().sendVerified(nonce, t.deadline(), () => {
          throw new Error('lost');
        }),
      ).rejects.toThrow('lost');
      const sent = t.read().state;
      const { hostJournal } = await import('../../src/worker/hostStartAdmission.js');
      const directory = historyDirectory(t.base.directory);
      const owner = preparedOwner(directory, sent.preparation!);
      const send = vi.fn(() => undefined);
      await expect(t.openVerified().sendVerified(nonce, t.deadline(), send)).rejects.toThrow(
        'task-dispatch-origin-unknown',
      );
      const missing = { ...reserved.reservation! };
      delete missing.instance;
      const next = {
        progress: { ...sent, dispatchProgress: { firstNs: [], lastNs: [] } },
        missing: { ...reserved, mayHaveSent: true },
        rollback: reserved,
        reservation: { ...sent, reservation: missing },
        downgrade: { ...sent, preparation: { ...sent.preparation!, version: 3 } },
      }[damage];
      hostJournal(directory).append(
        t.read().names,
        next,
        (name) => pinPreparedTask(t.f.home, owner, name, false),
        false,
      );
      expect(t.read().reportConsistent).toBe(false);
      expect(t.open().status(null).unknown).toBe(true);
      expect(() => t.open().send(nonce, send)).toThrow();
      expect(send).not.toHaveBeenCalled();
      expect(t.open().accept(t.f.agree(revoke, 'withdraw'))).toMatchObject({
        independentHold: true,
        mayHaveSent: next.mayHaveSent || null,
      });
    },
  );

  function holdGroups(t: Awaited<ReturnType<typeof verifiedFixture>>) {
    const project = '.prepared-' + t.a.projectId;
    return [
      join(t.f.home, 'backend-assignments', project),
      join(dirname(t.a.registration.path), '.agent-workflow-preparations', project),
    ];
  }

  it.each([
    [4, 'obsolete'],
    [4, 'missing'],
    [4, 'redirect'],
    [4, 'registration'],
    [3, 'obsolete'],
    [3, 'missing'],
    [3, 'redirect'],
  ] as const)(
    'keeps the original withdrawal owner after sender-only damage (v%i %s)',
    async (version, damage) => {
      const t = await verifiedFixture(false);
      const { revoke } =
        version === 4
          ? t.openVerified().registerVerifiedPreparation()
          : t.open().registerPreparation();
      await t.approve();
      const nonce = version === 4 ? await t.reserve() : t.open().reserve();
      const { names, state } = t.read();
      const directory = historyDirectory(t.base.directory);
      const backup = join(t.f.root, 'before-damage');
      cpSync(t.base.directory, backup, { recursive: true });
      const groups = holdGroups(t);
      const foreign = join(t.f.root, 'foreign');
      for (const group of groups)
        cpSync(group, join(foreign, basename(dirname(group)), basename(group)), {
          recursive: true,
        });
      if (damage === 'missing') delete state.preparation;
      else if (damage === 'obsolete') state.preparation!.version = 2;
      else {
        if (damage === 'redirect') state.preparation!.policy.policy.home = foreign;
        state.preparation!.policy.scope.binding.registration.path = join(foreign, 'other.json');
      }
      const { hostJournal } = await import('../../src/worker/hostStartAdmission.js');
      hostJournal(directory).append(names, state, () => {}, false);
      const request = t.f.agree(revoke, 'withdraw');
      const { host, chat } = localChannel();
      const [, reply] = await Promise.all([
        t.open().receiveRevocation(host),
        requestStartRevocation(chat, { action: 'deliver', revoke, source: request }, () => true),
      ]);
      expect(reply.state).toBe('accepted');
      expect(t.open().status(null)).toMatchObject({
        unknown: true,
        hold: true,
        receipt: { independentHold: true },
      });
      const hash = t.read().detached;
      expect(hash).toBeTruthy();
      for (const group of groups)
        for (const key of readdirSync(group))
          expect(readFileSync(join(group, key, 'withdrawal-' + hash), 'utf8')).toBe(hash);
      expect(
        readdirSync(foreign, { recursive: true, encoding: 'utf8' }).some((path) =>
          path.includes('withdrawal-'),
        ),
      ).toBe(false);
      // Restore only the sender files, preserving the directory identity bound
      // into its Worker pin. Each surviving inventory must block the old nonce.
      const saved = join(t.f.root, 'damaged');
      mkdirSync(saved);
      for (const file of readdirSync(t.base.directory))
        renameSync(join(t.base.directory, file), join(saved, file));
      for (const file of readdirSync(backup))
        renameSync(join(backup, file), join(t.base.directory, file));
      const send = vi.fn(() => undefined);
      if (version === 4)
        await expect(t.openVerified().sendVerified(nonce, t.deadline(), send)).rejects.toThrow(
          'backend-prepared-unknown',
        );
      else expect(() => t.open().send(nonce, send)).toThrow('backend-prepared-unknown');
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(['malformed', 'unsupported', 'obsolete', 'missing', 'orphan'])(
    'keeps a local withdrawal with an unconfirmed enrollment (%s)',
    async (damage) => {
      const t = await verifiedFixture(false);
      const { revoke } = t.openVerified().registerVerifiedPreparation();
      const directory = historyDirectory(t.base.directory);
      const { names, state } = t.read();
      const first = structuredClone(state);
      if (damage === 'malformed') Object.assign(first.preparation!, { policy: null });
      else if (damage === 'obsolete') first.preparation!.version = 2;
      else delete first.preparation;
      renameSync(join(directory, names[0]!), join(t.f.root, 'original'));
      const { hostJournal } = await import('../../src/worker/hostStartAdmission.js');
      const journal = hostJournal(directory);
      const head = journal.append([], first, () => {}, false);
      if (damage === 'unsupported') journal.append([head], state, () => {}, false);
      if (damage === 'orphan') {
        for (const group of holdGroups(t)) {
          for (const key of readdirSync(group).filter((key) => key.startsWith('archive-')))
            renameSync(join(group, key), join(t.f.root, basename(dirname(group)) + '-' + key));
        }
      }
      const request = t.f.agree(revoke, 'withdraw');
      expect(t.open().accept(request)).toMatchObject({ independentHold: false, mayHaveSent: null });
      expect(t.open().status(null)).toMatchObject({ unknown: true, hold: true });
      const { host, chat } = localChannel();
      const [, reply] = await Promise.all([
        t.open().receiveRevocation(host),
        requestStartRevocation(chat, { action: 'inspect', revoke, source: request }, () => true),
      ]);
      expect(reply.state).toBe('accepted');
      expect(reply.message).toContain('Независимая отметка запрета не подтверждена');
      expect(t.open().status(null).message).toContain(
        'Независимая отметка запрета не подтверждена',
      );
      expect(t.read().detached).toBeTruthy();
      for (const group of holdGroups(t))
        for (const key of readdirSync(group)) expect(readdirSync(join(group, key))).toEqual(names);
    },
  );

  it('reports an unconfirmed original withdrawal owner and repairs only a matching surviving key', async () => {
    const t = await verifiedFixture(false);
    const { revoke } = t.openVerified().registerVerifiedPreparation();
    await t.approve();
    await t.reserve();
    const { names } = t.read();
    const keys = holdGroups(t).flatMap((group) =>
      readdirSync(group).map((key) => join(group, key)),
    );
    for (const key of keys)
      for (const name of names) renameSync(join(key, name), join(key, name + '.lost'));
    const first = names[0]!;
    fs.linkSync(join(keys[0]!, first + '.lost'), join(keys[0]!, first));
    writeFileSync(join(keys[1]!, first), 'foreign');
    const request = t.f.agree(revoke, 'withdraw');
    expect(t.open().accept(request)).toMatchObject({ independentHold: false });
    expect(t.open().status(null).message).toContain('Независимая отметка запрета не подтверждена');
    const marker = 'withdrawal-' + t.read().detached;
    expect(keys.every((key) => !existsSync(join(key, marker)))).toBe(true);
    const last = keys.at(-1)!;
    const head = names.at(-1)!;
    renameSync(join(last, head + '.lost'), join(last, head));
    expect(t.open().accept(request)).toMatchObject({ independentHold: true });
    expect(keys.filter((key) => existsSync(join(key, marker)))).toEqual([last]);
  });

  it('rejects a verified Worker on the isolated trial queue through both send paths', async () => {
    const t = await verifiedFixture(false, trialQueue());
    t.openVerified().registerVerifiedPreparation();
    await t.approve();
    const nonce = await t.reserve();
    const send = vi.fn();
    const sender = {
      route: t.state.entries[0]!.route,
      client: {} as Client,
      fingerprint: 'a'.repeat(64),
      checkQueues: send,
      authorize: send,
    };
    await expect(t.openVerified().sendVerified(nonce, t.deadline(), send)).rejects.toThrow(
      'task-dispatch-trial-required',
    );
    await expect(t.openVerified().trial(sender).send(nonce)).rejects.toThrow(
      'task-dispatch-origin-conflict',
    );
    await expect(t.open().trial(sender).send(nonce)).rejects.toThrow(
      'task-dispatch-origin-conflict',
    );
    expect(send).not.toHaveBeenCalled();
    expect(t.read().state.mayHaveSent).toBe(false);
  });

  it.each([false, true])(
    'retains report texts across restart and withdrawal (template %s)',
    async (template) => {
      const t = await setup(template);
      const { f, base, open, preview } = t;
      t.inspect();
      expect(existsSync(base.directory)).toBe(false);
      const { revoke } = open().registerPreparation();
      const dir = historyDirectory(base.directory);
      const read = () => reports.readHostStartReport(f.workspace, t.a.projectId, t.a.taskId);
      const summary = taskHumanCanonical(
        (JSON.parse(preview.publicationText) as { content: unknown }).content,
      );
      expect(read()).toMatchObject({ summary, messages: null });
      const consent = await t.approve();
      open().reserve();
      open().accept(f.agree(revoke, 'withdraw'));
      const proof = read().proof!;
      const rows = base.source.read(f.transcript).rows;
      const publication = rows.find((row) => row.ref.locator === proof.publication.locator)!;
      expect(digest(publication.raw)).toBe(proof.publication.hash);
      expect(digest(rows[proof.source.user.line - 1]!.raw)).toBe(proof.source.user.sha256);
      unlinkSync(f.transcript);
      unlinkSync(t.file);
      const expected = {
        summary,
        messages: { publication: preview.publicationText, consent: preview.approvalText },
        proof: consent,
      };
      expect(read()).toMatchObject(expected);
      expect(readdirSync(dir + '.report').sort()).toEqual(['consent', 'publication', 'summary']);
      const result = execFileSync(
        process.execPath,
        [
          '--permission',
          '--allow-fs-read=*',
          '--allow-child-process',
          '--input-type=module',
          '-e',
          `
      import { registerHooks } from 'node:module';
      registerHooks({ resolve(id, context, next) {
        return next(id.startsWith('.') && id.endsWith('.js') && !context.parentURL.includes('node_modules') ? id.slice(0, -3) + '.ts' : id, context);
      } });
      const {readHostStartReport} = await import('./src/worker/hostStartReport.ts');
      console.log(JSON.stringify(readHostStartReport(...process.argv.slice(1))));
    `,
          f.workspace,
          t.a.projectId,
          t.a.taskId,
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      expect(JSON.parse(result)).toMatchObject(expected);
    },
  );

  it.each(['summary', 'publication', 'consent'])(
    'holds damaged report %s without repair or lost withdrawal',
    async (name) => {
      const t = await setup(false);
      const { open, f, base } = t;
      const { revoke } = open().registerPreparation();
      const path = join(historyDirectory(base.directory) + '.report', name);
      await t.approve();
      if (name === 'summary') {
        const bytes = readFileSync(path);
        unlinkSync(path);
        expect(() => open().registerPreparation()).toThrow();
        expect(() => open().preview()).toThrow();
        expect(() => open().reserve()).toThrow();
        expect(existsSync(path)).toBe(false);
        expect(open().status(null).startNonce).toBeNull();
        writeFileSync(path, bytes, { mode: 0o600 });
      }
      const nonce = open().reserve();
      const send = vi.fn(() => true);
      if (name === 'publication') chmodSync(path, 0o644);
      else if (name === 'consent') {
        const moved = join(f.root, 'lost-consent');
        renameSync(path, moved);
        symlinkSync(moved, path);
      } else writeFileSync(path, 'x'.repeat(readFileSync(path).length));
      expect(() => open().preview()).toThrow();
      expect(() => open().reserve()).toThrow();
      expect(() => open().send(nonce, send)).toThrow();
      expect(send).not.toHaveBeenCalled();
      expect(open().status(null)).toMatchObject({ hold: true, mayHaveSent: false });
      expect(open().accept(f.agree(revoke, 'withdraw')).startNonce).toBe(nonce);
      expect(() => reports.readHostStartReport(f.workspace, t.a.projectId, t.a.taskId)).toThrow();
    },
  );

  it.each([true, false])(
    'requires a durable report directory after link cleanup (fail at link %s)',
    async (failAtLink) => {
      const t = await setup(false);
      const { base, f, open, a } = t;
      const root = hostPreparationDirectory(base.directory, a.projectId, a.taskId) + '.report';
      const summary = join(root, 'summary');
      const actual = await vi.importActual<typeof fs>('node:fs');
      let failing = true;
      const barriers: string[][] = [];
      const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
        const target = lstatSync(root, { throwIfNoEntry: false });
        const current = actual.fstatSync(fd);
        if (target?.dev === current.dev && target.ino === current.ino) {
          const names = readdirSync(root).sort();
          barriers.push(names);
          if (failing && (failAtLink || !names.some((name) => name.startsWith('.pending-'))))
            throw Object.assign(new Error('report fsync EIO'), { code: 'EIO' });
        }
        actual.fsyncSync(fd);
      });
      try {
        expect(() => open().registerPreparation()).toThrow();
        expect(barriers[0]).toContain('summary');
        expect(barriers[0]).toHaveLength(2);
        expect(lstatSync(summary).nlink).toBe(1);
        expect(digest(readFileSync(summary))).toBe(base.scope.summary.sha256);
        expect(() => open().preview()).toThrow('task-dispatch-report-unavailable');
        expect(() => open().registerPreparation()).toThrow('task-dispatch-report-unavailable');
        const count = barriers.length;
        expect(reports.readHostStartReport(f.workspace, a.projectId, a.taskId).summary).toBe(
          readFileSync(summary, 'utf8'),
        );
        expect(barriers).toHaveLength(count);
        failing = false;
        const { revoke } = open().preview();
        expect(barriers.at(-1)).toEqual(['summary']);
        await t.approve();
        failing = true;
        expect(() => open().reserve()).toThrow('task-dispatch-report-unavailable');
        failing = false;
        const nonce = open().reserve();
        expect(barriers.at(-1)).toEqual(['consent', 'publication', 'summary']);
        failing = true;
        const send = vi.fn(() => true);
        expect(() => open().send(nonce, send)).toThrow('task-dispatch-report-unavailable');
        expect(send).not.toHaveBeenCalled();
        expect(open().accept(f.agree(revoke, 'withdraw'))).toMatchObject({
          startNonce: nonce,
          mayHaveSent: false,
        });
        expect(open().status(null).receipt?.startNonce).toBe(nonce);
      } finally {
        sync.mockRestore();
      }
    },
  );

  it('rejects a report below a sender directory writable by others', async () => {
    const t = await setup(false);
    t.open().registerPreparation();
    await t.approve();
    chmodSync(t.base.directory, 0o777);
    try {
      expect(() => t.open().preview()).toThrow('task-dispatch-report-unavailable');
      expect(() => t.open().reserve()).toThrow('task-dispatch-report-unavailable');
    } finally {
      chmodSync(t.base.directory, 0o700);
    }
  });

  it('holds a new effect after report loss without reopening a completed decision', async () => {
    const t = await setup(false);
    t.open().registerPreparation();
    await t.approve();
    const nonce = t.open().reserve();
    t.open().send(nonce, () => true);
    const begin = vi.fn(() => true);
    expect(t.open().beginEffect(nonce, begin)).toBe(true);
    unlinkSync(join(historyDirectory(t.base.directory) + '.report', 'consent'));
    expect(() => t.open().beginEffect(nonce, begin)).toThrow('task-dispatch-report-unavailable');
    expect(() => t.open().send(nonce, begin)).toThrow();
    expect(begin).toHaveBeenCalledTimes(1);
    expect(t.open().status(null)).toMatchObject({ hold: true, mayHaveSent: true });
  });

  it('refuses registration before showing a question if the report cannot be read back', async () => {
    const t = await setup(false);
    const publish = artifactFiles.publishFile;
    const lose = vi.spyOn(artifactFiles, 'publishFile').mockImplementation((path, bytes, mode) => {
      publish(path, bytes, mode);
      if (path.endsWith('.report/summary')) unlinkSync(path);
    });
    expect(() => t.open().registerPreparation()).toThrow('task-dispatch-report-unavailable');
    lose.mockRestore();
    expect(() => t.open().registerPreparation()).toThrow();
    expect(() => t.open().preview()).toThrow();
    expect(t.open().status(null)).toMatchObject({ hold: true, mayHaveSent: false });
    await expect(priorReservation(t)()).rejects.toThrow('backend-prepared-conflict');
    const revoke = revocationPreview({
      ...t.base.scope,
      workspace: t.f.workspace,
      threadId: t.f.threadId,
    }).revoke;
    expect(t.open().accept(t.f.agree(revoke, 'withdraw')).mayHaveSent).toBe(false);
  });

  it('rechecks the report under the locks after opening trial transport and before the decision', async () => {
    const t = await trialFixture(false);
    const { client, start } = trialClient(t);
    const sender = t.reopen(client);
    const dir = historyDirectory(t.base.directory);
    const head = readFileSync(dir + '.head');
    transport.trial.mockImplementationOnce(() => {
      expect(existsSync(join(t.base.directory, 'admission-lock'))).toBe(true);
      expect(existsSync(join(t.f.home, '.assignment-lock-' + t.a.projectId))).toBe(true);
      unlinkSync(join(dir + '.report', 'publication'));
      return client;
    });
    await expect(sender.send(t.nonce)).rejects.toThrow('task-dispatch-report-unavailable');
    expect(start).not.toHaveBeenCalled();
    expect(readFileSync(dir + '.head')).toEqual(head);
    expect(t.open().status(null)).toMatchObject({ hold: true, mayHaveSent: false });
  });

  it('keeps the irreversible decision if the report disappears while advancing the head', async () => {
    const t = await trialFixture(false);
    const { client, start } = trialClient(t);
    const dir = historyDirectory(t.base.directory);
    const publish = artifactFiles.publishFile;
    const lose = vi.spyOn(artifactFiles, 'publishFile').mockImplementation((path, bytes, mode) => {
      publish(path, bytes, mode);
      if (path === dir + '.head.next') unlinkSync(join(dir + '.report', 'consent'));
    });
    await expect(t.reopen(client).send(t.nonce)).rejects.toThrow(
      'task-dispatch-report-unavailable',
    );
    lose.mockRestore();
    expect(t.open().status(null)).toMatchObject({
      hold: true,
      mayHaveSent: true,
      startNonce: t.nonce,
    });
    await expect(t.reopen(client).send(t.nonce)).rejects.toThrow();
    expect(start).not.toHaveBeenCalled();
  });

  it('rejects a changed or dropped report in a rehashed history independently of Run recovery', async () => {
    const t = await trialFixture(false);
    const dir = historyDirectory(t.base.directory);
    const { state, names } = readPreparedHistory(dir);
    const previous = names.at(-1)!;
    for (const change of [
      { report: undefined },
      { report: { version: 1, messages: null } },
      { report: { version: 1, messages: {} } },
      { reservation: { ...state.reservation, startNonce: 'other' } },
    ]) {
      const bytes = Buffer.from(JSON.stringify({ previous, state: { ...state, ...change } }));
      const name = names.length + '-' + digest(bytes);
      writeFileSync(join(dir, name), bytes);
      writeFileSync(dir + '.head', name);
      expect(readPreparedHistory(dir)).toMatchObject({ consistent: true, reportConsistent: false });
      unlinkSync(join(dir, name));
    }
    writeFileSync(dir + '.head', previous);
    expect(readPreparedHistory(dir).reportConsistent).toBe(true);
    renameSync(join(t.f.home, 'backend-assignments'), join(t.f.root, 'lost'));
    expect(() => reports.readHostStartReport(t.f.workspace, t.a.projectId, t.a.taskId)).toThrow();
  });

  it('holds a torn report without completing it from the live chat', async () => {
    const t = await setup(true);
    t.open().registerPreparation();
    await t.approve();
    const dir = historyDirectory(t.base.directory) + '.report';
    const publish = artifactFiles.publishFile;
    const fail = vi.spyOn(artifactFiles, 'publishFile').mockImplementation((path, bytes, mode) => {
      if (path === join(dir, 'consent')) throw Error('full');
      publish(path, bytes, mode);
    });
    expect(() => t.open().reserve()).toThrow();
    fail.mockRestore();
    expect(() => t.open().reserve()).toThrow();
    expect(readdirSync(dir).sort()).toEqual(['publication', 'summary']);
    expect(t.open().status(null).startNonce).toBeNull();
  });

  it('keeps the original Run after report loss and never sends twice', async () => {
    const t = await trialFixture(true);
    const { client, start, runId } = trialClient(t);
    await t.reopen(client).send(t.nonce);
    rmSync(historyDirectory(t.base.directory) + '.report', { recursive: true });
    t.open().accept(t.f.agree(t.revoke, 'withdraw'));
    const recorded = await t.reopen(client).record(t.nonce);
    expect(recorded).toMatchObject({ runId, revoked: true });
    await expect(t.reopen(client).inspect(t.nonce)).resolves.toEqual(recorded);
    await expect(t.reopen(client).send(t.nonce)).rejects.toThrow();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'binds report terms to the published consent (template %s)',
    async (template) => {
      const { preview, base, open, preparation, f } = await setup(template);
      const { content } = JSON.parse(preview.publicationText) as {
        content: {
          kind: string;
          summary: { reportAvailability: { daysAfterClosure: number; terms: string } };
        };
      };
      expect(content.kind).toBe('host-start-preparation/2');
      const report = content.summary.reportAvailability;
      expect(report.daysAfterClosure).toBe(30);
      expect(report.terms).toMatch(/30 суток.*включительно/u);
      expect(report.terms).toContain('удаление');
      const bytes = Buffer.from(taskHumanCanonical(content));
      expect(base.scope.summary).toEqual({ sha256: digest(bytes), bytes: bytes.length });
      expect(preview.approvalText).toContain(digest(bytes));
      report.daysAfterClosure--;
      expect(digest(taskHumanCanonical(content))).not.toBe(preview.previewDigest);
      open().registerPreparation();
      f.show(
        taskHumanCanonical({
          content,
          previewDigest: preview.previewDigest,
          approvalText: preview.approvalText,
        }),
      );
      const source = f.agree(preview.approvalText);
      const gate = hostStartAdmission({
        ...base,
        preparation: { ...preparation, consent: () => ({ source }) },
      });
      expect(() => gate.reserve()).toThrow('task-template-preview-publication');
    },
  );

  function localChannel() {
    const input = new PassThrough(),
      output = new PassThrough();
    return { host: { input, output }, chat: { input: output, output: input } };
  }

  async function inspectWithdrawal(
    gate: ReturnType<typeof hostStartAdmission>,
    revoke: string,
    source: Parameters<typeof gate.accept>[0],
  ) {
    const { host, chat } = localChannel();
    const [, result] = await Promise.all([
      gate.receiveRevocation(host),
      requestStartRevocation(chat, { action: 'inspect', revoke, source }, () => true),
    ]);
    expect(result.state).toBe('unknown');
    expect(result.message.match(/Приём отзыва хостом не подтверждён/g)).toHaveLength(1);
    expect(result.message).toMatch(/нет местного замера ожидания.*Текущая сверка длится \d+ мс/);
    expect(result.message).toContain('Остановка не подтверждена');
    expect(gate.status(null).receipt).toBeNull();
    return result.message;
  }

  it.each([false, true])(
    'delivers a local withdrawal and checks the exact receipt (template %s)',
    async (template) => {
      const { open, f, base, preparation, preview, approve, authorize } = await setup(template);
      const { revoke, warning } = open().registerPreparation();
      const service = () =>
        createTaskDispatchService({
          tls: {},
          root: base.directory,
          projects: [],
          rights: () => {
            throw new Error('no start rights');
          },
          taskQueue: f.config.taskQueue,
          client: {
            connection: { options: { address: f.config.address } },
            options: { namespace: f.config.namespace },
          } as unknown as Client,
        }).preparedRevocation({ ...base, preparation, sourceTimeMs: () => 1000 });
      const shown: string[] = [];
      const call = async (request: Parameters<typeof requestStartRevocation>[1]) => {
        const { host, chat } = localChannel();
        const [, result] = await Promise.all([
          service()(host),
          requestStartRevocation(chat, request, (line) => {
            shown.push(line);
            return true;
          }),
        ]);
        return result.state;
      };
      expect(await call({ action: 'display' })).toBe('preview');
      expect(shown).toEqual([warning + '\n' + revoke]);
      expect(open().preview().publicationText).toEqual(preview.publicationText);
      let nonce = '';
      if (template) {
        await approve();
        nonce = open().reserve();
      }
      authorize.mockClear();
      const source = f.agree(revoke, 'withdraw');
      const request = { action: 'deliver' as const, revoke, source };
      vi.spyOn(Date, 'now').mockReturnValue(1250);
      expect(await call({ ...request, action: 'inspect' })).toBe('unknown');
      expect(shown.at(-1)).toContain('На момент сверки отправка не допущена');
      expect(open().status(null).receipt).toBeNull();
      expect(await call(request)).toBe('accepted');
      expect(shown.at(-2)).toMatch(/0 мс.*ещё возможен/);
      expect(shown.at(-1)).toMatch(/принял отзыв.*250 мс.*запрещён/);
      expect(await call({ ...request, action: 'inspect' })).toBe('accepted');
      expect(
        await call({ ...request, action: 'inspect', source: f.agree(revoke, 'another') }),
      ).toBe('other');
      expect(shown.at(-1)).toMatch(/другого сообщения/);
      expect(shown.join(' ')).not.toContain(f.transcript);
      const send = vi.fn(() => undefined);
      expect(() => open().send(nonce, send)).toThrow();
      expect(send).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
    },
  );

  it('crosses inherited pipes in a separate client process without a sender path', async () => {
    const { open, f } = await setup(false);
    const { revoke } = open().registerPreparation();
    let source: ReturnType<typeof f.agree> | undefined;
    for (const action of ['display', 'deliver', 'inspect']) {
      const child = spawn(
        process.execPath,
        [
          '--permission',
          '--allow-fs-read=' + fileURLToPath(new URL('../../', import.meta.url)),
          '--input-type=module',
          '-e',
          `
          import { registerHooks } from 'node:module';
          // Resolve source imports without a compiler worker or write access.
          registerHooks({ resolve(id, context, next) {
            return next(id.endsWith('.js') ? id.slice(0, -3) + '.ts' : id, context);
          } });
          await import('./examples/temporal-host/task-revocation.mjs');
        `,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
          timeout: 7000,
          env: { PATH: process.env.PATH },
        },
      );
      if (action === 'deliver') {
        source = f.agree(revoke, 'withdraw');
        child.stdout!.destroy();
      }
      child.stdin!.end(
        JSON.stringify(action === 'display' ? { action } : { action, revoke, source }),
      );
      const done = once(child, 'close');
      const output: Buffer[] = [];
      child.stdout!.on('data', (chunk: Buffer) => output.push(chunk));
      child.stderr!.on('data', (chunk: Buffer) => output.push(chunk));
      const served = open()
        .receiveRevocation({
          input: child.stdio[3] as Readable,
          output: child.stdio[4] as Writable,
        })
        .catch((error: unknown) => error);
      const result = await done;
      const shown = Buffer.concat(output).toString();
      expect(result, shown).toEqual([action === 'deliver' ? 2 : 0, null]);
      if (action === 'deliver') expect(shown).toContain('показ неполон. Итог операции accepted');
      expect(await served).toBeUndefined();
      expect(shown).toContain(action === 'display' ? revoke : source!.user.sha256);
      expect(shown).not.toContain(f.transcript);
    }
  }, 20_000);

  it.each([false, true])(
    'shows delayed delivery, loses the reply and inspects after reopening (template %s)',
    async (template) => {
      const { open, approve, f, base } = await setup(template);
      const { revoke } = open().registerPreparation();
      await approve();
      const nonce = open().reserve();
      const shown: string[] = [];
      const show = (line: string) => {
        shown.push(line);
        return true;
      };
      const { chat, host } = localChannel();
      const dropped = new PassThrough();
      dropped.resume();
      const send = vi.fn(() => {
        const source = f.agree(revoke, 'withdraw');
        const request = { action: 'deliver' as const, revoke, source };
        const response = requestStartRevocation(chat, request, show);
        return { request, response };
      });
      vi.useFakeTimers({ toFake: ['performance', 'setInterval', 'clearInterval'] });
      const { request, response } = open().send(nonce, send);
      try {
        vi.advanceTimersByTime(2000);
        expect(shown.at(-1)).toMatch(/2000 мс.*ещё возможен/);
        const pending = localChannel();
        const [, inspected] = await Promise.all([
          open().receiveRevocation(pending.host),
          requestStartRevocation(pending.chat, { ...request, action: 'inspect' }, show),
        ]);
        expect(inspected.state).toBe('unknown');
        expect(inspected.message).toContain(nonce);
        expect(inspected.message).toMatch(/нет местного замера ожидания.*Текущая сверка/);
        await open().receiveRevocation({ input: host.input, output: dropped });
        host.output.end();
        expect((await response).state).toBe('unknown');
      } finally {
        vi.useRealTimers();
      }
      expect(shown.at(-1)).toContain('без повторной доставки');
      const before = readdirSync(base.directory, { recursive: true });
      const next = localChannel();
      await Promise.all([
        open().receiveRevocation(next.host),
        requestStartRevocation(next.chat, { ...request, action: 'inspect' }, show),
      ]);
      expect(shown.at(-1)).toContain(nonce);
      expect(shown.at(-1)).toMatch(/нет сопоставимых.*Остановка не подтверждена/);
      expect(readdirSync(base.directory, { recursive: true })).toEqual(before);
      expect(() => open().send(nonce, send)).toThrow();
      expect(() => open().beginEffect(nonce, send)).toThrow();
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects crossed bindings, verifies the actual source and preserves disputed prohibitions', async () => {
    const { open, f, approve } = await setup(false);
    const { revoke } = open().registerPreparation();
    await approve();
    const nonce = open().reserve();
    const source = f.agree(revoke, 'withdraw');
    const request = { action: 'deliver' as const, revoke, source };
    const shown: string[] = [];
    const call = async (
      value: typeof request | (Omit<typeof request, 'action'> & { action: 'inspect' }),
    ) => {
      const { chat, host } = localChannel();
      const [, reply] = await Promise.all([
        open()
          .receiveRevocation(host)
          .catch(() => undefined),
        requestStartRevocation(chat, value, (line) => {
          shown.push(line);
          return true;
        }),
      ]);
      return reply.state;
    };
    for (const value of [
      { ...request, revoke: revoke + 'x' },
      { ...request, source: { ...source, transcript: source.transcript + 'x' } },
      { ...request, source: { ...source, turnId: 'other' } },
      { ...request, directory: f.root },
      { ...request, source: f.agree(revoke + ' ', 'inexact') },
    ])
      expect(await call(value)).toBe('unknown');
    expect(shown.at(-1)).toMatch(/Длительность ожидания \d+ мс/);
    expect(shown.at(-1)?.match(/Запуск ещё возможен/g)).toHaveLength(1);
    expect(await call({ ...request, action: 'inspect' })).toBe('unknown');
    expect(open().status(null).receipt).toBeNull();
    renameSync(join(f.home, 'backend-assignments'), join(f.root, 'missing'));
    expect(await call({ ...request, action: 'inspect' })).toBe('unknown');
    expect(shown.at(-1)).toContain('Неизвестно, была ли допущена отправка');
    expect(shown.at(-1)).toContain('Записи назначения расходятся');
    expect(shown.at(-1)).toContain(nonce);
    expect(shown.at(-1)).not.toContain('Запуск ещё возможен');
    expect(await call(request)).toBe('accepted');
    expect(shown.at(-1)).toMatch(
      /Неизвестно, была ли допущена отправка.*Остановка не подтверждена/,
    );
    expect(shown.at(-1)).toContain(nonce);
  });

  it('keeps delivery independent of a failed display and reports both outcomes', async () => {
    const { open, f } = await setup(false);
    const { revoke } = open().registerPreparation();
    const source = f.agree(revoke, 'withdraw');
    for (const action of ['display', 'deliver', 'inspect'] as const) {
      const { chat, host } = localChannel();
      const request = action === 'display' ? { action } : { action, revoke, source };
      const [, result] = await Promise.all([
        open().receiveRevocation(host),
        requestStartRevocation(chat, request, () => {
          if (action === 'deliver') throw new Error('display unavailable');
          return false;
        }),
      ]);
      expect(result).toMatchObject({
        state: action === 'display' ? 'preview' : 'accepted',
        shown: false,
      });
    }
  });

  it('bounds both ends of an idle exchange and rejects oversized and crossed replies', async () => {
    const { open } = await setup(false);
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const { host, chat } = localChannel();
    const idle = open().receiveRevocation(host);
    const pending = requestStartRevocation(localChannel().chat, { action: 'display' }, () => true);
    deadline.abort();
    await expect(idle).rejects.toThrow();
    expect(await pending).toMatchObject({ state: 'unknown' });
    expect(timeout).toHaveBeenCalledWith(30_000);
    timeout.mockRestore();
    chat.input.destroy();
    for (const body of [
      'x'.repeat(8193),
      JSON.stringify({ ref: 'another', state: 'accepted', message: 'untrusted' }),
    ]) {
      const { chat } = localChannel();
      chat.input.end(body);
      const result = await requestStartRevocation(chat, { action: 'display' }, () => true);
      expect(result.state).toBe('unknown');
      expect(result.message).not.toContain('untrusted');
    }
  });

  function registration(test: Awaited<ReturnType<typeof setup>>) {
    const { f, b, base } = test;
    const { owner, hostId, generation } = f.config.registration;
    const current = {
      config: ('input' in test.value ? f.config : f.ordinaryConfig) as unknown,
      policyOwner: owner,
      actor: owner,
      registrars: [] as string[],
    };
    mkdirSync(base.directory, { recursive: true, mode: 0o700 });
    const host = { directory: base.directory, workspace: f.workspace, current: () => current };
    const request = {
      owner,
      hostId,
      generation,
      projectId: b.projectId,
      workspaceId: b.workspaceId,
      workspaceRoot: f.workspace,
      taskId: b.taskId,
      card: b.card,
      sha256: digest(readFileSync(join(f.workspace, b.card))),
    };
    const register = () => registerHostTask(host, request);
    return { current, host, request, register };
  }

  function priorReservation(test: Awaited<ReturnType<typeof setup>>) {
    const { f, a, base } = test;
    const { address, namespace, taskQueue, registration } = f.ordinaryConfig;
    return () =>
      reserveTaskBackendOnHost(
        f.workspace,
        {
          schemaVersion: 2,
          projectId: a.projectId,
          taskId: a.taskId,
          backend: 'temporal',
          cardName: 'one.md',
          origin: digest(readFileSync(join(f.workspace, a.card))),
          startAdmission: f.input.startAdmission,
          route: { address, namespace, taskQueue },
        },
        { registration, authority: base.source, preparation: f.input.admission.preparation },
      );
  }

  const actualSdk = vi.importActual<typeof temporalClient>('@temporalio/client');

  function trialQueue() {
    return 'aw-prepared-trial-' + randomBytes(16).toString('hex');
  }

  // Frozen pre-report snapshot layout (79f722c). Paths, inode, signatures and
  // hashes must belong to this fixture. Never use today's admission writer or
  // remove evidence from a current reservation to manufacture an old one.
  async function writeHistoricalPreparation(
    t: Awaited<ReturnType<typeof setup>>,
    identity: string,
    fingerprint: string,
    phase: 'reserved' | 'sent' | 'recorded',
  ) {
    const { base, f, a } = t;
    const directory = hostPreparationDirectory(base.directory, a.projectId, a.taskId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const checked = t.inspect();
    const preparation = { version: 3, policy: checked.policy, origin: checked.origin };
    const binding = { ...base.scope, threadId: f.threadId, workspace: f.workspace };
    const observed = base.source.read(f.transcript);
    const prefix = { sha256: digest(observed.bytes), bytes: observed.bytes.length };
    const initial = {
      preparation,
      binding,
      transcript: f.transcript,
      identity: observed.identity,
      prefix,
      reservation: null,
      mayHaveSent: false,
      receipt: null,
    };
    function write(index: number, previous: string | null, state: unknown) {
      const bytes = Buffer.from(JSON.stringify({ previous, state }));
      const name = index + '-' + digest(bytes);
      pinPreparedTask(f.home, preparedOwner(directory, preparation), name, index === 0);
      writeFileSync(join(directory, name), bytes, { mode: 0o600 });
      writeFileSync(directory + '.head', name, { mode: 0o600 });
      return name;
    }
    const first = write(0, null, initial);
    const consent = checked.verify(await t.approve(), prefix);
    const nonce = randomBytes(32).toString('hex');
    const reservation = {
      startNonce: nonce,
      admission: f.input.startAdmission,
      dispatch: { ...checked.dispatch, consent },
    };
    const reserved = write(1, first, { ...initial, reservation });
    if (phase !== 'reserved') {
      const assignment = fixedAssignment(
        { directory: base.directory, identity, fingerprint },
        binding,
        reservation,
        reserved,
      );
      const sent = { ...initial, reservation, mayHaveSent: true, assignment };
      const decision = write(2, reserved, sent);
      if (phase === 'recorded')
        write(3, decision, { ...sent, origin: { decision, runId: 'original' } });
    }
    return { nonce, revoke: revocationPreview(binding).revoke };
  }

  async function trialFixture(
    template: boolean,
    address = '127.0.0.1:7233',
    taskQueue = trialQueue(),
    historical?: 'reserved' | 'sent' | 'recorded',
  ) {
    const test = await setup(template, 0, { address, namespace: 'default', taskQueue });
    const { open, approve, base, preparation } = test;
    const fingerprint = 'a'.repeat(64);
    async function enroll() {
      const { revoke } = open().registerPreparation();
      await approve();
      return { revoke, nonce: open().reserve() };
    }
    const { revoke, nonce } =
      historical === undefined
        ? await enroll()
        : await writeHistoricalPreparation(test, taskQueue, fingerprint, historical);
    const { service, rights, projects } = await trialService(test, template);
    function reopen(client: Client, actor = fingerprint) {
      return service(client).preparedTrial({ ...base, preparation }, actor);
    }
    return { ...test, taskQueue, revoke, nonce, reopen, rights, projects };
  }

  async function trialService(t: Awaited<ReturnType<typeof setup>>, template: boolean) {
    const { base } = t;
    const taskQueue = t.f.config.taskQueue;
    const registration = template ? t.f.config.registration : t.f.ordinaryConfig.registration;
    const fingerprint = 'a'.repeat(64);
    const rights = vi.fn(() => [
      { fingerprint, projectId: 'neutral', start: true, terminate: false },
    ]);
    const sdk = await actualSdk;
    const projects: { registration: LocalProjectRegistration; authority: typeof base.source }[] = [
      { registration, authority: base.source },
    ];
    function service(client: Client) {
      const real = client instanceof sdk.Client;
      transport.lazy.mockImplementation((options: temporalClient.ConnectionOptions) =>
        real
          ? sdk.Connection.lazy(options)
          : {
              options,
              close: transport.close,
              withDeadline: async (_time: number, run: () => Promise<unknown>) => run(),
            },
      );
      transport.trial.mockImplementation((options: temporalClient.ClientOptions) =>
        options.identity === undefined ? undefined : real ? new sdk.Client(options) : client,
      );
      return createTaskDispatchService({
        tls: {},
        client,
        taskQueue,
        root: base.directory,
        projects,
        rights,
      });
    }
    return { service, fingerprint, rights, projects };
  }

  function trialReaderTls() {
    const directory = realpathSync(mkdtempSync(join(os.tmpdir(), 'aw-read-tls-')));
    roots.push(directory);
    const readTls = {
      ca: join(directory, 'ca'),
      cert: join(directory, 'cert'),
      key: join(directory, 'key'),
    };
    for (const [name, path] of Object.entries(readTls))
      writeFileSync(path, name === 'ca' ? name : 'reader-' + name, { mode: 0o600 });
    return readTls;
  }

  async function verifiedTrialFixture(template = false, successor = false) {
    const taskQueue = trialQueue();
    const t = await verifiedFixture(template, taskQueue, undefined, trialReaderTls(), successor);
    const { revoke } = t.openVerified().registerVerifiedPreparation();
    await t.approve();
    const nonce = successor
      ? await hostStartAdmission({
          ...t.base,
          preparation: t.preparation,
          currentInstance: t.current,
          reservedExecutors: () => [{ id: 'one', binding: t.f.input.startAdmission }],
        }).reserveVerified(t.deadline())
      : await t.reserve();
    const { service, fingerprint, rights, projects } = await trialService(t, template);
    const config = template ? t.f.config : t.f.ordinaryConfig;
    function reopen(
      client: Client,
      actor = fingerprint,
      files = t.state.temporalTls,
      recovery?: ReturnType<typeof recoveryAuthority>['authority'],
    ) {
      return service(client).verifiedTrial(
        { ...t.base, preparation: t.preparation, currentInstance: t.current },
        actor,
        files,
        recovery,
      );
    }
    return { ...t, taskQueue, revoke, nonce, reopen, config, rights, projects };
  }

  it('refuses a legacy reservation before a prepared chat has been enrolled', async () => {
    const t = await verifiedFixture(false, trialQueue(), undefined, undefined, true);
    await expect(priorReservation(t)()).rejects.toThrow('task-prepared-host-required');
  });

  it.each(['direct', 'absent', 'delegated'])(
    'показывает сводку из закреплённого чата и проверяет происхождение публикации %s',
    async (publication) => {
      const taskQueue = trialQueue();
      const t = await verifiedFixture(false, taskQueue, undefined, trialReaderTls(), true);
      const { f } = t;
      const { transcript, threadId, workspace } = f;
      const checkout = join(f.root, 'active-checkout');
      mkdirSync(checkout, { mode: 0o700 });
      const issuer = t.base.source.issuer;
      const header = pinnedDesktopHeader(threadId, workspace);
      writeFileSync(transcript, desktopLine(header));
      function appendTurn(text: string, turnId: string) {
        const first = readFileSync(transcript, 'utf8').split('\n').length;
        const { started, context, user, delivery } = desktopTurn(threadId, turnId, checkout, text);
        appendFileSync(transcript, [started, context, user, delivery].map(desktopLine).join(''));
        return { transcript, turnId, user: { line: first + 2, sha256: digest(desktopLine(user)) } };
      }
      vi.spyOn(process, 'cwd').mockReturnValue(checkout);
      const source = pinnedPreparedTaskSource(
        f.store,
        issuer,
        desktopPin(issuer.owner, threadId, transcript, header, workspace, checkout),
      );
      const initial = appendTurn(
        taskStartConsentText({
          workspace,
          target: t.base.scope.target,
          card: f.admitted.admission.card,
          previous: null,
        }),
        'prepared-start-turn',
      );
      const admitted = await prepareTaskStartAdmission(
        f.ordinaryConfig.registration,
        {
          issue: () => source.issue(initial),
          verify: async (binding) => source.verifyPrincipal(binding),
        },
        {
          preparation: f.input.admission.preparation,
          previous: null,
          human: [human],
          inapplicable: [],
        },
      );
      const value = { ...f.input, startAdmission: admitted.ref };
      const { scope, preview } = inspectPreparedChatScope(source, transcript, t.base.scope, value);
      let primary = initial;
      const host = {
        ...t.base,
        source,
        scope,
        currentInstance: t.current,
        preparation: { readInput: () => value, consent: () => ({ source: primary }) },
        authorize: () => admitted.ref,
        reservedExecutors: () => [{ id: 'one', binding: admitted.ref }],
      };
      const { client, start, runId } = trialClient(
        { ...t, taskQueue, nonce: '' },
        'PreparedLocalTaskWorkflowV2',
        '12345678-1234-4234-8234-123456789abc',
      );
      const { service, fingerprint } = await trialService(t, false);
      const sender = service(client);
      const common = {
        workflowId: scope.target.workflowId,
        inputHash: digest(JSON.stringify(value)),
      };
      async function exchange(request: PreparedChatRequest, handle = source) {
        const input = new PassThrough();
        const output = new PassThrough();
        const [, reply] = await Promise.all([
          sender.preparedChat(
            { ...host, source: handle },
            fingerprint,
            t.state.temporalTls,
            { input, output },
            t.deadline(),
          ),
          requestPreparedChat({ input: output, output: input }, request),
        ]);
        return reply;
      }
      expect(await exchange({ ...common, action: 'preview' }, { ...source })).toMatchObject({
        status: 'refused',
      });
      expect(await exchange({ ...common, action: 'preview' })).toMatchObject({
        status: 'preview',
        ...preview,
      });
      const request = { ...common, action: 'start' as const, previewDigest: preview.previewDigest };
      if (publication !== 'direct') {
        const turnId = 'display-turn';
        const { started, context } = desktopTurn(threadId, turnId, checkout, 'Текст');
        const display = {
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            thread_id: threadId,
            turn_id: turnId,
            item: {
              type: 'AgentMessage',
              phase: 'final_answer',
              content: [{ type: 'Text', text: preview.publicationText }],
            },
          },
        };
        started.payload.turn_attribution.turn_trigger = 'agent';
        appendFileSync(
          transcript,
          [...(publication === 'delegated' ? [started] : []), context, display]
            .map(desktopLine)
            .join(''),
        );
        primary = appendTurn(preview.approvalText, 'approval-turn');
        expect(await exchange(request)).toMatchObject({ status: 'refused' });
        expect(start).not.toHaveBeenCalled();
        return;
      }
      f.show(preview.publicationText);
      primary = appendTurn(
        '<send_user_message_question_reply>' +
          preview.approvalText +
          '</send_user_message_question_reply>',
        'ui-turn',
      );
      expect(await exchange(request)).toMatchObject({ status: 'refused' });
      expect(start).not.toHaveBeenCalled();
      primary = appendTurn(preview.approvalText, 'approval-turn');
      expect(await exchange(request)).toMatchObject({ status: 'accepted', runId });
      expect(start).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])('serves the enrolled chat over private pipes (%s)', async (template) => {
    const taskQueue = trialQueue();
    const t = await verifiedFixture(template, taskQueue, undefined, trialReaderTls(), true);
    const { client, start, runId } = trialClient(
      { ...t, taskQueue, nonce: '' },
      'PreparedLocalTaskWorkflowV2',
      '12345678-1234-4234-8234-123456789abc',
    );
    const { service, fingerprint, rights } = await trialService(t, template);
    const sender = service(client);
    const host = {
      ...t.base,
      preparation: t.preparation,
      currentInstance: t.current,
      reservedExecutors: () => [{ id: 'one', binding: t.f.input.startAdmission }],
    };
    const workflowId = host.scope.target.workflowId;
    const inputHash = digest(JSON.stringify(t.value));
    async function exchange(request: PreparedChatRequest, deadline = t.deadline()) {
      const input = new PassThrough();
      const output = new PassThrough();
      const [, result] = await Promise.all([
        sender.preparedChat(host, fingerprint, t.state.temporalTls, { input, output }, deadline),
        requestPreparedChat({ input: output, output: input }, request),
      ]);
      return result;
    }
    const chatRoot = realpathSync(mkdtempSync(join(os.tmpdir(), 'aw-prepared-chat-')));
    roots.push(chatRoot);
    async function runCli(request: PreparedChatRequest) {
      const flags = [
        '--prepared-host',
        '--workflow-id',
        request.workflowId,
        '--input-hash',
        request.inputHash,
      ];
      if (request.action === 'start') {
        flags.push('--preview-digest', request.previewDigest);
        if (request.templateApproval) {
          const ref = join(chatRoot, 'approval-ref.json');
          writeFileSync(ref, JSON.stringify(request.templateApproval), { mode: 0o600 });
          flags.push('--template-approval', ref);
        }
      }
      const entry = fileURLToPath(new URL('../../cli/entry.mjs', import.meta.url));
      const child = spawn(process.execPath, [entry, 'task-chat', request.action, ...flags], {
        cwd: chatRoot,
        env: { PATH: process.env.PATH },
        stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
        timeout: 10000,
      });
      const done = once(child, 'close');
      const output: Buffer[] = [];
      const errors: Buffer[] = [];
      child.stdout!.on('data', (bytes: Buffer) => output.push(bytes));
      child.stderr!.on('data', (bytes: Buffer) => errors.push(bytes));
      const [exit] = await Promise.all([
        done,
        sender.preparedChat(
          host,
          fingerprint,
          t.state.temporalTls,
          {
            input: child.stdio[4] as Readable,
            output: child.stdio[3] as Writable,
          },
          t.deadline(),
        ),
      ]);
      expect(exit, Buffer.concat([...output, ...errors]).toString()).toEqual([0, null]);
      return JSON.parse(Buffer.concat(output).toString()) as PreparedChatResult;
    }
    const preview = { action: 'preview' as const, workflowId, inputHash };
    expect(await exchange(preview, new Date(0))).toMatchObject({ status: 'refused' });
    expect(await runCli(preview)).toMatchObject({
      status: 'preview',
      ...t.preview,
      revoke: t.open().preview().revoke,
    });
    expect(t.read().state.reservation).toBeNull();
    await t.approve();
    expect(await exchange({ ...preview, inputHash: '0'.repeat(64) })).toMatchObject({
      status: 'refused',
    });
    expect(await exchange({ ...preview, workflowId: 'aw/task/neutral/two' })).toMatchObject({
      status: 'refused',
    });
    const request = {
      ...preview,
      action: 'start' as const,
      previewDigest: t.preview.previewDigest,
      ...(template && { templateApproval: t.preparation.consent().signature! }),
    };
    expect(await exchange({ ...request, previewDigest: '0'.repeat(64) })).toMatchObject({
      status: 'refused',
    });
    expect(
      await exchange({ ...request, templateApproval: { bytes: 42, sha256: 'f'.repeat(64) } }),
    ).toMatchObject({ status: 'refused' });
    expect(start).not.toHaveBeenCalled();
    const accepted = await runCli(request);
    expect(accepted).toMatchObject({
      status: 'accepted',
      workflowId,
      runId,
      receipt: t.read().names.at(-1),
    });
    expect(await exchange(request)).toMatchObject({ status: 'unknown' });
    rights.mockReturnValue([]);
    expect(await exchange(request)).toMatchObject({ status: 'unknown' });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'sends one pinned TLS trial and reconciles after loss of operator authority (%s)',
    async (template) => {
      const t = await verifiedTrialFixture(template);
      const { client, start, runId } = trialClient(t);
      const sender = t.reopen(client);
      const result = await sender.send(t.nonce, t.deadline());
      const { assignment, reservation } = t.read().state;
      expect(result.runId).toBe(runId);
      expect(assignment).toMatchObject({
        kind: 'prepared-task-assignment/2',
        instance: reservation!.instance!.binding,
      });
      expect(assignment!.options.args[0]).toMatchObject({
        instance: reservation!.instance!.binding,
      });
      expect(start).toHaveBeenCalledTimes(1);
      expect(transport.lazy).toHaveBeenCalledWith(trialOptions(t).connection);
      await expect(sender.send(t.nonce, t.deadline())).rejects.toThrow(/unknown/);
      t.state.operators = [];
      t.open().accept(t.f.agree(t.revoke, 'withdraw'));
      const reopened = t.reopen(client);
      const rights = t.rights();
      t.rights.mockReturnValue([]);
      expect(await reopened.inspect(t.nonce)).toMatchObject({
        runId,
        revoked: true,
        receipt: null,
      });
      expect(transport.lazy).toHaveBeenLastCalledWith({
        ...trialOptions(t).connection,
        tls: dispatchClient.temporalClientTls(t.state.entries[0]!.registration.temporalReadTls!),
      });
      await expect(reopened.record(t.nonce)).rejects.toThrow(/unknown/);
      t.rights.mockReturnValue(rights);
      const recorded = await reopened.record(t.nonce);
      expect(recorded).toMatchObject({ runId, revoked: true });
      expect(recorded.receipt).toEqual(expect.any(String));
      expect(await reopened.inspect(t.nonce)).toEqual(recorded);
      expect(start).toHaveBeenCalledTimes(1);
    },
  );

  function recoveryAuthority(hostId: string, projectId: string) {
    const decision = {
      hostId,
      projectId,
      policyOwner: 'owner',
      decisionId: 'first',
      recoveryOperators: [] as string[],
    };
    const actor = vi.fn(() => 'operator');
    const current = vi.fn(() => decision);
    return { decision, actor, current, authority: { authenticatedActor: actor, current } };
  }

  it.each(['owner', 'operator'])(
    'recovers the original verified Run as the current %s without restoring start',
    async (role) => {
      const t = await verifiedTrialFixture();
      const { client, start, runId } = trialClient(t);
      const sender = t.reopen(client);
      await sender.send(t.nonce, t.deadline());
      const assignment = t.read().state.assignment;
      t.rights.mockReturnValue([]);
      const auth = recoveryAuthority(t.state.hostId, t.a.projectId);
      const recover = () =>
        t.reopen(client, 'b'.repeat(64), undefined, auth.authority).recover(t.nonce);
      await expect(sender.recover(t.nonce)).rejects.toThrow(/unknown/);
      await expect(recover()).rejects.toThrow(/unknown/);
      t.state.operators = [];
      unlinkSync(t.state.temporalTls.key);
      t.open().accept(t.f.agree(t.revoke, 'withdraw'));
      auth.decision.policyOwner = 'successor';
      auth.decision.decisionId = 'second';
      auth.actor.mockReturnValue(role === 'owner' ? 'successor' : 'delegate');
      if (role === 'operator') auth.decision.recoveryOperators.push('delegate');
      const recorded = await recover();
      expect(recorded).toMatchObject({
        runId,
        revoked: true,
        recovery: {
          version: 1,
          decision: {
            decisionId: auth.decision.decisionId,
            policyOwner: auth.decision.policyOwner,
          },
          actor: auth.actor(),
          role,
        },
      });
      expect(recorded.receipt).toEqual(expect.any(String));
      expect(t.read().state.assignment).toEqual(assignment);
      expect(recorded.recovery!.decision).not.toHaveProperty('recoveryOperators');
      expect(t.read().state.origin?.recovery).toEqual({
        ...recorded.recovery,
        decision: auth.decision,
      });
      auth.actor.mockReturnValue('next');
      auth.decision.policyOwner = 'next';
      auth.decision.decisionId = 'third';
      expect(await recover()).toEqual(recorded);
      expect(await sender.inspect(t.nonce)).toEqual(recorded);
      await expect(sender.record(t.nonce)).rejects.toThrow(/unknown/);
      await expect(sender.send(t.nonce, t.deadline())).rejects.toThrow();
      expect(start).toHaveBeenCalledOnce();
    },
  );

  it('rechecks the recovery decision and authenticated actor after network access', async () => {
    const t = await verifiedTrialFixture();
    const { client, history } = trialClient(t);
    await t.reopen(client).send(t.nonce, t.deadline());
    t.rights.mockReturnValue([]);
    const auth = recoveryAuthority(t.state.hostId, t.a.projectId);
    auth.decision.recoveryOperators.push('operator', 'other');
    const sender = t.reopen(client, undefined, undefined, auth.authority);
    const recover = () => sender.recover(t.nonce);
    history.mockClear();
    for (const patch of [
      { hostId: 'other' },
      { projectId: 'other' },
      { decisionId: '' },
      { policyOwner: '' },
      { recoveryOperators: ['operator', 'operator'] },
      { recoveryOperators: 'operator' },
      { operators: ['operator'] },
    ]) {
      auth.current.mockReturnValueOnce({ ...auth.decision, ...patch } as typeof auth.decision);
      await expect(recover()).rejects.toThrow(/unknown/);
    }
    expect(history).not.toHaveBeenCalled();
    const read = history.getMockImplementation()!;
    for (const mutate of [
      () => {
        auth.decision.recoveryOperators = [];
      },
      () => {
        auth.decision.policyOwner = 'successor';
      },
      () => {
        auth.decision.decisionId = 'changed';
      },
      () => {
        auth.actor.mockReturnValue('other');
      },
    ]) {
      history.mockImplementationOnce(async () => {
        mutate();
        return read();
      });
      await expect(recover()).rejects.toThrow(/unknown/);
      expect(t.read().state.origin).toBeUndefined();
      auth.decision.recoveryOperators = ['operator', 'other'];
    }
    await expect(sender.recover(t.nonce, 'foreign')).rejects.toThrow(/unknown/);
    expect(t.read().state.origin).toBeUndefined();
    await expect(recover()).resolves.toMatchObject({ runId: 'original' });
  });

  it('rejects malformed recovery evidence without losing the original withdrawal', async () => {
    const t = await verifiedTrialFixture();
    const { client } = trialClient(t);
    const auth = recoveryAuthority(t.state.hostId, t.a.projectId);
    auth.decision.recoveryOperators.push('operator');
    const sender = t.reopen(client, undefined, undefined, auth.authority);
    await sender.send(t.nonce, t.deadline());
    t.open().accept(t.f.agree(t.revoke, 'withdraw'));
    const recorded = await sender.recover(t.nonce);
    const directory = historyDirectory(t.base.directory);
    const head = directory + '.head';
    const original = join(directory, recorded.receipt!);
    const bytes = readFileSync(original);
    const recovery = t.read().state.origin!.recovery!;
    const decision = recovery.decision;
    for (const bad of [
      { ...recovery, extra: true },
      { ...recovery, version: 2 },
      { ...recovery, role: 'owner' },
      { ...recovery, actor: 'foreign' },
      { ...recovery, decision: { ...decision, projectId: 'foreign' } },
    ]) {
      const row = JSON.parse(bytes.toString()) as { state: { origin: { recovery: unknown } } };
      row.state.origin.recovery = bad;
      const changed = Buffer.from(JSON.stringify(row));
      const name = recorded.receipt!.split('-')[0] + '-' + digest(changed);
      renameSync(original, join(directory, name));
      writeFileSync(join(directory, name), changed);
      writeFileSync(head, name);
      expect(t.read().consistent).toBe(false);
      expect(t.open().status(null)).toMatchObject({
        unknown: true,
        hold: true,
        receipt: { mayHaveSent: true },
      });
      await expect(sender.inspect(t.nonce)).rejects.toThrow(/unknown/);
      renameSync(join(directory, name), original);
      writeFileSync(original, bytes);
      writeFileSync(head, recorded.receipt!);
    }
    expect(await sender.inspect(t.nonce)).toEqual(recorded);
    expect(t.open().status(null)).toMatchObject({ unknown: false, hold: true });
  });

  it('keeps recovery separate from v3 and preserves an ordinary receipt', async () => {
    const previous = await trialFixture(false);
    expect(previous.reopen(trialClient(previous).client)).not.toHaveProperty('recover');
    const t = await verifiedTrialFixture();
    const { client } = trialClient(t);
    const auth = recoveryAuthority(t.state.hostId, t.a.projectId);
    auth.actor.mockReturnValue('owner');
    const sender = t.reopen(client, undefined, undefined, auth.authority);
    await sender.send(t.nonce, t.deadline());
    const ordinary = await sender.record(t.nonce);
    t.rights.mockReturnValue([]);
    expect(await sender.recover(t.nonce)).toEqual(ordinary);
    expect(t.read().state.origin).not.toHaveProperty('recovery');
  });

  it('rejects mismatched TLS trial credentials, rights and cross-version evidence before sending', async () => {
    const t = await verifiedTrialFixture();
    const { client, start } = trialClient(t);
    const sender = t.reopen(client);
    const reservation = t.read().state.reservation!;
    const binding = reservation.instance!.binding;
    expect(() => assignedInstance(3, reservation)).toThrow();
    expect(() => assignedInstance(2, reservation)).toThrow();
    const missing = { ...reservation };
    delete missing.instance;
    expect(() => assignedInstance(4, missing)).toThrow();
    for (const patch of [
      { address: '127.0.0.1:1' },
      { hostId: 'foreign' },
      { generation: -1 },
      { generation: 1.5 },
      { namespace: 'other' },
      { taskQueue: 'other' },
      { certSha256: 'wrong' },
      { extra: 1 },
    ]) {
      expect(() =>
        assignedInstance(4, {
          ...reservation,
          instance: { binding: { ...binding, ...patch }, progress: reservation.instance!.progress },
        }),
      ).toThrow();
    }
    const files = t.state.temporalTls;
    const reader = t.state.entries[0]!.registration.temporalReadTls!;
    for (const foreign of [{ ...files, ca: reader.cert }, reader]) {
      await expect(
        t.reopen(client, undefined, foreign).send(t.nonce, t.deadline()),
      ).rejects.toThrow();
    }
    const original = readFileSync(files.cert);
    t.authorize.mockImplementationOnce(() => {
      writeFileSync(files.cert, 'foreign');
      return t.f.input.startAdmission;
    });
    await expect(sender.send(t.nonce, t.deadline())).rejects.toThrow();
    writeFileSync(files.cert, original);
    t.rights.mockReturnValue([]);
    await expect(sender.send(t.nonce, t.deadline())).rejects.toThrow(/not-authorized/);
    expect(t.read().state.mayHaveSent).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'checks registration after authorization for both send and record (verified %s)',
    async (verified) => {
      const t = verified ? await verifiedTrialFixture() : await trialFixture(false);
      const { client, start } = trialClient(t);
      const sender = t.reopen(client);
      const send = () => sender.send(t.nonce, new Date(Date.now() + 30000));
      const state = () => readPreparedHistory(historyDirectory(t.base.directory)).state;
      const rights = t.rights();
      const path = t.a.registration.path;
      function remove() {
        renameSync(path, path + '.saved');
        return rights;
      }
      t.rights.mockImplementationOnce(remove);
      await expect(send()).rejects.toThrow();
      expect(start).not.toHaveBeenCalled();
      expect(state().mayHaveSent).toBe(false);
      renameSync(path + '.saved', path);
      t.rights.mockReturnValueOnce(rights).mockReturnValueOnce([]);
      await expect(send()).rejects.toThrow();
      expect(start).not.toHaveBeenCalled();
      expect(state().mayHaveSent).toBe(false);
      await send();
      t.rights.mockReturnValueOnce(rights).mockImplementationOnce(remove);
      await expect(sender.record(t.nonce)).rejects.toThrow(/unknown/);
      expect(state().origin).toBeUndefined();
      renameSync(path + '.saved', path);
      const legacy = join(t.base.directory, digest(t.base.scope.target.workflowId) + '.sending');
      t.rights.mockReturnValueOnce(rights).mockImplementationOnce(() => {
        writeFileSync(legacy, 'conflicting send');
        return rights;
      });
      await expect(sender.record(t.nonce)).rejects.toThrow(/unknown/);
      expect(state().origin).toBeUndefined();
      unlinkSync(legacy);
      expect((await sender.record(t.nonce)).receipt).toEqual(expect.any(String));
      expect(start).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    'checks policy and card after the last authority callback (verified %s)',
    async (verified) => {
      const t = verified ? await verifiedTrialFixture() : await trialFixture(false);
      const { client, start } = trialClient(t);
      const sender = t.reopen(client);
      const rights = t.rights();
      const path = join(t.f.workspace, t.a.card);
      const original = readFileSync(path);
      for (const change of [
        () => t.write({ ...t.policy, newTasks: 'blocked' }),
        () => writeFileSync(path, 'changed after preparation'),
      ]) {
        let armed = false;
        if ('current' in t)
          t.current.mockImplementation(() => {
            if (armed) change();
            return t.state;
          });
        t.rights.mockReturnValueOnce(rights).mockImplementationOnce(() => {
          armed = true;
          if (!('current' in t)) change();
          return rights;
        });
        await expect(sender.send(t.nonce, new Date(Date.now() + 30000))).rejects.toThrow();
        expect(start).not.toHaveBeenCalled();
        expect(readPreparedHistory(historyDirectory(t.base.directory)).state.mayHaveSent).toBe(
          false,
        );
        t.write(t.policy);
        writeFileSync(path, original);
      }
    },
  );

  it('keeps the observation deadline through final preparation checks', async () => {
    const t = await verifiedTrialFixture();
    const { client, start } = trialClient(t);
    const sender = t.reopen(client);
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      onJournalRead(join(t.f.workspace, t.a.card), () => vi.advanceTimersByTime(31000));
      await expect(sender.send(t.nonce, t.deadline())).rejects.toThrow();
      expect(t.read().state.mayHaveSent).toBe(false);
      expect(start).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks the pinned operator after sender authorization before the decision', async () => {
    const t = await verifiedTrialFixture();
    const { client, start } = trialClient(t);
    const sender = t.reopen(client);
    const rights = t.rights();
    t.rights.mockImplementationOnce(() => {
      t.state.operators = [];
      return rights;
    });
    await expect(sender.send(t.nonce, t.deadline())).rejects.toThrow();
    expect(t.read().state.mayHaveSent).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it('checks the registered reader after sender authorization before the decision', async () => {
    const t = await verifiedTrialFixture();
    const { client, start } = trialClient(t);
    const sender = t.reopen(client);
    const rights = t.rights();
    t.rights.mockReturnValueOnce(rights).mockImplementationOnce(() => {
      unlinkSync(t.state.entries[0]!.registration.temporalReadTls!.cert);
      return rights;
    });
    await expect(sender.send(t.nonce, t.deadline())).rejects.toThrow();
    expect(t.read().state.mayHaveSent).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it('rejects a change of read credentials during verified reconciliation', async () => {
    const t = await verifiedTrialFixture();
    const { client, history } = trialClient(t);
    const sender = t.reopen(client);
    await sender.send(t.nonce, t.deadline());
    const cert = t.state.entries[0]!.registration.temporalReadTls!.cert;
    const read = history.getMockImplementation()!;
    history.mockImplementationOnce(async () => {
      const result = await read();
      writeFileSync(cert, 'changed');
      return result;
    });
    await expect(sender.record(t.nonce)).rejects.toThrow(/unknown/);
    expect(t.read().state.origin).toBeUndefined();
  });

  type TrialFixture = Awaited<ReturnType<typeof trialFixture | typeof verifiedTrialFixture>>;
  type TrialClientFixture = Pick<TrialFixture, 'f' | 'base' | 'taskQueue' | 'nonce'> &
    ({ state: DispatchInstanceState } | { state?: never });
  function trialOptions(t: TrialClientFixture) {
    return {
      connection: {
        address: t.f.config.address,
        ...(t.state ? { tls: dispatchClient.temporalClientTls(t.state.temporalTls) } : {}),
        interceptors: [],
        channelArgs: { 'grpc.enable_retries': 0 },
      },
      workflow: {
        identity: t.taskQueue,
        namespace: 'default',
        interceptors: [],
        loadedDataConverter: { payloadConverter: defaultPayloadConverter, payloadCodecs: [] },
      },
    };
  }

  it('pins the prepared assignment before transport and never retries an interrupted call', async () => {
    const t = await trialFixture(false);
    const start = vi.fn(() => undefined);
    const client = {
      options: { namespace: 'default', identity: t.taskQueue },
      connection: {
        options: trialOptions(t).connection,
        withDeadline: () => {
          throw new Error('interrupted before SDK');
        },
      },
      workflow: { options: trialOptions(t).workflow, start },
    } as unknown as Client;
    expect(() => t.open().send(t.nonce, start)).toThrow(/trial-required/);
    await expect(t.reopen(client).send('wrong')).rejects.toThrow();
    await expect(t.reopen(client).send(t.nonce)).rejects.toThrow(/unknown/);
    expect(t.open().status(null)).toMatchObject({ mayHaveSent: true });
    transport.lazy.mockClear();
    await expect(t.reopen(client).send(t.nonce)).rejects.toThrow(/unknown/);
    expect(transport.lazy).not.toHaveBeenCalled();
    await expect(t.reopen(client).inspect(t.nonce)).rejects.toThrow(/unknown/);
    expect(start).not.toHaveBeenCalled();
  });

  function trialClient(
    t: TrialClientFixture,
    type = 'PreparedLocalTaskWorkflowV1',
    runId = 'original',
  ) {
    const workflowId = t.base.scope.target.workflowId;
    const taskQueue = t.taskQueue;
    const first = {
      workflowId,
      attempt: 1,
      firstExecutionRunId: runId,
      originalExecutionRunId: runId,
      identity: taskQueue,
      workflowType: { name: type },
      taskQueue: { name: taskQueue },
      input: { payloads: [] as ReturnType<typeof defaultPayloadConverter.toPayload>[] },
      memo: { fields: { agentWorkflowDispatch: defaultPayloadConverter.toPayload(t.nonce) } },
    };
    const history = vi.fn(async () => ({
      events: [
        {
          eventId: 1,
          eventTime: { seconds: 100, nanos: 0 },
          eventType: proto.temporal.api.enums.v1.EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED,
          workflowExecutionStartedEventAttributes: first,
        },
      ],
    }));
    const getHandle = vi.fn(() => ({
      describe: () => ({
        workflowId,
        runId,
        type,
        taskQueue,
        status: { name: 'RUNNING' },
        raw: {
          workflowExecutionInfo: {
            execution: { workflowId, runId },
            firstRunId: runId,
            type: { name: type },
            taskQueue,
            status: 1,
            startTime: { seconds: 100, nanos: 0 },
            historyLength: 1,
          },
        },
      }),
      fetchHistory: history,
    }));
    const start = vi.fn(
      async (
        _type: string,
        options: { args: unknown[]; memo: { agentWorkflowDispatch: string } },
      ) => {
        first.memo.fields.agentWorkflowDispatch = defaultPayloadConverter.toPayload(
          options.memo.agentWorkflowDispatch,
        );
        first.input.payloads = options.args.map((value) =>
          defaultPayloadConverter.toPayload(value),
        );
        return { firstExecutionRunId: runId };
      },
    );
    const client = {
      options: { namespace: 'default', identity: taskQueue },
      connection: {
        options: trialOptions(t).connection,
        withDeadline: async (_time: number, fn: () => Promise<unknown>) => fn(),
      },
      workflow: {
        options: trialOptions(t).workflow,
        start,
        getHandle,
        list: () => [{ workflowId, runId }],
      },
    } as unknown as Client;
    return { client, start, getHandle, history, first, runId };
  }

  it('checks sender queues before preview and rechecks historical reservations without losing revocation', async () => {
    const endpoint = queues({ AuditWorkflow: 'audit', ReviewWorkflow: 'audit.control' });
    await expect(setup(false, 0, undefined, endpoint)).rejects.toThrow('task-dispatch-role-queue');
    // Reproduce a reservation written before the sender checked queues.
    const module = await import('../../src/worker/hostQueues.js');
    const historical = vi
      .spyOn(module, 'hostQueues')
      .mockReturnValue({ names: [], readers: new Map(), finalization: [], pollers: [] });
    const t = await setup(false, 0, undefined, endpoint);
    const { revoke } = t.open().registerPreparation();
    await t.approve();
    const nonce = t.open().reserve();
    historical.mockRestore();
    const send = vi.fn(() => undefined);
    expect(() => t.open().preview()).toThrow('task-dispatch-role-queue');
    expect(() => t.open().reserve()).toThrow('task-dispatch-role-queue');
    expect(() => t.open().send(nonce, send)).toThrow('task-dispatch-role-queue');
    expect(send).not.toHaveBeenCalled();
    expect(t.open().status(null)).toMatchObject({ mayHaveSent: false });
    const { host, chat } = localChannel();
    const [, shown] = await Promise.all([
      t.open().receiveRevocation(host),
      requestStartRevocation(chat, { action: 'display' }, (message) => message.includes(revoke)),
    ]);
    expect(shown.state).toBe('preview');
    expect(t.open().accept(t.f.agree(revoke, 'withdraw'))).toMatchObject({ mayHaveSent: false });
  });

  it('checks sender queues across the bound projects after authorization only for a new submission', async () => {
    const t = await trialFixture(false);
    const { client, start, runId } = trialClient(t);
    const selected = t.projects[0]!;
    const extra = (projectId: string, finalizer: string) => ({
      ...selected,
      registration: {
        ...selected.registration,
        project: { ...t.f.input.admission.preparation.project, projectId },
        taskDispatch: queues({ AuditWorkflow: 'shared', FinalizationWorkflow: finalizer }),
      },
    });
    t.projects.push(selected);
    const ambiguous = t.reopen(client);
    t.projects.pop();
    await expect(ambiguous.send(t.nonce)).rejects.toThrow('task-dispatch-project');
    const second = extra('second', 'finish');
    const third = extra('third', 'other');
    t.projects.push(second, third);
    const sender = t.reopen(client);
    t.projects.splice(1);
    const allowed = t.rights();
    t.rights.mockImplementationOnce(() => {
      third.registration = extra('third', 'shared.control').registration;
      return [];
    });
    await expect(sender.send(t.nonce)).rejects.toThrow('task-dispatch-not-authorized');
    third.registration = extra('third', 'other').registration;
    t.rights.mockImplementationOnce(() => {
      third.registration = extra('third', 'shared.control').registration;
      return allowed;
    });
    await expect(sender.send(t.nonce)).rejects.toThrow('task-dispatch-role-queue');
    third.registration = extra('third', 'finish').registration;
    await expect(sender.send(t.nonce)).rejects.toThrow('task-dispatch-role-queue');
    third.registration = extra('second', 'other').registration;
    await expect(sender.send(t.nonce)).rejects.toThrow('task-dispatch-project');
    expect(transport.lazy).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(t.open().status(null)).toMatchObject({ mayHaveSent: false });
    third.registration = extra('third', 'other').registration;
    await expect(sender.send(t.nonce)).resolves.toMatchObject({ runId });
    third.registration = extra('third', 'finish').registration;
    await expect(sender.inspect(t.nonce)).resolves.toMatchObject({ runId });
    await expect(sender.record(t.nonce)).resolves.toMatchObject({ runId });
    expect(start).toHaveBeenCalledOnce();
  });

  function withdrawalCertificate(files: PrivateTlsFiles, reuse?: string) {
    const key = reuse
      ? ['-key', reuse]
      : [
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:prime256v1',
          '-nodes',
          '-keyout',
          files.key,
        ];
    execFileSync(
      'openssl',
      ['req', '-new', '-x509', ...key, '-subj', '/CN=withdrawal', '-days', '1', '-out', files.cert],
      { stdio: 'pipe' },
    );
    if (reuse) writeFileSync(files.key, readFileSync(reuse, 'utf8').replaceAll('\n', '\r\n'));
    chmodSync(files.key, 0o600);
  }

  async function withdrawalFixture(template = false) {
    const { deliverPreparedWithdrawal } = await import('../../src/worker/preparedWithdrawal.js');
    const t = await verifiedTrialFixture(template);
    const mock = trialClient(t);
    const sender = t.reopen(mock.client);
    await sender.send(t.nonce, t.deadline());
    const receipt = (await sender.record(t.nonce)).receipt!;
    const key = [t.f.workspace, t.a.projectId, t.a.taskId, receipt] as const;
    const tls = {
      ca: t.state.temporalTls.ca,
      cert: join(t.f.root, 'signal.pem'),
      key: join(t.f.root, 'signal.key'),
    };
    const reader = t.state.entries[0]!.registration.temporalReadTls!;
    withdrawalCertificate(tls);
    withdrawalCertificate(reader);
    const revoke = () => t.open().accept(t.f.agree(t.revoke, 'withdraw'));
    const send = (files = tls) => deliverPreparedWithdrawal(...key, files);
    type Event = proto.temporal.api.history.v1.IHistoryEvent;
    type Signal = proto.temporal.api.workflowservice.v1.ISignalWorkflowExecutionRequest;
    const { HistoryEvent } = proto.temporal.api.history.v1;
    const events: Event[] = (await mock.history()).events.map((event) =>
      HistoryEvent.fromObject(event),
    );
    const handle = mock.getHandle();
    const raw = handle.describe().raw;
    const history = vi.fn(async () => ({ events: [...events] }));
    transport.trial.mockImplementation(() => ({
      workflow: {
        ...mock.client.workflow,
        getHandle: () => ({
          fetchHistory: history,
          describe: () => ({
            raw: {
              workflowExecutionInfo: { ...raw.workflowExecutionInfo, historyLength: events.length },
            },
          }),
        }),
      },
    }));
    const signal = vi.fn(async (request: Signal) => {
      events.push(
        HistoryEvent.fromObject({
          eventId: events.length + 1,
          eventTime: { seconds: 101, nanos: 0 },
          eventType: proto.temporal.api.enums.v1.EventType.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED,
          workflowExecutionSignaledEventAttributes: {
            identity: request.identity,
            signalName: request.signalName,
            requestId: request.requestId,
            input: request.input,
          },
        }),
      );
    });
    transport.lazy.mockClear().mockImplementation((options: unknown) => ({
      options,
      close: transport.close,
      workflowService: { signalWorkflowExecution: signal },
      withDeadline: async (_deadline: number, run: () => Promise<unknown>) => run(),
    }));
    return { t, mock, key, revoke, send, reader, tls, events, history, signal };
  }

  it('rejects withdrawal delivery with a reissued reader key or a mismatched pair before recording intent', async () => {
    const { t, tls, reader, revoke, send, signal } = await withdrawalFixture();
    revoke();
    const other = { ca: tls.ca, cert: tls.cert + '.other', key: tls.key + '.other' };
    withdrawalCertificate(other);
    const original = readFileSync(reader.key);
    writeFileSync(reader.key, readFileSync(other.key));
    expect(await send()).toBe('unknown');
    writeFileSync(reader.key, original);
    expect(await send({ ...tls, cert: other.cert })).toBe('unknown');
    withdrawalCertificate(tls, reader.key);
    expect(readFileSync(tls.cert)).not.toEqual(readFileSync(reader.cert));
    expect(readFileSync(tls.key)).not.toEqual(original);
    expect(await send()).toBe('unknown');
    expect(signal).not.toHaveBeenCalled();
    expect(t.read().state.withdrawalIntent).toBeUndefined();
  });

  it.each([false, true])(
    'allows withdrawal delivery after loss of the consent copy before capture (template %s)',
    async (template) => {
      const { t, revoke, send, signal, key } = await withdrawalFixture(template);
      revoke();
      const consent = join(historyDirectory(t.base.directory) + '.report', 'consent');
      renameSync(consent, join(t.f.root, 'lost-consent'));
      expect(await send()).toBe('received');
      expect(await send()).toBe('received');
      expect(signal).toHaveBeenCalledOnce();
      await expect(capturePreparedRun(...key)).rejects.toThrow();
    },
  );

  it.each([false, true])(
    'allows withdrawal delivery after loss of the saved start event while refusing a changed live event (template %s)',
    async (template) => {
      const { t, revoke, send, signal, key, events } = await withdrawalFixture(template);
      await capturePreparedRun(...key);
      revoke();
      const start = join(
        historyDirectory(t.base.directory) + '.events',
        t.read().state.events!.start.sha256,
      );
      renameSync(start, join(t.f.root, 'lost-start'));
      const first = events[0]!;
      events[0] = { ...first, taskId: first.eventId! };
      expect(await send()).toBe('unknown');
      expect(signal).not.toHaveBeenCalled();
      events[0] = first;
      expect(await send()).toBe('received');
      expect(await send()).toBe('received');
      expect(signal).toHaveBeenCalledOnce();
      expect(readPreparedRetention(...key, 0).status).toBe('unknown');
    },
  );

  it('delivers an accepted withdrawal once to the recorded Run and reconciles a lost reply', async () => {
    const { t, mock, revoke, send, tls, reader, signal } = await withdrawalFixture();
    expect(await send()).toBe('unknown');
    expect(transport.lazy).not.toHaveBeenCalled();
    revoke();
    expect(await send(reader)).toBe('unknown');
    expect(await send({ ...tls, key: reader.key })).toBe('unknown');
    expect(await send({ ...tls, ca: tls.cert })).toBe('unknown');
    expect(signal).not.toHaveBeenCalled();
    const receive = signal.getMockImplementation()!;
    signal.mockImplementationOnce(async (request) => {
      expect(t.read().state.withdrawalIntent).toBeDefined();
      await receive(request);
      throw Error('reply lost');
    });
    expect(await send()).toBe('received');
    const { state, names, decision } = t.read();
    const command = {
      version: 1,
      workflowId: t.base.scope.target.workflowId,
      runId: mock.runId,
      reservation: names[names.indexOf(decision!) - 1],
      startNonce: t.nonce,
      withdrawalSha256: digest(JSON.stringify(state.receipt)),
    };
    expect(state.withdrawalIntent).toEqual(command);
    expect(signal).toHaveBeenCalledWith({
      namespace: 'default',
      workflowExecution: { workflowId: command.workflowId, runId: mock.runId },
      identity: 'preparedWithdrawalV1',
      signalName: 'preparedWithdrawalV1',
      requestId: digest(JSON.stringify(command)),
      input: { payloads: [defaultPayloadConverter.toPayload(command)] },
    });
    unlinkSync(tls.key);
    expect(await send()).toBe('received');
    expect(signal).toHaveBeenCalledOnce();
    expect(mock.start).toHaveBeenCalledOnce();
  });

  it('keeps an uncertain withdrawal on hold across concurrent checks and a missing signal', async () => {
    const { t, revoke, send, signal } = await withdrawalFixture();
    revoke();
    signal.mockImplementation(async () => {});
    expect(await Promise.all([send(), send()])).toEqual(['unknown', 'unknown']);
    expect(await send()).toBe('unknown');
    expect(signal).toHaveBeenCalledOnce();
    expect(t.read().state.withdrawalIntent).toBeDefined();
  });

  it('rechecks withdrawal registration around both network observations', async () => {
    const { t, revoke, send, signal, history } = await withdrawalFixture();
    revoke();
    const path = t.a.registration.path;
    const read = history.getMockImplementation()!;
    history.mockImplementationOnce(async () => {
      renameSync(path, path + '.old');
      return read();
    });
    expect(await send()).toBe('unknown');
    expect(signal).not.toHaveBeenCalled();
    renameSync(path + '.old', path);
    const receive = signal.getMockImplementation()!;
    signal.mockImplementationOnce(async (request) => {
      await receive(request);
      renameSync(path, path + '.old');
    });
    expect(await send()).toBe('unknown');
    renameSync(path + '.old', path);
    expect(await send()).toBe('received');
    expect(signal).toHaveBeenCalledOnce();
  });

  it('rechecks the withdrawal delivery key after opening its channel', async () => {
    const { t, revoke, send, signal, tls } = await withdrawalFixture();
    revoke();
    const open: (options: unknown) => unknown = transport.lazy.getMockImplementation()!;
    transport.lazy.mockImplementationOnce(open).mockImplementationOnce((options) => {
      renameSync(tls.key, tls.key + '.old');
      return open(options);
    });
    expect(await send()).toBe('unknown');
    expect(signal).not.toHaveBeenCalled();
    expect(t.read().state.withdrawalIntent).toBeUndefined();
  });

  it('refuses withdrawal delivery after a torn intent and keeps both independent pins', async () => {
    const { t, revoke, send, signal } = await withdrawalFixture();
    revoke();
    const dir = historyDirectory(t.base.directory);
    const previous = readFileSync(dir + '.head');
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === dir + '.head') throw Error('interrupted advance');
      realFs.renameSync(from, to);
    });
    expect(await send()).toBe('unknown');
    rename.mockRestore();
    const next = readFileSync(dir + '.head.next', 'utf8');
    expect(readFileSync(dir + '.head')).toEqual(previous);
    expect(await send()).toBe('unknown');
    // Simulate rollback of the sender alone. Surviving independent pins
    // prevent reading the older decision as a new right to signal.
    renameSync(dir + '.head.next', dir + '.lost');
    renameSync(join(dir, next), dir + '.lost-snapshot');
    expect(await send()).toBe('unknown');
    expect(signal).not.toHaveBeenCalled();
  });

  it('rejects withdrawal delivery on a foreign signal or a rewritten intent', async () => {
    const { t, revoke, send, signal, events } = await withdrawalFixture();
    revoke();
    events.push(
      proto.temporal.api.history.v1.HistoryEvent.fromObject({
        eventId: 2,
        eventType: proto.temporal.api.enums.v1.EventType.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED,
        workflowExecutionSignaledEventAttributes: { signalName: 'other' },
      }),
    );
    expect(await send()).toBe('unknown');
    expect(signal).not.toHaveBeenCalled();
    events.pop();
    expect(await send()).toBe('received');
    const { hostJournal } = await import('../../src/worker/hostStartAdmission.js');
    const { names, state } = t.read();
    delete state.withdrawalIntent;
    hostJournal(historyDirectory(t.base.directory)).append(names, state, () => {}, false);
    expect(t.read().consistent).toBe(false);
    expect(await send()).toBe('unknown');
    expect(signal).toHaveBeenCalledOnce();
  });

  it('rejects malformed withdrawal delivery histories without erasing the original hold', async () => {
    const { t, revoke, send, key } = await withdrawalFixture();
    const { hostJournal } = await import('../../src/worker/hostStartAdmission.js');
    const dir = historyDirectory(t.base.directory);
    // Each copy models a different corrupted tail. No primary file is removed.
    function inspect(change: (s: ReturnType<typeof t.read>['state']) => void) {
      const copy = mkdtempSync(join(t.f.root, 'damaged-'));
      cpSync(dir, copy, { recursive: true });
      for (const suffix of ['.head', '.stop'])
        if (existsSync(dir + suffix)) cpSync(dir + suffix, copy + suffix);
      const journal = hostJournal(copy);
      const { state, names } = journal.read();
      change(state);
      journal.append(names, state, () => {}, false);
      return journal.read();
    }
    const invalid = {} as PreparedWithdrawal;
    expect(
      inspect((s) => {
        s.withdrawalIntent = invalid;
      }).consistent,
    ).toBe(false);
    revoke();
    expect(
      inspect((s) => {
        s.withdrawalIntent = invalid;
      }).consistent,
    ).toBe(false);
    const ref = { bytes: 1, sha256: digest('x') };
    const closed = {
      version: 2 as const,
      receipt: key[3],
      terms: { daysAfterClosure: 30, terms: 'test' },
      start: ref,
      end: ref,
      closure: { status: 2, historyLength: '6', closeTime: { seconds: '110', nanos: 0 } },
      heldHistory: [ref],
    };
    expect(
      inspect((s) => {
        s.events = closed;
      }).eventsConsistent,
    ).toBe(false);
    expect(await send()).toBe('received');
    for (const events of [
      { ...closed, version: 1 as const },
      { ...closed, end: null, closure: null },
      { ...closed, heldHistory: null as unknown as ArtifactRef[] },
    ]) {
      const result = inspect((s) => {
        s.events = events;
      });
      expect(result.eventsConsistent).toBe(false);
      expect(result.state.receipt).not.toBeNull();
    }
  });

  async function revokedReaderFixture(template: boolean) {
    const t = await verifiedTrialFixture(template);
    const mock = trialClient(t);
    const sender = t.reopen(mock.client);
    await sender.send(t.nonce, t.deadline());
    const receipt = (await sender.record(t.nonce)).receipt!;
    const workspace = t.f.workspace;
    const workflowId = t.base.scope.target.workflowId;
    const key = [workspace, t.a.projectId, t.a.taskId, receipt] as const;
    const route = parsePreparedTaskRegistration(t.config, workspace);
    const files = route.registration.temporalReadTls!;
    const expected = {
      status: 'incomplete',
      runId: mock.runId,
      receipt,
      revoked: true,
      revocation: { delivery: 'unknown' },
      executionStatus: 'RUNNING',
    };
    const read = () => readPreparedLocalTask(workspace, t.config, workflowId, 'result', receipt);
    const unknown = { status: 'unknown', reason: 'task-dispatch-origin-unknown', workflowId };
    t.state.operators = [];
    t.open().accept(t.f.agree(t.revoke, 'withdraw'));
    transport.lazy.mockClear();
    return { t, mock, workspace, workflowId, key, route, files, expected, read, unknown, receipt };
  }

  it.each([false, true])(
    'reads and captures a revoked verified Run with the reader certificate (template %s)',
    async (template) => {
      const { t, mock, workspace, workflowId, key, route, files, expected, read, receipt } =
        await revokedReaderFixture(template);
      await expect(read()).resolves.toMatchObject(expected);
      await expect(
        readDispatchedLocalTask(workspace, t.config, workflowId, 'status', undefined, receipt),
      ).resolves.toMatchObject(expected);
      await expect(
        selectPreparedTaskOrigin(workspace, route, workflowId, receipt),
      ).resolves.toMatchObject({ runId: mock.runId, revoked: true });
      const lines: string[] = [];
      expect(
        await runTemporalTaskChat(
          [
            'result',
            '--workflow-id',
            workflowId,
            '--start-receipt',
            receipt,
            '--temporal-registration',
            t.a.registration.path,
          ],
          workspace,
          (line) => lines.push(line),
          (line) => {
            throw Error(line);
          },
        ),
      ).toBe(1);
      expect(JSON.parse(lines[0]!)).toMatchObject(expected);
      await capturePreparedRun(...key);
      const readerCert = readFileSync(files.cert);
      expect(readerCert).not.toEqual(readFileSync(t.state.temporalTls.cert));
      for (const [options] of transport.lazy.mock.calls) {
        expect(options).toEqual({
          address: route.address,
          interceptors: [],
          channelArgs: { 'grpc.enable_retries': 0 },
          tls: {
            serverRootCACertificate: readFileSync(files.ca),
            clientCertPair: { crt: readerCert, key: readFileSync(files.key) },
          },
        });
      }
      expect(mock.start).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    'retains the captured Run when registration or reader certificate changes (template %s)',
    async (template) => {
      const { t, mock, key, files, read, unknown, receipt } = await revokedReaderFixture(template);
      await capturePreparedRun(...key);
      const readerCert = readFileSync(files.cert);
      const captureHead = readFileSync(historyDirectory(t.base.directory) + '.head');
      const history = mock.history.getMockImplementation()!;
      const registration = t.a.registration.path;
      mock.history.mockImplementationOnce(async () => {
        renameSync(registration, registration + '.saved');
        return history();
      });
      await expect(capturePreparedRun(...key)).rejects.toThrow();
      transport.lazy.mockClear();
      await expect(capturePreparedRun(...key)).rejects.toThrow();
      expect(transport.lazy).not.toHaveBeenCalled();
      expect(readPreparedRetention(...key, Date.now())).toMatchObject({ status: 'started' });
      renameSync(registration + '.saved', registration);
      mock.history.mockImplementationOnce(async () => {
        writeFileSync(files.cert, 'changed');
        return history();
      });
      await expect(read()).resolves.toEqual(unknown);
      mock.history.mockImplementationOnce(async () => {
        writeFileSync(files.cert, readerCert);
        return history();
      });
      await expect(capturePreparedRun(...key)).rejects.toThrow();
      expect(readFileSync(historyDirectory(t.base.directory) + '.head')).toEqual(captureHead);
      expect(readPreparedRetention(...key, Date.now())).toMatchObject({
        status: 'started',
        runId: mock.runId,
        receipt,
        retain: true,
      });
      expect(mock.start).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    'holds the captured Run on foreign history, foreign CA or missing reader key (template %s)',
    async (template) => {
      const { t, mock, key, files, read, unknown, receipt } = await revokedReaderFixture(template);
      await capturePreparedRun(...key);
      const captureHead = readFileSync(historyDirectory(t.base.directory) + '.head');
      const [payload] = mock.first.input.payloads;
      mock.first.input.payloads = [defaultPayloadConverter.toPayload({ foreign: true })];
      await expect(read()).resolves.toEqual(unknown);
      await expect(capturePreparedRun(...key)).rejects.toThrow();
      mock.first.input.payloads = [payload!];
      const root = readFileSync(files.ca);
      transport.lazy.mockClear();
      writeFileSync(files.ca, 'foreign');
      await expect(read()).resolves.toEqual(unknown);
      await expect(capturePreparedRun(...key)).rejects.toThrow();
      writeFileSync(files.ca, root);
      unlinkSync(files.key);
      await expect(read()).resolves.toEqual(unknown);
      await expect(capturePreparedRun(...key)).rejects.toThrow();
      expect(transport.lazy).not.toHaveBeenCalled();
      expect(readFileSync(historyDirectory(t.base.directory) + '.head')).toEqual(captureHead);
      expect(readPreparedRetention(...key, Date.now())).toMatchObject({
        status: 'started',
        runId: mock.runId,
        receipt,
        retain: true,
      });
      expect(mock.start).toHaveBeenCalledOnce();
    },
  );

  async function primaryFixture() {
    const t = await trialFixture(false);
    const mock = trialClient(t);
    const sender = t.reopen(mock.client);
    await sender.send(t.nonce);
    const { receipt } = await sender.record(t.nonce);
    const key = [t.f.workspace, t.a.projectId, t.a.taskId, receipt!] as const;
    const dir = historyDirectory(t.base.directory);
    const startTime = { seconds: 100, nanos: 0 };
    const closeTime = { seconds: 101, nanos: 1 };
    const first = {
      ...(await mock.history()).events[0]!,
      eventTime: startTime,
      workflowExecutionStartedEventAttributes: { ...mock.first, attempt: 1 },
    };
    const last = {
      eventId: 2,
      eventTime: closeTime,
      eventType: proto.temporal.api.enums.v1.EventType.EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED,
      workflowExecutionTerminatedEventAttributes: { reason: 'test' },
    };
    const events: unknown[] = [first];
    const info = {
      execution: { workflowId: mock.first.workflowId, runId: mock.runId },
      firstRunId: mock.runId,
      type: mock.first.workflowType,
      taskQueue: t.taskQueue,
      status: 1,
      startTime,
      historyLength: 1,
      closeTime: null as typeof closeTime | null,
    };
    const fetchHistory = vi.fn(async () => ({ events }));
    Object.assign(mock.client.workflow, {
      getHandle: () => ({
        fetchHistory,
        describe: async () => ({
          ...mock.getHandle().describe(),
          status: { name: info.status === 1 ? 'RUNNING' : 'TERMINATED' },
          raw: { workflowExecutionInfo: info },
        }),
      }),
    });
    function end() {
      events.push(last);
      Object.assign(info, { status: 5, historyLength: 2, closeTime });
    }
    return {
      t,
      mock,
      sender,
      key,
      dir,
      first,
      last,
      info,
      events,
      fetchHistory,
      end,
      readOwner: () =>
        readPreparedLocalTask(
          t.f.workspace,
          t.f.ordinaryConfig,
          mock.first.workflowId,
          'result',
          receipt!,
        ),
      capture: () => capturePreparedRun(...key),
      read: (now = 0) => readPreparedRetention(...key, now),
    };
  }

  it('reads the live report through the last millisecond without writing or trusting lost materials', async () => {
    const f = await primaryFixture();
    const summary = join(f.dir + '.report', 'summary');
    const consent = join(f.dir + '.report', 'consent');
    renameSync(consent, consent + '.saved');
    expect(await f.readOwner()).toMatchObject({
      status: 'incomplete',
      report: {
        complete: false,
        availability: { daysAfterClosure: 30 },
        issues: expect.arrayContaining(['Материалы подготовки неполны или недоступны.']) as unknown,
      },
    });
    renameSync(consent + '.saved', consent);
    renameSync(summary, summary + '.saved');
    expect(await f.readOwner()).toMatchObject({
      status: 'incomplete',
      report: { availability: { daysAfterClosure: 30 } },
    });
    const publication = join(f.dir + '.report', 'publication');
    renameSync(publication, publication + '.saved');
    expect(await f.readOwner()).toMatchObject({
      status: 'incomplete',
      report: { availability: null },
    });
    renameSync(summary + '.saved', summary);
    renameSync(publication + '.saved', publication);
    await f.capture();
    unlinkSync(summary);
    f.end();
    const requiredThroughMs = 101001 + 30 * 86400000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(requiredThroughMs);
    try {
      for (const required of [true, false]) {
        clock.mockReturnValue(requiredThroughMs + Number(!required));
        expect(await f.readOwner()).toMatchObject({
          status: 'incomplete',
          report: {
            executionEnd: { seconds: '101', nanos: 1 },
            availability: {
              daysAfterClosure: 30,
              guarantee: { required: true, requiredThroughMs: null },
              minimumWindow: { required, requiredThroughMs },
            },
          },
        });
      }
    } finally {
      clock.mockRestore();
    }
    await f.capture();
    const root = f.dir + '.events';
    const file = join(root, readdirSync(root)[0]!);
    unlinkSync(file);
    expect(await f.readOwner()).toMatchObject({
      status: 'incomplete',
      report: {
        availability: { daysAfterClosure: 30 },
        issues: expect.arrayContaining(['Сохранённые события неполны или повреждены.']) as unknown,
      },
    });
    expect(existsSync(file)).toBe(false);
    f.last.workflowExecutionTerminatedEventAttributes.reason = 'private conflict';
    expect(await f.readOwner()).toEqual({
      status: 'unknown',
      reason: 'task-dispatch-origin-unknown',
      workflowId: f.mock.first.workflowId,
    });
  });

  it('rejects a changed live snapshot and Reset on either read before any capture', async () => {
    const f = await primaryFixture();
    const get = f.mock.client.workflow.getHandle.bind(f.mock.client.workflow);
    for (const at of [1, 3]) {
      let count = 0;
      Object.assign(f.mock.client.workflow, {
        getHandle: () => {
          const handle = get(f.mock.first.workflowId);
          return {
            ...handle,
            describe: async () => {
              const description = await handle.describe();
              if (++count === at)
                Object.assign(description.raw, { workflowExtendedInfo: { resetRunId: 'other' } });
              return description;
            },
          };
        },
      });
      expect(await f.readOwner()).toMatchObject({ status: 'unknown' });
    }
    Object.assign(f.mock.client.workflow, { getHandle: get });
    f.fetchHistory
      .mockImplementationOnce(async () => ({ events: f.events }))
      .mockImplementationOnce(async () => {
        Object.assign(f.first, { version: 2 });
        return { events: f.events };
      });
    expect(await f.readOwner()).toMatchObject({ status: 'unknown' });
  });

  it('rechecks new event commitments and current registration after connection close', async () => {
    const f = await primaryFixture();
    await f.capture();
    expect(await f.readOwner()).toMatchObject({
      status: 'incomplete',
      report: { availability: { minimumWindow: null } },
    });
    transport.close.mockImplementationOnce(async () => {
      f.end();
      await f.capture();
    });
    expect(await f.readOwner()).toMatchObject({ status: 'unknown' });
    expect(await f.readOwner()).toMatchObject({
      status: 'incomplete',
      executionStatus: 'TERMINATED',
    });
    chmodSync(f.dir + '.head', 0o644);
    expect(await f.readOwner()).toMatchObject({ status: 'unknown' });
    chmodSync(f.dir + '.head', 0o600);
    transport.close.mockImplementationOnce(async () => unlinkSync(f.t.a.registration.path));
    expect(await f.readOwner()).toMatchObject({ status: 'unknown' });
  });

  async function readOwnerCli(f: Awaited<ReturnType<typeof primaryFixture>>) {
    const workflowId = f.mock.first.workflowId;
    const lines: string[] = [];
    expect(
      await runTemporalTaskChat(
        [
          'result',
          '--workflow-id',
          workflowId,
          '--start-receipt',
          f.key[3],
          '--temporal-registration',
          f.t.a.registration.path,
        ],
        f.t.f.workspace,
        (line) => lines.push(line),
        (line) => {
          throw new Error(line);
        },
      ),
    ).toBe(1);
    return JSON.parse(lines[0]!) as unknown;
  }

  async function pinnedSnapshots(f: Awaited<ReturnType<typeof primaryFixture>>) {
    const { recordedRun } = await import('../../src/client/preparedRunEvidence.js');
    const { hostJournal } = await import('../../src/worker/hostStartAdmission.js');
    const run = recordedRun(...f.key);
    const state = run.entry.state;
    function append(next: typeof state) {
      hostJournal(f.dir).append(
        readPreparedHistory(f.dir).names,
        next,
        (name) => pinPreparedTask(run.home, run.owner, name, false),
        false,
      );
    }
    return { state, append };
  }

  it.each([false, true])(
    'keeps withdrawal and the Run receipt after null events (restored: %s)',
    async (restore) => {
      const f = await primaryFixture();
      await f.capture();
      const { state, append } = await pinnedSnapshots(f);
      append({ ...state, events: null as unknown as NonNullable<typeof state.events> });
      if (restore) append(state);
      expect(await readOwnerCli(f)).toEqual({
        status: 'unknown',
        reason: 'task-dispatch-origin-unknown',
        workflowId: f.mock.first.workflowId,
        next_action: null,
      });
      expect(f.read()).toMatchObject({ status: 'unknown' });
      expect(f.t.open().accept(f.t.f.agree(f.t.revoke, 'withdraw'))).toMatchObject({
        mayHaveSent: true,
      });
      expect(readPreparedHistory(f.dir)).toMatchObject({
        recorded: f.key[3],
        consistent: true,
        eventsConsistent: false,
        reportConsistent: false,
        state: { origin: state.origin },
      });
      await expect(f.capture()).rejects.toThrow();
      Object.assign(f.mock.client.workflow, { getHandle: f.mock.getHandle });
      await expect(f.sender.inspect(f.t.nonce)).resolves.toMatchObject({
        runId: f.mock.runId,
        revoked: true,
        receipt: f.key[3],
      });
      expect(await f.readOwner()).toMatchObject({ status: 'unknown' });
    },
  );

  it('rejects a concealed closure contradiction appended during close and still accepts withdrawal', async () => {
    const f = await primaryFixture();
    await f.capture();
    const { state, append } = await pinnedSnapshots(f);
    transport.close.mockImplementationOnce(async () => {
      append({
        ...state,
        events: {
          ...state.events!,
          closure: { status: 5, historyLength: '2', closeTime: { seconds: '999', nanos: 0 } },
        },
      });
      append(state);
    });
    expect(await f.readOwner()).toMatchObject({ status: 'unknown' });
    expect(readPreparedHistory(f.dir)).toMatchObject({
      consistent: true,
      eventsConsistent: false,
      reportConsistent: false,
    });
    expect(await readOwnerCli(f)).toEqual({
      status: 'unknown',
      reason: 'task-dispatch-origin-unknown',
      workflowId: f.mock.first.workflowId,
      next_action: null,
    });
    expect(f.read()).toMatchObject({ status: 'unknown' });
    expect(f.t.open().accept(f.t.f.agree(f.t.revoke, 'withdraw'))).toMatchObject({
      mayHaveSent: true,
    });
    expect(await f.readOwner()).toMatchObject({ status: 'unknown' });
  });

  it('recovers terms only from the reservation publication after losing the later report reference', async () => {
    const f = await primaryFixture();
    const { state, append } = await pinnedSnapshots(f);
    unlinkSync(join(f.dir + '.report', 'summary'));
    const publication = join(f.dir + '.report', 'publication');
    const bytes = readFileSync(publication);
    const lost = { ...state };
    delete lost.report;
    append(lost);
    expect(await f.readOwner()).toMatchObject({
      status: 'incomplete',
      report: {
        availability: { daysAfterClosure: 30 },
        issues: expect.arrayContaining(['Материалы подготовки неполны или недоступны.']) as unknown,
      },
    });
    expect(f.t.open().accept(f.t.f.agree(f.t.revoke, 'withdraw'))).toMatchObject({
      mayHaveSent: true,
    });
    const replaced = Buffer.concat([bytes, Buffer.from(' ')]);
    const current = readPreparedHistory(f.dir).state;
    append({
      ...current,
      report: {
        version: 1,
        messages: {
          ...state.report!.messages!,
          publication: { sha256: digest(replaced), bytes: replaced.length },
        },
      },
    });
    writeFileSync(publication, replaced);
    expect(await f.readOwner()).toMatchObject({
      status: 'incomplete',
      revoked: true,
      report: { availability: null },
    });
    writeFileSync(publication, bytes);
    expect(await f.readOwner()).toMatchObject({
      status: 'incomplete',
      revoked: true,
      report: { availability: { daysAfterClosure: 30 } },
    });
    expect(existsSync(join(f.dir + '.report', 'summary'))).toBe(false);
    await expect(f.capture()).rejects.toThrow();
  });

  it('withholds both SDK views and CLI guidance on missing history or a conflicting pin', async () => {
    const f = await primaryFixture();
    f.end();
    await f.capture();
    const workflowId = f.mock.first.workflowId;
    const expected = { status: 'unknown', reason: 'task-dispatch-origin-unknown', workflowId };
    const before = readdirSync(f.dir);
    for (const missing of [true, false]) {
      const fetch = f.fetchHistory.getMockImplementation()!;
      if (missing)
        f.fetchHistory.mockRejectedValue(Object.assign(new Error('private'), { code: 5 }));
      else f.last.workflowExecutionTerminatedEventAttributes.reason = 'different';
      for (const read of [readPreparedLocalTask, readDispatchedLocalTask]) {
        expect(await read(f.t.f.workspace, f.t.f.ordinaryConfig, workflowId, 'status')).toEqual(
          expected,
        );
      }
      expect(await readOwnerCli(f)).toEqual({ ...expected, next_action: null });
      f.fetchHistory.mockImplementation(fetch);
    }
    expect(readdirSync(f.dir)).toEqual(before);
  });

  it('captures primary events once, preserves nanoseconds and holds beyond the minimum', async () => {
    const f = await primaryFixture();
    expect(f.read()).toMatchObject({ status: 'unknown', retain: true });
    await f.capture();
    expect(f.read()).toMatchObject({ status: 'started', minimumWindow: null });
    f.end();
    await f.capture();
    const names = readdirSync(f.dir);
    await f.capture();
    expect(readdirSync(f.dir)).toEqual(names);
    const requiredThroughMs = 101001 + 30 * 86400000;
    expect(f.read(requiredThroughMs)).toMatchObject({
      status: 'ended',
      end: { time: { seconds: '101', nanos: 1 } },
      minimumWindow: { requiredThroughMs, required: true },
    });
    f.fetchHistory.mockRejectedValueOnce(new Error('lost'));
    await expect(f.capture()).rejects.toThrow();
    expect(f.read(requiredThroughMs + 1)).toMatchObject({
      status: 'ended',
      minimumWindow: { required: false },
      guarantee: { required: true, requiredThroughMs: null },
      retain: true,
    });
    f.last.workflowExecutionTerminatedEventAttributes.reason = 'changed';
    await expect(f.capture()).rejects.toThrow();
    expect(readdirSync(f.dir)).toEqual(names);
    expect(f.mock.start).toHaveBeenCalledTimes(1);
  });

  it('keeps the guarantee open for every terminal status, even at the same instant', async () => {
    const f = await primaryFixture();
    f.end();
    const E = proto.temporal.api.enums.v1.EventType;
    const { observePreparedRun, recordedRun } =
      await import('../../src/client/preparedRunEvidence.js');
    const run = recordedRun(...f.key);
    f.info.closeTime = f.info.startTime;
    for (const [status, eventType, attributes] of [
      [
        2,
        E.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED,
        { workflowExecutionCompletedEventAttributes: {} },
      ],
      [3, E.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED, { workflowExecutionFailedEventAttributes: {} }],
      [
        4,
        E.EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED,
        { workflowExecutionCanceledEventAttributes: {} },
      ],
      [
        7,
        E.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT,
        { workflowExecutionTimedOutEventAttributes: {} },
      ],
    ] as const) {
      f.info.status = status;
      f.events[1] = { eventId: 2, eventType, eventTime: f.info.closeTime, ...attributes };
      expect((await observePreparedRun(f.mock.client, run)).closure?.status).toBe(status);
    }
    await f.capture();
    expect(f.read(Number.MAX_SAFE_INTEGER)).toMatchObject({
      status: 'ended',
      end: { status: 'TIMED_OUT' },
      minimumWindow: { requiredThroughMs: 100000 + 30 * 86400000, required: false },
      guarantee: { required: true },
      retain: true,
    });
  });

  it('rejects inconsistent primary events, transitions, retries and changed observations before publication', async () => {
    const f = await primaryFixture();
    const { first, last, info, events } = f;
    await expect(capturePreparedRun(f.key[0], f.key[1], f.key[2], 'foreign')).rejects.toThrow();
    expect(f.fetchHistory).not.toHaveBeenCalled();
    f.end();
    const start = first.workflowExecutionStartedEventAttributes;
    for (const change of [
      { attempt: 2 },
      { continuedExecutionRunId: 'prior' },
      { cronSchedule: '*' },
      { identity: 'other' },
      { input: { payloads: [] } },
      { memo: {} },
      { workflowId: 'other' },
    ]) {
      events[0] = { ...first, workflowExecutionStartedEventAttributes: { ...start, ...change } };
      await expect(f.capture()).rejects.toThrow();
    }
    events[0] = first;
    for (const change of [
      { status: 2 },
      { historyLength: 1 },
      { firstRunId: 'other' },
      { closeTime: null },
      { closeTime: { seconds: 101, nanos: 2 } },
    ]) {
      const old = { ...info };
      Object.assign(info, change);
      await expect(f.capture()).rejects.toThrow();
      Object.assign(info, old);
    }
    const E = proto.temporal.api.enums.v1.EventType;
    for (const [status, close] of [
      [
        6,
        {
          eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW,
          workflowExecutionContinuedAsNewEventAttributes: { newExecutionRunId: 'next' },
        },
      ],
      [
        2,
        {
          eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED,
          workflowExecutionCompletedEventAttributes: { newExecutionRunId: 'next' },
        },
      ],
      [
        3,
        {
          eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED,
          workflowExecutionFailedEventAttributes: {
            retryState: proto.temporal.api.enums.v1.RetryState.RETRY_STATE_IN_PROGRESS,
          },
        },
      ],
      [5, { ...last, workflowExecutionContinuedAsNewEventAttributes: {} }],
      [5, { ...last, workflowExecutionTerminatedEventAttributes: null }],
      [5, { ...last, eventTime: { seconds: 99, nanos: 0 } }],
      [5, { ...last, eventTime: { seconds: 101, nanos: 1e9 } }],
    ] as const) {
      events[1] = { eventId: 2, eventTime: last.eventTime, ...close };
      info.status = status;
      await expect(f.capture()).rejects.toThrow();
    }
    events[1] = last;
    info.status = 1;
    info.closeTime = null;
    await expect(f.capture()).rejects.toThrow();
    info.status = 5;
    info.closeTime = last.eventTime;
    f.fetchHistory.mockResolvedValueOnce({ events }).mockImplementationOnce(async () => {
      last.workflowExecutionTerminatedEventAttributes.reason = 'changed';
      return { events };
    });
    await expect(f.capture()).rejects.toThrow();
    expect(existsSync(f.dir + '.events')).toBe(false);
    expect(f.read()).toMatchObject({ status: 'unknown', retain: true });
  });

  it('holds v1 event pins without upgrade and keeps withdrawal and original Run inspection', async () => {
    const f = await primaryFixture();
    f.end();
    const { recordedRun, observePreparedRun } =
      await import('../../src/client/preparedRunEvidence.js');
    const { hostJournal } = await import('../../src/worker/hostStartAdmission.js');
    const { reportAvailability } = await import('../../src/policy/reportAvailability.js');
    const run = recordedRun(...f.key);
    const pair = await observePreparedRun(f.mock.client, run);
    mkdirSync(run.root, { mode: 0o700 });
    function store(bytes: Buffer) {
      const sha256 = digest(bytes);
      writeFileSync(join(run.root, sha256), bytes, { mode: 0o600 });
      return { sha256, bytes: bytes.length };
    }
    const events = {
      version: 1,
      receipt: run.origin.receipt,
      terms: reportAvailability,
      closure: pair.closure,
      start: store(pair.start),
      end: store(pair.end!),
    } as const;
    hostJournal(f.dir).append(
      run.entry.names,
      { ...run.entry.state, events },
      (name) => pinPreparedTask(run.home, run.owner, name, false),
      false,
    );
    const names = readdirSync(f.dir);
    expect(await f.readOwner()).toMatchObject({
      status: 'incomplete',
      report: {
        availability: { daysAfterClosure: 30 },
        issues: expect.arrayContaining([expect.stringContaining('версии 1')]) as unknown,
      },
    });
    expect(f.read()).toMatchObject({ status: 'unknown', minimumWindow: null, retain: true });
    await expect(f.capture()).rejects.toThrow();
    expect(readdirSync(f.dir)).toEqual(names);
    f.t.open().accept(f.t.f.agree(f.t.revoke, 'withdraw'));
    Object.assign(f.mock.client.workflow, { getHandle: f.mock.getHandle });
    await expect(f.sender.inspect(f.t.nonce)).resolves.toMatchObject({
      runId: f.mock.runId,
      revoked: true,
      receipt: run.origin.receipt,
    });
    expect(readPreparedHistory(f.dir).state.events).toEqual(events);
  });

  it('rejects Reset in either selected description even on the second observation', async () => {
    const f = await primaryFixture();
    await f.capture();
    f.end();
    const before = readdirSync(f.dir);
    const names = readdirSync(f.dir + '.events');
    for (const latest of [false, true]) {
      for (const marker of [
        { resetRunId: 'linked' },
        { lastResetTime: { seconds: 102, nanos: 0 } },
      ]) {
        for (const observation of [1, 2]) {
          let reads = 0;
          Object.assign(f.mock.client.workflow, {
            getHandle: (_workflow: string, run?: string) => ({
              fetchHistory: f.fetchHistory,
              describe: async () => ({
                raw: {
                  workflowExecutionInfo: f.info,
                  workflowExtendedInfo:
                    (run === undefined) === latest && ++reads === observation
                      ? marker
                      : { resetRunId: '', lastResetTime: null },
                },
              }),
            }),
          });
          await expect(f.capture()).rejects.toThrow(/events-unknown/);
          expect(reads).toBe(observation);
        }
      }
    }
    expect(readdirSync(f.dir)).toEqual(before);
    expect(readdirSync(f.dir + '.events')).toEqual(names);
    expect(f.read()).toMatchObject({ status: 'started', minimumWindow: null, retain: true });
  });

  it('rejects Reset evidence inside history but allows an ordinary sticky queue failure', async () => {
    const f = await primaryFixture();
    f.end();
    const { EventType, WorkflowTaskFailedCause } = proto.temporal.api.enums.v1;
    f.info.historyLength = 3;
    f.last.eventId = 3;
    const failure = {
      eventId: 2,
      eventType: EventType.EVENT_TYPE_WORKFLOW_TASK_FAILED,
      workflowTaskFailedEventAttributes: {},
    };
    f.events.splice(1, 0, failure);
    for (const marker of [
      { cause: WorkflowTaskFailedCause.WORKFLOW_TASK_FAILED_CAUSE_RESET_WORKFLOW },
      { baseRunId: 'base' },
      { newRunId: 'linked' },
      { forkEventVersion: 1 },
    ]) {
      failure.workflowTaskFailedEventAttributes = marker;
      await expect(f.capture()).rejects.toThrow(/events-unknown/);
      expect(existsSync(f.dir + '.events')).toBe(false);
    }
    failure.workflowTaskFailedEventAttributes = {
      cause: WorkflowTaskFailedCause.WORKFLOW_TASK_FAILED_CAUSE_RESET_STICKY_TASK_QUEUE,
      baseRunId: '',
      newRunId: '',
    };
    await f.capture();
    expect(f.read().status).toBe('ended');
  });

  it('distinguishes a separate root from a reset or a hidden successor', async () => {
    const f = await primaryFixture();
    f.end();
    const id = f.mock.first.workflowId;
    const foreign = {
      ...f.first,
      workflowExecutionStartedEventAttributes: {
        ...f.first.workflowExecutionStartedEventAttributes,
        firstExecutionRunId: 'foreign',
        originalExecutionRunId: 'foreign',
      },
    };
    const other = {
      ...f.info,
      firstRunId: 'foreign',
      execution: { workflowId: id, runId: 'foreign' },
    };
    const linked = { ...other, firstRunId: f.mock.runId };
    let resetRunId = 'linked';
    Object.assign(f.mock.client.workflow, {
      getHandle: (_id: string, runId?: string) => ({
        describe: async () => ({
          raw: {
            workflowExtendedInfo: { resetRunId: runId === f.mock.runId ? resetRunId : 'unrelated' },
            workflowExecutionInfo:
              runId === f.mock.runId ? f.info : runId === 'linked' ? linked : other,
          },
        }),
        fetchHistory: runId === f.mock.runId ? f.fetchHistory : async () => ({ events: [foreign] }),
      }),
      list: () => [{ workflowId: id, runId: 'foreign' }],
    });
    await expect(f.capture()).rejects.toThrow(/events-unknown/);
    expect(f.read()).toMatchObject({ status: 'unknown', minimumWindow: null, retain: true });
    expect(existsSync(f.dir + '.events')).toBe(false);
    resetRunId = '';
    await f.capture();
    other.firstRunId = 'independent';
    foreign.workflowExecutionStartedEventAttributes.firstExecutionRunId = 'independent';
    foreign.workflowExecutionStartedEventAttributes.originalExecutionRunId = 'independent';
    await f.capture();
    other.firstRunId = 'foreign';
    foreign.workflowExecutionStartedEventAttributes.firstExecutionRunId = 'foreign';
    foreign.workflowExecutionStartedEventAttributes.originalExecutionRunId = f.mock.runId;
    await expect(f.capture()).rejects.toThrow();
    foreign.workflowExecutionStartedEventAttributes.originalExecutionRunId = 'foreign';
    Object.assign(f.mock.client.workflow, { list: () => [{ workflowId: id, runId: 'linked' }] });
    await expect(f.capture()).rejects.toThrow();
    expect(f.read().status).toBe('ended');
  });

  it('holds both journals after interruption between independent pins and the sender snapshot', async () => {
    const f = await primaryFixture();
    await f.capture();
    f.end();
    const root = f.dir + '.events';
    const before = readdirSync(f.dir);
    const fail = vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (String(to).startsWith(f.dir + '/')) throw new Error('interrupted snapshot');
      realFs.linkSync(from, to);
    });
    await expect(f.capture()).rejects.toThrow('interrupted snapshot');
    fail.mockRestore();
    expect(readdirSync(root)).toHaveLength(2);
    expect(readdirSync(f.dir)).toEqual(before);
    expect(f.read()).toMatchObject({ status: 'unknown', retain: true });
    await expect(f.capture()).rejects.toThrow();
    await expect(f.sender.send(f.t.nonce)).rejects.toThrow();
    expect(f.mock.start).toHaveBeenCalledTimes(1);
  });

  it('rechecks the pinned journal after transport and keeps withdrawal available with damaged events', async () => {
    const f = await primaryFixture();
    f.end();
    const summary = f.dir + '.report/summary';
    f.fetchHistory.mockImplementationOnce(async () => {
      chmodSync(summary, 0o644);
      return { events: f.events };
    });
    await expect(f.capture()).rejects.toThrow();
    expect(existsSync(f.dir + '.events')).toBe(false);
    chmodSync(summary, 0o600);
    await f.capture();
    const { state, names } = readPreparedHistory(f.dir);
    const root = f.dir + '.events';
    const file = join(root, state.events!.end!.sha256);
    const bytes = readFileSync(file);
    chmodSync(file, 0o644);
    expect(f.read().status).toBe('unknown');
    chmodSync(file, 0o600);
    writeFileSync(file, 'changed');
    await expect(f.capture()).rejects.toThrow();
    expect(f.read().status).toBe('unknown');
    unlinkSync(file);
    await expect(f.capture()).rejects.toThrow();
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(f.dir).sort()).toEqual(names);
    f.t.open().accept(f.t.f.agree(f.t.revoke, 'withdraw'));
    writeFileSync(file, bytes, { mode: 0o600 });
    expect(f.read().status).toBe('ended');
    unlinkSync(f.dir + '.report/publication');
    expect(f.read()).toMatchObject({ status: 'ended', startReportAvailable: false });
    const archive = taskDispatchOriginPath(f.t.f.workspace, f.mock.first.workflowId) + '.json';
    mkdirSync(dirname(archive), { recursive: true });
    writeFileSync(archive, '{}');
    expect(f.read().status).toBe('unknown');
    await expect(f.capture()).rejects.toThrow();
    unlinkSync(archive);
    unlinkSync(f.t.file);
    unlinkSync(f.t.f.transcript);
    await f.capture();
    expect(f.read().status).toBe('ended');
    renameSync(join(f.t.f.home, 'backend-assignments'), join(f.t.f.root, 'lost'));
    expect(f.read().status).toBe('unknown');
  });

  it('accepts only an exact orphan after fresh verification and detects a changed event chain', async () => {
    const f = await primaryFixture();
    await f.capture();
    f.end();
    const root = f.dir + '.events';
    const fail = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      if (realFs.fstatSync(fd).ino === lstatSync(root).ino && readdirSync(root).length === 2)
        throw new Error('interrupted barrier');
      realFs.fsyncSync(fd);
    });
    await expect(f.capture()).rejects.toThrow('interrupted barrier');
    fail.mockRestore();
    expect(f.read().status).toBe('unknown');
    const leftovers = readdirSync(root);
    f.last.workflowExecutionTerminatedEventAttributes.reason = 'conflicting orphan';
    await expect(f.capture()).rejects.toThrow();
    expect(readdirSync(root)).toEqual(leftovers);
    f.last.workflowExecutionTerminatedEventAttributes.reason = 'test';
    await f.capture();
    const { state, names } = readPreparedHistory(f.dir);
    const previous = names.at(-1)!;
    for (const events of [
      undefined,
      { ...state.events, receipt: 'foreign' },
      { ...state.events, end: null },
    ]) {
      const bytes = Buffer.from(JSON.stringify({ previous, state: { ...state, events } }));
      const name = names.length + '-' + digest(bytes);
      writeFileSync(join(f.dir, name), bytes);
      writeFileSync(f.dir + '.head', name);
      expect(readPreparedHistory(f.dir)).toMatchObject({
        consistent: true,
        reportConsistent: false,
      });
      unlinkSync(join(f.dir, name));
    }
    writeFileSync(f.dir + '.head', previous);
    expect(f.read().status).toBe('ended');
  });

  it.each([
    ['reserved', false],
    ['sent', false],
    ['recorded', false],
    ['reserved', true],
    ['sent', true],
    ['recorded', true],
  ] as const)(
    'keeps old reservations readable and revocable without renewed send rights (%s, terms %s)',
    async (phase, terms) => {
      const sent = phase !== 'reserved';
      // Only v1 lacks the report terms. Both historical formats lack the side store.
      const humanPolicy = await import('../../src/policy/taskHuman.js');
      const canonical = humanPolicy.taskHumanCanonical;
      const old = vi.spyOn(humanPolicy, 'taskHumanCanonical').mockImplementation((value) => {
        const serialized = canonical(value);
        if (terms || !serialized.includes('host-start-preparation/2')) return serialized;
        const record = JSON.parse(serialized) as Record<string, unknown>;
        const content = (record.content ?? record) as {
          kind: string;
          summary: { reportAvailability?: unknown };
        };
        if (content.kind !== 'host-start-preparation/2') return serialized;
        content.kind = 'host-start-preparation/1';
        delete content.summary.reportAvailability;
        return canonical(record);
      });
      const t = await trialFixture(sent, undefined, undefined, phase);
      const { open, f, preview, inspect, revoke, nonce } = t;
      expect(preview.publicationText).toContain(
        terms ? 'host-start-preparation/2' : 'host-start-preparation/1',
      );
      const { client, start, runId } = trialClient(t);
      old.mockRestore();
      const directory = historyDirectory(t.base.directory);
      expect(existsSync(directory + '.report')).toBe(false);
      const { state, recorded: originalReceipt } = readPreparedHistory(directory);
      expect(state).not.toHaveProperty('report');
      // Supply the original server history without calling today's sender.
      if (sent) await start(state.assignment!.workflowType, state.assignment!.options);
      if (phase === 'recorded') {
        await expect(t.reopen(client).inspect(nonce)).resolves.toMatchObject({
          runId,
          receipt: originalReceipt,
          revoked: false,
        });
        expect(originalReceipt).toBeTypeOf('string');
        await expect(
          readPreparedLocalTask(
            f.workspace,
            f.config,
            t.base.scope.target.workflowId,
            'status',
            originalReceipt,
          ),
        ).resolves.toMatchObject({ status: 'incomplete', report: { availability: null } });
      }
      expect(inspect().preview.previewDigest === preview.previewDigest).toBe(terms);
      const blocked = terms ? 'task-dispatch-report-unavailable' : 'task-dispatch-origin-conflict';
      expect(() => open().preview()).toThrow(blocked);
      const refusal = sent ? 'task-dispatch-origin-unknown' : blocked;
      expect(() => open().reserve()).toThrow(refusal);
      await expect(t.reopen(client).send(nonce)).rejects.toThrow(refusal);
      expect(open().status(null)).toMatchObject({ startNonce: nonce, mayHaveSent: sent });
      const receipt = open().accept(f.agree(revoke, 'withdraw'));
      expect(receipt).toMatchObject({ startNonce: nonce, mayHaveSent: sent });
      expect(open().status(null).receipt).toEqual(receipt);
      if (sent) {
        const recorded = await t.reopen(client).record(nonce);
        expect(recorded).toMatchObject({ runId, revoked: true });
        if (phase === 'recorded') expect(recorded.receipt).toBe(originalReceipt);
        expect(recorded.receipt).toBeTypeOf('string');
        await expect(t.reopen(client).inspect(nonce)).resolves.toEqual(recorded);
      }
      expect(start).toHaveBeenCalledTimes(sent ? 1 : 0);
    },
  );

  it('keeps the recorded Run and dispatch warning when inspecting a missing withdrawal', async () => {
    const t = await trialFixture(false);
    const { client, start, runId } = trialClient(t);
    const sender = t.reopen(client);
    await sender.send(t.nonce);
    await sender.record(t.nonce);
    const message = await inspectWithdrawal(t.open(), t.revoke, t.f.agree(t.revoke, 'withdraw'));
    expect(message).toContain(
      'Исходный Run ' + runId + ' закреплён. Сверьте квитанцию с историей.',
    );
    expect(message).toContain(t.nonce);
    expect(message).toContain('Отправка уже допущена');
    expect(message).not.toMatch(/запуск ещё возможен/i);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'verifies one prepared decision and records its original Run separately, template=%s',
    async (template) => {
      const t = await trialFixture(template);
      const { client, start, first, runId, history } = trialClient(t);
      const sender = t.reopen(client);
      await expect(sender.inspect(t.nonce)).rejects.toThrow(/unknown/);
      t.rights.mockReturnValueOnce([]);
      await expect(sender.send(t.nonce)).rejects.toThrow(/authorized/);
      const firstAttempt = sender.send(t.nonce);
      await expect(t.reopen(client).send(t.nonce)).rejects.toThrow(/unknown/);
      const verified = await firstAttempt;
      expect(verified).toMatchObject({ runId, receipt: null, revoked: false });
      expect(start).toHaveBeenCalledTimes(1);
      const [type, options] = start.mock.calls[0]!;
      expect(type).toBe('PreparedLocalTaskWorkflowV1');
      expect(options).toMatchObject({
        workflowId: first.workflowId,
        taskQueue: t.taskQueue,
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
        workflowIdConflictPolicy: 'FAIL',
        memo: { agentWorkflowDispatch: t.nonce },
      });
      const input = options.args[0] as Record<string, unknown>;
      expect(input).toMatchObject({
        schemaVersion: 1,
        input: t.f.input,
        summary: t.base.scope.summary,
      });
      expect(JSON.stringify(input)).not.toContain(t.f.transcript);
      if ('input' in t.value)
        expect(input.template).toEqual({
          prepared: t.value.result,
          approval: t.preparation.consent().signature,
        });
      else expect(input.template).toBeUndefined();
      expect(() => t.open().beginEffect(t.nonce, () => true)).toThrow();
      const dir = historyDirectory(t.base.directory);
      const before = readdirSync(dir);
      const snapshot = JSON.parse(readFileSync(join(dir, verified.decision), 'utf8')) as unknown;
      expect(snapshot).toMatchObject({
        state: {
          assignment: {
            options,
            argumentsHash: digest(JSON.stringify(options.args)),
            admission: t.f.input.startAdmission,
          },
        },
      });
      await expect(t.reopen(client).inspect(t.nonce)).resolves.toEqual(verified);
      history.mockRejectedValueOnce(new Error('history unavailable'));
      await expect(sender.record(t.nonce)).rejects.toThrow(/unknown/);
      await expect(sender.record('different')).rejects.toThrow(/unknown/);
      await expect(t.reopen(client, 'b'.repeat(64)).record(t.nonce)).rejects.toThrow(/unknown/);
      const original = { ...first };
      for (const change of [
        { originalExecutionRunId: 'foreign' },
        { identity: 'foreign' },
        { workflowId: 'foreign' },
        { continuedExecutionRunId: 'other' },
        { firstExecutionRunId: 'other' },
        { memo: { fields: { agentWorkflowDispatch: defaultPayloadConverter.toPayload('other') } } },
        {
          input: { payloads: [defaultPayloadConverter.toPayload({ ...input, schemaVersion: 2 })] },
        },
        {
          input: {
            payloads: [
              { ...first.input.payloads[0], data: Buffer.from(JSON.stringify(input) + ' ') },
            ],
          },
        },
      ]) {
        history.mockResolvedValueOnce({
          events: [
            {
              eventId: 1,
              eventTime: { seconds: 100, nanos: 0 },
              eventType:
                proto.temporal.api.enums.v1.EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED,
              workflowExecutionStartedEventAttributes: { ...original, ...change },
            },
          ],
        });
        await expect(sender.record(t.nonce, runId)).rejects.toThrow(/unknown/);
      }
      expect(readdirSync(dir)).toEqual(before);
      const registrationPath = t.a.registration.path;
      const pinned = readFileSync(registrationPath);
      writeFileSync(registrationPath, '{}');
      await expect(sender.record(t.nonce)).rejects.toThrow(/unknown/);
      writeFileSync(registrationPath, pinned);
      if (template) t.open().accept(t.f.agree(t.revoke, 'withdraw'));
      const lock = join(t.f.home, '.assignment-lock-neutral');
      mkdirSync(lock);
      try {
        await expect(sender.inspect(t.nonce)).resolves.toMatchObject({ runId, receipt: null });
        await expect(sender.record(t.nonce)).rejects.toThrow(/unknown/);
      } finally {
        realFs.rmdirSync(lock);
      }
      const recorded = await sender.record(t.nonce);
      expect(recorded.receipt).toBeTruthy();
      expect(recorded.revoked).toBe(template);
      expect(t.open().status(null).message).toContain(runId);
      if (!template) t.open().accept(t.f.agree(t.revoke, 'withdraw'));
      const expected = { ...recorded, revoked: true };
      expect(t.open().status(null)).toMatchObject({
        unknown: false,
        hold: true,
        mayHaveSent: true,
      });
      await expect(t.reopen(client).record(t.nonce)).resolves.toEqual(expected);
      await expect(t.reopen(client).inspect(t.nonce)).resolves.toEqual(expected);
      await expect(t.reopen(client).record(t.nonce, 'foreign')).rejects.toThrow(/unknown/);
      await expect(t.reopen(client).send(t.nonce)).rejects.toThrow(/revoked/);
      await expect(priorReservation(t)()).rejects.toThrow();
      unlinkSync(join(dir, recorded.receipt!));
      await expect(t.reopen(client).inspect(t.nonce)).rejects.toThrow(/unknown/);
      await expect(t.reopen(client).send(t.nonce)).rejects.toThrow();
      expect(start).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    'selects only a recorded prepared origin, template=%s',
    async (template) => {
      const t = await trialFixture(template);
      const { client, start, history, getHandle, runId } = trialClient(t);
      const sender = t.reopen(client);
      const workspace = t.f.workspace;
      const route = parsePreparedTaskRegistration(
        template ? t.f.config : t.f.ordinaryConfig,
        workspace,
      );
      const id = t.base.scope.target.workflowId;
      const select = (receipt?: string) => selectPreparedTaskOrigin(workspace, route, id, receipt);
      const other = id + '-other';
      await expect(selectPreparedTaskOrigin(workspace, route, other)).resolves.toBeNull();
      await expect(selectPreparedTaskOrigin(workspace, route, other, 'foreign')).rejects.toThrow(
        /origin-unknown/,
      );
      await expect(select()).rejects.toThrow(/origin-unknown/);
      const inspected = await sender.send(t.nonce);
      const dir = historyDirectory(t.base.directory);
      const before = readdirSync(dir);
      await expect(select()).rejects.toThrow(/origin-unknown/);
      await expect(select(inspected.decision)).rejects.toThrow(/origin-unknown/);
      expect(readdirSync(dir)).toEqual(before);
      const recorded = await sender.record(t.nonce);
      const receipt = recorded.receipt!;
      getHandle.mockClear();
      await expect(
        selectPreparedTaskOrigin(workspace, () => route, id, receipt),
      ).resolves.toMatchObject(recorded);
      await expect(select()).resolves.toMatchObject({
        ...recorded,
        originalStatus: 'RUNNING',
        assignment: { startNonce: t.nonce },
      });
      expect(getHandle).toHaveBeenCalledWith(id, runId, { followRuns: false });
      await expect(select(inspected.decision)).rejects.toThrow(/origin-unknown/);
      await expect(
        selectPreparedTaskOrigin(workspace, { ...route, namespace: 'foreign' }, id, receipt),
      ).rejects.toThrow(/origin-unknown/);
      history.mockRejectedValueOnce(new Error('lost'));
      await expect(select(receipt)).rejects.toThrow(/origin-unknown/);
      const fetch = history.getMockImplementation()!;
      history.mockImplementationOnce(async () => {
        t.open().accept(t.f.agree(t.revoke, 'withdraw'));
        return fetch();
      });
      await expect(select(receipt)).resolves.toMatchObject({ ...recorded, revoked: true });
      const files = readdirSync(dir);
      const head = readFileSync(dir + '.head');
      await expect(select(head.toString())).rejects.toThrow(/origin-unknown/);
      const archive = join(t.f.home, 'backend-starts', t.a.projectId, t.a.taskId + '.json');
      mkdirSync(dirname(archive), { recursive: true });
      writeFileSync(archive, '{}');
      await expect(select()).rejects.toThrow(/origin-unknown/);

      const policy = join(t.f.home, 'backend-policy.json');
      renameSync(policy, policy + '.saved');
      await expect(select()).rejects.toThrow(/origin-unknown/);
      await expect(
        selectPreparedTaskOrigin(
          workspace,
          () => {
            throw new Error('unused');
          },
          other,
        ),
      ).resolves.toBeNull();
      renameSync(policy + '.saved', policy);
      unlinkSync(archive);
      await expect(select()).resolves.toMatchObject({ ...recorded, revoked: true });
      await expect(selectPreparedTaskOrigin(t.f.root, route, id)).resolves.toBeNull();
      renameSync(t.a.registration.path, t.a.registration.path + '.saved');
      await expect(select(receipt)).rejects.toThrow(/origin-unknown/);
      renameSync(t.a.registration.path + '.saved', t.a.registration.path);
      const pin = join(
        t.f.home,
        'backend-assignments',
        '.prepared-' + t.a.projectId,
        'archive-' + t.a.taskId,
        receipt,
      );
      const bytes = readFileSync(pin);
      history.mockImplementationOnce(async () => {
        unlinkSync(pin);
        return fetch();
      });
      await expect(select(receipt)).rejects.toThrow(/origin-unknown/);
      expect(existsSync(pin)).toBe(false);
      writeFileSync(pin, bytes);
      expect(readdirSync(dir)).toEqual(files);
      expect(readFileSync(dir + '.head')).toEqual(head);
      unlinkSync(join(dir, receipt));
      await expect(select()).rejects.toThrow(/origin-unknown/);
      expect(existsSync(join(dir, receipt))).toBe(false);
      expect(start).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    'reads only verified prepared state through both SDK paths, template=%s',
    async (template) => {
      const t = await trialFixture(template);
      const { client, history, runId } = trialClient(t);
      const sender = t.reopen(client);
      const workspace = t.f.workspace;
      const id = t.base.scope.target.workflowId;
      const config = template ? t.f.config : t.f.ordinaryConfig;
      const readers = [
        (action: 'status' | 'result', ref?: string) =>
          readPreparedLocalTask(workspace, config, id, action, ref),
        (action: 'status' | 'result', ref?: string) =>
          readDispatchedLocalTask(workspace, config, id, action, undefined, ref),
      ];
      const unknown = { status: 'unknown', reason: 'task-dispatch-origin-unknown', workflowId: id };
      for (const read of readers) await expect(read('result')).resolves.toEqual(unknown);
      const inspected = await sender.send(t.nonce);
      const receipt = (await sender.record(t.nonce)).receipt!;
      const { reportAvailability } = await import('../../src/policy/reportAvailability.js');
      const incomplete = {
        status: 'incomplete',
        reason: 'task-prepared-state-incomplete',
        workflowId: id,
        receipt,
        runId,
        executionStatus: 'RUNNING',
        report: {
          complete: false,
          executionEnd: null,
          issues: [
            'Полный отчёт с приложением недоступен. Окончательное закрытие задачи не подтверждено.',
            'Первичные события исполнения не закреплены.',
          ],
          availability: {
            ...reportAvailability,
            guarantee: { required: true, requiredThroughMs: null },
            minimumWindow: null,
            explanation: expect.stringContaining('нижнюю границу') as unknown,
          },
        },
        revoked: false,
        revocation: null,
      };
      for (const read of readers) {
        await expect(read('status')).resolves.toEqual(incomplete);
        await expect(read('result', receipt)).resolves.toEqual(incomplete);
        await expect(read('result', inspected.decision)).resolves.toEqual(unknown);
        history.mockRejectedValueOnce(Error('private'));
        await expect(read('status', receipt)).resolves.toEqual(unknown);
      }
      await expect(
        readDispatchedLocalTask(
          workspace,
          config,
          id,
          'result',
          parseLocalTask(t.f.input),
          receipt,
        ),
      ).resolves.toEqual(unknown);

      const fetch = history.getMockImplementation()!;
      history.mockImplementationOnce(async () => {
        hostStartAdmission({
          ...t.base,
          preparation: t.preparation,
          sourceTimeMs: () => 1000,
        }).accept(t.f.agree(t.revoke, 'withdraw'));
        return fetch();
      });
      const dir = historyDirectory(t.base.directory);
      for (const read of readers) {
        const observation = await read('status', receipt);
        const { acceptedAtMs } = JSON.parse(readFileSync(dir + '.time', 'utf8')) as {
          acceptedAtMs: number;
        };
        expect(observation).toMatchObject({
          ...incomplete,
          revoked: true,
          revocation: { acceptedAtMs, delayMs: acceptedAtMs - 1000 },
        });
        expect(observation).toHaveProperty(
          'revocation.message',
          expect.stringContaining('Остановка не подтверждена'),
        );
      }
      renameSync(dir + '.time', dir + '.time.saved');
      for (const read of readers) {
        const observation = await read('result');
        expect(observation).toMatchObject({
          revoked: true,
          revocation: { acceptedAtMs: null, delayMs: null },
        });
        expect(observation).toHaveProperty(
          'revocation.message',
          expect.stringContaining('нет подтверждённого замера'),
        );
      }
      renameSync(dir + '.time.saved', dir + '.time');
      const archive = join(t.f.home, 'backend-starts', t.a.projectId, t.a.taskId + '.json');
      mkdirSync(dirname(archive), { recursive: true });
      for (const path of [archive, join(t.base.directory, digest(id) + '.run.json')]) {
        writeFileSync(path, '{}');
        for (const read of readers) await expect(read('result', receipt)).resolves.toEqual(unknown);
        for (const action of ['status', 'result']) {
          const output: string[] = [];
          expect(
            await runTemporalTaskChat(
              [
                action,
                '--start-receipt',
                receipt,
                '--workflow-id',
                id,
                '--temporal-registration',
                t.a.registration.path,
              ],
              workspace,
              (line) => output.push(line),
              (line) => {
                throw new Error(line);
              },
            ),
          ).toBe(1);
          expect(JSON.parse(output[0]!)).toEqual({ ...unknown, next_action: null });
        }
        unlinkSync(path);
      }
      history.mockImplementationOnce(async () => {
        unlinkSync(join(dir, receipt));
        return fetch();
      });
      for (const read of readers) await expect(read('status', receipt)).resolves.toEqual(unknown);
    },
  );

  it('refuses all old start replays and repairs when the prepared journal coexists', async () => {
    const t = await trialFixture(false);
    const sender = t.reopen(trialClient(t).client);
    await sender.send(t.nonce);
    await sender.record(t.nonce);
    const { workspace, home, input } = t.f;
    const workflowId = t.base.scope.target.workflowId;
    const config = {
      ...t.f.ordinaryConfig,
      registration: {
        ...t.f.ordinaryConfig.registration,
        taskDispatch: {
          url: 'https://127.0.0.1:1/',
          ca: '/unused',
          cert: '/unused',
          key: '/unused',
          serverFingerprint: 'a'.repeat(64),
        },
      },
    };
    const runId = 'earlier';
    const archive = installArchive({ workspace, workflowId, runId, input, config });
    writeFileSync(
      archive.path + '.json',
      JSON.stringify({ ...archive.origin, optionsHash: 'a'.repeat(64) }),
    );
    transport.trial.mockReset();
    transport.describe.mockResolvedValue({
      workflowId,
      runId,
      type: 'LocalTaskWorkflow',
      taskQueue: config.taskQueue,
      status: { name: 'RUNNING' },
    });
    const client = {
      workflow: { start: transport.start },
      connection: { options: { address: config.address } },
      options: { namespace: config.namespace },
    } as unknown as Client;
    bindTaskBackendClient(client, config.registration, { verify: t.f.verify });
    const reconcile = vi.fn();
    const dispatch = vi
      .spyOn(dispatchClient, 'connectTaskDispatch')
      .mockReturnValue({ issue: vi.fn(), send: vi.fn(), reconcile });
    const replay = () =>
      startPreparedLocalTask(workspace, input, config, { registrationPath: t.f.registrationPath });
    const direct = () => startLocalTask(client, input, config.taskQueue);
    const pins = [
      join(dirname(home), 'agent-workflow-preparations'),
      join(home, 'backend-assignments', '.prepared-neutral'),
      join(home, 'backend-preparations', '.prepared-neutral'),
      join(t.f.root, '.agent-workflow-preparations', '.prepared-neutral'),
    ].filter((path) => existsSync(path));
    const hide = () => pins.forEach((path) => renameSync(path, path + '.saved'));
    const restore = () => pins.forEach((path) => renameSync(path + '.saved', path));
    try {
      hide();
      await expect(replay()).resolves.toMatchObject({ status: 'accepted' });
      const handle = await direct();
      expect(handle.firstExecutionRunId).toBe(runId);
      transport.query.mockImplementationOnce(async () => {
        restore();
        return { private: 'stale' };
      });
      await expect(handle.query('localTaskInput')).rejects.toThrow('task-dispatch-origin-unknown');
      expect(readTaskDispatchOrigin(workspace, config, 'aw/task/neutral/two')).toBeUndefined();

      transport.handle.mockClear();
      expect(() => readTaskDispatchOrigin(workspace, config, workflowId)).toThrow();
      await expect(archive.read('start')).resolves.toMatchObject({ status: 'unknown' });
      await expect(replay()).resolves.toMatchObject({ status: 'unknown' });
      await expect(direct()).rejects.toMatchObject({ status: 'unknown', workflowId });
      expect(transport.handle).not.toHaveBeenCalled();
      hide();
      transport.close.mockImplementationOnce(async () => restore());
      await expect(replay()).resolves.toMatchObject({ status: 'unknown' });
      hide();
      const failure = new Error('private history', { cause: new Error('private details') });
      archive.fetchHistory.mockRejectedValueOnce(failure);
      const preserved = await direct().catch((error: unknown) => error);
      expect(preserved).toMatchObject({ message: 'task-start-origin-unknown' });
      expect((preserved as Error).cause).toBe(failure);
      archive.fetchHistory.mockRejectedValueOnce(failure);
      transport.close.mockImplementationOnce(async () => {
        restore();
        throw new Error('cleanup failed');
      });
      const disputed = direct();
      await expect(disputed).rejects.toMatchObject({
        message: 'task-dispatch-origin-unknown',
        status: 'unknown',
        workflowId,
      });
      const error = await disputed.catch((cause: unknown) => cause);
      expect(inspectError(error, { depth: null })).not.toMatch(/private history|private details/u);
      hide();
      unlinkSync(archive.path + '.run.json');
      const fetch = archive.fetchHistory.getMockImplementation()!;
      archive.fetchHistory.mockImplementationOnce(async () => {
        restore();
        return fetch();
      });
      await expect(direct()).rejects.toThrow();
      expect(reconcile).not.toHaveBeenCalled();
      hide();
      reconcile.mockRejectedValueOnce(new Error('task-dispatch-origin-conflict'));
      await expect(direct()).rejects.toMatchObject({ status: 'unknown', workflowId });
      reconcile.mockClear();
      reconcile.mockImplementationOnce(async () => restore());
      await expect(direct()).rejects.toThrow();
      expect(reconcile).toHaveBeenCalledOnce();
    } finally {
      dispatch.mockRestore();
    }
  });

  it('checks the full chain and refuses even a linked V1 successor with identical arguments', async () => {
    const t = await trialFixture(false);
    const { client, first, history, runId } = trialClient(t);
    const sender = t.reopen(client);
    await sender.send(t.nonce);
    const { receipt } = await sender.record(t.nonce);
    const workflowId = first.workflowId;
    const events = (await history()).events;
    const successor = 'next';
    const { EventType, ContinueAsNewInitiator } = proto.temporal.api.enums.v1;
    const initiator = ContinueAsNewInitiator.CONTINUE_AS_NEW_INITIATOR_WORKFLOW;
    const next = {
      ...first,
      originalExecutionRunId: successor,
      continuedExecutionRunId: runId,
      initiator,
    };
    const getHandle = vi.fn((_id: string, run: string) => ({
      describe: async () => ({
        workflowId,
        runId: run,
        type: first.workflowType.name,
        taskQueue: t.taskQueue,
        status: { name: run === runId ? 'CONTINUED_AS_NEW' : 'RUNNING' },
      }),
      fetchHistory: async () => ({
        events:
          run === runId
            ? [
                ...events,
                {
                  eventId: 2,
                  eventType: EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW,
                  workflowExecutionContinuedAsNewEventAttributes: {
                    ...first,
                    newExecutionRunId: successor,
                    initiator,
                  },
                },
              ]
            : [{ ...events[0], workflowExecutionStartedEventAttributes: next }],
      }),
    }));
    transport.trial.mockReturnValue({ ...client, workflow: { ...client.workflow, getHandle } });
    for (const read of [readPreparedLocalTask, readDispatchedLocalTask]) {
      getHandle.mockClear();
      await expect(read(t.f.workspace, t.f.ordinaryConfig, workflowId, 'result')).resolves.toEqual({
        status: 'unknown',
        reason: 'task-dispatch-origin-unknown',
        workflowId,
      });
      expect(getHandle.mock.calls.map(([, run]) => run)).toEqual([runId, successor]);
    }
    expect(receipt).toBeTruthy();
  });

  it('detects contradictions with the recorded snapshot even in a rehashed chain', async () => {
    const t = await trialFixture(false);
    const sender = t.reopen(trialClient(t).client);
    await sender.send(t.nonce);
    await sender.record(t.nonce);
    t.open().accept(t.f.agree(t.revoke, 'withdraw'));
    const dir = historyDirectory(t.base.directory);
    const { state, names } = readPreparedHistory(dir);
    const previous = names.at(-1)!;
    for (const change of [
      { origin: { ...state.origin, runId: 'foreign' } },
      { assignment: null },
      { receipt: { ...state.receipt, startNonce: 'foreign' } },
    ]) {
      const bytes = Buffer.from(JSON.stringify({ previous, state: { ...state, ...change } }));
      const name = names.length + '-' + digest(bytes);
      writeFileSync(join(dir, name), bytes);
      writeFileSync(dir + '.head', name);
      expect(readPreparedHistory(dir).consistent).toBe(false);
      unlinkSync(join(dir, name));
    }
    writeFileSync(dir + '.head', previous);
    expect(readPreparedHistory(dir).consistent).toBe(true);
    const orphan = join(t.f.root, 'without-reservation');
    mkdirSync(orphan);
    const bytes = Buffer.from(
      JSON.stringify({ previous: null, state: { ...state, receipt: null } }),
    );
    const name = '0-' + digest(bytes);
    writeFileSync(join(orphan, name), bytes);
    writeFileSync(orphan + '.head', name);
    expect(readPreparedHistory(orphan).consistent).toBe(false);
  });

  it('blocks fallback on surviving prepared inventory after losing all task address keys', async () => {
    const t = await trialFixture(false);
    const sender = t.reopen(trialClient(t).client);
    await sender.send(t.nonce);
    await sender.record(t.nonce);
    const route = parsePreparedTaskRegistration(t.f.ordinaryConfig, t.f.workspace);
    const id = t.base.scope.target.workflowId;
    const select = (workflowId = id) => selectPreparedTaskOrigin(t.f.workspace, route, workflowId);
    const local = join(t.f.home, 'backend-assignments', '.prepared-' + t.a.projectId);
    const external = join(
      dirname(t.a.registration.path),
      '.agent-workflow-preparations',
      '.prepared-' + t.a.projectId,
    );
    const origin = join(
      external,
      readdirSync(external).find((name) => name.startsWith('origin-'))!,
    );
    rmSync(local, { recursive: true });
    for (const name of readdirSync(external)) {
      const path = join(external, name);
      if (path !== origin) rmSync(path, { recursive: true });
    }
    await expect(select()).rejects.toThrow(/origin-unknown/);
    const first = join(
      origin,
      readdirSync(origin).find((name) => name.startsWith('0-'))!,
    );
    const original = readFileSync(first);
    const row = JSON.parse(original.toString()) as {
      owner: { taskId: string; directory: string };
      head: string;
    };
    row.owner.taskId = 'other';
    writeFileSync(first, JSON.stringify(row));
    await expect(select()).rejects.toThrow(/origin-unknown/);
    // Even a plausible first pointer cannot override the other surviving owners.
    row.owner.directory = join(
      dirname(row.owner.directory),
      'start-v2-' + digest(JSON.stringify([t.a.projectId, 'other'])),
    );
    writeFileSync(first, JSON.stringify(row));
    await expect(select()).rejects.toThrow(/origin-unknown/);
    writeFileSync(first, original);
    const duplicate = '0-' + 'f'.repeat(64);
    writeFileSync(join(origin, duplicate), JSON.stringify({ ...row, head: duplicate }));
    await expect(select(id + '-unrelated')).rejects.toThrow(/origin-unknown/);
    writeFileSync(join(origin, duplicate), original.toString().replace(row.head, duplicate));
    await expect(select(id + '-unrelated')).rejects.toThrow(/origin-unknown/);
    unlinkSync(join(origin, duplicate));
    // A coherent unrelated owner is excluded without opening its private journal.
    const journal = historyDirectory(t.base.directory);
    renameSync(journal, journal + '.offline');
    await expect(select(id + '-unrelated')).resolves.toBeNull();
    const marker = join(origin, 'withdrawal-' + 'b'.repeat(64));
    writeFileSync(marker, 'b'.repeat(64));
    await expect(select(id + '-unrelated')).resolves.toBeNull();
    writeFileSync(marker, 'corrupt');
    await expect(select(id + '-unrelated')).rejects.toThrow(/origin-unknown/);
    unlinkSync(marker);
    renameSync(origin, join(external, 'origin-' + '0'.repeat(64)));
    await expect(select(id + '-unrelated')).rejects.toThrow(/origin-unknown/);
  });

  it('refuses a second indistinguishable root even with an explicit candidate and without relying on the latest Run', async () => {
    const t = await trialFixture(false);
    const { client, first, runId } = trialClient(t);
    const sender = t.reopen(client);
    await sender.send(t.nonce);
    const dir = historyDirectory(t.base.directory);
    const before = readdirSync(dir);
    const other = 'duplicate';
    const duplicate = { ...first, firstExecutionRunId: other, originalExecutionRunId: other };
    const current = client.workflow.getHandle;
    const conflicting = {
      ...client,
      workflow: {
        ...client.workflow,
        list: () => [{ workflowId: first.workflowId, runId: other }],
        getHandle: (id: string, run?: string) =>
          run === other
            ? {
                fetchHistory: async () => ({
                  events: [
                    {
                      eventId: 1,
                      eventType:
                        proto.temporal.api.enums.v1.EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED,
                      workflowExecutionStartedEventAttributes: duplicate,
                    },
                  ],
                }),
              }
            : current(id, run),
      },
    } as unknown as Client;
    await expect(t.reopen(conflicting).record(t.nonce, runId)).rejects.toThrow(/unknown/);
    await expect(t.reopen(conflicting).inspect(t.nonce)).rejects.toThrow(/unknown/);
    duplicate.identity = 'foreign';
    await expect(t.reopen(conflicting).inspect(t.nonce)).resolves.toMatchObject({ runId });
    duplicate.identity = first.identity;
    duplicate.memo = {
      fields: { agentWorkflowDispatch: defaultPayloadConverter.toPayload('other') },
    };
    await expect(t.reopen(conflicting).inspect(t.nonce)).resolves.toMatchObject({ runId });
    expect(readdirSync(dir)).toEqual(before);
  });

  it('keeps ambiguous restored intent names pending without matching another receipt by case', async () => {
    const t = await setup(false);
    const root = t.base.directory;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const stem = digest('restored');
    const intent = stem + '.INTENT.JSON';
    writeFileSync(join(root, intent), '{}');
    writeFileSync(join(root, stem + '.run.json'), '{}');
    expect(quiesceTaskDispatch(root)).toEqual({ status: 'unknown', pending: [intent] });
    renameSync(join(root, intent), join(root, stem + '.intent.json'));
    expect(quiesceTaskDispatch(root)).toEqual({ status: 'quiesced', pending: [] });
    unlinkSync(join(root, stem + '.run.json'));
    expect(quiesceTaskDispatch(root).status).toBe('unknown');
  });

  it('retries the directory sync before confirming a previously linked stop', async () => {
    const t = await setup(false);
    const root = t.base.directory;
    const marker = join(root, 'quiesced');
    const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      const current = realFs.fstatSync(fd);
      const target = lstatSync(root);
      if (current.dev === target.dev && current.ino === target.ino)
        throw new Error('stop directory sync failed');
      realFs.fsyncSync(fd);
    });
    try {
      expect(() => quiesceTaskDispatch(root)).toThrow('stop directory sync failed');
      const linked = lstatSync(marker);
      expect(() => quiesceTaskDispatch(root)).toThrow('stop directory sync failed');
      expect(lstatSync(marker).ino).toBe(linked.ino);
    } finally {
      sync.mockRestore();
    }
    expect(quiesceTaskDispatch(root)).toEqual({ status: 'quiesced', pending: [] });
  });

  it('requires the original quiescence marker before confirming a policy stop', async () => {
    const t = await setup(false);
    const root = t.base.directory;
    const marker = join(root, 'quiesced');
    expect(quiesceTaskDispatch(root).status).toBe('quiesced');
    renameSync(marker, marker + '.saved');
    symlinkSync(marker + '.saved', marker);
    expect(() => quiesceTaskDispatch(root)).toThrow();
    unlinkSync(marker);
    writeFileSync(marker, 'damaged');
    expect(() => quiesceTaskDispatch(root)).toThrow();
    expect(readFileSync(marker, 'utf8')).toBe('damaged');
  });

  it('requires the independent inventory before creating a preparation on read-only common Git', async () => {
    const t = await setup(false);
    const common = dirname(t.f.home);
    const mode = lstatSync(common).mode;
    const gate = t.open();
    try {
      chmodSync(common, 0o555);
      expect(() => gate.registerPreparation()).toThrow(/EACCES/);
      expect(readdirSync(t.base.directory)).toEqual([]);
      chmodSync(common, mode);
      mkdirSync(join(common, 'agent-workflow-preparations'), { mode: 0o700 });
      chmodSync(common, 0o555);
      expect(gate.registerPreparation().revoke).toMatch(/^Отзываю запуск /u);
    } finally {
      chmodSync(common, mode);
    }
  });

  it('registers under a read-only common Git directory and refuses an unsafe policy lock parent', async () => {
    const t = await setup(false);
    const { register } = registration(t);
    const home = t.f.home;
    const common = dirname(home);
    const mode = lstatSync(common).mode;
    chmodSync(common, 0o555);
    try {
      expect(register().after).toBe(digest(readFileSync(t.file)));
    } finally {
      chmodSync(common, mode);
    }
    const saved = lstatSync(home).mode;
    chmodSync(home, 0o777);
    expect(register).toThrow('backend-parent-unsafe');
    chmodSync(home, saved);
    renameSync(home, home + '-outside');
    symlinkSync(home + '-outside', home);
    expect(register).toThrow('backend-parent-unsafe');
    expect(existsSync(join(home, '.policy-lock'))).toBe(false);
  });

  it('rejects a replaced home before staging and preserves the replacement lock', async () => {
    const t = await setup(false);
    const { host, request } = registration(t);
    const home = t.f.home;
    const bytes = readFileSync(t.file);
    let replaced = false;
    const current = () => {
      if (!replaced) {
        renameSync(home, home + '-original');
        cpSync(home + '-original', home, { recursive: true });
        replaced = true;
      }
      return host.current();
    };
    expect(() => registerHostTask({ ...host, current }, request)).toThrow('backend-root-changed');
    expect(readFileSync(t.file)).toEqual(bytes);
    expect(existsSync(join(home, 'backend-registrations'))).toBe(false);
    expect(existsSync(join(home, '.policy-lock'))).toBe(true);
    expect(existsSync(join(home + '-original', '.policy-lock'))).toBe(true);
  });

  it('retains an interrupted first enrollment before sender publication and permits the exact retry', async () => {
    const t = await setup(false);
    const { host, request } = registration(t);
    const other = join(t.f.root, 'other');
    mkdirSync(other, { mode: 0o700 });
    const witness = join(dirname(t.f.home), 'agent-workflow-preparations');
    const sync = artifactFiles.syncDirectory;
    const cut = vi.spyOn(artifactFiles, 'syncDirectory').mockImplementation((path) => {
      sync(path);
      if (path !== dirname(t.f.home) || !existsSync(witness)) return;
      expect(existsSync(join(t.base.directory, 'admission-lock'))).toBe(true);
      expect(existsSync(join(t.f.home, '.assignment-lock-' + t.a.projectId))).toBe(true);
      expect(() => registerHostTask({ ...host, directory: other }, request)).toThrow(/EEXIST/);
      throw Error('interrupted before sender publication');
    });
    try {
      expect(() => t.open().registerPreparation()).toThrow('interrupted before sender publication');
    } finally {
      cut.mockRestore();
    }
    expect(readdirSync(t.base.directory)).toEqual([]);
    expect(readdirSync(witness)).toEqual([]);
    expect(t.open().registerPreparation().revoke).toMatch(/^Отзываю запуск /u);
  });

  it('serializes both registrations and reopening across senders and retains independent evidence', async () => {
    const t = await setup(false);
    const { host, request } = registration(t);
    const other = join(t.f.root, 'restored');
    quiesceTaskDispatch(other);
    const bytes = readFileSync(t.file);
    const next = { sha256: digest(bytes), bytes: bytes.length };
    const previous = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        newTasks: 'blocked',
        startAdmission: 'task-start-admission/1',
      }),
    );
    const path = join(other, 'policy-' + digest(previous));
    writeFileSync(path, previous, { mode: 0o600 });
    writeFileSync(
      path + '.transition',
      JSON.stringify({ next, mode: lstatSync(t.file).mode & 0o777 }),
      { mode: 0o600 },
    );
    const reopen = () => reopenTaskDispatch(other, t.f.workspace, next);
    const gate = t.open();
    const { revoke } = gate.registerPreparation();
    expect(() => reopen()).toThrow('task-dispatch-policy-transition-unknown');
    expect(existsSync(join(other, 'quiesced'))).toBe(true);
    const third = join(t.f.root, 'third');
    mkdirSync(third, { mode: 0o700 });
    const independent = hostStartAdmission({
      ...t.base,
      directory: join(t.f.root, 'fourth'),
      preparation: t.preparation,
    });
    const requestRevocation = t.f.agree(revoke, 'withdraw');
    let received = false;
    const current = () => {
      expect(reopen).toThrow(/EEXIST/);
      expect(() => independent.registerPreparation()).toThrow(/EEXIST/);
      if (!received) {
        expect(gate.status(null).mayHaveSent).toBe(false);
        expect(gate.accept(requestRevocation).mayHaveSent).toBe(false);
        received = true;
      }
      return host.current();
    };
    registerHostTask({ ...host, directory: third, current }, request);
    expect(received).toBe(true);
  });

  it('keeps the transition closed whichever side takes the admission lock first', async () => {
    const a = await setup(false);
    expect(quiesceTaskDispatch(a.base.directory)).toEqual({ status: 'quiesced', pending: [] });
    expect(() => a.open().registerPreparation()).toThrow(/quiesced/);
    const b = await trialFixture(false);
    const { client } = trialClient(b);
    const trial = b.reopen(client);
    b.authorize.mockImplementationOnce(() => {
      expect(() => quiesceTaskDispatch(b.base.directory)).toThrow(/EEXIST/);
      return b.f.input.startAdmission;
    });
    await trial.send(b.nonce);
    expect(quiesceTaskDispatch(b.base.directory).status).toBe('unknown');
    expect(existsSync(join(b.base.directory, 'quiesced'))).toBe(true);
    b.open().accept(b.f.agree(b.revoke, 'withdraw'));
    const receipt = await trial.record(b.nonce);
    await expect(trial.inspect(b.nonce)).resolves.toEqual(receipt);
    expect(() => reopenTaskDispatch(b.base.directory, b.f.workspace, {})).toThrow(
      /transition-unknown/,
    );
    const orphan = join(a.base.directory, 'start-v2-' + digest('missing') + '.head');
    symlinkSync('lost', orphan);
    expect(quiesceTaskDispatch(a.base.directory).status).toBe('unknown');
  });

  it.each([
    ['127.0.0.1:7233', 'ordinary'],
    ['192.0.2.1:7233', trialQueue()],
  ])('rejects a non-trial route %s %s before the decision', async (address, queue) => {
    const t = await trialFixture(false, address, queue);
    const { client, start } = trialClient(t);
    await expect(t.reopen(client).send(t.nonce)).rejects.toThrow(/trial-required/);
    expect(t.open().status(null).mayHaveSent).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it('refuses implicit retries, other sender identities and ordinary queues before deciding', async () => {
    const t = await trialFixture(false);
    const { client, start } = trialClient(t);
    const options = trialOptions(t);
    for (const connection of [
      { ...options.connection, interceptors: [() => {}] },
      { ...options.connection, channelArgs: {} },
    ]) {
      const wrong = {
        ...client,
        connection: { ...client.connection, options: connection },
      } as unknown as Client;
      await expect(t.reopen(wrong).send(t.nonce)).rejects.toThrow(/trial-required/);
    }
    for (const workflow of [
      { ...options.workflow, identity: 'another' },
      { ...options.workflow, interceptors: [() => {}] },
    ]) {
      const wrong = {
        ...client,
        workflow: { ...client.workflow, options: workflow },
      } as unknown as Client;
      await expect(t.reopen(wrong).send(t.nonce)).rejects.toThrow(/trial-required/);
    }
    expect(t.open().status(null)).toMatchObject({ mayHaveSent: false });
    expect(start).not.toHaveBeenCalled();
  });

  // Count each wire request before forwarding. Suppress the successful payload
  // and return retryable UNAVAILABLE to the SDK only after the server commits.
  async function lostReplyBoundary(address: string) {
    const server = http2.createServer();
    const sessions = new Set<http2.ServerHttp2Session>();
    const starts: string[] = [];
    const discarded: string[] = [];
    const signals: string[] = [];
    const discardedSignals: string[] = [];
    server.on('session', (session) => {
      sessions.add(session);
      session.once('close', () => sessions.delete(session));
    });
    server.on('stream', (incoming, headers) => {
      const stream = incoming as http2.ServerHttp2Stream;
      const path = String(headers[':path']);
      const start = path.endsWith('/StartWorkflowExecution');
      const signal = path.endsWith('/SignalWorkflowExecution');
      const lose = start || signal;
      if (start) starts.push(path);
      if (signal) signals.push(path);
      // The server may retire a session while another host process restarts.
      // Give each RPC its own session and forward it exactly once.
      const upstream = http2.connect('http://' + address);
      const fail = () => stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
      upstream.on('error', fail);
      stream.on('error', () => upstream.destroy());
      stream.once('close', () => upstream.destroy());
      const destination = upstream.request({ ...headers, ':authority': address });
      let trailers: http2.IncomingHttpHeaders = {};
      destination.on('response', (response) => {
        if (!stream.closed && !stream.destroyed)
          stream.respond(response, { waitForTrailers: true });
      });
      destination.on('trailers', (value) => {
        trailers = value;
      });
      stream.on('wantTrailers', () => {
        if (lose) {
          (start ? discarded : discardedSignals).push(String(trailers['grpc-status']));
          stream.sendTrailers({ 'grpc-status': '14', 'grpc-message': 'lost SDK response' });
        } else stream.sendTrailers(trailers);
      });
      destination.on('error', fail);
      stream.pipe(destination);
      if (lose) destination.resume().on('end', () => stream.end());
      else destination.pipe(stream);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
      address: '127.0.0.1:' + (server.address() as { port: number }).port,
      starts,
      discarded,
      signals,
      discardedSignals,
      async close() {
        for (const session of sessions) session.destroy();
        server.close();
        await once(server, 'close');
      },
    };
  }

  async function runTrialProcess(t: Awaited<ReturnType<typeof trialFixture>>, interrupt: boolean) {
    const file = join(t.f.root, 'trial.json');
    const route = t.inspect().dispatch.route;
    writeFileSync(
      file,
      JSON.stringify({
        issuer: t.base.source.issuer,
        registration: route.registration,
        taskQueue: t.taskQueue,
        connection: trialOptions(t).connection,
        directory: t.base.directory,
        transcript: t.base.transcript,
        scope: t.base.scope,
        admission: t.f.input.startAdmission,
        value: t.value,
        consent: t.preparation.consent(),
        nonce: t.nonce,
        right: t.rights()[0],
        interrupt,
      }),
      { mode: 0o600 },
    );
    const invoke = () =>
      promisify(execFile)(
        process.execPath,
        ['--import', 'tsx', 'tests/temporal/preparedDispatchTrial.mjs', file],
        {
          cwd: fileURLToPath(new URL('../../', import.meta.url)),
          timeout: 15000,
          env: { ...process.env, CODEX_THREAD_ID: t.f.threadId },
        },
      );
    if (interrupt) {
      await expect(invoke()).rejects.toMatchObject({ code: 73 });
      expect(existsSync(file + '.trace')).toBe(false);
      return [];
    }
    await Promise.all([invoke(), invoke()]);
    return readFileSync(file + '.trace', 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            type?: string;
            options?: {
              args: unknown[];
              workflowId: string;
              taskQueue: string;
              memo: Record<string, string>;
            };
            error?: string;
            code?: number;
          },
      );
  }

  async function checkReceiptCli(
    t: Awaited<ReturnType<typeof trialFixture>>,
    receipt: string,
    expected: Awaited<ReturnType<typeof readPreparedLocalTask>>,
  ) {
    const workflowId = t.base.scope.target.workflowId;
    const registration = t.a.registration.path;
    symlinkSync(
      fileURLToPath(new URL('../../cli/entry.mjs', import.meta.url)),
      join(t.f.root, 'agent-workflow'),
    );
    const run = async (file: string, args: string[]) => {
      const result = await promisify(execFile)(file, args, {
        cwd: t.f.workspace,
        timeout: 10000,
        env: {
          ...process.env,
          PATH: t.f.root + ':' + process.env.PATH,
          CODEX_HOME: t.f.root,
          CODEX_THREAD_ID: t.f.threadId,
        },
      }).then(
        ({ stdout }) => ({ stdout, code: 0 }),
        ({ stdout, code }: { stdout: string; code: unknown }) => ({ stdout, code }),
      );
      expect(result.code, result.stdout).toBe(1);
      return JSON.parse(result.stdout) as Record<string, unknown>;
    };
    const flags = ['--workflow-id', workflowId, '--temporal-registration', registration];
    const command = `agent-workflow task-chat status --workflow-id ${workflowId} --temporal-registration '${registration}' --start-receipt ${receipt}`;
    const home = join(t.f.home, 'backend-starts');
    for (const archived of [true, false]) {
      if (!archived) renameSync(home, home + '.saved');
      for (const action of ['status', 'result']) {
        const read = (...extra: string[]) =>
          run('agent-workflow', ['task-chat', action, ...extra, ...flags]);
        const implicit = await read();
        expect(implicit).toEqual({ ...expected, next_action: command });
        expect(await read('--start-receipt', receipt)).toEqual(implicit);
        expect(await read('--start-receipt', 'foreign')).toEqual({
          status: 'unknown',
          reason: 'task-dispatch-origin-unknown',
          workflowId,
          next_action: null,
        });
        expect(await run('/bin/sh', ['-c', implicit.next_action as string])).toEqual(implicit);
      }
    }
  }

  async function trialServer(shortPoll = false) {
    const { TestWorkflowEnvironment } = await import('@temporalio/testing');
    const executable = fileURLToPath(
      new URL('../../tmp/temporal-downloads/temporal-v1.9.1', import.meta.url),
    );
    return TestWorkflowEnvironment.createLocal({
      server: {
        ip: '127.0.0.1',
        ui: false,
        // Exercise real successive Worker polls without a minute of idle time per admission.
        ...(shortPoll && {
          extraArgs: ['--dynamic-config-value', 'matching.longPollExpirationInterval="2s"'],
        }),
        executable: { type: 'existing-path', path: executable },
      },
    });
  }

  it('proves only a stable open original history before first admission', async () => {
    const { recordedRun, verifyFirstAdmissionHistory } =
      await import('../../src/client/preparedRunEvidence.js');
    const t = await verifiedTrialFixture();
    const mock = trialClient(t);
    const sender = t.reopen(mock.client);
    await sender.send(t.nonce, t.deadline());
    const receipt = (await sender.record(t.nonce)).receipt!;
    const key = [t.f.workspace, t.a.projectId, t.a.taskId, receipt] as const;
    const prove = () => verifyFirstAdmissionHistory(recordedRun(...key), t.deadline());
    const { History, HistoryEvent } = proto.temporal.api.history.v1;
    const { EventType: E } = proto.temporal.api.enums.v1;
    const first = (await mock.history()).events[0]!;
    const scheduled = {
      eventId: 2,
      eventType: E.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED,
      workflowTaskScheduledEventAttributes: {},
    };
    const started = {
      eventId: 3,
      eventType: E.EVENT_TYPE_WORKFLOW_TASK_STARTED,
      workflowTaskStartedEventAttributes: { scheduledEventId: 2 },
    };
    const completed = {
      eventId: 4,
      eventType: E.EVENT_TYPE_WORKFLOW_TASK_COMPLETED,
      workflowTaskCompletedEventAttributes: { scheduledEventId: 2, startedEventId: 3 },
    };
    const clean = [first, scheduled, started, completed].map((e) => HistoryEvent.fromObject(e));
    const proof = {
      lastEventId: 4,
      sha256: digest(History.encode({ events: clean }).finish()),
    };
    const description = mock.getHandle().describe().raw;
    const info = description.workflowExecutionInfo;
    let events = clean;
    const afterRead = vi.fn();
    Object.assign(mock.client.workflow, {
      getHandle: () => ({
        fetchHistory: async () => {
          const current = events;
          afterRead();
          return { events: current };
        },
        describe: () => ({
          raw: {
            ...description,
            workflowExecutionInfo: { ...info, historyLength: events.length },
          },
        }),
      }),
    });
    await expect(prove()).resolves.toEqual(proof);
    await capturePreparedRun(...key);
    await expect(prove()).resolves.toEqual(proof);
    for (const extra of [
      { eventType: E.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED, activityTaskScheduledEventAttributes: {} },
      {
        eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED,
        workflowExecutionSignaledEventAttributes: {},
      },
      { ...started, workflowTaskStartedEventAttributes: { scheduledEventId: 9 } },
      { ...scheduled, eventId: 3 },
      { ...scheduled, markerRecordedEventAttributes: {} },
    ]) {
      events = [clean[0]!, HistoryEvent.fromObject({ eventId: 2, ...extra })];
      await expect(prove()).rejects.toThrow();
    }
    events = clean;
    Object.assign(description, { workflowExtendedInfo: { resetRunId: 'other' } });
    await expect(prove()).rejects.toThrow();
    Reflect.deleteProperty(description, 'workflowExtendedInfo');
    for (const key of [
      'pendingActivities',
      'pendingChildren',
      'pendingNexusOperations',
      'callbacks',
    ]) {
      Object.assign(description, { [key]: [{}] });
      await expect(prove()).rejects.toThrow();
      Reflect.deleteProperty(description, key);
    }
    const changed = [...clean];
    changed[1] = HistoryEvent.fromObject({ ...scheduled, version: 1 });
    afterRead.mockImplementationOnce(() => {
      events = changed;
    });
    await expect(prove()).rejects.toThrow();
    expect((await prove()).sha256).not.toBe(proof.sha256);
    const run = recordedRun(...key);
    const file = join(run.root, run.entry.state.events!.start.sha256);
    renameSync(file, file + '.lost');
    await expect(prove()).rejects.toThrow();
    renameSync(file + '.lost', file);

    // Admission races capture. Its independently published proof covers a
    // different intermediate event even though the recorded start agrees.
    const { hostJournal } = await import('../../src/worker/hostStartAdmission.js');
    const firstAdmission = {
      ...firstProof(receipt, run.origin.runId, proof.sha256),
      history: proof,
    };
    afterRead.mockImplementationOnce(() => {
      hostJournal(run.directory).append(
        run.entry.names,
        { ...run.entry.state, firstAdmission },
        (name) => pinPreparedTask(run.home, run.owner, name, false),
        false,
      );
    });
    await expect(capturePreparedRun(...key)).rejects.toThrow();
    await expect(capturePreparedRun(...key)).rejects.toThrow();
    events = clean.slice(0, 3);
    await expect(capturePreparedRun(...key)).rejects.toThrow();
    events = clean;
    await capturePreparedRun(...key);
    await expect(prove()).rejects.toThrow();
  });

  function firstProof(receipt: string, runId: string, sha256: string) {
    return {
      receipt,
      runId,
      history: { lastEventId: 1, sha256 },
      budget: { limit: 2, used: 1, required: 1, manifest: { bytes: 1, sha256: digest('budget') } },
      progress: { firstNs: ['1', '2', '3'], lastNs: ['2', '3', '4'] },
    };
  }

  it('rejects a damaged, replaced or erased first admission in the sender chain', async () => {
    const { t, key, revoke } = await withdrawalFixture();
    const { hostJournal } = await import('../../src/worker/hostStartAdmission.js');
    const dir = historyDirectory(t.base.directory);
    const proof = firstProof(key[3], t.read().state.origin!.runId, digest('history'));
    function copy() {
      const path = mkdtempSync(join(t.f.root, 'first-'));
      cpSync(dir, path, { recursive: true });
      for (const suffix of ['.head', '.stop'])
        if (existsSync(dir + suffix)) cpSync(dir + suffix, path + suffix);
      const journal = hostJournal(path);
      return (first?: unknown, changed = false) => {
        const { names, state } = journal.read();
        if (changed) state.transcript += '.other';
        journal.append(names, { ...state, firstAdmission: first } as typeof state, () => {}, false);
        return journal.read().consistent;
      };
    }
    for (const invalid of [
      null,
      { ...proof, extra: true },
      { ...proof, receipt: 'foreign' },
      { ...proof, runId: 'foreign' },
      { ...proof, history: { ...proof.history, lastEventId: 0 } },
      { ...proof, history: { ...proof.history, sha256: 'invalid' } },
      ...[{ limit: 1.5 }, { used: -1 }, { required: 0 }, { required: 2 }, { manifest: {} }].map(
        (change) => ({ ...proof, budget: { ...proof.budget, ...change } }),
      ),
      ...[
        { firstNs: [] },
        { lastNs: [] },
        { firstNs: ['x', '2', '3'] },
        { lastNs: ['1', '2', '3'] },
      ].map((change) => ({ ...proof, progress: { ...proof.progress, ...change } })),
    ])
      expect(copy()(invalid)).toBe(false);
    expect(copy()(proof, true)).toBe(false);
    const append = copy();
    expect(append(proof)).toBe(true);
    expect(append(proof)).toBe(true);
    expect(append()).toBe(false);
    const replace = copy();
    expect(replace(proof)).toBe(true);
    expect(replace({ ...proof, history: { ...proof.history, lastEventId: 2 } })).toBe(false);
    revoke();
    expect(copy()(proof)).toBe(false);
  });

  it.each([false, true])(
    'retains the complete held Run proof across loss of read keys and rejects a missing signal, admitted=%s',
    async (admitted) => {
      const { recordedRun } = await import('../../src/client/preparedRunEvidence.js');
      const { preparedWithdrawal } = await import('../../src/client/preparedTaskJournal.js');
      const { hostJournal } = await import('../../src/worker/hostStartAdmission.js');
      const t = await verifiedTrialFixture();
      const mock = trialClient(t);
      const sender = t.reopen(mock.client);
      await sender.send(t.nonce, t.deadline());
      const receipt = (await sender.record(t.nonce)).receipt!;
      const key = [t.f.workspace, t.a.projectId, t.a.taskId, receipt] as const;
      await capturePreparedRun(...key);
      if (admitted) {
        const before = recordedRun(...key);
        const { History } = proto.temporal.api.history.v1;
        const history = History.encode(History.fromObject(await mock.history())).finish();
        const firstAdmission = firstProof(
          receipt,
          before.origin.runId,
          digest(Buffer.from(history)),
        );
        hostJournal(before.directory).append(
          before.entry.names,
          { ...before.entry.state, firstAdmission },
          (name) => pinPreparedTask(before.home, before.owner, name, false),
          false,
        );
      }
      t.open().accept(t.f.agree(t.revoke, 'withdraw'));
      const run = recordedRun(...key);
      const intent = preparedWithdrawal(run.entry.state);
      hostJournal(run.directory).append(
        run.entry.names,
        { ...run.entry.state, withdrawalIntent: intent },
        (name) => pinPreparedTask(run.home, run.owner, name, false),
        false,
      );
      const events = [(await mock.history()).events[0]!, ...withdrawalEvents(intent)];
      const description = mock.getHandle().describe();
      const info = description.raw.workflowExecutionInfo;
      const read = () =>
        readPreparedLocalTask(t.f.workspace, t.config, mock.first.workflowId, 'status', receipt);
      const reordered = [events[0]!, { ...events[2]!, eventId: 2 }, { ...events[1]!, eventId: 3 }];
      const snapshots = [events.slice(0, 3), reordered, events.slice(0, 2), events.slice(0, 4)];
      let history = snapshots[0]!;
      Object.assign(mock.client.workflow, {
        getHandle: (_id: string, runId?: string) => {
          if (runId) history = snapshots.shift()!;
          return {
            fetchHistory: async () => ({ events: history }),
            describe: async () => ({
              ...description,
              raw: { workflowExecutionInfo: { ...info, historyLength: history.length } },
            }),
          };
        },
      });
      // Both histories contain the signal, but disagree about its position.
      expect(await read()).toMatchObject({ status: 'unknown' });
      // A later Workflow Task may extend the same signal prefix.
      expect(await read()).toMatchObject({
        revocation: {
          delivery: 'received',
          message: expect.stringContaining('Temporal записал запрет') as unknown,
        },
      });
      Object.assign(mock.client.workflow, {
        getHandle: () => ({
          fetchHistory: async () => ({ events }),
          describe: async () => ({
            ...description,
            status: { name: 'COMPLETED' },
            raw: {
              workflowExecutionInfo: {
                ...info,
                status: 2,
                closeTime: events.at(-1)!.eventTime,
                historyLength: events.length,
              },
            },
          }),
        }),
      });
      const delivery = admitted ? 'run-ended-after-admission' : 'held-run-ended';
      const admission = admitted ? { firstAdmission: 'recorded' } : {};
      const ended = { status: 'ended', delivery, retain: true, ...admission };
      expect(await capturePreparedRun(...key)).toMatchObject({ delivery, ...admission });
      expect(readPreparedRetention(...key, 0)).toMatchObject(ended);
      const pinned = recordedRun(...key);
      const signal = pinned.entry.state.events!.heldHistory![0]!;
      await capturePreparedRun(...key);
      expect(recordedRun(...key).entry.names).toEqual(pinned.entry.names);
      expect(await read()).toMatchObject({
        ...admission,
        revocation: {
          delivery,
          message: expect.stringContaining(
            admitted ? 'первый допуск' : 'исходный Run принял запрет и завершился',
          ) as unknown,
        },
      });
      // The same start, signal and completion cannot replace a different
      // intervening Workflow Task in the independently pinned history.
      const task = events[2]!;
      const originalTime = task.eventTime!;
      task.eventTime = events[0]!.eventTime!;
      expect(await read()).toMatchObject({ status: 'unknown' });
      await expect(capturePreparedRun(...key)).rejects.toThrow();
      task.eventTime = originalTime;
      const file = join(run.root, signal.sha256);
      renameSync(file, file + '.lost');
      expect(await read()).toMatchObject({
        revocation: { delivery },
        report: {
          issues: expect.arrayContaining([
            'Сохранённые события неполны или повреждены.',
          ]) as unknown,
        },
      });
      expect(readPreparedRetention(...key, 0)).toMatchObject({ status: 'unknown', retain: true });
      await expect(capturePreparedRun(...key)).rejects.toThrow();
      renameSync(file + '.lost', file);
      unlinkSync(run.readRoute.route.registration.temporalReadTls!.key);
      expect(readPreparedRetention(...key, 0)).toMatchObject(ended);
    },
  );

  if (process.env.AW_PREPARED_TRIAL_SDK === '1') {
    it('forwards a later request once after the trial server retires its session', async () => {
      const received: string[] = [];
      const server = http2.createServer();
      server.on('stream', (incoming, headers) => {
        const stream = incoming as http2.ServerHttp2Stream;
        received.push(String(headers[':path']));
        stream.respond({ ':status': 200 }, { waitForTrailers: true });
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.session!.goaway();
        stream.end();
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = '127.0.0.1:' + (server.address() as { port: number }).port;
      const wire = await lostReplyBoundary(address);
      const client = http2.connect('http://' + wire.address);
      try {
        for (const path of ['/StartWorkflowExecution', '/SignalWorkflowExecution']) {
          const request = client.request({ ':path': path });
          const trailers = once(request, 'trailers');
          request.end();
          request.resume();
          expect((await trailers)[0]).toMatchObject({ 'grpc-status': '14' });
        }
        expect(received).toEqual(['/StartWorkflowExecution', '/SignalWorkflowExecution']);
        expect(wire.discarded).toEqual(['0']);
        expect(wire.discardedSignals).toEqual(['0']);
      } finally {
        client.destroy();
        await wire.close();
        server.close();
        await once(server, 'close');
      }
    }, 5000);

    function readTrialCli(
      t: Awaited<ReturnType<typeof verifiedInputs>>,
      receipt: string,
      action: 'status' | 'result',
    ) {
      return promisify(execFile)(
        process.execPath,
        [
          fileURLToPath(new URL('../../cli/entry.mjs', import.meta.url)),
          'task-chat',
          action,
          '--workflow-id',
          t.base.scope.target.workflowId,
          '--temporal-registration',
          t.a.registration.path,
          '--start-receipt',
          receipt,
        ],
        {
          cwd: t.f.workspace,
          timeout: 15000,
          env: { ...process.env, CODEX_HOME: t.f.root, CODEX_THREAD_ID: t.f.threadId },
        },
      ).then(
        ({ stdout }) => ({ code: 0, stdout }),
        ({ code, stdout }: { code: number; stdout: string }) => ({ code, stdout }),
      );
    }

    type ActiveExecutorTrial = {
      host: Parameters<typeof hostStartAdmission>[0];
      root: string;
      threadId: string;
      artifactRoot: string;
      store: ReturnType<typeof artifactStore>;
      authority: ArtifactRef;
      runId: string;
      receipt: string;
      deadline(): Date;
      occupy(): Promise<void>;
      busy(): boolean;
      ownerStatus(): Promise<unknown>;
      withdraw(): { independentHold: boolean | null };
      key: [string, string, string, string];
      successor?: {
        transfer(): Promise<string>;
        deliver(): Promise<{
          delivery: string;
          runId: string | null;
          executorStops: { status: string; executors: { id: string; status: string }[] };
        }>;
      };
      withdrawal(): ReturnType<typeof preparedWithdrawal>;
    };

    function running(pid: number) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
        throw error;
      }
    }

    async function prepareActiveRoster(
      t: Pick<ActiveExecutorTrial, 'root' | 'store' | 'artifactRoot'>,
    ) {
      const { openReaderBudget } = await import('../../src/adapters/codex/readerBudget.js');
      const { captureTaskBudget } = await import('../../src/worker/taskBudget.js');
      const { createPreparedCheckExecutor } =
        await import('../../src/adapters/project/preparedCheckExecutor.js');
      const cwd = join(realpathSync(t.root), 'check-workspace');
      mkdirSync(cwd, { mode: 0o700 });
      function budget(id: string) {
        const { binding } = openReaderBudget(join(t.root, 'credits-' + id), 1);
        const previous = captureTaskBudget(binding, t.store, null).manifest;
        return { binding, previous, required: 1 };
      }

      const participants = ['alpha', 'beta', 'waiting'].map((id) => {
        const directory = join(t.root, 'executor-' + id);
        const ledger = budget(id);
        const executor = createPreparedCheckExecutor({
          artifactRoot: t.artifactRoot,
          directory,
          id,
          cwd,
          command: {
            executable: process.execPath,
            args: [
              '-e',
              `
              console.log('trial-effect ' + JSON.stringify({ key: ${JSON.stringify(digest(id))}, pid: process.pid }));
              setTimeout(() => {}, 480000);
            `,
            ],
            timeoutMs: 480000,
          },
        });
        return { directory, executor, ledger };
      });
      const roster = participants.map(({ executor }) => executor);
      return { first: budget('first'), participants, roster };
    }

    async function exerciseActiveExecutorStop(
      t: ActiveExecutorTrial,
      prepared: Awaited<ReturnType<typeof prepareActiveRoster>>,
    ) {
      const { captureTaskBudget } = await import('../../src/worker/taskBudget.js');
      const { inspectPreparedCheckStop, runPreparedCheckExecutor } =
        await import('../../src/adapters/project/preparedCheckExecutor.js');
      const { deliverPreparedExecutorStops } =
        await import('../../src/worker/preparedExecutorStops.js');
      const { first, participants, roster } = prepared;
      function readEffects() {
        return participants.flatMap(({ directory }) => {
          const logs = join(directory, 'logs');
          return existsSync(logs)
            ? readdirSync(logs).flatMap((name) =>
                readFileSync(join(logs, name), 'utf8')
                  .trim()
                  .split('\n')
                  .filter((line) => line.startsWith('trial-effect '))
                  .map(
                    (line) =>
                      JSON.parse(line.slice('trial-effect '.length)) as {
                        key: string;
                        pid: number;
                      },
                  ),
              )
            : [];
        });
      }
      function member(runId: string, executor: (typeof roster)[number]) {
        expect(runId).toBe(t.runId);
        const match = participants.find((p) => p.executor.id === executor.id);
        expect(match?.executor).toEqual(executor);
        return match!;
      }
      const gate = hostStartAdmission({
        ...t.host,
        executors: () => roster,
        authorizeFirst: () => t.authority,
        firstBudget: () => first,
        authorizeExecutor(_binding, _journal, runId, executor) {
          member(runId, executor);
          return t.authority;
        },
        executorBudget: (runId, executor) => member(runId, executor).ledger,
      });
      const outcomes: Promise<unknown>[] = [];
      const deliver = () => deliverPreparedExecutorStops(...t.key);
      const begin = (
        id: string,
        apply: Parameters<Parameters<typeof runPreparedCheckExecutor>[1]>[0],
      ) => gate.beginExecutorVerified(t.receipt, id, t.deadline(), apply);
      const counts = () =>
        participants.map(
          ({ ledger }) => captureTaskBudget(ledger.binding, t.store, ledger.previous).used,
        );
      const trialBegan = performance.now();
      let withdrawn = false;
      try {
        const admission = await gate.admitExecutorsVerified(t.receipt, t.deadline());
        expect(admission.executors).toEqual(roster);
        for (const [index, executor] of roster.slice(0, 2).entries()) {
          // Preserve a rejection while waiting for the actual command to reach its effect.
          const run = runPreparedCheckExecutor(
            { artifactRoot: t.artifactRoot, executor, receipt: t.receipt, runId: t.runId },
            (effect) => begin(executor.id, effect),
          ).then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          );
          outcomes.push(run);
          await Promise.race([
            vi.waitFor(() => expect(readEffects()).toHaveLength(index + 1), { timeout: 125000 }),
            run.then((outcome) => {
              throw new Error('check ended before effect', { cause: outcome });
            }),
          ]);
        }
        const before = readEffects();
        expect(before.map(({ key }) => key)).toEqual([digest('alpha'), digest('beta')]);
        expect(before.every(({ pid }) => running(pid))).toBe(true);
        expect(counts()).toEqual([1, 1, 0]);
        await t.occupy();
        expect(t.busy()).toBe(true);
        const successorRunId = await t.successor?.transfer();
        if (successorRunId) {
          expect(successorRunId).not.toBe(t.runId);
          const effect = vi.fn();
          await expect(begin('waiting', effect)).rejects.toThrow();
          expect(effect).not.toHaveBeenCalled();
          expect(counts()).toEqual([1, 1, 0]);
        }
        const withdrawal = t.withdraw();
        expect(withdrawal.independentHold).toBe(true);
        withdrawn = true;
        const forbidden = vi.fn();
        await expect(begin('waiting', forbidden)).rejects.toThrow();
        expect(forbidden).not.toHaveBeenCalled();
        const [alpha, beta, waiting] = roster;
        const offline = participants[1]!.directory;
        renameSync(offline, offline + '.unavailable');
        const proofFor = (executor: (typeof roster)[number]) =>
          inspectPreparedCheckStop({
            artifactRoot: t.artifactRoot,
            executor,
            receipt: t.receipt,
            runId: t.runId,
            withdrawal: t.withdrawal(),
            started: executor.id !== waiting!.id,
          });
        async function confirmed(executor: (typeof roster)[number]) {
          return {
            id: executor.id,
            status: 'confirmed',
            ...(t.successor && {
              runId: t.runId,
              ack: await proofFor(executor),
            }),
          };
        }
        let partial;
        try {
          if (t.successor) {
            const result = await t.successor.deliver();
            expect(result.runId).toBe(successorRunId);
            expect(['held-run-ended', 'signal-recorded']).toContain(result.delivery);
            partial = result.executorStops;
          } else partial = await deliver();
          expect(partial).toEqual({
            status: 'unknown',
            executors: [
              await confirmed(alpha!),
              { id: beta!.id, status: 'unknown', ...(t.successor && { runId: t.runId }) },
              await confirmed(waiting!),
            ],
          });
          if (!t.successor)
            expect(await t.ownerStatus()).toMatchObject({
              runId: t.runId,
              receipt: t.receipt,
              revoked: true,
              revocation: { executors: partial },
            });
          expect(running(before[0]!.pid)).toBe(false);
          expect(running(before[1]!.pid)).toBe(true);
          expect(t.busy()).toBe(true);
        } finally {
          renameSync(offline + '.unavailable', offline);
        }
        // A separate host exits after durable delivery without handing its result to the caller.
        const hostModule = new URL('../../src/worker/preparedExecutorStops.ts', import.meta.url)
          .href;
        const script = `
          import { deliverPreparedExecutorStops } from ${JSON.stringify(hostModule)};
          const delivered = await deliverPreparedExecutorStops(...process.argv.slice(1));
          if (delivered.status !== 'confirmed') throw new Error(JSON.stringify(delivered));
          process.exit(74);
        `;
        const lost = await promisify(execFile)(
          process.execPath,
          ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', script, ...t.key],
          {
            cwd: t.key[0],
            timeout: 20000,
            env: { ...process.env, CODEX_HOME: t.root, CODEX_THREAD_ID: t.threadId },
          },
        ).then(
          () => {
            throw new Error('expected host exit');
          },
          (error: { code: number; stdout: string; stderr: string }) => error,
        );
        expect(lost.code, lost.stderr).toBe(74);
        expect(lost.stdout).toBe('');
        const repeat = await deliver();
        expect(repeat).toEqual({
          status: 'confirmed',
          executors: await Promise.all(roster.map(confirmed)),
        });
        if (!t.successor)
          expect(await t.ownerStatus()).toMatchObject({
            runId: t.runId,
            receipt: t.receipt,
            revoked: true,
            revocation: { executors: repeat },
          });
        const proofs = await Promise.all(roster.map(proofFor));
        for (const proof of proofs) expect(t.store.read(proof!).length).toBeGreaterThan(0);
        expect(new Set(proofs.map((p) => p!.sha256)).size).toBe(3);
        await Promise.all(outcomes);
        expect(before.every(({ pid }) => !running(pid))).toBe(true);
        expect(performance.now() - trialBegan).toBeLessThan(480000);
        expect(t.busy()).toBe(true);
        await expect(begin('alpha', forbidden)).rejects.toThrow();
        expect(forbidden).not.toHaveBeenCalled();
        expect(counts()).toEqual([1, 1, 0]);
        expect(readEffects()).toEqual(before);
        return {
          withdrawal,
          lostReply: lost.code,
          partial,
          repeat,
          proofs,
          effects: before,
          debits: counts(),
          busyDuringStop: t.busy(),
          successorRunId,
        };
      } finally {
        if (outcomes.length) {
          if (!withdrawn) t.withdraw();
          await deliver();
          await Promise.all(outcomes);
        }
      }
    }

    async function exerciseFirstAdmission(
      test: Awaited<ReturnType<typeof verifiedInputs>>,
      paths: { directory: string; store: string; witness: string; genesis: string },
      stale: ReturnType<typeof test.f.agree>,
      runId: string,
      receipt: string,
    ) {
      const { openReaderBudget } = await import('../../src/adapters/codex/readerBudget.js');
      const { captureTaskBudget } = await import('../../src/worker/taskBudget.js');
      const credits = join(test.f.root, 'first-credits');
      const { binding } = openReaderBudget(credits, 1);
      const previous = captureTaskBudget(binding, test.f.store, null).manifest;
      // The destructive case has its own directory identity and witness.
      // Keep that copy damaged throughout the successful original path.
      const copy = join(test.f.root, 'damaged-credits');
      cpSync(credits, copy, { recursive: true });
      const damaged = {
        credits: copy,
        previous: captureTaskBudget(copy, test.f.store, null).manifest,
      };
      const file = join(test.f.root, 'first.json');
      const consent = test.preparation.consent();
      writeFileSync(
        file,
        JSON.stringify({
          issuer: test.base.source.issuer,
          transcript: test.base.transcript,
          scope: test.base.scope,
          artifactRoot: test.f.config.registration.artifactRoot,
          paths,
          authority: test.state,
          actor: test.host.authenticatedActor(),
          admission: test.f.input.startAdmission,
          value: test.value,
          consent,
          stale: { ...consent, source: stale },
          runId,
          receipt,
          credits,
          previous,
          damaged,
        }),
        { mode: 0o600 },
      );
      const invoke = (mode: string) =>
        promisify(execFile)(
          process.execPath,
          ['--import', 'tsx', 'tests/temporal/preparedFirstAdmissionTrial.mjs', file, mode],
          {
            cwd: fileURLToPath(new URL('../../', import.meta.url)),
            timeout: 130000,
            env: { ...process.env, CODEX_THREAD_ID: test.f.threadId },
          },
        );
      const read = () => readPreparedHistory(historyDirectory(paths.directory));
      async function expectExit(mode: string, code: number) {
        const failure = await invoke(mode).then(
          () => {
            throw new Error('expected host exit during ' + mode);
          },
          (error: { code: number; stderr: string }) => error,
        );
        expect(failure.code, failure.stderr).toBe(code);
        return failure.stderr;
      }
      const original = read();
      await expectExit('interrupt', 73);
      expect(read().names).toEqual(original.names);
      expect(existsSync(file + '.actions')).toBe(false);
      unlinkSync(join(copy, 'limit'));
      expect(await expectExit('missing-limit', 1)).toMatch(/ENOENT.*damaged-credits\/limit/u);
      expect(existsSync(join(copy, 'limit'))).toBe(false);
      expect(read().names).toEqual(original.names);
      expect(existsSync(file + '.actions')).toBe(false);
      const { denied: staleDenied } = JSON.parse((await invoke('stale')).stdout) as {
        denied: string;
      };
      expect(staleDenied).toBe('task-template-approval-superseded');
      expect(read().state.firstAdmission).toBeUndefined();
      expect(existsSync(file + '.actions')).toBe(false);
      await expectExit('lose', 74);
      const first = read().state.firstAdmission;
      expect(first).toMatchObject({
        receipt,
        runId,
        budget: { limit: 1, used: 0, required: 1, manifest: previous },
      });
      expect(first!.history.lastEventId).toBeGreaterThan(0);
      expect(first!.history.sha256).toMatch(/^[a-f0-9]{64}$/u);
      const { denied: repeatDenied } = JSON.parse((await invoke('repeat')).stdout) as {
        denied: string;
      };
      expect(repeatDenied).toBe('task-dispatch-events-unknown');
      expect(read().state.firstAdmission).toEqual(first);
      const actions = readFileSync(file + '.actions', 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as unknown);
      expect(actions).toEqual([first]);
      const processes = readFileSync(file + '.processes', 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { mode: string; pid: number });
      expect(processes.map(({ mode }) => mode)).toEqual([
        'interrupt',
        'missing-limit',
        'stale',
        'lose',
        'repeat',
      ]);
      return {
        processes,
        interrupted: 73,
        missingLimitRecreated: existsSync(join(copy, 'limit')),
        staleDenied,
        lostReply: 74,
        repeatDenied,
        actions: actions.length,
        first,
      };
    }

    it.each(
      [false, true].flatMap((template) => [
        {
          template,
          successor: false,
          first: false,
          active: false,
          title: 'reconciles a lost verified TLS dispatch through the registered read channel',
        },
        {
          template,
          successor: false,
          first: true,
          active: false,
          title: 'recovers verified first admission across host exits and delivers withdrawal',
        },
        {
          template,
          successor: false,
          first: true,
          active: true,
          title: 'delivers verified active executor stop with separate primary receipts',
        },
        {
          template,
          first: true,
          active: true,
          successor: true,
          title: 'delivers withdrawal to the verified successor and stops the original roster',
        },
      ]),
    )(
      '$title (template $template)',
      async ({ template, first, active, successor = false }) => {
        const expectedDelivery = first ? 'run-ended-after-admission' : 'held-run-ended';
        const admissionStatus = first ? { firstAdmission: 'recorded' } : {};
        const sdk = await actualSdk;
        const { Worker } = await import('@temporalio/worker');
        const { stopWorker } = await import('../../src/worker/readerHost.js');
        const { deliverPreparedWithdrawal } =
          await import('../../src/worker/preparedWithdrawal.js');
        const { withBudgetTls } = await import('./budgetTls.mjs');
        const { initializeDispatchInstanceStore, dispatchInstanceStore } =
          await import('../../src/worker/dispatchInstanceStore.js');
        const env = await trialServer(successor);
        let boundary: Awaited<ReturnType<typeof lostReplyBoundary>> | undefined;
        try {
          const wire = await lostReplyBoundary(env.address);
          boundary = wire;
          const connect = (options: temporalClient.ConnectionOptions) =>
            sdk.Connection.lazy(options);
          transport.lazy.mockImplementation(connect);
          const peers: Parameters<Parameters<typeof withBudgetTls>[1]>[1]['peers'] = [];
          await withBudgetTls(
            wire.address,
            (_name, report) => {
              peers.push(...report.peers);
            },
            async (connection, address, files, reader, signal) => {
              const taskQueue = trialQueue();
              const route = { address, namespace: 'default', taskQueue };
              const test = await verifiedInputs(
                template,
                route,
                undefined,
                reader(),
                files,
                successor,
              );
              transport.lazy.mockImplementation(connect);
              const { directory } = test.base;
              let actor = test.state.policyOwner;
              const paths = {
                directory,
                store: join(test.f.root, 'instance-store'),
                witness: join(test.f.root, 'instance-witness'),
                authority: test.current,
                authenticatedActor: () => actor,
              };
              const genesis = initializeDispatchInstanceStore(paths);
              const reopenStore = () => dispatchInstanceStore({ ...paths, genesis });
              actor = test.host.authenticatedActor();
              const store = reopenStore();
              store.select(genesis);
              const identity = polling.pollerIdentity(test.configuration, test.owner);
              const workflowsPath = fileURLToPath(
                new URL('./preparedDispatchWorkflow.mjs', import.meta.url),
              );
              let releaseControl!: () => void;
              let controlBusy = false;
              const gate = new Promise<void>((resolve) => {
                releaseControl = resolve;
              });
              const options = {
                connection: env.nativeConnection,
                namespace: route.namespace,
                identity,
                activities: {
                  async occupyControl() {
                    controlBusy = true;
                    await gate;
                    controlBusy = false;
                  },
                },
              };
              const workers: Awaited<ReturnType<typeof Worker.create>>[] = [];
              const runs: Promise<void>[] = [];
              async function launch(queues: Parameters<typeof Worker.create>[0]) {
                const worker = await Worker.create(queues);
                workers.push(worker);
                const run = worker.run();
                runs.push(run);
                void run.catch(() => undefined);
              }
              const channel = sdk.Connection.lazy({
                address,
                tls: dispatchClient.temporalClientTls(files),
                interceptors: [],
                channelArgs: { 'grpc.enable_retries': 0 },
              });
              try {
                await launch({ ...options, taskQueue, workflowsPath, maxCachedWorkflows: 0 });
                await launch({
                  ...options,
                  taskQueue: taskQueue + '.control',
                  maxConcurrentActivityTaskExecutions: 1,
                  maxConcurrentActivityTaskPolls: 1,
                });
                await vi.waitFor(
                  async () => {
                    await connection.withDeadline(Date.now() + 3000, () =>
                      polling.observePollerTimes(
                        connection.workflowService,
                        test.configuration,
                        test.owner,
                      ),
                    );
                  },
                  { timeout: 15000, interval: 300 },
                );
                const deadline = () => new Date(Date.now() + 115000);
                const pin = await store.pin(deadline());
                const prepared = active
                  ? await prepareActiveRoster({
                      root: test.f.root,
                      artifactRoot: test.f.config.registration.artifactRoot,
                      store: test.f.store,
                    })
                  : undefined;
                const enrolled = {
                  ...(successor && { reservedExecutors: () => prepared!.roster }),
                  ...test.base,
                  preparation: test.preparation,
                  currentInstance: store.current,
                };
                const admission = hostStartAdmission(enrolled);
                const { revoke } = admission.registerVerifiedPreparation();
                const stale = first
                  ? test.f.agree(
                      'Подтверждаю запуск задачи ' + test.a.taskId + ' ' + digest('old preview'),
                      'old-approval',
                    )
                  : undefined;
                await test.approve();
                const nonce = await admission.reserveVerified(deadline());
                const { service, fingerprint, rights } = await trialService(test, template);
                const auth = recoveryAuthority(test.state.hostId, test.a.projectId);
                const sender = () =>
                  service(
                    new sdk.Client({
                      connection: channel,
                      identity: taskQueue,
                      namespace: route.namespace,
                    }),
                  ).verifiedTrial(
                    { ...enrolled, currentInstance: reopenStore().current },
                    fingerprint,
                    files,
                    auth.authority,
                  );
                await expect(sender().send(nonce, deadline())).rejects.toThrow(/unknown/);
                const decision = readPreparedHistory(historyDirectory(directory)).state;
                expect(decision.mayHaveSent).toBe(true);
                expect(decision.assignment?.instance?.receiptSha256).toBe(pin.receiptSha256);
                expect(wire.discarded).toEqual(['0']);
                const recoveryRole = template ? 'operator' : 'owner';
                async function occupyControl() {
                  const control = await env.client.workflow.start('OccupyPreparedControl', {
                    workflowId: 'control-' + randomUUID(),
                    taskQueue,
                    ...(active ? { args: ['5 minutes'] } : {}),
                    workflowExecutionTimeout: active ? '5 minutes' : '2 minutes',
                  });
                  await vi.waitFor(() => expect(controlBusy).toBe(true), { timeout: 15000 });
                  return control;
                }
                let occupied: Awaited<ReturnType<typeof occupyControl>> | undefined;
                let activeFacts: Record<string, unknown> | undefined;
                const successorSignalTls = successor ? signal() : undefined;
                async function recoverAfterWithdrawal() {
                  rights.mockReturnValue([]);
                  // The authenticated Worker operator has no recovery assignment.
                  await expect(sender().recover(nonce)).rejects.toThrow(/unknown/);
                  test.state.operators = [];
                  expect(() => reopenStore().current()).toThrow();
                  const withdrawal = test.open().accept(test.f.agree(revoke, 'withdraw'));
                  expect(withdrawal).toMatchObject({ mayHaveSent: true, independentHold: true });
                  await expect(sender().send(nonce, deadline())).rejects.toThrow();
                  const found = await sender().inspect(nonce);
                  expect(found).toMatchObject({ revoked: true, receipt: null });
                  await expect(sender().record(nonce)).rejects.toThrow(/unknown/);
                  auth.actor.mockReturnValue(template ? 'delegate' : test.state.policyOwner);
                  if (template) auth.decision.recoveryOperators.push('delegate');
                  auth.decision.decisionId = 'assigned';
                  auth.current.mockReturnValueOnce(auth.decision).mockReturnValueOnce({
                    ...auth.decision,
                    decisionId: 'revoked',
                    policyOwner: 'other',
                    recoveryOperators: [],
                  });
                  await expect(sender().recover(nonce)).rejects.toThrow(/unknown/);
                  expect(
                    readPreparedHistory(historyDirectory(directory)).state.origin,
                  ).toBeUndefined();
                  auth.decision.decisionId = 'renewed';
                  const recorded = await sender().recover(nonce);
                  expect(recorded).toMatchObject({
                    runId: found.runId,
                    recovery: {
                      role: recoveryRole,
                      actor: auth.actor(),
                      decision: { decisionId: auth.decision.decisionId },
                    },
                  });
                  expect(await sender().recover(nonce)).toEqual(recorded);
                  expect(await sender().inspect(nonce)).toEqual(recorded);
                  await expect(sender().record(nonce)).rejects.toThrow(/unknown/);
                  expect(rights()).toEqual([]);
                  return { recorded, withdrawal, admissionFacts: undefined };
                }
                async function withdrawAfterAdmission() {
                  const recorded = await sender().record(nonce);
                  const admissionFacts = active
                    ? undefined
                    : await exerciseFirstAdmission(
                        test,
                        { ...paths, genesis },
                        stale!,
                        recorded.runId,
                        recorded.receipt!,
                      );
                  if (active) {
                    const activeStop = await exerciseActiveExecutorStop(
                      {
                        ...(successor && {
                          successor: {
                            async transfer() {
                              const { transferPreparedRun } =
                                await import('../../src/worker/preparedSuccessor.js');
                              const key = [
                                test.f.workspace,
                                test.a.projectId,
                                test.a.taskId,
                                recorded.receipt!,
                              ] as const;
                              const credential = successorSignalTls!;
                              await transferPreparedRun(...key, credential);
                              let next: string | undefined;
                              await vi.waitFor(
                                async () => {
                                  const result = await transferPreparedRun(...key, credential);
                                  expect(result.status).toBe('transferred');
                                  if (result.status === 'transferred') next = result.runId;
                                },
                                { timeout: 20000 },
                              );
                              expect(wire.signals).toHaveLength(1);
                              for (const action of ['status', 'result'] as const) {
                                const cli = await readTrialCli(test, recorded.receipt!, action);
                                expect(cli.code, cli.stdout).toBe(1);
                                expect(JSON.parse(cli.stdout)).toMatchObject({
                                  status: 'incomplete',
                                  runId: recorded.runId,
                                  receipt: recorded.receipt,
                                  successorRunId: next,
                                  revoked: false,
                                  executionStatus: 'RUNNING',
                                });
                              }
                              return next!;
                            },
                            async deliver() {
                              const { deliverPreparedSuccessorWithdrawal } =
                                await import('../../src/worker/preparedSuccessor.js');
                              return deliverPreparedSuccessorWithdrawal(
                                test.f.workspace,
                                test.a.projectId,
                                test.a.taskId,
                                recorded.receipt!,
                                successorSignalTls!,
                              );
                            },
                          },
                        }),
                        host: enrolled,
                        root: test.f.root,
                        threadId: test.f.threadId,
                        artifactRoot: test.f.config.registration.artifactRoot,
                        store: test.f.store,
                        authority: test.f.input.startAdmission,
                        runId: recorded.runId,
                        receipt: recorded.receipt!,
                        deadline,
                        occupy: async () => {
                          occupied = await occupyControl();
                        },
                        busy: () => controlBusy,
                        ownerStatus: () =>
                          readPreparedLocalTask(
                            test.f.workspace,
                            template ? test.f.config : test.f.ordinaryConfig,
                            test.base.scope.target.workflowId,
                            'status',
                            recorded.receipt!,
                          ),
                        withdrawal: () =>
                          preparedWithdrawal(
                            readPreparedHistory(historyDirectory(directory)).state,
                          ),
                        withdraw: () => test.open().accept(test.f.agree(revoke, 'withdraw')),
                        key: [test.f.workspace, test.a.projectId, test.a.taskId, recorded.receipt!],
                      },
                      prepared!,
                    );
                    activeFacts = activeStop;
                    return { recorded, withdrawal: activeStop.withdrawal, admissionFacts };
                  }
                  const status = await readPreparedLocalTask(
                    test.f.workspace,
                    template ? test.f.config : test.f.ordinaryConfig,
                    test.base.scope.target.workflowId,
                    'status',
                    recorded.receipt!,
                  );
                  const expected = {
                    status: 'incomplete',
                    runId: recorded.runId,
                    receipt: recorded.receipt,
                    revoked: false,
                    executionStatus: 'RUNNING',
                    firstAdmission: 'recorded',
                  };
                  expect(status).toMatchObject(expected);
                  const cli = await readTrialCli(test, recorded.receipt!, 'status');
                  expect(cli.code, cli.stdout).toBe(1);
                  expect(JSON.parse(cli.stdout)).toMatchObject(expected);
                  const withdrawal = test.open().accept(test.f.agree(revoke, 'withdraw'));
                  expect(withdrawal).toMatchObject({ mayHaveSent: true, independentHold: true });
                  await expect(sender().send(nonce, deadline())).rejects.toThrow();
                  return { recorded, withdrawal, admissionFacts };
                }
                const { recorded, withdrawal, admissionFacts } = first
                  ? await withdrawAfterAdmission()
                  : await recoverAfterWithdrawal();
                expect(wire.starts).toHaveLength(1);
                const { runId } = recorded;
                const receipt = recorded.receipt!;
                const t = { ...test, config: template ? test.f.config : test.f.ordinaryConfig };
                const workflowId = t.base.scope.target.workflowId;
                const readKey = [t.f.workspace, t.a.projectId, t.a.taskId, receipt] as const;
                if (successor) {
                  const { deliverPreparedSuccessorWithdrawal } =
                    await import('../../src/worker/preparedSuccessor.js');
                  const next = activeFacts!.successorRunId as string;
                  const report = await deliverPreparedSuccessorWithdrawal(
                    ...readKey,
                    successorSignalTls!,
                  );
                  expect(report).toMatchObject({
                    runId: next,
                    delivery: 'held-run-ended',
                    executorStops: activeFacts!.repeat,
                  });
                  for (const action of ['status', 'result'] as const) {
                    const cli = await readTrialCli(t, receipt, action);
                    expect(cli.code, cli.stdout).toBe(1);
                    expect(JSON.parse(cli.stdout)).toMatchObject({
                      status: 'incomplete',
                      runId,
                      receipt,
                      successorRunId: next,
                      revoked: true,
                      executionStatus: 'COMPLETED',
                      revocation: { successor: report },
                    });
                  }
                  for (const [id, signalName] of [
                    [runId, 'preparedTransferV2'],
                    [next, 'preparedSuccessorWithdrawalV2'],
                  ] as const) {
                    const history = await env.client.workflow
                      .getHandle(workflowId, id, { followRuns: false })
                      .fetchHistory();
                    expect(
                      history.events!.flatMap(
                        (e) => e.workflowExecutionSignaledEventAttributes?.signalName ?? [],
                      ),
                    ).toEqual([signalName]);
                    expect(
                      history.events!.some(
                        (e) =>
                          e.activityTaskScheduledEventAttributes ||
                          e.startChildWorkflowExecutionInitiatedEventAttributes,
                      ),
                    ).toBe(false);
                    await Worker.runReplayHistory({ workflowsPath }, history, workflowId);
                  }
                  expect(wire.signals).toHaveLength(2);
                  expect(wire.discardedSignals).toEqual(['0', '0']);
                  expect(wire.starts).toHaveLength(1);
                  expect(controlBusy).toBe(true);
                  releaseControl();
                  await occupied!.result();
                  console.info(
                    JSON.stringify({
                      verifiedSuccessorStop: {
                        template,
                        runId,
                        receipt,
                        report,
                        ...activeFacts,
                        signals: 2,
                        starts: 1,
                      },
                    }),
                  );
                  return;
                }
                await capturePreparedRun(...readKey);
                expect(readPreparedRetention(...readKey, Date.now())).toMatchObject({
                  ...admissionStatus,
                  status: 'started',
                  runId,
                  receipt,
                  retain: true,
                });
                for (const read of [readPreparedLocalTask, readDispatchedLocalTask]) {
                  expect(await read(t.f.workspace, t.config, workflowId, 'status')).toMatchObject({
                    status: 'incomplete',
                    runId,
                    receipt,
                    revoked: true,
                    executionStatus: 'RUNNING',
                  });
                }
                const handle = env.client.workflow.getHandle(workflowId, runId, {
                  followRuns: false,
                });
                const control = occupied ?? (await occupyControl());
                await stopWorker(workers[0]!, runs[0]!);
                await runs[0];
                expect(workers[0]!.getState()).toBe('STOPPED');
                const signalTls = signal();
                const deliver = () => deliverPreparedWithdrawal(...readKey, signalTls);
                const beforeRestart = await deliver();
                expect(wire.discardedSignals).toEqual(['0']);
                expect(beforeRestart).toBe('received');
                expect(await deliver()).toBe('received');
                expect(
                  await readPreparedLocalTask(
                    t.f.workspace,
                    t.config,
                    workflowId,
                    'status',
                    receipt,
                  ),
                ).toMatchObject({
                  executionStatus: 'RUNNING',
                  revocation: { delivery: 'received' },
                });
                await launch({
                  ...options,
                  identity: 'held-' + randomUUID(),
                  taskQueue,
                  workflowsPath,
                });
                await vi.waitFor(
                  async () => {
                    expect((await handle.describe()).status.name).toBe('COMPLETED');
                  },
                  { timeout: 15000, interval: 200 },
                );
                const busyUntilEnd = controlBusy;
                expect(busyUntilEnd).toBe(true);
                const delivery = await deliver();
                expect(delivery).toBe(expectedDelivery);
                releaseControl();
                await control.result();
                const history = await handle.fetchHistory();
                const workScheduled = history.events!.filter(
                  (event) =>
                    event.activityTaskScheduledEventAttributes ||
                    event.startChildWorkflowExecutionInitiatedEventAttributes,
                ).length;
                expect(workScheduled).toBe(0);
                await Worker.runReplayHistory({ workflowsPath }, history, workflowId);
                await capturePreparedRun(...readKey);
                const retained = readPreparedRetention(...readKey, Date.now());
                expect(retained).toMatchObject({
                  ...admissionStatus,
                  status: 'ended',
                  runId,
                  receipt,
                  retain: true,
                  delivery: expectedDelivery,
                });
                expect(
                  await readPreparedLocalTask(
                    t.f.workspace,
                    t.config,
                    workflowId,
                    'result',
                    receipt,
                  ),
                ).toMatchObject({
                  status: 'incomplete',
                  runId,
                  receipt,
                  revoked: true,
                  executionStatus: 'COMPLETED',
                  revocation: { delivery: expectedDelivery },
                  ...admissionStatus,
                });

                const cli = await readTrialCli(t, receipt, 'result');
                expect(cli.code, cli.stdout).toBe(1);
                expect(JSON.parse(cli.stdout)).toMatchObject({
                  ...admissionStatus,
                  status: 'incomplete',
                  runId,
                  receipt,
                  revoked: true,
                  executionStatus: 'COMPLETED',
                  revocation: {
                    delivery: expectedDelivery,
                    ...(activeFacts && { executors: activeFacts.repeat }),
                  },
                });
                expect(await deliver()).toBe(expectedDelivery);
                expect(wire.signals).toHaveLength(1);
                expect(wire.starts).toHaveLength(1);
                console.info(
                  JSON.stringify({
                    [active
                      ? 'verifiedExecutorStop'
                      : first
                        ? 'verifiedFirstAdmission'
                        : 'verifiedDispatch']: {
                      template,
                      beforeRestart,
                      delivery,
                      retainedDelivery: 'delivery' in retained ? retained.delivery : null,
                      signals: wire.signals.length,
                      discardedSignals: wire.discardedSignals,
                      replayed: true,
                      controlBusy: busyUntilEnd,
                      historyEvents: history.events!.map((event) => event.eventType),
                      workScheduled,
                      ...(activeFacts ??
                        admissionFacts ?? {
                          recoveryRole: recorded.recovery!.role,
                          startRestored: rights().some((right) => right.start),
                        }),
                      cliExit: cli.code,
                      runId,
                      receipt,
                      starts: wire.starts.length,
                      discarded: wire.discarded,
                      withdrawal: withdrawal.independentHold,
                      pin: pin.receiptSha256,
                      reserved: decision.reservation!.instance!.progress,
                      sent: decision.dispatchProgress,
                    },
                  }),
                );
              } finally {
                releaseControl();
                const stops = await Promise.allSettled(
                  runs.map((run, index) => stopWorker(workers[index]!, run)),
                );
                const results = await Promise.allSettled(runs);
                await channel.close();
                expect(stops.every((result) => result.status === 'fulfilled')).toBe(true);
                expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
                expect(workers.every((worker) => worker.getState() === 'STOPPED')).toBe(true);
                console.info(
                  JSON.stringify({ [first ? 'firstStopped' : 'stopped']: workers.length }),
                );
              }
            },
          );
          expect(peers.every((peer) => peer.authorized && peer.protocol === 'h2')).toBe(true);
          expect(new Set(peers.map((peer) => peer.client)).size).toBe(3);
          console.info(
            JSON.stringify({ [first ? 'firstTlsPeers' : 'verifiedTlsPeers']: peers.length }),
          );
        } finally {
          try {
            await boundary?.close();
          } finally {
            await env.teardown();
          }
        }
      },
      900000,
    );

    it('captures primary events through real termination and reopens offline', async () => {
      const sdk = await actualSdk;
      const env = await trialServer();
      let connection: temporalClient.Connection | undefined;
      let key: [string, string, string, string];
      try {
        const t = await trialFixture(true, env.address);
        connection = sdk.Connection.lazy(trialOptions(t).connection);
        const sender = t.reopen(
          new sdk.Client({ connection, identity: t.taskQueue, namespace: 'default' }),
        );
        await sender.send(t.nonce);
        const { receipt, runId } = await sender.record(t.nonce);
        key = [t.f.workspace, t.a.projectId, t.a.taskId, receipt!];
        await capturePreparedRun(...key);
        expect(readPreparedRetention(...key, Date.now())).toMatchObject({
          status: 'started',
          minimumWindow: null,
        });
        t.open().accept(t.f.agree(t.revoke, 'withdraw'));
        await env.client.workflow
          .getHandle(t.base.scope.target.workflowId, runId)
          .terminate('isolated test');
        const foreign = await env.client.workflow.start('Unrelated', {
          workflowId: t.base.scope.target.workflowId,
          taskQueue: t.taskQueue,
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
        });
        expect(foreign.firstExecutionRunId).not.toBe(runId);
        await capturePreparedRun(...key);
        await capturePreparedRun(...key);
        const retained = readPreparedRetention(...key, Date.now());
        if (retained.status !== 'ended') throw new Error('missing end');
        for (const read of [readPreparedLocalTask, readDispatchedLocalTask]) {
          expect(
            await read(t.f.workspace, t.f.config, t.base.scope.target.workflowId, 'result'),
          ).toMatchObject({
            status: 'incomplete',
            runId,
            executionStatus: 'TERMINATED',
            revoked: true,
            report: {
              complete: false,
              executionEnd: retained.end.time,
              availability: {
                daysAfterClosure: 30,
                minimumWindow: retained.minimumWindow,
                guarantee: { required: true, requiredThroughMs: null },
              },
            },
          });
        }
        console.info(
          JSON.stringify({ receipt, runId, retention: readPreparedRetention(...key, Date.now()) }),
        );
      } finally {
        try {
          await connection?.close();
        } finally {
          await env.teardown();
        }
      }
      const reopened = execFileSync(
        process.execPath,
        [
          '--permission',
          '--allow-fs-read=*',
          '--allow-child-process',
          '--input-type=module',
          '-e',
          `
        import {registerHooks} from 'node:module';
        registerHooks({resolve(id,context,next){return next(id.startsWith('.')&&id.endsWith('.js')&&!context.parentURL.includes('node_modules')?id.slice(0,-3)+'.ts':id,context);}});
        const {readPreparedRetention}=await import('./src/client/preparedRunEvidence.ts');
        console.log(JSON.stringify(readPreparedRetention(...process.argv.slice(1),Date.now())));
      `,
          ...key,
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      expect(JSON.parse(reopened)).toMatchObject({
        status: 'ended',
        end: { status: 'TERMINATED' },
        retain: true,
      });
    });

    it('rejects channel-level handlers before deciding and never uses a disguised service channel', async () => {
      const sdk = await vi.importActual<typeof temporalClient>('@temporalio/client');
      const env = await trialServer();
      let boundary: Awaited<ReturnType<typeof lostReplyBoundary>> | undefined;
      let connection: temporalClient.Connection | undefined;
      try {
        boundary = await lostReplyBoundary(env.address);
        const t = await trialFixture(false, boundary.address);
        const injected = vi.fn(() => {
          throw new Error('unexpected service channel use');
        });
        const options = trialOptions(t).connection;
        const channelArgs = { ...options.channelArgs, interceptors: [injected] };
        connection = sdk.Connection.lazy({ ...options, channelArgs });
        const client = new sdk.Client({ connection, identity: t.taskQueue, namespace: 'default' });
        await expect(t.reopen(client).send(t.nonce)).rejects.toThrow(/trial-required/);
        expect(t.open().status(null).mayHaveSent).toBe(false);
        expect(boundary.starts).toHaveLength(0);
        expect(injected).not.toHaveBeenCalled();
        // grpc-js already captured the handler. Removing its public description
        // cannot turn this connection into a trustworthy transport.
        Reflect.deleteProperty(connection.options.channelArgs, 'interceptors');
        await expect(t.reopen(client).send(t.nonce)).rejects.toThrow(/unknown/);
        expect(boundary.starts).toHaveLength(1);
        expect(boundary.discarded).toEqual(['0']);
        const receipt = await t.reopen(client).record(t.nonce);
        expect(receipt.receipt).toBeTruthy();
        expect(injected).not.toHaveBeenCalled();
        await env.client.workflow
          .getHandle(t.base.scope.target.workflowId, receipt.runId)
          .terminate('isolated test');
        console.info(
          JSON.stringify({
            rejectedCalls: 0,
            serviceChannelCalls: injected.mock.calls.length,
            ownedWireCalls: boundary.starts.length,
          }),
        );
      } finally {
        try {
          await connection?.close();
        } finally {
          try {
            await boundary?.close();
          } finally {
            await env.teardown();
          }
        }
      }
    }, 60000);
    it('rejects two real roots with identical SDK input, memo and identity before recording either', async () => {
      const sdk = await vi.importActual<typeof temporalClient>('@temporalio/client');
      const env = await trialServer();
      let connection: temporalClient.Connection | undefined;
      try {
        const t = await trialFixture(false, env.address);
        connection = sdk.Connection.lazy(trialOptions(t).connection);
        const client = new sdk.Client({ connection, identity: t.taskQueue, namespace: 'default' });
        const calls = vi.spyOn(sdk.WorkflowClient.prototype, 'start');
        const sender = t.reopen(client);
        const original = await sender.send(t.nonce);
        const [type, options] = calls.mock.calls[0]!;
        await client.workflow
          .getHandle(options.workflowId, original.runId)
          .terminate('isolated test');
        const duplicate = await client.workflow.start(type, {
          ...options,
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
        });
        const dir = historyDirectory(t.base.directory);
        const before = readdirSync(dir);
        // Wait only for the negative visibility check to be testable. It may lag.
        await vi.waitFor(
          async () => {
            const runs = [];
            for await (const row of client.workflow.list()) runs.push(row.runId);
            expect(runs).toContain(original.runId);
          },
          { timeout: 5000 },
        );
        for (const run of [undefined, original.runId, duplicate.firstExecutionRunId])
          await expect(sender.record(t.nonce, run)).rejects.toThrow(/unknown/);
        for (const read of [readPreparedLocalTask, readDispatchedLocalTask]) {
          await expect(
            read(t.f.workspace, t.f.ordinaryConfig, options.workflowId, 'status'),
          ).resolves.toEqual({
            status: 'unknown',
            reason: 'task-dispatch-origin-unknown',
            workflowId: options.workflowId,
          });
        }
        expect(readdirSync(dir)).toEqual(before);
        await duplicate.terminate('isolated test');
        console.info(
          JSON.stringify({
            original: original.runId,
            duplicate: duplicate.firstExecutionRunId,
            recorded: false,
          }),
        );
      } finally {
        try {
          await connection?.close();
        } finally {
          await env.teardown();
        }
      }
    }, 60000);
    it.each([false, true])(
      'loses a real SDK reply before any receipt, template=%s',
      async (template) => {
        const sdk = await vi.importActual<typeof temporalClient>('@temporalio/client');
        const env = await trialServer();
        const connections: temporalClient.Connection[] = [];
        let boundary: Awaited<ReturnType<typeof lostReplyBoundary>> | undefined;
        try {
          boundary = await lostReplyBoundary(env.address);
          const create = (t: Awaited<ReturnType<typeof trialFixture>>) => {
            const connection = sdk.Connection.lazy(trialOptions(t).connection);
            connections.push(connection);
            return new sdk.Client({ connection, namespace: 'default', identity: t.taskQueue });
          };
          const interrupted = await trialFixture(template, boundary.address);
          await runTrialProcess(interrupted, true);
          expect(interrupted.open().status(null)).toMatchObject({ mayHaveSent: true });
          const afterExit = create(interrupted);
          const noCall = vi.spyOn(sdk.WorkflowClient.prototype, 'start');
          await expect(interrupted.reopen(afterExit).send(interrupted.nonce)).rejects.toThrow(
            /unknown/,
          );
          await expect(interrupted.reopen(afterExit).inspect(interrupted.nonce)).rejects.toThrow(
            /unknown/,
          );
          expect(noCall).not.toHaveBeenCalled();
          expect(boundary.starts).toHaveLength(0);
          const t = await trialFixture(template, boundary.address);
          const trace = await runTrialProcess(t, false);
          const calls = trace.filter((row) => row.type !== undefined);
          expect(calls).toHaveLength(1);
          expect(trace.filter((row) => row.error !== undefined)).toHaveLength(2);
          expect(
            trace.some((row) => row.error === 'task-dispatch-origin-unknown' && row.code === 14),
          ).toBe(true);
          expect(boundary.starts).toHaveLength(1);
          expect(boundary.discarded).toEqual(['0']);
          const dir = historyDirectory(t.base.directory);
          const before = readdirSync(dir);
          const workflowId = t.base.scope.target.workflowId;
          const archive = taskDispatchOriginPath(t.f.workspace, workflowId);
          expect(existsSync(archive + '.json')).toBe(false);
          expect(existsSync(archive + '.run.json')).toBe(false);
          // No legacy archive is required or published. Simulate stale restored
          // files in the disposable copy, then take both away before reopening.
          mkdirSync(dirname(archive), { recursive: true });
          writeFileSync(archive + '.json', JSON.stringify({ workflowId, startNonce: t.nonce }));
          writeFileSync(archive + '.run.json', JSON.stringify({ runId: 'unverified' }));
          await expect(t.reopen(create(t)).record(t.nonce)).rejects.toThrow(/unknown/);
          renameSync(archive + '.json', join(t.f.root, 'stale-start.json'));
          renameSync(archive + '.run.json', join(t.f.root, 'stale-run.json'));
          const second = create(t);
          const retries = noCall;
          const reopened = t.reopen(second);
          await expect(reopened.send(t.nonce)).rejects.toThrow(/unknown/);
          expect(retries).not.toHaveBeenCalled();
          const verified = await reopened.inspect(t.nonce);
          const original = (await env.client.workflow.getHandle(workflowId).describe()).runId;
          expect(verified).toMatchObject({ runId: original, receipt: null });
          expect(readdirSync(dir)).toEqual(before);
          t.open().accept(t.f.agree(t.revoke, 'withdraw'));
          await env.client.workflow.getHandle(workflowId, original).terminate('isolated test');
          const options = calls[0]!.options!;
          const retryCount = retries.mock.calls.length;
          retries.mockRestore();
          const foreign = await env.client.workflow.start(calls[0]!.type!, {
            ...options,
            workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
          });
          await expect(reopened.record(t.nonce)).rejects.toThrow(/unknown/);
          const receipt = await reopened.record(t.nonce, original);
          expect(receipt).toMatchObject({ runId: original, revoked: true });
          expect(receipt.receipt).toBeTruthy();
          const route = parsePreparedTaskRegistration(
            template ? t.f.config : t.f.ordinaryConfig,
            t.f.workspace,
          );
          for (const ref of [undefined, receipt.receipt!]) {
            await expect(
              selectPreparedTaskOrigin(t.f.workspace, route, workflowId, ref),
            ).resolves.toMatchObject(receipt);
          }
          const config = template ? t.f.config : t.f.ordinaryConfig;
          await capturePreparedRun(t.f.workspace, t.a.projectId, t.a.taskId, receipt.receipt!);
          for (const observation of [
            await readPreparedLocalTask(
              t.f.workspace,
              config,
              workflowId,
              'status',
              receipt.receipt!,
            ),
            await readDispatchedLocalTask(t.f.workspace, config, workflowId, 'result'),
          ])
            expect(observation).toMatchObject({
              status: 'incomplete',
              receipt: receipt.receipt,
              runId: original,
              executionStatus: 'TERMINATED',
              report: {
                complete: false,
                availability: { daysAfterClosure: 30, minimumWindow: { required: true } },
              },
              revoked: true,
            });
          await checkReceiptCli(
            t,
            receipt.receipt!,
            await readPreparedLocalTask(
              t.f.workspace,
              config,
              workflowId,
              'status',
              receipt.receipt!,
            ),
          );
          await expect(reopened.inspect(t.nonce)).resolves.toEqual(receipt);
          await expect(reopened.record(t.nonce, foreign.firstExecutionRunId)).rejects.toThrow(
            /unknown/,
          );
          await foreign.terminate('isolated test');
          expect(retryCount).toBe(0);
          expect(boundary.starts).toHaveLength(1);
          console.info(
            JSON.stringify({
              template,
              original,
              foreign: foreign.firstExecutionRunId,
              receipt,
              interruptedBeforeSdk: retryCount,
              firstCalls: calls.length,
              errors: trace.filter((row) => row.error !== undefined),
              retries: retryCount,
              wire: boundary.starts,
              discarded: boundary.discarded,
              argumentsHash: digest(JSON.stringify(options.args)),
            }),
          );
        } finally {
          try {
            await Promise.all(connections.map((connection) => connection.close()));
          } finally {
            try {
              await boundary?.close();
            } finally {
              await env.teardown();
            }
          }
        }
      },
      60000,
    );
  }

  it('excludes a valid competing assignment even after a revocation and keeps the checked input', async () => {
    const test = await setup(false);
    const { open, approve, f, base, a } = test;
    const { revoke } = open().registerPreparation();
    await approve();
    const nonce = open().reserve();
    expect(open().reserve()).toBe(nonce);
    const directory = historyDirectory(base.directory);
    const head = readFileSync(directory + '.head', 'utf8');
    expect(JSON.parse(readFileSync(join(directory, head), 'utf8'))).toMatchObject({
      state: { reservation: { startNonce: nonce, dispatch: test.inspect().dispatch } },
    });
    open().accept(f.agree(revoke, 'withdraw'));
    await expect(priorReservation(test)()).rejects.toThrow('backend-prepared-conflict');
    expect(() =>
      requireTaskBackend(f.workspace, a.projectId, a.taskId, 'temporal', 'sdk', a.card),
    ).toThrow();
    expect(() => open().send(nonce, () => true)).toThrow(/revoked/);
  });

  it('blocks a previously valid ordinary reservation after explicit enrollment even before consent', async () => {
    const test = await setup(false);
    const { revoke } = test.open().registerPreparation();
    test.open().accept(test.f.agree(revoke, 'withdraw'));
    await expect(priorReservation(test)()).rejects.toThrow('backend-prepared-conflict');
  });

  it.each(['backend-assignments', 'backend-preparations'])(
    'holds after loss of %s evidence, including a rolled back sender',
    async (parent) => {
      const test = await setup(false);
      const { f, a, open, base } = test;
      open().registerPreparation();
      await test.approve();
      const nonce = open().reserve();
      const witness = join(
        parent === 'backend-preparations'
          ? join(f.root, '.agent-workflow-preparations')
          : join(f.home, parent),
        '.prepared-' + a.projectId,
      );
      const send = vi.fn(() => true);
      renameSync(witness, witness + '.lost');
      expect(open().status(null)).toMatchObject({ hold: true, unknown: true });
      expect(() => open().reserve()).toThrow();
      expect(() => open().send(nonce, send)).toThrow();
      await expect(priorReservation(test)()).rejects.toThrow();
      renameSync(witness + '.lost', witness);
      const directory = historyDirectory(base.directory);
      const head = readFileSync(directory + '.head');
      open().send(nonce, send);
      unlinkSync(join(directory, readFileSync(directory + '.head', 'utf8')));
      writeFileSync(directory + '.head', head);
      expect(() => open().send(nonce, send)).toThrow();
      expect(send).toHaveBeenCalledTimes(1);
      rmSync(directory, { recursive: true });
      unlinkSync(directory + '.head');
      expect(() => open().registerPreparation()).toThrow();
      expect(() => hostStartAdmission(base).registerPreparation()).toThrow();
    },
  );

  it('keeps a torn reservation closed, accepts revocation despite lost inventory and never restores missing records', async () => {
    const test = await setup(true);
    const { f, a, open } = test;
    const { revoke } = open().registerPreparation();
    await test.approve();
    const project = '.prepared-' + a.projectId;
    const missing = join(f.root, '.agent-workflow-preparations', project);
    const publish = artifactFiles.publishFile;
    const fail = vi.spyOn(artifactFiles, 'publishFile').mockImplementation((path, bytes, mode) => {
      if (path.includes(join('backend-assignments', project))) throw Error('torn reserve');
      publish(path, bytes, mode);
    });
    expect(() => open().reserve()).toThrow('torn reserve');
    fail.mockRestore();
    expect(() => open().reserve()).toThrow('backend-prepared-unknown');
    renameSync(missing, missing + '.lost');
    const request = f.agree(revoke, 'withdraw');
    const receipt = open().accept(request);
    expect(open().accept(request)).toEqual(receipt);
    expect(open().status(null)).toMatchObject({ unknown: true, hold: true, receipt });
    expect(existsSync(missing)).toBe(false);
    expect(() => open().preview()).toThrow(/revoked/);
    expect(() => open().reserve()).toThrow(/revoked/);
  });

  it('checks the exact owner again after authorization, including before returning a prior nonce', async () => {
    const test = await setup(false);
    const { f, open, a, authorize } = test;
    open().registerPreparation();
    await test.approve();
    const nonce = open().reserve();
    const keys = join(
      f.root,
      '.agent-workflow-preparations',
      '.prepared-' + a.projectId,
      'archive-' + a.taskId,
    );
    const witness = join(keys, readdirSync(keys)[0]!);
    const bytes = readFileSync(witness);
    const change = () => {
      writeFileSync(witness, 'foreign');
      return f.input.startAdmission;
    };
    authorize.mockImplementationOnce(change);
    expect(() => open().reserve()).toThrow('backend-prepared-unknown');
    writeFileSync(witness, bytes);
    const send = vi.fn(() => true);
    authorize.mockImplementationOnce(change);
    expect(() => open().send(nonce, send)).toThrow('backend-prepared-unknown');
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps old intents and occupied assignment locks exclusive, including archive and card aliases', async () => {
    const test = await setup(false);
    const { a, f, base, open } = test;
    const intent = join(base.directory, digest(base.scope.target.workflowId) + '.intent.json');
    mkdirSync(base.directory, { recursive: true });
    writeFileSync(intent, 'interrupted');
    expect(() => open().registerPreparation()).toThrow(/conflict/);
    unlinkSync(intent);
    const lock = join(f.home, 'backend-assignments', a.projectId, 'assignment-lock');
    mkdirSync(lock, { recursive: true });
    expect(() => open().registerPreparation()).toThrow(/conflict/);
    rmSync(lock, { recursive: true });
    open().registerPreparation();
    const origin = digest(readFileSync(join(f.workspace, a.card)));
    for (const patch of [{ taskId: 'ONE.run' }, { cardName: 'ONE.MD' }, { origin }]) {
      expect(() =>
        reserveTaskBackendOnHost(f.workspace, {
          schemaVersion: 1,
          projectId: a.projectId.toUpperCase(),
          taskId: 'other',
          backend: 'legacy',
          cardName: 'other.md',
          origin: digest('other'),
          ...patch,
        }),
      ).toThrow('backend-prepared-conflict');
    }
  });

  it('serializes enrollment with an older writer even outside the sender lock', async () => {
    const test = await setup(false);
    const { f, open, a } = test;
    const path = join(f.home, 'backend-bindings', a.projectId, a.taskId + '.json');
    const publish = artifactFiles.publishFile;
    let competed = false;
    vi.spyOn(artifactFiles, 'publishFile').mockImplementation((file, bytes, mode) => {
      if (file === path) {
        competed = true;
        expect(() => open().registerPreparation()).toThrow(/EEXIST/);
      }
      publish(file, bytes, mode);
    });
    const earlier = await priorReservation(test)();
    expect(competed).toBe(true);
    expect(() => open().registerPreparation()).toThrow('backend-assignment-conflict');
    expect(
      requireTaskBackend(f.workspace, a.projectId, a.taskId, 'temporal', 'sdk', a.card),
    ).toEqual(earlier);
  });

  it('keeps an unrelated historical assignment readable but refuses a conflicting restored early return', async () => {
    const test = await setup(false);
    const { f, a, b, write, add, open } = test;
    write({ schemaVersion: 3, newTasks: 'temporal', bindings: [a, b] });
    const row = {
      schemaVersion: 1 as const,
      projectId: b.projectId,
      taskId: b.taskId,
      backend: 'legacy' as const,
      cardName: 'two.md',
      origin: digest('Independent B'),
    };
    reserveTaskBackendOnHost(f.workspace, row, { card: b.card });
    add();
    open().registerPreparation();
    await test.approve();
    const nonce = open().reserve();
    const retained = () =>
      requireTaskBackend(f.workspace, b.projectId, b.taskId, 'legacy', 'legacy', b.card);
    expect(retained()).toEqual(row);
    const other = {
      ...row,
      taskId: a.taskId,
      cardName: 'one.md',
      origin: digest(readFileSync(join(f.workspace, a.card))),
    };
    const path = join(f.home, 'backend-assignments', a.projectId, a.taskId + '.json');
    writeFileSync(path, JSON.stringify(other));
    expect(() => reserveTaskBackendOnHost(f.workspace, other)).toThrow('backend-prepared-conflict');
    expect(() => historicalTaskBackendV1(f.home, a.projectId, a.taskId)).toThrow(
      'backend-prepared-conflict',
    );
    expect(() => open().send(nonce, () => true)).toThrow();
    expect(retained()).toEqual(row);
  });

  it.each([false, true])(
    'accepts a prohibition without forking a rolled back sender (retain reserve %s)',
    async (retained) => {
      const test = await setup(false);
      const { open, base, f } = test;
      const { revoke } = open().registerPreparation();
      const directory = historyDirectory(base.directory);
      const initial = readFileSync(directory + '.head');
      await test.approve();
      const nonce = open().reserve();
      const reserve = readFileSync(directory + '.head');
      open().send(nonce, () => true);
      const sent = readFileSync(directory + '.head');
      const names = readdirSync(directory).sort();
      const lost = names.slice(retained ? 2 : 1);
      for (const name of lost) renameSync(join(directory, name), join(f.root, name));
      writeFileSync(directory + '.head', retained ? reserve : initial);
      const request = f.agree(revoke, 'withdraw');
      const gate = hostStartAdmission({ ...base, sourceTimeMs: () => 1000 });
      vi.spyOn(Date, 'now').mockReturnValue(1250);
      const receipt = gate.accept(request);
      expect(receipt).toMatchObject({
        mayHaveSent: null,
        startNonce: retained ? nonce : null,
        delayMs: 250,
      });
      expect(open().accept(request)).toEqual(receipt);
      expect(open().status(null)).toMatchObject({
        unknown: true,
        hold: true,
        receipt,
        mayHaveSent: null,
        startNonce: retained ? nonce : null,
      });
      expect(open().status(null).message).toContain('250 мс');
      expect(open().status(null).message).not.toContain('Отправка не допущена');
      expect(readdirSync(directory)).toHaveLength(retained ? 2 : 1);
      for (const name of lost) renameSync(join(f.root, name), join(directory, name));
      writeFileSync(directory + '.head', sent);
      expect(open().status(null)).toMatchObject({
        hold: true,
        mayHaveSent: true,
        startNonce: nonce,
        receipt: { delayMs: 250 },
      });
      expect(open().accept(request)).toMatchObject({
        mayHaveSent: true,
        startNonce: nonce,
        delayMs: 250,
      });
      expect(() => open().beginEffect(nonce, () => true)).toThrow();
      expect(() => open().send(nonce, () => true)).toThrow();
    },
  );

  it('retains a known possible send on inventory loss and qualifies a previous negative receipt', async () => {
    for (const sent of [true, false]) {
      const { open, f, approve } = await setup(false);
      const { revoke } = open().registerPreparation();
      await approve();
      const nonce = open().reserve();
      if (sent) open().send(nonce, () => true);
      const request = f.agree(revoke, 'withdraw');
      if (!sent) expect(open().accept(request).mayHaveSent).toBe(false);
      renameSync(join(f.home, 'backend-assignments'), join(f.root, 'missing'));
      if (sent)
        expect(open().status(null)).toMatchObject({
          unknown: true,
          startNonce: nonce,
          mayHaveSent: true,
        });
      const receipt = open().accept(request);
      expect(receipt).toMatchObject({ startNonce: nonce, mayHaveSent: sent ? true : null });
      expect(open().accept(request)).toEqual(receipt);
      expect(open().status(null)).toMatchObject({ unknown: true, hold: true, receipt });
      expect(open().status(null).message).toContain(nonce);
      expect(open().status(null).message).not.toContain('Отправка не допущена');
    }
  });

  it.each([false, true])(
    'keeps the local assignment closed after restoring Git state (whole common directory %s)',
    async (whole) => {
      const test = await setup(false);
      const { open, f, a } = test;
      const before = join(f.root, 'before');
      const restored = whole ? dirname(f.home) : f.home;
      cpSync(restored, before, { recursive: true });
      const { revoke } = open().registerPreparation();
      await test.approve();
      open().reserve();
      open().accept(f.agree(revoke, 'withdraw'));
      renameSync(restored, join(f.root, 'lost'));
      renameSync(before, restored);
      await expect(priorReservation(test)()).rejects.toThrow('backend-prepared-conflict');
      for (const patch of [
        { taskId: 'ONE.run' },
        { cardName: 'ONE.MD' },
        { origin: digest(readFileSync(join(f.workspace, a.card))) },
      ])
        expect(() =>
          reserveTaskBackendOnHost(f.workspace, {
            schemaVersion: 1,
            projectId: a.projectId,
            taskId: 'other',
            backend: 'legacy',
            cardName: 'other.md',
            origin: digest('other'),
            ...patch,
          }),
        ).toThrow('backend-prepared-conflict');
    },
  );

  it('requires the external inventory named by a surviving locator even after loss of local keys', async () => {
    const test = await setup(false);
    test.open().registerPreparation();
    renameSync(
      join(test.f.root, '.agent-workflow-preparations'),
      join(test.f.root, 'external-lost'),
    );
    renameSync(join(test.f.home, 'backend-assignments'), join(test.f.root, 'local-lost'));
    await expect(priorReservation(test)()).rejects.toThrow('backend-prepared-conflict');
  });

  it('rejects an unprotected registration directory and a damaged Git locator', async () => {
    const first = await setup(false);
    const path = dirname(first.a.registration.path);
    const mode = lstatSync(path).mode;
    chmodSync(path, 0o777);
    try {
      expect(() => first.open().registerPreparation()).toThrow('backend-prepared-unknown');
    } finally {
      chmodSync(path, mode);
    }
    const test = await setup(false);
    test.open().registerPreparation();
    const pin = join(dirname(test.f.home), 'agent-workflow-preparations', test.a.projectId);
    writeFileSync(pin, JSON.stringify({ directory: test.f.root, hash: 'changed' }));
    expect(() => test.open().preview()).toThrow('backend-prepared-unknown');
    await expect(priorReservation(test)()).rejects.toThrow('backend-prepared-unknown');
  });

  it('keeps an independent assignment readable without opening its registration', async () => {
    const test = await setup(false);
    const row = await priorReservation(test)();
    unlinkSync(test.a.registration.path);
    expect(
      requireTaskBackend(
        test.f.workspace,
        test.a.projectId,
        test.a.taskId,
        'temporal',
        'sdk',
        test.a.card,
      ),
    ).toEqual(row);
  });

  it.each(['before', 'reserved', 'sent'] as const)(
    'keeps a prohibition when the owner fails during receipt publication (%s)',
    async (phase) => {
      const test = await setup(false);
      const { open, base, f } = test;
      const { revoke } = open().registerPreparation();
      let nonce = '';
      if (phase !== 'before') {
        await test.approve();
        nonce = open().reserve();
        if (phase === 'sent') open().send(nonce, () => true);
      }
      const backup = join(f.root, 'before-withdrawal');
      cpSync(base.directory, backup, { recursive: true });
      const publish = artifactFiles.publishFile;
      const fail = vi
        .spyOn(artifactFiles, 'publishFile')
        .mockImplementation((path, bytes, mode) => {
          if (path.includes('.agent-workflow-preparations')) throw Error('lost inventory');
          publish(path, bytes, mode);
        });
      const request = f.agree(revoke, 'withdraw');
      const receipt = open().accept(request);
      expect(receipt).toMatchObject({
        mayHaveSent: phase === 'sent' ? true : null,
        independentHold: true,
      });
      expect(open().status(null)).toMatchObject({ hold: true, unknown: true, receipt });
      fail.mockRestore();
      renameSync(base.directory, join(f.root, 'withdrawn'));
      renameSync(backup, base.directory);
      const effect = vi.fn(() => true);
      if (phase === 'before') {
        await test.approve();
        expect(() => open().reserve()).toThrow();
      } else if (phase === 'sent') expect(() => open().beginEffect(nonce, effect)).toThrow();
      else expect(() => open().send(nonce, effect)).toThrow();
      expect(effect).not.toHaveBeenCalled();
      expect(open().status(null)).toMatchObject({ hold: true, unknown: true });
    },
  );

  it.each([false, true])(
    'reports a sender-only prohibition and repairs only independent marks on exact acceptance (%s)',
    async (disputed) => {
      const test = await setup(false);
      const { open, base, f, a } = test;
      const { revoke } = open().registerPreparation();
      await test.approve();
      const nonce = open().reserve();
      open().send(nonce, () => true);
      const backup = join(f.root, 'before-withdrawal');
      cpSync(base.directory, backup, { recursive: true });
      const missing = join(
        f.home,
        'backend-assignments',
        '.prepared-' + a.projectId,
        'archive-' + a.taskId,
      );
      if (disputed) renameSync(missing, missing + '.lost');
      const publish = artifactFiles.publishFile;
      const fail = vi
        .spyOn(artifactFiles, 'publishFile')
        .mockImplementation((path, bytes, mode) => {
          if (!path.startsWith(base.directory + '/')) throw Error('all independent writes failed');
          publish(path, bytes, mode);
        });
      const request = f.agree(revoke, 'withdraw');
      const receipt = open().accept(request);
      expect(receipt).toMatchObject({
        independentHold: false,
        startNonce: nonce,
        mayHaveSent: true,
      });
      fail.mockRestore();
      const writes = vi.spyOn(artifactFiles, 'publishFile');
      expect(open().status(null)).toMatchObject({ unknown: true, hold: true, receipt });
      const { host, chat } = localChannel();
      const [, checked] = await Promise.all([
        open().receiveRevocation(host),
        requestStartRevocation(chat, { action: 'inspect', revoke, source: request }, () => true),
      ]);
      expect(checked.state).toBe('accepted');
      expect(checked.message).toContain('Независимая отметка запрета не подтверждена');
      expect(open().status(null).message).toMatch(/восстановлен/);
      expect(() => open().accept(f.agree(revoke, 'different'))).toThrow();
      expect(writes).not.toHaveBeenCalled();
      const repaired = open().accept(request);
      expect(repaired).toEqual({ ...receipt, independentHold: true });
      expect(open().accept(request)).toEqual(repaired);
      if (disputed) expect(existsSync(missing)).toBe(false);
      renameSync(base.directory, join(f.root, 'withdrawn'));
      renameSync(backup, base.directory);
      if (disputed) renameSync(missing + '.lost', missing);
      expect(() => open().beginEffect(nonce, () => true)).toThrow();
    },
  );

  async function nestedSender(layout: 'registration' | 'equal' | 'git') {
    const test = await setup(false);
    const { f, base, policy, a, value } = test;
    const sender = layout === 'git' ? f.workspace : join(f.root, 'nested-sender');
    const registration =
      layout === 'git' ? f.root : layout === 'equal' ? sender : join(sender, 'registered');
    if (layout !== 'git') {
      mkdirSync(registration, { recursive: true, mode: 0o700 });
      const path = join(registration, 'worker.json');
      cpSync(a.registration.path, path);
      test.write({ ...policy, bindings: [{ ...a, registration: { ...a.registration, path } }] });
    }
    const { scope } = test.inspect();
    const open = (directory: string) =>
      hostStartAdmission({
        ...base,
        directory,
        scope,
        preparation: {
          readInput: () => value,
          consent: () => {
            throw Error('no consent');
          },
        },
      });
    const git = join(f.home, 'backend-assignments');
    const external = join(registration, '.agent-workflow-preparations');
    return {
      f,
      sender,
      original: base.directory,
      open,
      git,
      external,
      outside: layout === 'git' ? external : git,
    };
  }

  it.each(['registration', 'equal', 'git'] as const)(
    'refuses nested sender storage before enrollment (%s)',
    async (layout) => {
      const { sender, open, git, external } = await nestedSender(layout);
      expect(() => open(sender).registerPreparation()).toThrow('backend-prepared-unknown');
      expect(readdirSync(sender).some((name) => name.startsWith('start-v2-'))).toBe(false);
      expect(existsSync(git)).toBe(false);
      expect(existsSync(external)).toBe(false);
    },
  );

  it.each([
    ['registration', false],
    ['equal', true],
    ['git', false],
    ['git', true],
  ] as const)(
    'keeps old nested sender prohibitions but counts only surviving independent marks (%s, prior receipt %s)',
    async (layout, prior) => {
      const { f, sender, original, open, git, external, outside } = await nestedSender(layout);
      const { revoke } = open(original).registerPreparation();
      const request = f.agree(revoke, 'withdraw');
      if (prior) expect(open(original).accept(request)).toMatchObject({ independentHold: true });
      // Recreate the previous layout. Only the owner's references store the
      // sender path. Keep the real snapshots, timing and their hashes intact.
      const journal = historyDirectory(original);
      for (const name of readdirSync(original))
        renameSync(join(original, name), join(sender, name));
      for (const root of [git, external]) {
        for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
          const path = join(root, name);
          if (!lstatSync(path).isFile()) continue;
          const row = JSON.parse(readFileSync(path, 'utf8')) as { owner: { directory: string } };
          expect(row.owner.directory).toBe(journal);
          row.owner.directory = join(sender, journal.slice(original.length + 1));
          writeFileSync(path, JSON.stringify(row));
        }
      }
      const failed = outside + '.unavailable';
      renameSync(outside, failed);
      const receipt = open(sender).accept(request);
      expect(receipt).toMatchObject({ independentHold: false, mayHaveSent: null });
      expect(open(sender).status(null)).toMatchObject({ unknown: true, hold: true, receipt });
      expect(open(sender).status(null).message).toMatch(/восстановлен/);
      expect(open(sender).accept(request)).toEqual(receipt);
      renameSync(failed, outside);
      expect(open(sender).accept(request)).toEqual({ ...receipt, independentHold: true });
      expect(open(sender).status(null)).toMatchObject({ unknown: true, hold: true });
    },
  );

  it('publishes the locator only after reserving A externally and preserves independent B on interruption', async () => {
    const test = await setup(false);
    const { f, a, b, write, add, open } = test;
    write({ schemaVersion: 3, newTasks: 'temporal', bindings: [a, b] });
    const row = {
      schemaVersion: 1 as const,
      projectId: b.projectId,
      taskId: b.taskId,
      backend: 'legacy' as const,
      cardName: 'two.md',
      origin: digest('Independent B'),
    };
    reserveTaskBackendOnHost(f.workspace, row, { card: b.card });
    add();
    const pin = join(dirname(f.home), 'agent-workflow-preparations', a.projectId);
    const publish = artifactFiles.publishFile;
    vi.spyOn(artifactFiles, 'publishFile').mockImplementation((path, bytes, mode) => {
      publish(path, bytes, mode);
      if (path === pin) throw Error('interrupted locator');
    });
    expect(() => open().registerPreparation()).toThrow('interrupted locator');
    expect(
      requireTaskBackend(f.workspace, b.projectId, b.taskId, 'legacy', 'legacy', b.card),
    ).toEqual(row);
    await expect(priorReservation(test)()).rejects.toThrow('backend-prepared-conflict');
    expect(() => open().registerPreparation()).toThrow();
  });

  it('refuses a future archive collision before publishing and before sending an already reserved task', async () => {
    const test = await setup(false);
    const { host, request } = registration(test);
    const original = readFileSync(test.file);
    test.open().registerPreparation();
    await test.approve();
    const nonce = test.open().reserve();
    for (const taskId of ['one.run', 'ONE', 'ONE.RUN']) {
      expect(() => registerHostTask(host, { ...request, taskId })).toThrow('backend-task-alias');
      expect(readFileSync(test.file)).toEqual(original);
      expect(existsSync(join(test.f.home, 'backend-registrations'))).toBe(false);
    }
    test.write({ ...test.policy, bindings: [test.a, { ...test.b, taskId: 'one.run' }] });
    const send = vi.fn(() => undefined);
    expect(() => test.open().send(nonce, send)).toThrow('backend-task-alias');
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps both v3 assignments readable and returns the original receipt after B is assigned', async () => {
    const test = await setup(false);
    const { f, base, a, b } = test;
    const { address, namespace, taskQueue, registration: worker } = f.ordinaryConfig;
    const route = { address, namespace, taskQueue };
    const reserve = (preparation: PreparationInput, startAdmission: ArtifactRef) =>
      reserveTaskBackendOnHost(
        f.workspace,
        {
          schemaVersion: 2,
          projectId: a.projectId,
          taskId: preparation.taskId,
          backend: 'temporal',
          cardName: preparation.card.split('/').at(-1)!,
          origin: digest(readFileSync(join(f.workspace, preparation.card))),
          startAdmission,
          route,
        },
        { registration: worker, authority: base.source, preparation },
      );
    const first = await reserve(f.input.admission.preparation, f.input.startAdmission);
    const preparation = { ...f.input.admission.preparation, taskId: b.taskId, card: b.card };
    const bytes = Buffer.from(card.replace('# Задача', '# Вторая задача'));
    writeFileSync(join(f.workspace, b.card), bytes);
    const { register } = registration(test);
    const receipt = register();
    // Exercise the unchanged v3 reader and its own, separate legacy consent contract.
    const source = f.agree(
      taskStartConsentText({
        workspace: f.workspace,
        target: taskStartTarget(preparation),
        previous: null,
        card: { path: b.card, sha256: digest(bytes), bytes: bytes.length },
      }),
      'second-admission',
    );
    const admitted = await prepareTaskStartAdmission(
      worker,
      { issue: () => base.source.issue(source), verify: f.verify },
      { preparation, previous: null, human: [human], inapplicable: [] },
    );
    await expect(reserve(preparation, f.input.startAdmission)).rejects.toThrow(
      'task-start-binding',
    );
    const second = await reserve(preparation, admitted.ref);
    expect(register()).toEqual(receipt);
    expect(
      requireTaskBackend(f.workspace, a.projectId, a.taskId, 'temporal', 'sdk', a.card),
    ).toEqual(first);
    expect(
      requireTaskBackend(f.workspace, b.projectId, b.taskId, 'temporal', 'sdk', b.card),
    ).toEqual(second);
  });

  it('rechecks delegation at commit and refuses a damaged policy candidate', async () => {
    const test = await setup(false);
    const { host, current, register } = registration(test);
    current.actor = 'delegate';
    current.registrars.push(current.actor);
    const original = readFileSync(test.file);
    host.current = vi
      .fn(() => current)
      .mockImplementationOnce(() => current)
      .mockImplementationOnce(() => ({ ...current, registrars: [] }));
    expect(register).toThrow('backend-registration-denied');
    const ledger = join(test.f.home, 'backend-registrations');
    const next = join(ledger, readdirSync(ledger)[0]!, 'next');
    appendFileSync(next, ' ');
    expect(register).toThrow('backend-registration-unknown');
    expect(readFileSync(test.file)).toEqual(original);
  });

  it('registers the next card once and refuses an unobserved rollback before sending A', async () => {
    const test = await setup(false);
    const { open, approve, file, policy, a, b, write } = test;
    const { register, request } = registration(test);
    open().registerPreparation();
    await approve();
    const nonce = open().reserve();
    const receipt = register();
    expect(receipt).toMatchObject({ request, binding: b });
    expect(register()).toEqual(receipt);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...policy, bindings: [a, b] });
    const ledger = join(test.f.home, 'backend-registrations');
    renameSync(ledger, ledger + '.lost');
    expect(() => open().preview()).toThrow('backend-registration-unknown');
    renameSync(ledger + '.lost', ledger);
    write(policy);
    expect(register).toThrow();
    const send = vi.fn((_nonce: string, _ref: ArtifactRef) => undefined);
    expect(() => open().send(nonce, send)).toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'registers the next card for a separate preview and consent (template=%s)',
    async (template) => {
      const test = await setup(template);
      const { f, a, b, open, base, approve } = test;
      const content = readFileSync(join(f.workspace, a.card), 'utf8').replace(
        '# Задача',
        '# Вторая задача',
      );
      writeFileSync(join(f.workspace, b.card), content);
      const { register } = registration(test);
      const input = structuredClone(f.input);
      const preparation = { ...input.admission.preparation, taskId: b.taskId, card: b.card };
      const plan = Buffer.from(
        JSON.stringify({ ...f.proposal, requirement: { locator: b.card, hash: digest(content) } }),
      );
      writeFileSync(join(f.workspace, 'two.json'), plan);
      const review = {
        ...f.request,
        sharedPaths: f.request.sharedPaths.map((p) => (p === 'plan.json' ? 'two.json' : p)),
      };
      input.admission = {
        ...input.admission,
        preparation,
        plan: { path: 'two.json', sha256: digest(plan) },
        planning: f.save({ ...review, phase: 'planning' }),
        acceptance: f.save(review),
      };
      const source = f.agree('Подготовить вторую карточку', 'prepare-two');
      const admitted = await prepareTaskStartAdmission(
        f.config.registration,
        { issue: () => base.source.issue(source), verify: f.verify },
        { preparation, previous: null, human: [human], inapplicable: [] },
      );
      input.startAdmission = admitted.ref;
      const identity = {
        target: admitted.admission.target,
        preparationId: 'prep-B',
        consentId: 'consent-B',
        summaryRevision: 1,
      };
      const inspect = (value: unknown) =>
        inspectHostPreparation(base.source, f.transcript, identity, value);
      open().registerPreparation();
      const old = await approve();
      expect(() => inspect(input)).toThrow('backend-registration-binding');
      const nonce = open().reserve();
      register();
      const send = vi.fn((_nonce: string, _ref: ArtifactRef) => undefined);
      open().send(nonce, send);
      const value = template
        ? await prepareTemplatedLocalTask(f.workspace, input, f.config)
        : input;
      const { scope, preview } = inspect(value);
      expect(preview.previewDigest).not.toEqual(test.preview.previewDigest);
      let consent = old;
      const gate = () =>
        hostStartAdmission({
          ...base,
          scope,
          authorize: () => admitted.ref,
          preparation: { readInput: () => value, consent: () => consent },
        });
      gate().registerPreparation();
      expect(gate().preview()).toMatchObject({ publicationText: preview.publicationText });
      expect(() => gate().reserve()).toThrow('task-template-approval-text');
      f.show(preview.publicationText);
      const answer = f.agree(preview.approvalText, 'approve-two');
      consent = {
        source: answer,
        ...(template ? { signature: await f.signOffline(preview, answer) } : {}),
      };
      const second = gate().reserve();
      expect(gate().reserve()).toBe(second);
      expect(second).not.toBe(nonce);
      expect(register().binding).toEqual(b);
      for (const task of [a, b])
        expect(() =>
          reserveTaskBackendOnHost(f.workspace, {
            schemaVersion: 1,
            projectId: task.projectId,
            taskId: task.taskId,
            backend: 'legacy',
            cardName: task.card.split('/').at(-1)!,
            origin: digest(readFileSync(join(f.workspace, task.card))),
          }),
        ).toThrow('backend-prepared-conflict');
      writeFileSync(join(f.workspace, b.card), readFileSync(join(f.workspace, a.card)));
      expect(() => gate().send(second, send)).toThrow();
      expect(send).toHaveBeenCalledTimes(1);
      writeFileSync(join(f.workspace, b.card), content);
      gate().send(second, send);
      expect(() => gate().send(second, send)).toThrow();
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls.map((call) => call[1])).toEqual([
        f.input.startAdmission,
        admitted.ref,
      ]);
      expect(open().status(null)).toMatchObject({ mayHaveSent: true, startNonce: nonce });
    },
  );

  it('registers the next card only with current independent project authority under the sender lock', async () => {
    const test = await setup(false);
    const { host, current, request, register } = registration(test);
    const original = readFileSync(test.file);
    current.actor = 'delegate';
    expect(register).toThrow('backend-registration-denied');
    expect(() =>
      registerHostTask(host, { ...request, actor: current.policyOwner } as typeof request),
    ).toThrow('unexpected-fields');
    current.registrars.push(current.actor);
    for (const patch of [
      { owner: 'other' },
      { generation: 2 + request.generation },
      { hostId: 'other' },
      { projectId: 'foreign' },
      { workspaceId: 'other' },
      { workspaceRoot: dirname(test.f.workspace) },
      { sha256: 'wrong' },
      { taskId: test.a.taskId },
      { card: test.a.card, sha256: digest(readFileSync(join(test.f.workspace, test.a.card))) },
      { card: 'proposal.md' },
    ])
      expect(() => registerHostTask(host, { ...request, ...patch })).toThrow();
    const config = current.config;
    current.config = { ...test.f.config, taskQueue: 'other' };
    expect(register).toThrow();
    current.config = config;
    expect(readFileSync(test.file)).toEqual(original);
    test.open().registerPreparation();
    await test.approve();
    test.authorize.mockImplementationOnce(() => {
      const script = `
        import { registerHostTask } from './src/worker/hostTaskRegistration.ts';
        const [host,current,request]=JSON.parse(process.argv[1]);
        try { registerHostTask({...host,current:()=>current},request); }
        catch(error) { process.stdout.write(String(error.code)); }
      `;
      expect(
        execFileSync(
          process.execPath,
          [
            '--import',
            'tsx',
            '--input-type=module',
            '-e',
            script,
            JSON.stringify([host, current, request]),
          ],
          {
            cwd: fileURLToPath(new URL('../../', import.meta.url)),
            encoding: 'utf8',
          },
        ),
      ).toBe('EEXIST');
      return test.f.input.startAdmission;
    });
    const nonce = test.open().reserve();
    expect(register().actor).toBe('delegate');
    current.registrars.length = 0;
    expect(register).toThrow('backend-registration-denied');
    expect(test.open().send(nonce, () => true)).toBe(true);
  });

  it('registers the next card after an interrupted commit only from the matching surviving intent', async () => {
    const test = await setup(false);
    const { host, request, register, current } = registration(test);
    test.open().registerPreparation();
    const original = readFileSync(test.file);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === test.file) throw Error('interrupted');
      realFs.renameSync(from, to);
    });
    expect(register).toThrow('interrupted');
    rename.mockRestore();
    expect(readFileSync(test.file)).toEqual(original);
    expect(() => test.open().preview()).toThrow('backend-registration-unknown');
    expect(() => registerHostTask(host, { ...request, taskId: 'other' })).toThrow();
    current.actor = 'other';
    expect(register).toThrow();
    current.actor = current.policyOwner;
    test.write({ ...test.policy, newTasks: 'blocked' });
    const conflicting = readFileSync(test.file);
    expect(register).toThrow();
    expect(readFileSync(test.file)).toEqual(conflicting);
    writeFileSync(test.file, original);
    const receipt = register();
    expect(register()).toEqual(receipt);
    test.open().preview();
    const card = 'tasks/third.md';
    writeFileSync(join(test.f.workspace, card), 'third');
    const third = registerHostTask(host, {
      ...request,
      card,
      sha256: digest('third'),
      taskId: 'third',
    });
    expect(third.previous).not.toBeNull();
    expect(register()).toEqual(receipt);
    const ledger = join(test.f.home, 'backend-registrations');
    const folder = join(ledger, readdirSync(ledger).sort()[0]!);
    appendFileSync(join(folder, 'receipt'), ' ');
    expect(register).toThrow('backend-registration-unknown');
    expect(() => test.open().preview()).toThrow();
  });

  it('registers the next card durably despite a lost reply and preserves a conflicting policy', async () => {
    const test = await setup(false);
    const { register } = registration(test);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      realFs.renameSync(from, to);
      if (to === test.file) throw Error('lost reply');
    });
    expect(register).toThrow('lost reply');
    rename.mockRestore();
    const bytes = readFileSync(test.file);
    expect(register().after).toBe(digest(bytes));
    expect(readFileSync(test.file)).toEqual(bytes);
    test.write({ ...test.policy, newTasks: 'blocked' });
    const blocked = readFileSync(test.file);
    expect(register).toThrow();
    expect(readFileSync(test.file)).toEqual(blocked);
  });

  function historyDirectory(root: string) {
    return join(
      root,
      readdirSync(root)
        .find((name) => name.endsWith('.head'))!
        .slice(0, -5),
    );
  }
  it('reads a historical withdrawal alongside another task with intact independent pins', async () => {
    const t = await setup(false);
    t.open().registerPreparation();
    const target = {
      ...t.base.scope.target,
      taskId: t.b.taskId,
      workflowId: 'aw/task/' + t.b.projectId + '/' + t.b.taskId,
    };
    const historic = hostStartAdmission({ ...t.base, scope: { ...t.base.scope, target } });
    const { revoke } = historic.registerPreparation();
    const request = t.f.agree(revoke, 'withdraw');
    const receipt = historic.accept(request);
    expect(receipt).toMatchObject({ independentHold: null, mayHaveSent: false });
    const publish = vi.spyOn(artifactFiles, 'publishFile');
    expect(historic.status(null)).toMatchObject({ unknown: false, hold: true, receipt });
    expect(historic.accept(request)).toEqual(receipt);
    expect(publish).not.toHaveBeenCalled();
    expect(t.open().status(null)).toMatchObject({ unknown: false, hold: false });
  });

  async function historicalEnrollment(version: number, sent: boolean) {
    const t = await setup(false);
    const { open, approve, base } = t;
    const { revoke } = open().registerPreparation();
    await approve();
    const nonce = open().reserve();
    if (sent) open().send(nonce, () => undefined);
    // Recreate the previous private snapshot format and its complete hash chain.
    const directory = historyDirectory(base.directory);
    let previous: string | null = null;
    for (const [i, name] of readdirSync(directory).sort().entries()) {
      const path = join(directory, name);
      const row = JSON.parse(readFileSync(path, 'utf8')) as {
        previous: string | null;
        state: { preparation: { version: number } };
      };
      row.previous = previous;
      row.state.preparation.version = version;
      const bytes = Buffer.from(JSON.stringify(row));
      previous = i + '-' + digest(bytes);
      unlinkSync(path);
      writeFileSync(join(directory, previous), bytes);
    }
    writeFileSync(directory + '.head', previous!);
    return { ...t, nonce, revoke };
  }

  it.each([false, true])(
    'disputes historical evidence when independent assignments survive (sent %s)',
    async (sent) => {
      const { open, nonce, revoke, f } = await historicalEnrollment(2, sent);
      expect(open().status(null)).toMatchObject({
        hold: true,
        unknown: true,
        startNonce: nonce,
        mayHaveSent: sent || null,
      });
      const request = f.agree(revoke, 'withdraw');
      const receipt = open().accept(request);
      expect(receipt).toMatchObject({
        independentHold: false,
        mayHaveSent: sent || null,
        startNonce: nonce,
      });
      expect(open().accept(request)).toEqual(receipt);
      expect(open().status(null).message).toContain('Независимая отметка запрета не подтверждена');
    },
  );

  it.each([
    [1, false],
    [1, true],
    [2, false],
    [2, true],
  ] as const)(
    'holds version %i evidence but preserves nonce, receipt and possible send (%s)',
    async (version, sent) => {
      const { open, f, base, nonce, revoke, a } = await historicalEnrollment(version, sent);
      // These versions predate both independent inventories and the locator.
      for (const path of [
        join(f.home, 'backend-assignments'),
        join(dirname(a.registration.path), '.agent-workflow-preparations'),
        join(dirname(f.home), 'agent-workflow-preparations'),
      ])
        renameSync(path, join(f.root, 'saved-' + basename(path)));
      expect(open().status(null)).toMatchObject({
        hold: true,
        unknown: false,
        mayHaveSent: sent,
        startNonce: nonce,
        receipt: null,
        message: expect.stringMatching(/подготовк/) as unknown,
      });

      for (const gate of [open(), hostStartAdmission(base)]) {
        const waiting = gate.status(81).message;
        expect.soft(waiting).toMatch(/приём отзыва хостом не подтверждён/i);
        expect.soft(waiting).toContain('81 мс');
        expect.soft(waiting).toMatch(/доказательство подготовки устарело/i);
        expect.soft(waiting).not.toMatch(/запуск ещё возможен/i);
        expect.soft(gate.status(null).message).toMatch(/неизвестна.*нет местного замера ожидания/i);
        if (sent) expect.soft(waiting).toContain(nonce);
      }
      const effect = vi.fn(() => undefined);
      expect(() => open().registerPreparation()).toThrow();
      expect(() => open().preview()).toThrow();
      expect(() => open().reserve()).toThrow();
      expect(() => open().send(nonce, effect)).toThrow();
      expect(() => open().beginEffect(nonce, effect)).toThrow();
      expect(effect).not.toHaveBeenCalled();
      const request = f.agree(revoke, 'revoke');
      const inspected = await inspectWithdrawal(open(), revoke, request);
      expect(inspected).toContain('Доказательство подготовки устарело. Новые действия запрещены.');
      expect(inspected).not.toMatch(/запуск ещё возможен/i);
      const receipt = open().accept(request);
      expect(receipt.independentHold).toBeNull();
      expect(open().status(null)).toMatchObject({
        hold: true,
        mayHaveSent: sent,
        startNonce: nonce,
        receipt,
      });
      expect(open().accept(request)).toEqual(receipt);
    },
  );

  it('warns that a compatible sender can still start while the wrong mode waits for revocation', async () => {
    const { open, base, approve, f } = await setup(false);
    const { revoke } = open().registerPreparation();
    await approve();
    const nonce = open().reserve();
    const wrong = hostStartAdmission(base);
    const pending = wrong.status(94);
    expect(pending).toMatchObject({
      hold: true,
      unknown: false,
      receipt: null,
      mayHaveSent: false,
      startNonce: nonce,
    });
    expect.soft(pending.message).toMatch(/приём отзыва хостом не подтверждён/i);
    expect.soft(pending.message).toContain('94 мс');
    expect.soft(pending.message).toMatch(/в этом режиме/i);
    expect.soft(pending.message).toMatch(/запуск ещё возможен/i);
    expect.soft(pending.message).not.toMatch(/устарело/i);
    expect.soft(wrong.status(null).message).toMatch(/неизвестна.*нет местного замера ожидания/i);
    const inspected = await inspectWithdrawal(wrong, revoke, {
      transcript: f.transcript,
      turnId: 'not-delivered',
      user: { line: 1, sha256: 'a'.repeat(64) },
    });
    expect(inspected).toContain('В совместимом режиме запуск ещё возможен.');
    expect(inspected).toContain('В этом режиме отправитель не может начать новые действия.');
    const send = vi.fn(() => undefined);
    expect(() => wrong.send(nonce, send)).toThrow();
    expect(open().status(null).hold).toBe(false);
    open().send(nonce, send);
    expect(send).toHaveBeenCalledTimes(1);
    const sent = wrong.status(103);
    expect(sent).toMatchObject({ hold: true, mayHaveSent: true, startNonce: nonce });
    expect(sent.message).toContain('103 мс');
    expect(sent.message).toContain(nonce);
    expect(sent.message).toMatch(/без повтора/i);
    const receipt = wrong.accept(f.agree(revoke, 'revoke'));
    const accepted = wrong.status(104);
    expect(accepted).toMatchObject({ hold: true, mayHaveSent: true, startNonce: nonce, receipt });
    expect(accepted.message).toMatch(/хост принял отзыв/i);
    expect(accepted.message).not.toMatch(/запуск ещё возможен|104 мс/i);
    expect(open().status(null).receipt).toEqual(receipt);
  });
  it.each(['preview', 'registerPreparation', 'reserve'] as const)(
    'retains B across reopening after a repeated %s',
    async (action) => {
      const { open, approve, add, write, policy, base } = await setup(action === 'reserve');
      open().registerPreparation();
      const directory = historyDirectory(base.directory);
      const send = vi.fn(() => undefined);
      if (action === 'reserve') await approve();
      const nonce = action === 'reserve' ? open().reserve() : undefined;
      add();
      const first = open()[action]();
      const files = readdirSync(directory);
      expect(open()[action]()).toEqual(first);
      expect(readdirSync(directory)).toEqual(files);
      if (action !== 'reserve') await approve();
      write(policy);
      expect(() => open().send(nonce ?? open().reserve(), send)).toThrow('backend-policy-changed');
      expect(send).not.toHaveBeenCalled();
      expect(files).toHaveLength(action === 'reserve' ? 3 : 2);
    },
  );
  it('retains an observed assignment pair across reopening even if both files disappear', async () => {
    const { open, f, add, approve, a, b, write } = await setup(false);
    // Generate the real historical pair before enrolling A. Install it while
    // A is reserved to model an independent completed assignment for B.
    write({ schemaVersion: 3, newTasks: 'temporal', bindings: [a, b] });
    reserveTaskBackendOnHost(
      f.workspace,
      {
        schemaVersion: 1,
        projectId: b.projectId,
        taskId: b.taskId,
        backend: 'legacy',
        cardName: 'two.md',
        origin: digest('Independent B'),
      },
      { card: b.card },
    );
    const files = ['backend-bindings', 'backend-assignments'].map((parent) => {
      const path = join(f.home, parent, b.projectId, b.taskId + '.json');
      const bytes = readFileSync(path);
      unlinkSync(path);
      return { path, bytes };
    });
    const restore = () => {
      for (const { path, bytes } of files) writeFileSync(path, bytes, { mode: 0o600 });
    };
    add();
    open().registerPreparation();
    await approve();
    const nonce = open().reserve();
    restore();
    expect(open().reserve()).toBe(nonce);
    for (const { path } of files) unlinkSync(path);
    const send = vi.fn(() => undefined);
    expect(() => open().send(nonce, send)).toThrow('backend-policy-changed');
    expect(send).not.toHaveBeenCalled();
    restore();
    open().send(nonce, send);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('reads a preparation chain after ten independent additions', async () => {
    const { open, approve, write, policy, a, base } = await setup(false, 10);
    const additions = Array.from({ length: 10 }, (_, i) => ({
      ...a,
      taskId: 'new' + i,
      card: 'tasks/new' + i + '.md',
    }));
    open().registerPreparation();
    for (let i = 1; i <= additions.length; i++) {
      write({ ...policy, bindings: [a, ...additions.slice(0, i)] });
      open().preview();
    }
    expect(readdirSync(historyDirectory(base.directory))).toHaveLength(11);
    expect(open().status(null).unknown).toBe(false);
    await approve();
    const nonce = open().reserve();
    expect(open().send(nonce, () => true)).toBe(true);
  });
  it('rejects a foreign approval thread on an ordinary card even with the same primary journal', async () => {
    const { f, a, policy, write, inspect } = await setup(false);
    const settings = structuredClone(f.config);
    settings.registration.taskTemplates.approval.threadId = 'another-thread';
    const bytes = Buffer.from(JSON.stringify(settings));
    writeFileSync(a.registration.path, bytes);
    write({
      ...policy,
      bindings: [
        {
          ...a,
          registration: { path: a.registration.path, sha256: digest(bytes), bytes: bytes.length },
        },
      ],
    });
    expect(inspect).toThrow('task-native-principal-owner');
  });
  for (const template of [false, true]) {
    it.each(['before', 'during', 'after'])(
      'keeps ' + (template ? 'signed template' : 'ordinary') + ' consent with B added %s reserve',
      async (phase) => {
        const { f, open, approve, authorize, add, file, policy, a, b, inspect, preview, base } =
          await setup(template);
        open().registerPreparation();
        await approve();
        if (phase === 'before') add();
        if (phase === 'during')
          authorize.mockImplementationOnce(() => {
            add();
            return f.input.startAdmission;
          });
        const nonce = open().reserve();
        if (phase === 'after') add();
        expect(inspect().preview).toEqual(preview);
        expect(open().preview()).toMatchObject({ publicationText: preview.publicationText });
        const send = vi.fn(() => undefined);
        expect(() => hostStartAdmission(base).send(nonce, send)).toThrow();
        open().send(nonce, send);
        expect(() => open().send(nonce, send)).toThrow();
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(
          nonce,
          f.input.startAdmission,
          expect.objectContaining({
            input: f.input,
            route: expect.objectContaining({ taskQueue: f.config.taskQueue }) as unknown,
          }),
        );
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...policy, bindings: [a, b] });
      },
    );
    it('refuses drift and loss between reserve and send, template=' + template, async () => {
      const { f, value, open, approve, add, policy, a, b, write } = await setup(template);
      open().registerPreparation();
      await approve();
      add();
      const nonce = open().reserve();
      const send = vi.fn(() => undefined);
      const path = a.registration.path + '.other';
      const bytes = Buffer.from(
        JSON.stringify({
          ...(JSON.parse(readFileSync(a.registration.path, 'utf8')) as object),
          taskQueue: 'foreign',
        }),
      );
      writeFileSync(path, bytes, { mode: 0o600 });
      for (const change of [
        policy,
        { ...policy, bindings: [a, { ...b, taskId: 'renamed' }] },
        { ...policy, bindings: [a, b, { ...b, taskId: 'alias' }] },
        { ...policy, bindings: [a, b, a] },
        { ...policy, bindings: [a, b], unknown: true },
        { ...policy, bindings: [a, b], newTasks: 'blocked' },
        { ...policy, bindings: [a, b], startAdmission: undefined },
        {
          ...policy,
          bindings: [
            {
              ...a,
              registration: { path, sha256: digest(bytes), bytes: bytes.length },
            },
            b,
          ],
        },
      ]) {
        write(change);
        expect(() => open().send(nonce, send)).toThrow();
      }
      add();
      const input = 'input' in value ? value.input : value;
      const baseline = input.baseline;
      input.baseline = 'validate';
      expect(() => open().send(nonce, send)).toThrow();
      input.baseline = baseline;
      writeFileSync(join(f.workspace, f.input.admission.preparation.card), 'changed');
      expect(() => open().send(nonce, send)).toThrow();
      expect(send).not.toHaveBeenCalled();
    });
  }
  it('requires actual consent and template signatures, and keeps a received prohibition', async () => {
    const { f, open, approve } = await setup(true);
    const { revoke } = open().registerPreparation();
    expect(() => open().reserve()).toThrow();
    const consent = await approve();
    const signature = consent.signature!;
    delete consent.signature;
    expect(() => open().reserve()).toThrow();
    consent.signature = f.input.startAdmission;
    expect(() => open().reserve()).toThrow();
    consent.signature = signature;
    const nonce = open().reserve();
    open().accept(f.agree(revoke, 'revoke'));
    expect(() => open().send(nonce, () => undefined)).toThrow('task-dispatch-start-revoked');
  });

  it('rejects a foreign authorization and rechecks policy after primary verification', async () => {
    const { open, approve, authorize, base, file, policy, write } = await setup(false);
    open().registerPreparation();
    await approve();
    authorize.mockReturnValueOnce(base.scope.summary);
    expect(() => open().reserve()).toThrow('task-dispatch-origin-conflict');
    const read = artifactFiles.readPrivateFile;
    let changed = false;
    vi.spyOn(artifactFiles, 'readPrivateFile').mockImplementation((path) => {
      const bytes = read(path);
      if (path === file && !changed) {
        changed = true;
        write({ ...policy, newTasks: 'blocked' });
      }
      return bytes;
    });
    expect(() => open().reserve()).toThrow('backend-new-tasks-blocked');
  });
  it('rejects a signed observation when the published primary history changes', async () => {
    const { open, approve, f } = await setup(true);
    open().registerPreparation();
    await approve();
    const body = readFileSync(f.transcript, 'utf8');
    writeFileSync(f.transcript, body.replace('"phase":"final_answer"', '"phase":"commentary"'));
    expect(() => open().reserve()).toThrow('task-template-approval-mismatch');
  });
  it('does not upgrade a preparation registered without the new evidence', async () => {
    const { base, open, approve } = await setup(false);
    hostStartAdmission(base).registerPreparation();
    await approve();
    expect(() => open().registerPreparation()).toThrow('task-dispatch-origin-conflict');
    expect(() => open().reserve()).toThrow('task-dispatch-origin-conflict');
  });
  it('requires an actual publication after preparation and stops on superseding input', async () => {
    const { open, approve, f } = await setup(false);
    await approve();
    open().registerPreparation();
    expect(() => open().reserve()).toThrow('task-chat-temporal-preview-changed');
    f.agree('Отмена', 'later');
    expect(() => open().reserve()).toThrow('task-template-approval-superseded');
  });

  async function firstAdmissionFixture(template = false, successor = false) {
    const { openReaderBudget } = await import('../../src/adapters/codex/readerBudget.js');
    const { captureTaskBudget } = await import('../../src/worker/taskBudget.js');
    const t = await verifiedTrialFixture(template, successor);
    const wire = trialClient(t, successor ? 'PreparedLocalTaskWorkflowV2' : undefined);
    const sender = t.reopen(wire.client);
    await sender.send(t.nonce, t.deadline());
    const receipt = (await sender.record(t.nonce)).receipt!;
    const ledger = openReaderBudget(join(t.f.root, 'turn-credits'), 2);
    const snapshot = () => captureTaskBudget(ledger.binding, t.f.store, null).manifest;
    const budget = { binding: ledger.binding, previous: snapshot(), required: 1 };
    const firstBudget = vi.fn(() => budget);
    const authorizeFirst = vi.fn(() => t.f.input.startAdmission);
    const settings = {
      ...t.base,
      preparation: t.preparation,
      currentInstance: t.current,
      authorizeFirst,
      firstBudget,
    };
    const openFirst = () => hostStartAdmission(settings);
    return {
      ...t,
      ...wire,
      receipt,
      ledger,
      snapshot,
      budget,
      settings,
      firstBudget,
      authorizeFirst,
      openFirst,
    };
  }

  describe('successor preparation on the verified host', () => {
    it('holds a changed roster and refuses every later start after durable handoff', async () => {
      const t = await firstAdmissionFixture(false, true);
      const member = { id: 'one', binding: t.f.input.startAdmission };
      const executors = vi.fn(() => [member]);
      const gate = hostStartAdmission({
        ...t.settings,
        executors,
        authorizeExecutor: () => t.f.input.startAdmission,
        executorBudget: () => t.budget,
      });
      executors.mockReturnValueOnce([{ ...member, id: 'replacement' }]);
      await expect(gate.admitExecutorsVerified(t.receipt, t.deadline())).rejects.toThrow();
      expect(t.read().state.firstAdmission).toBeUndefined();
      const original = historyDirectory(t.base.directory);
      const copy = join(t.f.root, 'roster-journal-copy');
      cpSync(original, copy, { recursive: true });
      cpSync(original + '.head', copy + '.head');
      await gate.admitExecutorsVerified(t.receipt, t.deadline());
      const { recordedAssignment } = await import('../../src/client/preparedRunEvidence.js');
      const { preparedTransfer } = await import('../../src/client/preparedTaskJournal.js');
      const { pinPreparedTask } = await import('../../src/adapters/project/taskBackend.js');
      const { hostJournal } = await import('../../src/worker/hostStartAdmission.js');
      const run = recordedAssignment(t.f.workspace, t.a.projectId, t.a.taskId, t.receipt);
      const { names, state } = run.entry;
      const forged = hostJournal(copy);
      forged.append(
        forged.read().names,
        {
          ...state,
          firstAdmission: { ...state.firstAdmission!, executors: [{ ...member, id: 'foreign' }] },
        },
        () => {},
        false,
      );
      expect(forged.read().consistent).toBe(false);
      const journal = hostJournal(run.directory);
      const fenced = { ...state, handoffIntent: preparedTransfer(state) };
      journal.append(
        names,
        fenced,
        (next) => pinPreparedTask(run.home, run.owner, next, false),
        false,
      );
      const status = await import('../../src/client/preparedSuccessorStatus.js');
      const child = {
        delivery: 'absent' as const,
        runId: 'continued',
        executionStatus: 'RUNNING' as const,
        rootHistory: digest('root'),
        childHistory: digest('child'),
        rootStart: Buffer.from('initial'),
      };
      const observed = vi.spyOn(status, 'successorObservation').mockResolvedValue(child);
      const read = (action: 'status' | 'result') =>
        readPreparedLocalTask(
          t.f.workspace,
          t.config,
          t.base.scope.target.workflowId,
          action,
          t.receipt,
        );
      for (const action of ['status', 'result'] as const) {
        const startedAt = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
        observed.mockClear();
        observed.mockImplementationOnce(async () => {
          clock.mockReturnValue(startedAt + 3200);
          return child;
        });
        expect(await read(action)).toMatchObject({
          status: 'incomplete',
          runId: t.runId,
          receipt: t.receipt,
          successorRunId: 'continued',
          executionStatus: 'RUNNING',
          revoked: false,
          revocation: null,
          report: { complete: false },
        });
        expect(observed.mock.calls.map((call) => call.at(2))).toEqual([
          startedAt + 5000,
          startedAt + 5000,
        ]);
        clock.mockRestore();
      }
      observed.mockResolvedValueOnce({ ...child, childHistory: digest('different') });
      expect(await read('status')).toMatchObject({ status: 'unknown' });
      observed
        .mockResolvedValueOnce({ ...child, runId: null, childHistory: null })
        .mockResolvedValueOnce({ ...child, runId: null, childHistory: null });
      expect(await read('status')).not.toHaveProperty('successorRunId');
      const budgetBefore = t.snapshot();
      const effect = vi.fn();
      t.progress.mockClear();
      await expect(
        gate.beginExecutorVerified(t.receipt, 'one', t.deadline(), effect),
      ).rejects.toThrow();
      expect(effect).not.toHaveBeenCalled();
      expect(t.progress).not.toHaveBeenCalled();
      expect(t.snapshot()).toEqual(budgetBefore);
      gate.accept(t.f.agree(t.revoke, 'withdraw'));
      for (const delivery of ['received', 'held-run-ended'] as const) {
        observed.mockResolvedValue({
          ...child,
          delivery,
          executionStatus: delivery === 'received' ? 'RUNNING' : 'COMPLETED',
        });
        for (const action of ['status', 'result'] as const) {
          expect(await read(action)).toMatchObject({
            status: 'incomplete',
            receipt: t.receipt,
            runId: t.runId,
            successorRunId: 'continued',
            revoked: true,
            revocation: {
              successor: {
                runId: 'continued',
                delivery: delivery === 'received' ? 'signal-recorded' : delivery,
                executorStops: {
                  status: 'unknown',
                  executors: [{ id: member.id, status: 'unknown', runId: t.runId }],
                },
              },
            },
          });
        }
      }
      const startedAt = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
      observed.mockImplementationOnce(async () => {
        clock.mockReturnValue(startedAt + 5001);
        throw new Error('SDK deadline exceeded');
      });
      const fallback = vi
        .spyOn(status, 'readSuccessorDelivery')
        .mockResolvedValue({ runId: null, delivery: 'unknown' });
      const unavailable = await read('status');
      expect(unavailable).toMatchObject({
        status: 'unknown',
        revoked: true,
        runId: t.runId,
        receipt: t.receipt,
        revocation: {
          delivery: 'unknown',
          successor: {
            runId: null,
            delivery: 'unknown',
            executorStops: {
              status: 'unknown',
              executors: [{ id: member.id, status: 'unknown', runId: t.runId }],
            },
          },
          message: expect.stringContaining('Run преемника не подтверждён.') as string,
        },
      });
      expect(fallback.mock.calls[0]?.[1]).toBe(startedAt + 5000);
      fallback.mockRestore();
      clock.mockRestore();
      observed.mockRestore();
      const after = t.read();
      expect(after.consistent).toBe(true);
      journal.append(after.names, { ...after.state, executorAttempt: 'one' }, () => {}, false);
      expect(t.read().consistent).toBe(false);
    });

    it('requires a verified instance and retained participants before reserving V2', async () => {
      const legacy = await setup(false, 0, undefined, undefined, undefined, true);
      legacy.open().registerPreparation();
      await legacy.approve();
      expect(() => legacy.open().reserve()).toThrow('task-dispatch-origin-conflict');

      const t = await verifiedFixture(false, 'main', undefined, undefined, true);
      const settings = { ...t.base, preparation: t.preparation, currentInstance: t.current };
      hostStartAdmission(settings).registerVerifiedPreparation();
      await t.approve();
      await expect(t.reserve()).rejects.toThrow('task-dispatch-origin-conflict');
      const id = 'executor';
      const missing = { id, binding: { sha256: digest('missing'), bytes: 7 } };
      const member = { id, binding: t.f.store.publish(Buffer.from(id)) };
      const reservedExecutors = vi.fn(() => [member]).mockReturnValueOnce([missing]);
      const gate = hostStartAdmission({ ...settings, reservedExecutors });
      await expect(gate.reserveVerified(t.deadline())).rejects.toThrow();
      expect(t.read().state.reservation).toBeNull();
      const nonce = await gate.reserveVerified(t.deadline());
      expect(await gate.reserveVerified(t.deadline())).toBe(nonce);
      expect(reservedExecutors).toHaveBeenCalledTimes(2);
      expect(t.read().state.reservation?.executors).toEqual([member]);
      const dispatch = vi.fn();
      await expect(gate.sendVerified(nonce, t.deadline(), dispatch)).rejects.toThrow();
      expect(dispatch).not.toHaveBeenCalled();
      expect(t.read().state.mayHaveSent).toBe(false);
    });
  });

  describe('verified executor handoff', () => {
    async function fixture() {
      const t = await firstAdmissionFixture();
      const members = ['first', 'second'].map((id) => ({
        id,
        binding: t.f.store.publish(Buffer.from(id)),
      }));
      const settings = {
        ...t.settings,
        executors: vi.fn(() => members),
        authorizeExecutor: vi.fn(() => t.f.input.startAdmission),
        executorBudget: vi.fn(() => t.budget),
      };
      const gate = hostStartAdmission(settings);
      const admit = () => gate.admitExecutorsVerified(t.receipt, t.deadline());
      const begin = (id: string, callback = vi.fn()) =>
        gate.beginExecutorVerified(t.receipt, id, t.deadline(), callback);
      return { ...t, settings, members, gate, admit, begin };
    }
    it('keeps individual stop receipts available when the Workflow history is unreachable', async () => {
      const t = await fixture();
      const { collectPreparedExecutorStops, inspectPreparedExecutorStops } =
        await import('../../src/client/preparedExecutorStops.js');
      const { readWithPreparedOrigin } = await import('../../src/client/preparedTaskOrigin.js');
      const key: [string, string, string, string] = [
        t.f.workspace,
        t.a.projectId,
        t.a.taskId,
        t.receipt,
      ];
      const read = () =>
        readWithPreparedOrigin(
          t.f.workspace,
          t.config,
          t.base.scope.target.workflowId,
          t.receipt,
          vi.fn(),
        );
      await t.admit();
      expect(await inspectPreparedExecutorStops(...key)).toEqual({
        status: 'unknown',
        executors: [],
      });
      await t.begin('first');
      const source = t.f.agree(t.revoke, 'withdraw');
      for (const action of ['deliver', 'inspect'] as const) {
        const { host, chat } = localChannel();
        const [, reply] = await Promise.all([
          t.gate.receiveRevocation(host),
          requestStartRevocation(chat, { action, revoke: t.revoke, source }, () => true),
        ]);
        expect(reply.state).toBe('accepted');
        expect(reply.message).toContain('0 из 2');
      }
      const observation = await collectPreparedExecutorStops(key, async ({ executor, started }) => {
        if (executor.id === 'second') throw new Error('unreachable');
        expect(started).toBe(true);
        return executor.binding;
      });
      expect(
        await collectPreparedExecutorStops(key, async ({ executor }) => executor.binding),
      ).toEqual({
        status: 'confirmed',
        executors: t.members.map(({ id }) => ({ id, status: 'confirmed' })),
      });
      expect(observation).toEqual({
        status: 'unknown',
        executors: [
          { id: 'first', status: 'confirmed' },
          { id: 'second', status: 'unknown' },
        ],
      });
      expect(await read()).toMatchObject({
        revoked: true,
        revocation: {
          executors: {
            status: 'unknown',
            executors: [
              { id: 'first', status: 'unknown' },
              { id: 'second', status: 'unknown' },
            ],
          },
        },
      });
      transport.trial.mockImplementation(() => {
        throw new Error('server offline');
      });
      expect(await read()).toMatchObject({
        status: 'unknown',
        revoked: true,
        runId: t.runId,
        revocation: { delivery: 'unknown', executors: { status: 'unknown' } },
      });
    });

    it('pins the full roster before independently consuming each effect once', async () => {
      const t = await fixture();
      await expect(t.gate.admitFirstVerified(t.receipt, t.deadline(), vi.fn())).rejects.toThrow();
      const first = await t.admit();
      expect(first.executors).toEqual(t.members);
      const { checkFirstAdmissionArchive, recordedRun } =
        await import('../../src/client/preparedRunEvidence.js');
      const recorded = recordedRun(t.f.workspace, t.a.projectId, t.a.taskId, t.receipt);
      expect(() => checkFirstAdmissionArchive(recorded)).toThrow('task-dispatch-events-unknown');

      await expect(t.admit()).rejects.toThrow();
      await expect(t.begin('foreign')).rejects.toThrow();
      await expect(
        t.begin(
          'first',
          vi.fn(() => {
            expect(t.read().state.executorStarts).toEqual(['first']);
            throw new Error('lost effect reply');
          }),
        ),
      ).rejects.toThrow('lost effect reply');
      await expect(t.begin('first')).rejects.toThrow();
      expect(t.settings.authorizeExecutor).toHaveBeenCalledWith(
        t.read().state.binding,
        expect.anything(),
        t.runId,
        t.members[0],
      );
      expect(t.settings.executorBudget).toHaveBeenCalledWith(t.runId, t.members[0]);
      t.budget.previous = t.snapshot();
      await t.begin('second');
      expect(t.read().state.executorStarts).toEqual(['first', 'second']);
    });
    it('charges separately authorized ledgers for distinct executors', async () => {
      const t = await fixture();
      const { openReaderBudget } = await import('../../src/adapters/codex/readerBudget.js');
      const { captureTaskBudget } = await import('../../src/worker/taskBudget.js');
      const other = openReaderBudget(join(t.f.root, 'independent-credits'), 1);
      const capture = () => captureTaskBudget(other.binding, t.f.store, null);
      await t.admit();
      await t.begin('first');
      t.settings.executorBudget.mockReturnValueOnce({
        binding: other.binding,
        previous: capture().manifest,
        required: 1,
      });
      await t.begin('second');
      expect(capture().used).toBe(1);
      expect(t.read().state.executorDebits).toEqual([t.snapshot(), capture().manifest]);
    });

    it('charges the shared ledger before a lost handoff and blocks the next executor', async () => {
      const t = await fixture();
      t.ledger.consume(digest('prior key'), digest('prior hash'));
      t.budget.previous = t.snapshot();
      await t.admit();
      await expect(
        t.begin(
          'first',
          vi.fn(() => {
            expect(existsSync(join(t.ledger.binding.directory, '1.credit'))).toBe(true);
            throw new Error('host lost');
          }),
        ),
      ).rejects.toThrow('host lost');
      t.budget.previous = t.snapshot();
      const effect = vi.fn();
      await expect(t.begin('second', effect)).rejects.toThrow('reader-model-budget-exhausted');
      expect(effect).not.toHaveBeenCalled();
      expect(t.read().state.executorStarts).toEqual(['first']);
    });

    it('retains the charged prefix across reopening and detects a missing multi-credit debit', async () => {
      const t = await fixture();
      const { openReaderBudget } = await import('../../src/adapters/codex/readerBudget.js');
      await t.admit();
      t.budget.required = 2;
      await t.begin('first');
      expect(t.read().state.executorDebits).toEqual([t.snapshot()]);
      unlinkSync(join(t.ledger.binding.directory, '1.credit'));
      const reopened = openReaderBudget(t.ledger.binding.directory, 2, { existingOnly: true });
      const { captureTaskBudget } = await import('../../src/worker/taskBudget.js');
      t.settings.executorBudget.mockReturnValueOnce({
        binding: reopened.binding,
        previous: captureTaskBudget(reopened.binding, t.f.store, null).manifest,
        required: 1,
      });
      const effect = vi.fn();
      await expect(t.begin('second', effect)).rejects.toThrow('task-budget-rewound');
      expect(effect).not.toHaveBeenCalled();
    });

    it('keeps credits spent after interrupted journal publication', async () => {
      const t = await fixture();
      await t.admit();
      const publish = artifactFiles.publishFile;
      const interrupted = vi
        .spyOn(artifactFiles, 'publishFile')
        .mockImplementation((path, ...args) => {
          if (
            dirname(path) === historyDirectory(t.base.directory) &&
            existsSync(join(t.ledger.binding.directory, '0.credit'))
          )
            throw new Error('sender interrupted');
          return publish(path, ...args);
        });
      const effect = vi.fn();
      await expect(t.begin('first', effect)).rejects.toThrow('sender interrupted');
      interrupted.mockRestore();
      expect(existsSync(join(t.ledger.binding.directory, '0.credit'))).toBe(true);
      expect(t.read().state.executorStarts).toBeUndefined();
      expect(effect).not.toHaveBeenCalled();
    });
    it('blocks a retry on another ledger after losing the host during a debit', async () => {
      const t = await fixture();
      const { openReaderBudget } = await import('../../src/adapters/codex/readerBudget.js');
      const { captureTaskBudget } = await import('../../src/worker/taskBudget.js');
      const replacement = openReaderBudget(join(t.f.root, 'replacement-credits'), 2);
      const capture = () => captureTaskBudget(replacement.binding, t.f.store, null);
      await t.admit();
      const publish = artifactFiles.publishFile;
      const interrupted = vi
        .spyOn(artifactFiles, 'publishFile')
        .mockImplementation((path, ...args) => {
          const result = publish(path, ...args);
          if (path === join(t.ledger.binding.directory, '0.credit'))
            throw new Error('host lost after debit');
          return result;
        });
      const effect = vi.fn();
      await expect(t.begin('first', effect)).rejects.toThrow('host lost after debit');
      interrupted.mockRestore();
      t.settings.executorBudget.mockReturnValue({
        binding: replacement.binding,
        previous: capture().manifest,
        required: 1,
      });
      await expect(t.begin('first', effect)).rejects.toThrow();
      await expect(t.begin('second', effect)).rejects.toThrow();
      expect(capture().used).toBe(0);
      expect(effect).not.toHaveBeenCalled();
      expect(t.read().state.executorAttempt).toBe('first');
      expect(t.read().state.executorStarts).toBeUndefined();
    });

    it('preserves a partial multi-credit debit and holds the attempted handoff', async () => {
      const t = await fixture();
      await t.admit();
      t.budget.required = 2;
      const publish = artifactFiles.publishFile;
      const interrupted = vi
        .spyOn(artifactFiles, 'publishFile')
        .mockImplementation((path, ...args) => {
          if (path === join(t.ledger.binding.directory, '1.credit'))
            throw new Error('charge interrupted');
          return publish(path, ...args);
        });
      const effect = vi.fn();
      await expect(t.begin('first', effect)).rejects.toThrow('charge interrupted');
      interrupted.mockRestore();
      expect(existsSync(join(t.ledger.binding.directory, '0.credit'))).toBe(true);
      t.budget.previous = t.snapshot();
      t.budget.required = 1;
      await expect(t.begin('first', effect)).rejects.toThrow('task-dispatch-origin-unknown');
      expect(effect).not.toHaveBeenCalled();
      expect(t.read().state.executorStarts).toBeUndefined();
    });

    it('preserves consumed handoffs and rejects forged journal extensions', async () => {
      const t = await fixture();
      const directory = historyDirectory(t.base.directory);
      function rejects(change: Record<string, unknown>) {
        const { names, state } = t.read();
        const previous = names.at(-1)!;
        const bytes = Buffer.from(
          JSON.stringify({
            previous,
            state: {
              ...state,
              ...('executorStarts' in change && {
                executorDebits: [...(state.executorDebits ?? []), t.budget.previous],
              }),
              ...change,
            },
          }),
        );
        const name = names.length + '-' + digest(bytes);
        writeFileSync(join(directory, name), bytes);
        writeFileSync(directory + '.head', name);
        expect(t.read().consistent).toBe(false);
        unlinkSync(join(directory, name));
        writeFileSync(directory + '.head', previous);
      }
      rejects({ executorStarts: ['first'] });
      rejects({ executorAttempt: 'first' });
      await t.admit();
      rejects({ executorAttempt: 'foreign' });
      rejects({ executorAttempt: 'first', transcript: 'different' });
      const { names, state } = t.read();
      const previous = names.at(-1)!;
      const bytes = Buffer.from(
        JSON.stringify({ previous, state: { ...state, executorAttempt: 'first' } }),
      );
      const pending = names.length + '-' + digest(bytes);
      writeFileSync(join(directory, pending), bytes);
      writeFileSync(directory + '.head', pending);
      expect(t.read().consistent).toBe(true);
      rejects({ executorAttempt: 'second' });
      rejects({ executorAttempt: undefined });
      rejects({ executorAttempt: undefined, executorStarts: ['first'], executorDebits: [] });
      rejects({
        executorAttempt: undefined,
        executorStarts: ['first'],
        executorDebits: [t.budget.previous, t.budget.previous],
      });
      rejects({ executorAttempt: undefined, executorStarts: ['foreign'] });
      rejects({ executorAttempt: undefined, executorStarts: ['first'], transcript: 'different' });
      unlinkSync(join(directory, pending));
      writeFileSync(directory + '.head', previous);
      await t.begin('first');
      rejects({ executorAttempt: 'first' });
      rejects({ executorStarts: undefined });
      rejects({ executorStarts: ['second'] });
      rejects({ executorStarts: ['first', 'first'] });
      t.open().accept(t.f.agree(t.revoke, 'withdraw'));
      rejects({ executorAttempt: 'second' });
      rejects({ executorStarts: ['first', 'second'] });
      await expect(t.begin('second')).rejects.toThrow();
    });

    it('requires primary bindings, separate rights and sufficient credits at the effect boundary', async () => {
      const t = await fixture();
      const [first, second] = t.members;
      t.settings.executors.mockReturnValueOnce([
        first!,
        { id: second!.id, binding: first!.binding },
      ]);
      await expect(t.admit()).rejects.toThrow();
      const nonexistent = { id: first!.id, binding: { sha256: digest('missing'), bytes: 7 } };
      t.settings.executors.mockReturnValueOnce([nonexistent]).mockReturnValueOnce([nonexistent]);
      await expect(t.admit()).rejects.toThrow();
      t.settings.executors.mockReturnValueOnce(t.members).mockReturnValueOnce([first!]);
      await expect(t.admit()).rejects.toThrow();
      await t.admit();
      t.settings.authorizeExecutor.mockImplementationOnce(() => {
        throw new Error('action denied');
      });
      await expect(t.begin('first')).rejects.toThrow('action denied');
      t.settings.executorBudget.mockReturnValueOnce({ ...t.budget, required: 3 });
      await expect(t.begin('first')).rejects.toThrow('reader-model-budget-exhausted');
      expect(t.read().state.executorStarts).toBeUndefined();
      const effect = vi.fn();
      const competing = await Promise.allSettled([
        t.begin('first', effect),
        t.begin('first', effect),
      ]);
      expect(competing.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(effect).toHaveBeenCalledOnce();
    });

    it('refuses changed membership, missing authority and legacy admission', async () => {
      const t = await fixture();
      t.settings.executors
        .mockReturnValueOnce([])
        .mockReturnValueOnce([t.members[0]!, t.members[0]!]);
      await expect(t.admit()).rejects.toThrow();
      await expect(t.admit()).rejects.toThrow();
      await t.admit();
      t.settings.executors.mockReturnValueOnce(t.members.slice(1));
      await expect(t.begin('second')).rejects.toThrow();
      const { authorizeExecutor, ...partial } = t.settings;
      await expect(
        hostStartAdmission(partial).beginExecutorVerified(
          t.receipt,
          'second',
          t.deadline(),
          vi.fn(),
        ),
      ).rejects.toThrow();
      const legacy = await fixture();
      await legacy.openFirst().admitFirstVerified(legacy.receipt, legacy.deadline(), vi.fn());
      await expect(legacy.begin('first')).rejects.toThrow();
      expect(t.read().state.executorStarts).toBeUndefined();
    });
  });

  describe('first verified admission', () => {
    it('blocks registration on a dangling quiescence marker', async () => {
      const t = await setup(false);
      const gate = t.open();
      symlinkSync('missing', join(t.base.directory, 'quiesced'));
      expect(() => gate.registerPreparation()).toThrow('task-dispatch-quiesced');
    });

    it.each(['before', 'budget'])('blocks a dangling quiescence marker (%s)', async (when) => {
      const t = await firstAdmissionFixture();
      const begin = vi.fn();
      const stop = () => symlinkSync('missing', join(t.base.directory, 'quiesced'));
      if (when === 'before') stop();
      else {
        const observe = t.budget.binding.observe;
        t.budget.binding.observe = (record) => {
          observe(record);
          stop();
        };
      }
      await expect(
        t.openFirst().admitFirstVerified(t.receipt, t.deadline(), begin),
      ).rejects.toThrow('task-dispatch-quiesced');
      if (when === 'before') expect(t.authorizeFirst).not.toHaveBeenCalled();
      expect(begin).not.toHaveBeenCalled();
      expect(t.read().state.firstAdmission).toBeUndefined();
    });

    it('honors a quiescence marker appearing during publication and keeps the decision spent', async () => {
      const t = await firstAdmissionFixture();
      const begin = vi.fn();
      const admit = () => t.openFirst().admitFirstVerified(t.receipt, t.deadline(), begin);
      const marker = join(t.base.directory, 'quiesced');
      const directory = historyDirectory(t.base.directory);
      const publish = artifactFiles.publishFile;
      vi.spyOn(artifactFiles, 'publishFile').mockImplementation((path, ...args) => {
        const result = publish(path, ...args);
        if (dirname(path) === directory) symlinkSync('missing', marker);
        return result;
      });
      await expect(admit()).rejects.toThrow('task-dispatch-quiesced');
      expect(t.read().state.firstAdmission?.runId).toBe(t.runId);
      unlinkSync(marker);
      await expect(admit()).rejects.toThrow('task-dispatch-events-unknown');
      expect(begin).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'admits once on the pinned Run after reopening (%s)',
      async (template) => {
        const t = await firstAdmissionFixture(template);
        t.authorize.mockImplementation(() => {
          throw new Error('the start grant was withdrawn');
        });
        t.add();
        const begin = vi.fn(
          (first: NonNullable<ReturnType<typeof t.read>['state']['firstAdmission']>) => {
            expect(existsSync(join(t.base.directory, 'admission-lock'))).toBe(true);
            expect(existsSync(join(t.budget.binding.directory, 'lock'))).toBe(true);
            expect(t.read().state.firstAdmission).toEqual(first);
            expect(first).toMatchObject({
              receipt: t.receipt,
              runId: t.runId,
              history: { lastEventId: 1 },
              budget: { limit: 2, used: 0, required: 1, manifest: t.budget.previous },
            });
            expect(first.history.sha256).toMatch(/^[0-9a-f]{64}$/u);
            return 'accepted';
          },
        );
        const admit = () => t.openFirst().admitFirstVerified(t.receipt, t.deadline(), begin);
        expect(await admit()).toBe('accepted');
        expect(t.authorizeFirst).toHaveBeenCalledWith(
          t.read().state.binding,
          expect.anything(),
          t.runId,
        );
        expect(t.firstBudget).toHaveBeenCalledWith(t.runId);
        await expect(admit()).rejects.toThrow();
        expect(begin).toHaveBeenCalledOnce();
        expect(t.start).toHaveBeenCalledOnce();
      },
    );

    it('requires both independent host decisions and the pinned receipt', async () => {
      const t = await firstAdmissionFixture();
      const begin = vi.fn();
      const admit = (gate = t.openFirst(), receipt = t.receipt) =>
        gate.admitFirstVerified(receipt, t.deadline(), begin);
      const { authorizeFirst, firstBudget, ...base } = t.settings;
      await expect(admit(hostStartAdmission({ ...base, firstBudget }))).rejects.toThrow();
      await expect(admit(hostStartAdmission({ ...base, authorizeFirst }))).rejects.toThrow();
      await expect(admit(undefined, 'foreign')).rejects.toThrow();
      t.authorizeFirst.mockReturnValueOnce(t.base.scope.summary);
      await expect(admit()).rejects.toThrow();
      t.state.operators = [];
      await expect(admit()).rejects.toThrow();
      expect(begin).not.toHaveBeenCalled();
      expect(t.read().state.firstAdmission).toBeUndefined();
    });

    it('holds on exhausted, stale, unconfirmed or insufficient budget', async () => {
      const t = await firstAdmissionFixture();
      const begin = vi.fn();
      const admit = () => t.openFirst().admitFirstVerified(t.receipt, t.deadline(), begin);
      for (const required of [0, 0.1, 3]) {
        t.budget.required = required;
        await expect(admit()).rejects.toThrow();
      }
      t.budget.required = 1;
      t.ledger.consume(digest('one'), digest('first'));
      await expect(admit()).rejects.toThrow();
      t.budget.previous = t.snapshot();
      t.ledger.consume(digest('two'), digest('second'));
      t.budget.previous = t.snapshot();
      await expect(admit()).rejects.toThrow();
      unlinkSync(join(t.budget.binding.directory, '1.credit'));
      await expect(admit()).rejects.toThrow();
      expect(begin).not.toHaveBeenCalled();
      expect(t.read().state.firstAdmission).toBeUndefined();
    });

    it('refuses superseded consent', async () => {
      const t = await firstAdmissionFixture(true);
      const begin = vi.fn();
      const admit = () => t.openFirst().admitFirstVerified(t.receipt, t.deadline(), begin);
      t.f.agree('Другой запрос', 'later');
      await expect(admit()).rejects.toThrow('task-template-approval-superseded');
      expect(begin).not.toHaveBeenCalled();
      expect(t.read().state.firstAdmission).toBeUndefined();
    });

    it('refuses a withdrawal received while reading history', async () => {
      const t = await firstAdmissionFixture();
      const begin = vi.fn();
      const observed = await t.history();
      t.history.mockImplementationOnce(async () => {
        t.open().accept(t.f.agree(t.revoke, 'withdraw'));
        return observed;
      });
      await expect(
        t.openFirst().admitFirstVerified(t.receipt, t.deadline(), begin),
      ).rejects.toThrow('task-dispatch-origin-unknown');
      expect(t.read().state.receipt).not.toBeNull();
      expect(begin).not.toHaveBeenCalled();
      expect(t.read().state.firstAdmission).toBeUndefined();
    });

    it('computes available credits from the retained image even if the observer mutates its copy', async () => {
      const t = await firstAdmissionFixture();
      t.ledger.consume(digest('one'), digest('first'));
      t.budget.previous = t.snapshot();
      t.budget.required = 2;
      const observe = t.budget.binding.observe;
      t.budget.binding.observe = (record) => {
        observe(record);
        record.credits.length = 0;
      };
      const begin = vi.fn();
      await expect(
        t.openFirst().admitFirstVerified(t.receipt, t.deadline(), begin),
      ).rejects.toThrow('reader-model-budget-exhausted');
      expect(begin).not.toHaveBeenCalled();
      expect(t.read().state.firstAdmission).toBeUndefined();
    });

    it('rechecks consent after observing the budget', async () => {
      const t = await firstAdmissionFixture();
      const begin = vi.fn();
      const admit = () => t.openFirst().admitFirstVerified(t.receipt, t.deadline(), begin);
      const observe = t.budget.binding.observe;
      t.budget.binding.observe = (record) => {
        observe(record);
        t.f.agree('Другой запрос', 'later');
      };
      await expect(admit()).rejects.toThrow();
      expect(begin).not.toHaveBeenCalled();
      expect(t.read().state.firstAdmission).toBeUndefined();
    });

    it('rechecks the ledger after authority callbacks', async () => {
      const t = await firstAdmissionFixture();
      const begin = vi.fn();
      const admit = () => t.openFirst().admitFirstVerified(t.receipt, t.deadline(), begin);
      const consent = t.preparation.consent;
      t.preparation.consent = () => {
        unlinkSync(join(t.budget.binding.directory, 'limit'));
        return consent();
      };
      await expect(admit()).rejects.toThrow();
      expect(begin).not.toHaveBeenCalled();
      expect(t.read().state.firstAdmission).toBeUndefined();
    });

    it('holds after an independent pin survives interruption before the sender write', async () => {
      const t = await firstAdmissionFixture();
      const begin = vi.fn();
      const admit = () => t.openFirst().admitFirstVerified(t.receipt, t.deadline(), begin);
      const directory = historyDirectory(t.base.directory);
      const publish = artifactFiles.publishFile;
      const interrupted = vi
        .spyOn(artifactFiles, 'publishFile')
        .mockImplementation((path, ...args) => {
          if (dirname(path) === directory) throw new Error('sender interrupted');
          return publish(path, ...args);
        });
      await expect(admit()).rejects.toThrow('sender interrupted');
      interrupted.mockRestore();
      expect(t.read().state.firstAdmission).toBeUndefined();
      await expect(admit()).rejects.toThrow();
      expect(begin).not.toHaveBeenCalled();
    });

    it('preserves the first decision when its reply is lost and refuses competing callers', async () => {
      const t = await firstAdmissionFixture();
      const begin = vi.fn(() => {
        throw new Error('lost reply');
      });
      const admit = () => t.openFirst().admitFirstVerified(t.receipt, t.deadline(), begin);
      const results = await Promise.allSettled([admit(), admit()]);
      expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
      expect(t.read().state.firstAdmission?.runId).toBe(t.runId);
      await expect(admit()).rejects.toThrow();
      expect(begin).toHaveBeenCalledOnce();
      expect(t.open().accept(t.f.agree(t.revoke, 'withdraw')).independentHold).toBe(true);
      expect(t.read().state.firstAdmission?.runId).toBe(t.runId);
    });
  });
});

describe('prepared successor incoming edge', () => {
  const {
    EventType: E,
    ContinueAsNewInitiator: C,
    WorkflowExecutionStatus: S,
  } = proto.temporal.api.enums.v1;
  const workflowId = 'aw/task/example/card';
  const route = { address: '127.0.0.1:7233', namespace: 'default', taskQueue: 'prepared' };
  const workflowType = 'PreparedLocalTaskWorkflowV2';
  const input = { reservation: 'original' };
  const time = (seconds: number) => ({ seconds, nanos: 0 });
  const payloads = (value: unknown) => ({ payloads: [defaultPayloadConverter.toPayload(value)] });

  async function fixture() {
    const { verifyPreparedSuccessor } = await import('../../src/client/preparedSuccessor.js');
    const ids = ['original', 'middle', 'target'];
    const events = ids.map((runId, i) => {
      const previous = ids[i - 1];
      const next = ids[i + 1];
      const start = {
        workflowId,
        workflowType: { name: workflowType },
        taskQueue: { name: route.taskQueue },
        originalExecutionRunId: runId,
        firstExecutionRunId: ids[0],
        continuedExecutionRunId: previous,
        identity: 'worker',
        attempt: 1,
        initiator: previous && C.CONTINUE_AS_NEW_INITIATOR_WORKFLOW,
        input: payloads(previous ? { previous } : input),
        memo: { fields: { agentWorkflowDispatch: defaultPayloadConverter.toPayload('nonce') } },
      };
      return [
        {
          eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED,
          workflowExecutionStartedEventAttributes: start,
        },
        ...(next
          ? [
              {
                eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW,
                workflowExecutionContinuedAsNewEventAttributes: {
                  newExecutionRunId: next,
                  workflowType: start.workflowType,
                  taskQueue: start.taskQueue,
                  input: payloads({ previous: runId }),
                },
              },
            ]
          : []),
      ].map((event, index) =>
        proto.temporal.api.history.v1.HistoryEvent.fromObject({
          ...event,
          eventId: index + 1,
          eventTime: time(10 * i + index + 1),
        }),
      );
    });
    let latest = 'target';
    const visible = ids.map((runId) => ({ workflowId, runId }));
    const status = ['CONTINUED_AS_NEW', 'CONTINUED_AS_NEW', 'RUNNING'];
    const descriptions = ids.map((runId, i) => ({
      workflowId,
      runId,
      type: workflowType,
      taskQueue: route.taskQueue,
      get status() {
        return { name: status[i] };
      },
      raw: {
        workflowExecutionInfo: {
          execution: { workflowId, runId },
          firstRunId: 'original',
          type: { name: workflowType },
          taskQueue: route.taskQueue,
          status:
            i < 2
              ? S.WORKFLOW_EXECUTION_STATUS_CONTINUED_AS_NEW
              : S.WORKFLOW_EXECUTION_STATUS_RUNNING,
          startTime: time(10 * i + 1),
          closeTime: i < 2 ? time(10 * i + 2) : null,
          historyLength: events[i]!.length,
        },
        workflowExtendedInfo: {},
      },
    }));
    const describe = vi.fn(
      async (_id: string, runId?: string) => descriptions[ids.indexOf(runId ?? latest)]!,
    );
    const client = {
      connection: { options: { address: route.address } },
      options: { namespace: route.namespace },
      workflow: {
        getHandle: (_id: string, runId?: string) => ({
          describe: () => describe(_id, runId),
          fetchHistory: async () => ({ events: events[ids.indexOf(runId!)] }),
        }),
        list: () => visible,
      },
    } as unknown as Client;
    const origin = {
      runId: 'original',
      assignment: {
        workflowType,
        route,
        startNonce: 'nonce',
        sender: { identity: 'worker' },
        argumentsHash: digest(JSON.stringify([input])),
        options: { workflowId, args: [input] },
      },
    } as Parameters<typeof verifyPreparedSuccessor>[1];
    const target = { previousRunId: 'middle', runId: 'target' };
    const check = vi.fn((args: unknown[], previous: string) => {
      expect(args).toEqual([{ previous }]);
    });
    return {
      verify: (mode?: 'send' | 'inspect') =>
        verifyPreparedSuccessor(client, origin, target, check, mode),
      origin,
      descriptions,
      describe,
      target,
      events,
      visible,
      status,
      check,
      setLatest: (id: string) => {
        latest = id;
      },
    };
  }

  it('proves every incoming edge from the host pin and reads the exact selected history', async () => {
    const f = await fixture();
    expect(await f.verify()).toMatchObject({ ...f.target, events: f.events[2], status: 'RUNNING' });
    expect(f.check.mock.calls.map(([, previous]) => previous)).toEqual(['original', 'middle']);
    f.target.previousRunId = 'original';
    await expect(f.verify()).rejects.toThrow();
    f.target.runId = 'original';
    await expect(f.verify()).rejects.toThrow();
  });
  it('only reconciles completion on the exact recipient with a matching final close', async () => {
    const f = await fixture();
    f.status[2] = 'COMPLETED';
    await expect(f.verify('inspect')).rejects.toThrow();
    const last = proto.temporal.api.history.v1.HistoryEvent.fromObject({
      eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED,
      eventId: 2,
      workflowExecutionCompletedEventAttributes: {},
      eventTime: time(22),
    });
    Object.assign(f.descriptions[2]!.raw.workflowExecutionInfo, {
      status: S.WORKFLOW_EXECUTION_STATUS_COMPLETED,
      historyLength: 2,
      closeTime: time(22),
    });
    f.events[2]!.push(last);
    await expect(f.verify()).rejects.toThrow();
    expect((await f.verify('inspect')).status).toBe('COMPLETED');
    last.workflowExecutionCompletedEventAttributes!.newExecutionRunId = 'retry';
    await expect(f.verify('inspect')).rejects.toThrow();
  });

  it('rejects stale exact or latest descriptions and inconsistent internal event attributes', async () => {
    const bad = [
      { historyLength: 9 },
      { status: 0 },
      { startTime: time(55) },
      { closeTime: time(56) },
      { type: { name: 'other' } },
      { taskQueue: 'other' },
    ];
    for (const change of bad)
      for (const exact of [true, false]) {
        const f = await fixture();
        const original = f.describe.getMockImplementation()!;
        f.describe.mockImplementation(async (id, runId) => {
          const description = await original(id, runId);
          if (exact ? runId !== 'target' : runId !== undefined) return description;
          return {
            ...description,
            raw: {
              ...description.raw,
              workflowExecutionInfo: { ...description.raw.workflowExecutionInfo, ...change },
            },
          };
        });
        await expect(f.verify()).rejects.toThrow();
      }
    const f = await fixture();
    f.descriptions[0]!.raw.workflowExecutionInfo.closeTime = time(88);
    await expect(f.verify()).rejects.toThrow();
    for (const attrs of [
      { workflowTaskScheduledEventAttributes: {}, workflowExecutionSignaledEventAttributes: {} },
      { workflowExecutionTerminatedEventAttributes: {} },
      { eventType: E.EVENT_TYPE_UNSPECIFIED },
      {},
    ]) {
      const f = await fixture();
      f.events[2]!.push(
        proto.temporal.api.history.v1.HistoryEvent.fromObject({
          eventId: 2,
          eventTime: time(22),
          eventType: E.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED,
          ...attrs,
        }),
      );
      f.descriptions[2]!.raw.workflowExecutionInfo.historyLength = 2;
      await expect(f.verify()).rejects.toThrow();
    }
  });

  it('orders closed history endpoints to the nanosecond and accepts equal times', async () => {
    const start = { seconds: 1_900_000_000, nanos: 987_654_321 };
    for (const [end, valid] of [
      [{ seconds: start.seconds - 1, nanos: 999_999_999 }, false],
      [{ ...start, nanos: start.nanos - 1 }, false],
      [start, true],
      [{ ...start, nanos: start.nanos + 1 }, true],
      [{ seconds: start.seconds + 1, nanos: 0 }, true],
    ] as const) {
      const f = await fixture();
      const info = f.descriptions[0]!.raw.workflowExecutionInfo;
      info.startTime = start;
      info.closeTime = end;
      for (const [index, time] of [
        [0, start],
        [1, end],
      ] as const) {
        const original = f.events[0]![index]!;
        f.events[0]![index] = proto.temporal.api.history.v1.HistoryEvent.fromObject({
          ...original,
          eventTime: time,
        });
      }
      if (valid) await expect(f.verify()).resolves.toMatchObject({ runId: 'target' });
      else await expect(f.verify()).rejects.toThrow();
    }
  });

  it('uses the refreshed description when the predecessor closes during fetchHistory', async () => {
    const f = await fixture();
    const before = f.descriptions[0]!;
    f.describe.mockResolvedValueOnce({
      ...before,
      status: { name: 'RUNNING' },
      raw: {
        ...before.raw,
        workflowExecutionInfo: {
          ...before.raw.workflowExecutionInfo,
          status: S.WORKFLOW_EXECUTION_STATUS_RUNNING,
          historyLength: 1,
          closeTime: null,
        },
      },
    });
    expect((await f.verify()).runId).toBe('target');
  });

  it('preserves reset and prefix contradictions from the first exact description during a close', async () => {
    for (const change of [
      { historyLength: 2 },
      { startTime: time(88) },
      { closeTime: time(10) },
      {},
    ]) {
      const f = await fixture();
      const before = f.descriptions[0]!;
      f.describe.mockResolvedValueOnce({
        ...before,
        status: { name: 'RUNNING' },
        raw: {
          workflowExtendedInfo: Object.keys(change).length ? {} : { resetRunId: 'fork' },
          workflowExecutionInfo: {
            ...before.raw.workflowExecutionInfo,
            status: S.WORKFLOW_EXECUTION_STATUS_RUNNING,
            historyLength: 1,
            closeTime: null,
            ...change,
          },
        },
      });
      await expect(f.verify()).rejects.toThrow();
    }
  });

  it('rejects reset, branch, route and payload contradictions on any link', async () => {
    const corruptions: ((f: Awaited<ReturnType<typeof fixture>>) => void)[] = [
      (f) => {
        f.origin.assignment.workflowType = 'PreparedLocalTaskWorkflowV1';
      },
      (f) => {
        f.origin.assignment.options.args = [] as unknown as typeof f.origin.assignment.options.args;
      },
      (f) => {
        f.target.runId = 'absent';
      },
      (f) => {
        f.check.mockImplementationOnce(() => {
          throw Error('foreign checkpoint');
        });
      },
      (f) => {
        f.descriptions[1]!.raw.workflowExtendedInfo = { resetRunId: 'branch' };
      },
      (f) => {
        f.events[1]![0]!.workflowTaskFailedEventAttributes = { baseRunId: 'reset' };
      },
      (f) => {
        f.events[1]![0]!.workflowExecutionStartedEventAttributes!.parentWorkflowExecution = {};
      },
      (f) => {
        f.events[0]![0]!.workflowExecutionStartedEventAttributes!.initiator =
          C.CONTINUE_AS_NEW_INITIATOR_RETRY;
      },
      (f) => {
        f.events[2]![0]!.workflowExecutionStartedEventAttributes!.continuedExecutionRunId =
          'foreign';
      },
      (f) => {
        f.events[1]![0]!.workflowExecutionStartedEventAttributes!.input = payloads('foreign');
      },
      (f) => {
        f.events[0]![1]!.workflowExecutionContinuedAsNewEventAttributes!.newExecutionRunId =
          'original';
      },
      (f) => {
        f.events[1]![1]!.workflowExecutionContinuedAsNewEventAttributes!.taskQueue = {
          name: 'other',
        };
      },
      (f) => {
        f.descriptions[1]!.raw.workflowExecutionInfo.execution.runId = 'other';
      },
      (f) => {
        f.visible.push({ workflowId, runId: 'fork' });
      },
      (f) => {
        f.setLatest('middle');
      },
      (f) => {
        f.status[2] = 'PAUSED';
      },
      (f) => {
        f.events[0]![1]!.workflowExecutionFailedEventAttributes = {};
      },
      (f) => {
        f.events[1]![1]!.eventId = f.events[1]![0]!.eventId;
      },
    ];
    for (const corrupt of corruptions) {
      const f = await fixture();
      corrupt(f);
      await expect(f.verify()).rejects.toThrow();
    }
  });
});
