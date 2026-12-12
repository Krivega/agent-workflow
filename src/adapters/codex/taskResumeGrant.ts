import { isDeepStrictEqual as same } from 'node:util';
import { pathToFileURL } from 'node:url';
import type { ArtifactRef } from '../../contracts/preparation.js';
import type { PayloadReaderCommand } from '../../contracts/readerControl.js';
import type { TaskExecutionBudget } from '../../contracts/taskExecution.js';
import type { TaskHumanTarget } from '../../contracts/taskHuman.js';
import type { TaskStartPrincipalBinding } from '../../contracts/taskStartAdmission.js';
import {
  exactFields,
  identifier,
  object,
  relativePath,
  requireContract,
  text,
} from '../../contracts/project.js';
import { taskPathAllowed, taskPrivatePath } from '../../policy/localTask.js';
import { controlRef, readerCommandText } from '../../policy/readerControl.js';
import { parseTaskHumanTarget } from '../../policy/taskHuman.js';
import { parseTaskStartPrincipal } from '../../policy/taskStartAdmission.js';
import { digest, type artifactStore } from '../artifacts/files.js';
import { nativeReaderNotice } from './readerAuthority.js';
import { nativeTaskSource, type NativeTaskIssuer, type NativeTaskRow } from './nativeTaskSource.js';

type Store = ReturnType<typeof artifactStore>;

export interface TaskResumeGrantDeclaration {
  target: TaskHumanTarget;
  runId: string;
  card: string;
  planPath: string;
  paths: readonly string[];
  limit: number;
  principal: TaskStartPrincipalBinding;
  approvalWorkspace?: string;
}

type TaskResumeGrant = TaskResumeGrantDeclaration & {
  schemaVersion: 1;
  kind: 'task-resume-grant';
};

export interface TaskResumeGrantContext {
  runId: string;
  card: string;
  planPath: string;
  paths: readonly string[];
  budget: TaskExecutionBudget;
}

function parseGrant(value: unknown): TaskResumeGrant {
  const raw = object(value);
  exactFields(raw, [
    'schemaVersion',
    'kind',
    'target',
    'runId',
    'card',
    'planPath',
    'paths',
    'limit',
    'principal',
    ...(raw.approvalWorkspace === undefined ? [] : ['approvalWorkspace']),
  ]);
  requireContract(
    raw.schemaVersion === 1 &&
      raw.kind === 'task-resume-grant' &&
      Array.isArray(raw.paths) &&
      raw.paths.length > 0 &&
      Number.isSafeInteger(raw.limit) &&
      Number(raw.limit) > 0,
    'task-resume-grant-invalid',
  );
  const target = parseTaskHumanTarget(raw.target);
  const principal = parseTaskStartPrincipal(raw.principal);
  const paths = raw.paths.map(relativePath);
  requireContract(
    target.roleId === 'task' &&
      target.workflowId === `aw/task/${target.projectId}/${target.taskId}` &&
      target.owner === principal.owner &&
      paths.every((path) => !taskPrivatePath(path)) &&
      new Set(paths).size === paths.length,
    'task-resume-grant-invalid',
  );
  return {
    schemaVersion: 1,
    kind: 'task-resume-grant',
    target,
    runId: identifier(raw.runId),
    card: relativePath(raw.card),
    planPath: relativePath(raw.planPath),
    paths,
    limit: Number(raw.limit),
    principal,
    ...(raw.approvalWorkspace === undefined
      ? {}
      : { approvalWorkspace: text(raw.approvalWorkspace) }),
  };
}

/** The host pins the returned ref after approving the declared bounds. */
export async function prepareTaskResumeGrant(
  store: Store,
  issuer: NativeTaskIssuer,
  declaration: TaskResumeGrantDeclaration,
): Promise<ArtifactRef> {
  const grant = parseGrant({ ...declaration, schemaVersion: 1, kind: 'task-resume-grant' });
  const native = nativeTaskSource(store, issuer, grant.approvalWorkspace);
  native.assertCurrentHost();
  await native.verify(grant.principal);
  return store.publish(Buffer.from(JSON.stringify(grant)));
}

function startedTurn(row: NativeTaskRow): string | undefined {
  if (row.record.type !== 'event_msg') return;
  const value = object(row.record.payload);
  if (value.type === 'task_started') return text(value.turn_id);
}

function issuedAt(
  rows: NativeTaskRow[],
  after: number,
  expected: { workspace: string; threadId: string; turnId: string; notice: string },
): NativeTaskRow | undefined {
  let turn = '';
  let end = 0;
  for (const row of rows) {
    const start = end;
    end += Buffer.byteLength(row.raw);
    turn = startedTurn(row) ?? turn;
    if (start < after || turn !== expected.turnId || row.record.type !== 'event_msg') continue;
    const value = object(row.record.payload);
    if (
      value.type !== 'item_completed' ||
      value.thread_id !== expected.threadId ||
      value.turn_id !== turn
    )
      continue;
    const item = object(value.item);
    if (
      item.type === 'CommandExecution' &&
      item.status === 'completed' &&
      item.exit_code === 0 &&
      (item.cwd === expected.workspace || item.cwd === pathToFileURL(expected.workspace).href) &&
      typeof item.aggregated_output === 'string' &&
      item.aggregated_output.split('\n').includes(expected.notice)
    )
      return row;
  }
}

/** A pinned grant delegates RESUME only. Every command still needs a native issuance receipt. */
export function nativeTaskResumeAuthority(
  store: Store,
  issuer: NativeTaskIssuer,
  pinned: ArtifactRef,
) {
  const ref = controlRef(pinned);
  const read = (binding: ArtifactRef) =>
    object(JSON.parse(store.read(binding).toString()) as unknown);
  const grant = parseGrant(read(ref));
  const native = nativeTaskSource(store, issuer, grant.approvalWorkspace);
  const proof = read(grant.principal.proof);
  const transcript = text(proof.transcript);
  const prefix = controlRef(proof.prefix);
  requireContract(
    grant.principal.owner === native.issuer.owner &&
      grant.principal.threadId === native.issuer.threadId,
    'task-resume-grant-owner',
  );

  function commandSource(command: PayloadReaderCommand) {
    const raw = read(command.source);
    const requirementsRevision = command.target.requirementsRevision;
    requireContract(
      command.action === 'resume' &&
        command.author === grant.target.owner &&
        command.hash === digest(readerCommandText(command)) &&
        requirementsRevision >= grant.target.requirementsRevision &&
        same(
          { ...command.target, requirementsRevision: grant.target.requirementsRevision },
          grant.target,
        ),
      'task-resume-grant-target',
    );
    requireContract(
      raw.kind === 'task-resume-grant-command' &&
        same(raw.grant, ref) &&
        raw.transcript === transcript,
      'task-resume-grant-source',
    );
    exactFields(raw, ['kind', 'grant', 'transcript', 'turnId']);
    return identifier(raw.turnId);
  }

  return {
    async verifyRevisionPrincipal(
      binding: TaskStartPrincipalBinding,
      execution: { workflowId?: string; runId?: string } | undefined,
    ): Promise<boolean> {
      if (!same(binding, grant.principal)) return false;
      requireContract(
        execution?.runId === grant.runId && execution.workflowId === grant.target.workflowId,
        'task-resume-grant-run',
      );
      await native.verify(binding);
      return true;
    },
    matches(source: ArtifactRef): boolean {
      const raw = read(source);
      return raw.kind === 'task-resume-grant-command' && same(raw.grant, ref);
    },
    source(path: string, turn: string): ArtifactRef {
      native.assertCurrentHost();
      requireContract(path === transcript, 'task-resume-grant-source');
      return store.publish(
        Buffer.from(
          JSON.stringify({
            kind: 'task-resume-grant-command',
            grant: ref,
            transcript,
            turnId: identifier(turn),
          }),
        ),
      );
    },
    issue(command: PayloadReaderCommand): string {
      native.assertCurrentHost();
      const turnId = commandSource(command);
      const last = native.read(transcript).rows.map(startedTurn).filter(Boolean).at(-1);
      requireContract(last === turnId, 'task-resume-grant-issuance');
      return nativeReaderNotice(command);
    },
    async verify(
      command: PayloadReaderCommand,
      context: TaskResumeGrantContext,
    ): Promise<ArtifactRef> {
      const turnId = commandSource(command);
      requireContract(
        context.runId === grant.runId &&
          context.card === grant.card &&
          context.planPath === grant.planPath &&
          context.paths.every((path) => taskPathAllowed(grant.paths, path)) &&
          context.budget.limit === grant.limit &&
          Number.isSafeInteger(context.budget.used) &&
          context.budget.used >= 0 &&
          context.budget.used <= grant.limit,
        'task-resume-grant-scope',
      );
      store.read(context.budget.manifest);
      await native.verify(grant.principal);
      const issued = issuedAt(native.read(transcript).rows, prefix.bytes, {
        workspace: native.issuer.chatWorkspace,
        threadId: native.issuer.threadId,
        turnId,
        notice: nativeReaderNotice(command),
      });
      requireContract(issued !== undefined, 'task-resume-grant-issuance');
      return store.publish(
        Buffer.from(
          JSON.stringify({
            kind: 'task-resume-grant-authorization',
            grant: ref,
            commandHash: command.hash,
            runId: context.runId,
            issued: issued.ref,
          }),
        ),
      );
    },
  };
}

export type TaskResumeGrantAuthority = ReturnType<typeof nativeTaskResumeAuthority>;
