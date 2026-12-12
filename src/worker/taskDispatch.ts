import {
  preparedChatNativeSource,
  type PinnedPreparedTaskSource,
} from '../adapters/codex/nativeTaskSource.js';
import { answerPreparedChat, type PreparedChatPipes } from '../client/preparedHostChannel.js';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, renameSync } from 'node:fs';
import { createServer, type ServerOptions } from 'node:https';
import { dirname, join } from 'node:path';
import { TLSSocket } from 'node:tls';
import { isDeepStrictEqual as same } from 'node:util';
import { Client } from '@temporalio/client';
import { WorkflowIdConflictPolicy, WorkflowIdReusePolicy } from '@temporalio/common';
import {
  exactFields,
  identifier,
  object,
  parseProject,
  relativePath,
  requireContract,
  text,
  workflowKey,
} from '../contracts/project.js';
import {
  digest,
  artifactStore,
  privateDirectory,
  publishFile,
  readPrivateFile,
  syncDirectory,
} from '../adapters/artifacts/files.js';
import { parseLocalTask, localTaskKey } from '../policy/localTask.js';
import { checkRegistration, parsePreparation } from '../policy/preparation.js';
import { auditWorkflowKey, parseAuditInput } from '../policy/audit.js';
import { localAdmissionKey, parseLocalAdmission } from '../policy/localAdmission.js';
import { finalizationKey, parseFinalization } from '../policy/finalization.js';
import {
  controlRef,
  parsePayloadReaderCommand,
  parseReaderCommand,
  parseReaderInput,
  readerCommandText,
  readerKey,
} from '../policy/readerControl.js';
import { parseTaskHumanCommand, taskHumanCommandText } from '../policy/taskHuman.js';
import { checkTaskStartAdmission } from '../adapters/project/taskStartAdmission.js';
import { verifyCurrentTaskTemplate } from '../client/localTask.js';
import { parseReviewInput, reviewKey } from '../policy/review.js';
import type { TaskStartPrincipalAuthority } from '../contracts/taskStartAdmission.js';
import type { LocalProjectRegistration, PrivateTlsFiles } from '../contracts/preparation.js';
import type { ReaderAuthority } from '../contracts/readerControl.js';
import {
  bindTaskBackendClient,
  followTaskBackendRuns,
  requireClientTaskStart,
  requireClientTaskBackend,
  type TaskBackendSender,
} from '../client/taskBackend.js';
import {
  parseTaskDispatchCommand,
  readDispatchArguments,
  rejectedDispatchCommand,
  type TaskDispatchCommand,
  type TaskDispatchCommandResult,
} from '../client/taskDispatchCommand.js';
import { dispatchBodyLimit, dispatchFingerprint, dispatchQueue } from '../client/taskDispatch.js';
import { taskDispatchWorkflowType } from '../adapters/project/taskDispatchTransport.js';
import {
  parseTaskBackendRoute,
  parseTaskBackendPolicy,
  prepareBackendInventory,
  requireUnpreparedTask,
  requireLegacyTask,
  requireLegacyTransition,
  taskBackendHome,
  reserveTaskBackendOnHost,
  taskBackendPolicy,
  taskBackendWorktrees,
  taskDispatchControlPath,
  taskDispatchOriginPath,
  trustedTaskBackendRegistration,
} from '../adapters/project/taskBackend.js';
import { takeTaskRecoveryLock } from '../adapters/project/taskPermissionLock.js';
import { assertNoUnretiredDispatchReader } from './taskDispatchReaders.js';
import {
  hasHostPreparation,
  hasQuiescenceMarker,
  hostPreparationDirectory,
  takeAdmissionLock,
  withAdmissionLock,
  withPolicyAdmissionLock,
} from './taskDispatchLock.js';

import { hostQueues } from './hostQueues.js';
import { hostStartAdmission, type PreparedRecoveryAuthority } from './hostStartAdmission.js';
import { dispatchOptions, locateOriginal, submitDispatch } from './taskDispatchStart.js';

export { hostStartAdmission };

type Start = Parameters<TaskBackendSender['issue']>[0];
type Origin = Awaited<ReturnType<TaskBackendSender['send']>>;
type Rights = {
  fingerprint: string;
  projectId: string;
  start: boolean;
  terminate: boolean;
  controls?: { cancel: boolean; signals: string[]; updates: string[] };
};

function dispatchedWorkflow(type: string, value: unknown) {
  switch (taskDispatchWorkflowType(type)) {
    case 'LocalTaskWorkflow': {
      const input = parseLocalTask(value);
      requireContract(
        input.schemaVersion === 12 && input.continuation.attempt === 0,
        'task-dispatch-input-changed',
      );
      return { input, preparation: input.admission.preparation, workflowId: localTaskKey(input) };
    }
    case 'PreparationWorkflow': {
      const preparation = parsePreparation(value);
      return {
        input: preparation,
        preparation,
        workflowId: workflowKey(preparation.project.projectId, preparation.taskId),
      };
    }
    case 'AuditWorkflow': {
      const input = parseAuditInput(value);
      return { input, preparation: input.preparation, workflowId: auditWorkflowKey(input) };
    }
    case 'ControlledReaderWorkflow': {
      const input = parseReaderInput(value);
      return { input, preparation: input.preparation, workflowId: readerKey(input) };
    }
    case 'LocalAdmissionWorkflow': {
      const input = parseLocalAdmission(value);
      return { input, preparation: input.preparation, workflowId: localAdmissionKey(input) };
    }
    case 'ReviewWorkflow': {
      const input = parseReviewInput(value);
      return { input, preparation: input.preparation, workflowId: reviewKey(input) };
    }
    case 'FinalizationWorkflow': {
      const input = parseFinalization(value);
      return { input, preparation: input.preparation, workflowId: finalizationKey(input) };
    }
  }
}

export function parseDispatchRights(value: unknown): Rights[] {
  requireContract(Array.isArray(value), 'task-dispatch-rights');
  return value.map((item: unknown) => {
    const row = object(item);
    exactFields(row, [
      'fingerprint',
      'projectId',
      'start',
      'terminate',
      ...(Object.hasOwn(row, 'controls') ? ['controls'] : []),
    ]);
    requireContract(
      typeof row.start === 'boolean' && typeof row.terminate === 'boolean',
      'task-dispatch-rights',
    );
    return {
      fingerprint: dispatchFingerprint(row.fingerprint),
      projectId: text(row.projectId),
      start: row.start,
      terminate: row.terminate,
      ...(row.controls === undefined ? {} : { controls: parseControlRights(row.controls) }),
    };
  });
}

function parseControlRights(value: unknown): NonNullable<Rights['controls']> {
  const row = object(value);
  exactFields(row, ['cancel', 'signals', 'updates']);
  requireContract(
    typeof row.cancel === 'boolean' && Array.isArray(row.signals) && Array.isArray(row.updates),
    'task-dispatch-control-rights',
  );
  return { cancel: row.cancel, signals: row.signals.map(text), updates: row.updates.map(text) };
}

function permits(right: Rights, operation: 'start' | 'terminate' | TaskDispatchCommand) {
  if (typeof operation === 'string') return right[operation];
  if (operation.operation === 'cancel') return right.controls?.cancel === true;
  const allowed =
    operation.operation === 'signal' ? right.controls?.signals : right.controls?.updates;
  return allowed?.includes(operation.name) === true;
}

const quiescenceMarker = Buffer.from('task-dispatch-quiesced/1\n');

function confirmedQuiescence(root: string) {
  if (
    !hasQuiescenceMarker(root) ||
    !readPrivateFile(join(root, 'quiesced')).equals(quiescenceMarker)
  )
    return false;
  // Publication may have linked the marker before the directory sync failed.
  // Every positive observation must also make that name durable.
  syncDirectory(root);
  return true;
}

export function quiesceTaskDispatch(directory: string) {
  const root = privateDirectory(directory);
  return withAdmissionLock(root, () => {
    const closed = join(root, 'quiesced');
    if (!hasQuiescenceMarker(root)) publishFile(closed, quiescenceMarker);
    requireContract(confirmedQuiescence(root), 'task-dispatch-not-quiesced');
    const pending = pendingDispatches(root);
    return { status: pending.length === 0 ? 'quiesced' : 'unknown', pending } as const;
  });
}

// The existing B1 receipt pins the replacement and the mode. Its filename
// pins the blocked predecessor. Both directions must describe the same pair.
function legacyPair(
  previous: ReturnType<typeof parseTaskBackendPolicy>,
  next: ReturnType<typeof parseTaskBackendPolicy>,
) {
  return (
    previous.bindings === undefined &&
    previous.newTasks === 'blocked' &&
    next.bindings !== undefined &&
    previous.startAdmission === next.startAdmission
  );
}

function transitionReceipt(path: string) {
  const receipt = object(JSON.parse(readPrivateFile(path).toString()) as unknown);
  exactFields(receipt, ['next', 'mode']);
  return receipt;
}

export function reopenTaskDispatch(directory: string, workspace: string, expected: unknown) {
  const root = privateDirectory(directory);
  return withPolicyAdmissionLock(root, workspace, (checkLock) => {
    const policy = taskBackendPolicy(workspace);
    requireContract(
      policy?.bindings !== undefined &&
        policy.newTasks === 'temporal' &&
        pendingDispatches(root).length === 0,
      'task-dispatch-policy-transition-unknown',
    );
    requireLegacyTransition(policy);
    const path = join(policy.home, 'backend-policy.json');
    const wanted = controlRef(expected);
    const stat = lstatSync(path);
    requireContract(
      stat.uid === process.getuid?.() &&
        same(stamp(readPrivateFile(path)), wanted) &&
        readdirSync(root)
          .filter((entry) => /^policy-[a-f0-9]{64}\.transition$/u.test(entry))
          .some((entry) => {
            const transition = transitionReceipt(join(root, entry));
            if (!same(transition.next, wanted)) return false;
            const snapshot = readPrivateFile(join(root, entry.slice(0, -'.transition'.length)));
            const previous = parseTaskBackendPolicy(policy.home, snapshot);
            return (
              transition.mode === (stat.mode & 0o777) &&
              entry === 'policy-' + digest(snapshot) + '.transition' &&
              legacyPair(previous, policy)
            );
          }),
      'task-dispatch-policy-transition-unknown',
    );
    const marker = join(root, 'quiesced');
    requireContract(confirmedQuiescence(root), 'task-dispatch-not-quiesced');
    checkLock();
    renameSync(marker, join(root, 'opened-' + randomBytes(16).toString('hex')));
    syncDirectory(root);
    return wanted;
  });
}

function pendingDispatches(root: string) {
  const files = new Set(readdirSync(root));
  return [...files].filter((path) => {
    const name = path.toLowerCase();
    // Restored case variants can alias the original files. Never pair an
    // ambiguous intent with a receipt by folding two possibly distinct names.
    return (
      name.startsWith('start-v2-') ||
      name.startsWith('registration-') ||
      name.startsWith('.pending-') ||
      (name.endsWith('.intent.json') &&
        (name !== path ||
          (!files.has(path.replace(/\.intent\.json$/u, '.run.json')) &&
            mayHaveSent(readDispatchIntent(join(root, path))))))
    );
  });
}

export function changeTaskDispatchPolicy(settings: {
  dispatchDirectory: string;
  workerDirectory: string;
  workspace: string;
  artifactRoot: string;
  workflowId: string;
  runId: string;
  successorId: string;
  readerInventory: { sha256: string; bytes: number };
  upgrade?: Buffer;
}) {
  const root = privateDirectory(settings.dispatchDirectory);
  return withPolicyAdmissionLock(root, settings.workspace, (checkLock) => {
    requireContract(
      confirmedQuiescence(root) && pendingDispatches(root).length === 0,
      'task-dispatch-policy-transition-unknown',
    );
    const lock = takeTaskRecoveryLock(join(settings.workerDirectory, 'host-recovery-lock'));
    try {
      const policy = taskBackendPolicy(settings.workspace);
      requireContract(policy !== null, 'task-dispatch-policy-required');
      const path = join(policy.home, 'backend-policy.json');
      const current = readPrivateFile(path);
      const stat = lstatSync(path);
      requireContract(
        stat.uid === process.getuid?.() && stat.nlink === 1,
        'task-dispatch-policy-owner',
      );
      const mode = stat.mode & 0o777;
      const ownerPath = join(settings.workerDirectory, 'host-owner');
      const ownerBytes = readPrivateFile(ownerPath);
      const owner = object(JSON.parse(ownerBytes.toString()) as unknown);
      requireContract(
        owner.id === settings.successorId &&
          owner.tasks === true &&
          owner.taskBindings === 3 &&
          typeof owner.pid === 'number' &&
          Number.isSafeInteger(owner.pid) &&
          owner.pid > 1,
        'task-dispatch-policy-worker',
      );
      const pathFor = (id: string) =>
        join(settings.workerDirectory, 'written-task-handoff-' + identifier(id));
      const proof = object(
        JSON.parse(readPrivateFile(pathFor(settings.successorId)).toString()) as unknown,
      );
      const execution = object(proof.execution);
      const store = artifactStore(settings.artifactRoot, { existingOnly: true });
      const former = object(JSON.parse(store.read(controlRef(proof.former)).toString()) as unknown);
      requireContract(
        execution.workflowId === settings.workflowId &&
          execution.runId === settings.runId &&
          store.read(controlRef(proof.successor)).equals(ownerBytes) &&
          typeof former.pid === 'number' &&
          former.pid > 1 &&
          Number.isSafeInteger(former.pid),
        'task-dispatch-policy-worker',
      );
      requireContract(
        !alive(former.pid) && alive(owner.pid) === (settings.upgrade !== undefined),
        'task-dispatch-policy-worker',
      );
      const readers = dispatchReaderInventory(
        root,
        policy.home,
        settings.workspace,
        settings.readerInventory,
        former.pid,
        owner.pid,
      );
      const reservations = object(proof.reservations);
      for (const raw of [reservations.source, reservations.admission]) {
        const reference = object(raw);
        const bytes = readPrivateFile(text(reference.path));
        requireContract(
          same(controlRef({ sha256: reference.sha256, bytes: reference.bytes }), stamp(bytes)),
          'task-dispatch-policy-reservation',
        );
      }
      const pin = controlRef(execution.compatibilityPolicy);
      const snapshot = join(root, 'policy-' + pin.sha256);
      let next: Buffer;
      if (settings.upgrade !== undefined) {
        next = settings.upgrade;
        const candidate = parseTaskBackendPolicy(policy.home, next);
        requireContract(
          legacyPair(policy, candidate) && same(stamp(current), pin),
          'task-dispatch-policy-transition-unknown',
        );
        requireLegacyTransition(candidate);
        checkLock();
        publishExact(snapshot, current);
        publishExact(
          snapshot + '.transition',
          Buffer.from(JSON.stringify({ next: stamp(next), mode })),
        );
      } else {
        requireLegacyTransition(policy);
        const transition = transitionReceipt(snapshot + '.transition');
        next = readPrivateFile(snapshot);
        const previous = parseTaskBackendPolicy(policy.home, next);
        requireContract(
          legacyPair(previous, policy) &&
            transition.mode === mode &&
            same(transition.next, stamp(current)) &&
            same(stamp(next), pin),
          'task-dispatch-policy-transition-unknown',
        );
      }
      requireContract(
        readPrivateFile(ownerPath).equals(ownerBytes) && readPrivateFile(path).equals(current),
        'task-dispatch-policy-transition-unknown',
      );
      dispatchReaderInventory(
        root,
        policy.home,
        settings.workspace,
        settings.readerInventory,
        former.pid,
        owner.pid,
      );
      checkLock();
      publishExact(join(root, 'readers-' + digest(readers)), readers);
      const pending = join(policy.home, '.backend-policy-' + randomBytes(16).toString('hex'));
      publishFile(pending, next, mode);
      checkLock();
      renameSync(pending, path);
      syncDirectory(policy.home);
      return stamp(next);
    } finally {
      lock.release();
    }
  });
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

function dispatchReaderInventory(
  root: string,
  home: string,
  workspace: string,
  expected: unknown,
  formerPid: number,
  activeSuccessor: number,
) {
  const path = join(root, 'reader-inventory.json');
  const stat = lstatSync(path);
  const bytes = readPrivateFile(path);
  requireContract(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o077) === 0 &&
      same(stamp(bytes), controlRef(expected)),
    'task-dispatch-policy-readers',
  );
  const file = object(JSON.parse(bytes.toString()) as unknown);
  exactFields(file, ['schemaVersion', 'home', 'worktrees']);
  requireContract(
    file.schemaVersion === 1 && file.home === home && Array.isArray(file.worktrees),
    'task-dispatch-policy-readers',
  );
  const worktrees: string[] = [];
  const retired = new Set<number>();
  for (const raw of file.worktrees as unknown[]) {
    const entry = object(raw);
    exactFields(entry, ['workspace', 'retiredReaders']);
    const directory = text(entry.workspace);
    worktrees.push(directory);
    requireContract(Array.isArray(entry.retiredReaders), 'task-dispatch-policy-readers');
    for (const pid of entry.retiredReaders as unknown[]) {
      requireContract(
        typeof pid === 'number' &&
          Number.isSafeInteger(pid) &&
          pid > 1 &&
          !retired.has(pid) &&
          !alive(pid),
        'task-dispatch-policy-readers',
      );
      retired.add(pid);
    }
  }
  requireContract(
    retired.has(formerPid) && same(worktrees.sort(), taskBackendWorktrees(workspace)),
    'task-dispatch-policy-readers',
  );
  assertNoUnretiredDispatchReader([home, ...worktrees], activeSuccessor);
  return bytes;
}

function stamp(bytes: Buffer) {
  return { sha256: digest(bytes), bytes: bytes.length };
}

function publishExact(path: string, bytes: Buffer, mode = 0o600) {
  try {
    publishFile(path, bytes, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    requireContract(
      readPrivateFile(path).equals(bytes) && (lstatSync(path).mode & 0o777) === mode,
      'task-dispatch-origin-conflict',
    );
  }
}

function readDispatchIntent(path: string) {
  return object(JSON.parse(readPrivateFile(path).toString('utf8')) as unknown);
}

function mayHaveSent(intent: Record<string, unknown>) {
  if (intent.schemaVersion !== 3) return true;
  // The archive used to reconcile the start also marks the earliest possible transmission.
  return lstatSync(text(intent.marker), { throwIfNoEntry: false }) !== undefined;
}

export function createTaskDispatchService(settings: {
  tls: ServerOptions;
  client: Client;
  taskQueue: string;
  // Older callers can supply custom Workers with a different role layout.
  localTaskQueues?: 'readerHost';
  root: string;
  rights: () => readonly Rights[];
  projects: readonly {
    registration: LocalProjectRegistration;
    authority: Pick<TaskStartPrincipalAuthority, 'verify'>;
    archiveAuthority?: ReaderAuthority;
  }[];
}) {
  const { client, taskQueue, rights, projects, localTaskQueues } = settings;
  const root = privateDirectory(settings.root);
  const admissionClient = new Client({
    connection: client.connection,
    namespace: client.options.namespace,
  });
  const projectCount = projects.length;
  const policy = new Map(
    projects.map((entry) => {
      const { registration, authority } = entry;
      bindTaskBackendClient(admissionClient, registration, authority);
      return [parseProject(registration.project).projectId, entry];
    }),
  );
  // The service retains the entries, not the caller's array. Re-read their
  // registrations after authorization, including replacements and nested edits.
  function checkQueues() {
    requireContract(policy.size === projectCount, 'task-dispatch-project');
    const current = Array.from(policy, ([id, { registration }]) => {
      requireContract(parseProject(registration.project).projectId === id, 'task-dispatch-project');
      return { registration };
    });
    hostQueues(taskQueue, current);
  }
  const route = parseTaskBackendRoute({
    address: object(object(client.connection).options).address,
    namespace: client.options.namespace,
    taskQueue,
  });
  const secret = randomBytes(32);
  const outstanding = new Map<string, number>();
  function authorizedProject(
    fingerprint: string,
    start: Pick<Start, 'target' | 'route' | 'workflowType'>,
    operation: 'start' | 'terminate' | TaskDispatchCommand,
  ) {
    const entry = policy.get(start.target.projectId);
    requireContract(entry !== undefined, 'task-dispatch-not-authorized');
    const { registration } = entry;
    requireContract(
      same(start.route, {
        ...route,
        taskQueue: dispatchQueue(registration.taskDispatch, taskQueue, start.workflowType),
      }) &&
        start.target.workspaceId === parseProject(registration.project).workspaceId &&
        start.target.hostId === registration.hostId &&
        start.target.owner === registration.owner &&
        start.target.generation === registration.generation &&
        rights().some(
          (right) =>
            right.fingerprint === fingerprint &&
            right.projectId === start.target.projectId &&
            permits(right, operation),
        ),
      'task-dispatch-not-authorized',
    );
    return entry;
  }
  function mac(fingerprint: string, operation: string, data: unknown, nonce: string) {
    return createHmac('sha256', secret)
      .update(JSON.stringify([fingerprint, operation, data, nonce]))
      .digest('hex');
  }
  function issue(fingerprint: string, operation: string, data: unknown) {
    const now = Date.now();
    for (const [key, until] of outstanding) if (until < now) outstanding.delete(key);
    requireContract(outstanding.size < 256, 'task-dispatch-grant-capacity');
    const nonce = randomBytes(32).toString('hex');
    outstanding.set(nonce, now + 10000);
    return nonce + '.' + mac(fingerprint, operation, data, nonce);
  }
  function consume(fingerprint: string, operation: string, data: unknown, token: string) {
    const [nonce, signature] = token.split('.');
    requireContract(
      nonce !== undefined &&
        signature === mac(fingerprint, operation, data, nonce) &&
        (outstanding.get(nonce) ?? 0) >= Date.now(),
      'task-dispatch-grant-invalid',
    );
    outstanding.delete(nonce);
  }
  function file(start: Start) {
    return join(root, digest(start.workflowId));
  }
  function compatibleStart(
    registration: LocalProjectRegistration,
    projectId: string,
    taskId: string,
  ) {
    requireContract(
      !hasHostPreparation(hostPreparationDirectory(root, projectId, taskId)),
      'backend-prepared-conflict',
    );
    requireUnpreparedTask(taskBackendHome(registration.workspaceRoot), projectId, taskId);
  }
  function compatibleOrigin(registration: LocalProjectRegistration, start: Start) {
    compatibleStart(registration, start.target.projectId, start.target.taskId);
    requireLegacyTask(registration.workspaceRoot, start.workflowId, start.target);
  }
  function authorize(
    fingerprint: string,
    start: Start,
    operation: 'start' | 'terminate' | TaskDispatchCommand,
  ) {
    const entry = authorizedProject(fingerprint, start, operation);
    compatibleOrigin(entry.registration, start);
    return entry;
  }
  function requireAdmission(requested: Start) {
    requireContract(
      !hasQuiescenceMarker(root) || existsSync(file(requested) + '.intent.json'),
      'task-dispatch-quiesced',
    );
  }
  async function confirm(origin: Origin, startNonce: string, runId = origin.runId) {
    const host = policy.get(origin.request.target.projectId);
    requireContract(host !== undefined, 'task-dispatch-not-authorized');
    let initial: ReturnType<typeof parseLocalTask> | undefined;
    let target: { revision: number; role: string } | undefined;
    const observed = await client.connection.withDeadline(Date.now() + 5000, () =>
      followTaskBackendRuns(
        client,
        origin.request.workflowId,
        { ...origin.request, runId: origin.runId, startNonce },
        async (args, preceding) => {
          const parsed = dispatchedWorkflow(origin.request.workflowType, args[0]);
          checkRegistration(parsed.preparation, host.registration);
          requireContract(
            parsed.workflowId === origin.request.workflowId,
            'task-dispatch-origin-conflict',
          );
          if (origin.request.workflowType === 'ControlledReaderWorkflow')
            target = {
              revision: parsed.preparation.revision,
              role: parseReaderInput(parsed.input).roleId,
            };
          if (origin.request.workflowType !== 'LocalTaskWorkflow') {
            requireContract(
              preceding === undefined && args.length === 1,
              'task-dispatch-origin-conflict',
            );
            return;
          }
          const input = parseLocalTask(parsed.input);
          requireContract(input.schemaVersion === 12, 'task-dispatch-origin-conflict');
          if (preceding === undefined) {
            requireContract(args.length === 1, 'task-dispatch-origin-conflict');
            initial = input;
            target = { revision: parsed.preparation.revision, role: 'task' };
            return;
          }
          requireContract(
            args.length === 2 && same(input, initial),
            'task-dispatch-origin-conflict',
          );
          const assets = artifactStore(host.registration.artifactRoot, { existingOnly: true });
          const checkpoint = object(
            JSON.parse(assets.read(controlRef(args[1])).toString()) as unknown,
          );
          requireContract(
            checkpoint.schemaVersion === 2 &&
              same(checkpoint.producer, {
                workflowId: origin.request.workflowId,
                runId: preceding,
              }) &&
              same(parseLocalTask(checkpoint.initial), initial),
            'task-dispatch-origin-conflict',
          );
          const successor = parseLocalTask(checkpoint.input);
          requireContract(
            successor.schemaVersion === 12 && localTaskKey(successor) === origin.request.workflowId,
            'task-dispatch-origin-conflict',
          );
          const admitted = await checkTaskStartAdmission(
            host.registration,
            host.authority,
            successor.startAdmission,
            successor.admission.preparation,
            undefined,
            { card: 'retained' },
          );
          requireContract(
            same(admitted.initial.ref, input.startAdmission),
            'task-dispatch-origin-conflict',
          );
          target = { revision: successor.admission.preparation.revision, role: 'task' };
        },
        false,
        runId,
      ),
    );
    requireContract(observed.description.runId === runId, 'task-dispatch-origin-conflict');
    return target;
  }
  function readOrigin(path: string) {
    return JSON.parse(readPrivateFile(path).toString('utf8')) as {
      origin: Origin;
      startNonce: string;
    };
  }

  function archivePath(start: Start) {
    if (start.workflowType !== 'LocalTaskWorkflow') return;
    const host = policy.get(start.target.projectId);
    requireContract(host !== undefined, 'task-dispatch-not-authorized');
    return taskDispatchOriginPath(host.registration.workspaceRoot, start.workflowId);
  }

  function writeArchive(path: string, value: unknown) {
    const directory = dirname(path);
    const mode = prepareBackendInventory(dirname(dirname(directory)), directory);
    publishExact(path, Buffer.from(JSON.stringify(value)), mode);
  }

  // A caller may tolerate an unavailable receipt store. A conflicting
  // preparation must survive transport as an explicit refusal instead.
  function checkRepair(origin: Origin) {
    try {
      compatibleOrigin(policy.get(origin.request.target.projectId)!.registration, origin.request);
    } catch (cause) {
      throw new Error('task-dispatch-origin-conflict', { cause });
    }
  }
  function establishOrigin(path: string, origin: Origin, startNonce: string) {
    // confirm() awaited primary history. Recheck before repairing either archive.
    checkRepair(origin);
    publishExact(path + '.run.json', Buffer.from(JSON.stringify({ origin, startNonce })));
    const archive = archivePath(origin.request);
    if (archive !== undefined) writeArchive(archive + '.run.json', { runId: origin.runId });
    return origin;
  }

  function readIntent(path: string, requested: Start) {
    if (!existsSync(path + '.intent.json')) return;
    const intent = readDispatchIntent(path + '.intent.json');
    requireContract(same(intent.request, requested), 'task-dispatch-origin-conflict');
    return {
      startNonce: text(intent.startNonce),
      mayHaveSent: mayHaveSent(intent),
      marker: intent.schemaVersion === 3 ? text(intent.marker) : undefined,
    };
  }

  async function recoverOrigin(path: string, requested: Start, startNonce: string) {
    const origin = await client.connection
      .withDeadline(Date.now() + 3500, async () => {
        const runId = await locateOriginal(client, requested.workflowId);
        return { request: requested, runId };
      })
      .catch(() => {
        throw new Error('task-dispatch-origin-unknown');
      });
    await confirm(origin, startNonce).catch(() => {
      throw new Error('task-dispatch-origin-unknown');
    });
    return establishOrigin(path, origin, startNonce);
  }

  function checkedStart(requested: Start, registration: LocalProjectRegistration, value: unknown) {
    const input = object(value);
    const options = object(input.options);
    exactFields(input, ['options', 'headers', 'workflowType']);
    exactFields(object(input.headers), []);
    exactFields(options, [
      'args',
      'taskQueue',
      'workflowId',
      'workflowIdConflictPolicy',
      'workflowIdReusePolicy',
    ]);
    requireContract(
      digest(JSON.stringify(input)) === requested.optionsHash &&
        digest(JSON.stringify(options.args)) === requested.argumentsHash &&
        input.workflowType === requested.workflowType &&
        options.workflowId === requested.workflowId &&
        options.taskQueue === requested.route.taskQueue &&
        options.workflowIdConflictPolicy === WorkflowIdConflictPolicy.USE_EXISTING &&
        options.workflowIdReusePolicy === WorkflowIdReusePolicy.REJECT_DUPLICATE &&
        Array.isArray(options.args) &&
        options.args.length === 1,
      'task-dispatch-input-changed',
    );
    const prepared = dispatchedWorkflow(requested.workflowType, options.args[0]);
    const { preparation } = prepared;
    checkRegistration(preparation, registration);
    requireContract(
      preparation.taskId === requested.target.taskId &&
        prepared.workflowId === requested.workflowId &&
        same(prepared.input, options.args[0]),
      'task-dispatch-input-changed',
    );
    return prepared;
  }

  async function dispatch(action: string, fingerprint: string, value: unknown) {
    const data = object(value);
    if (action === '/reserve') {
      const row = object(data.assignment);
      const projectId = text(row.projectId);
      const entry = policy.get(projectId);
      const allowed = () =>
        rights().some(
          (right) =>
            right.fingerprint === fingerprint && right.projectId === projectId && right.start,
        );
      requireContract(entry !== undefined && allowed(), 'task-dispatch-not-authorized');
      const { registration, authority } = entry;
      const card = relativePath(data.card);
      const assertOpen = () => {
        requireContract(!hasQuiescenceMarker(root) && allowed(), 'task-dispatch-quiesced');
        const active = taskBackendPolicy(registration.workspaceRoot);
        requireContract(active?.bindings !== undefined, 'task-dispatch-policy-required');
        const trusted = object(
          trustedTaskBackendRegistration(active, registration.workspaceRoot, {
            ...parseProject(registration.project),
            taskId: text(row.taskId),
            card,
          }),
        );
        requireContract(
          same(
            parseTaskBackendRoute({
              address: trusted.address,
              namespace: trusted.namespace,
              taskQueue: trusted.taskQueue,
            }),
            route,
          ),
          'task-dispatch-input-changed',
        );
      };
      const release = takeAdmissionLock(root);
      try {
        assertOpen();
        compatibleStart(registration, projectId, text(row.taskId));
        if (row.schemaVersion === 1) {
          exactFields(data, ['assignment', 'card']);
          return reserveTaskBackendOnHost(registration.workspaceRoot, row, { card });
        }
        exactFields(data, [
          'assignment',
          'card',
          'preparation',
          ...(Object.hasOwn(data, 'templateInput') ? ['templateInput'] : []),
        ]);
        const preparation = parsePreparation(data.preparation);
        const templateInput =
          data.templateInput === undefined ? undefined : parseLocalTask(data.templateInput);
        requireContract(
          templateInput === undefined ||
            (templateInput.schemaVersion === 12 && same(templateInput, data.templateInput)),
          'task-dispatch-input-changed',
        );
        checkRegistration(preparation, registration);
        requireContract(
          preparation.card === card && preparation.taskId === row.taskId,
          'task-dispatch-input-changed',
        );
        return await reserveTaskBackendOnHost(registration.workspaceRoot, row, {
          registration,
          authority,
          preparation,
          ...(templateInput === undefined ? {} : { templateInput }),
          checkInputs: assertOpen,
        });
      } finally {
        release();
      }
    }
    if (action === '/issue-start') {
      exactFields(data, ['request', 'input']);
      const requested = data.request as Start;
      const { registration } = authorize(fingerprint, requested, 'start');
      requireAdmission(requested);
      const { preparation, input } = checkedStart(requested, registration, data.input);
      const local =
        requested.workflowType === 'LocalTaskWorkflow' ? parseLocalTask(input) : undefined;
      const templateInput =
        local?.schemaVersion === 12 && local.templateRoute !== undefined ? local : undefined;
      if (!existsSync(file(requested) + '.intent.json'))
        requireClientTaskBackend(
          admissionClient,
          preparation,
          requested.route.taskQueue,
          requested.workflowType,
          templateInput,
        );
      return { request: requested, token: issue(fingerprint, 'start', requested) };
    }
    if (action === '/start') {
      const requested = data.request as Start;
      const { registration, archiveAuthority } = authorize(fingerprint, requested, 'start');
      const grant = object(data.grant);
      requireContract(same(grant.request, requested), 'task-dispatch-grant-invalid');
      consume(fingerprint, 'start', requested, text(grant.token));
      const { preparation, ...prepared } = checkedStart(requested, registration, data.input);
      const path = file(requested);
      if (existsSync(path + '.run.json')) {
        const { origin, startNonce } = readOrigin(path + '.run.json');
        requireContract(same(origin.request, requested), 'task-dispatch-origin-conflict');
        await confirm(origin, startNonce);
        return establishOrigin(path, origin, startNonce);
      }
      const intent = readIntent(path, requested);
      if (intent?.mayHaveSent) return recoverOrigin(path, requested, intent.startNonce);
      const local =
        requested.workflowType === 'LocalTaskWorkflow' ? parseLocalTask(prepared.input) : undefined;
      const templateInput =
        local?.schemaVersion === 12 && local.templateRoute !== undefined ? local : undefined;
      if (local !== undefined) {
        const admitted = await requireClientTaskStart(admissionClient, local, taskQueue);
        if (templateInput !== undefined) {
          requireContract(admitted !== undefined, 'task-start-admission-required');
          verifyCurrentTaskTemplate(registration.workspaceRoot, templateInput, admitted);
        }
      }
      if (requested.workflowType === 'FinalizationWorkflow') {
        const { command } = parseFinalization(prepared.input);
        requireContract(
          archiveAuthority !== undefined && digest(readerCommandText(command)) === command.hash,
          'task-dispatch-archive-authority',
        );
        const authorization = await archiveAuthority.verify(command);
        requireContract(
          authorization.origin === 'human' &&
            authorization.author === command.author &&
            authorization.hash === command.hash,
          'task-dispatch-archive-authority',
        );
      }
      authorize(fingerprint, requested, 'start');
      requireClientTaskBackend(
        admissionClient,
        preparation,
        requested.route.taskQueue,
        requested.workflowType,
        templateInput,
      );
      const submission = withAdmissionLock(root, () => {
        compatibleOrigin(registration, requested);
        const existing = readIntent(path, requested);
        if (existing?.mayHaveSent) return existing;
        requireContract(!hasQuiescenceMarker(root), 'task-dispatch-quiesced');
        if (local !== undefined && localTaskQueues === 'readerHost') {
          requireContract(
            policy.get(requested.target.projectId)!.registration === registration,
            'task-dispatch-project',
          );
          checkQueues();
        }
        const startNonce = existing?.startNonce ?? randomBytes(32).toString('hex');
        const archive = archivePath(requested);
        const control = taskDispatchControlPath(
          registration.workspaceRoot,
          requested.target.projectId,
          requested.workflowId,
        );
        const currentMarker = archive === undefined ? control : archive + '.json';
        const marker = existing?.marker ?? currentMarker;
        requireContract(
          marker === currentMarker || (archive === undefined && marker === path + '.sending'),
          'task-dispatch-origin-conflict',
        );
        publishExact(
          path + '.intent.json',
          Buffer.from(JSON.stringify({ schemaVersion: 3, request: requested, startNonce, marker })),
        );
        const active = taskBackendPolicy(registration.workspaceRoot);
        requireContract(active !== null, 'task-dispatch-policy-required');
        const config = trustedTaskBackendRegistration(active, registration.workspaceRoot, {
          ...preparation.project,
          taskId: preparation.taskId,
          card: preparation.card,
        });
        writeArchive(control, { request: requested, startNonce, config });
        if (archive !== undefined) {
          writeArchive(marker, {
            config,
            workflowId: requested.workflowId,
            argumentsHash: requested.argumentsHash,
            optionsHash: requested.optionsHash,
            startNonce,
          });
        } else if (marker !== control)
          publishFile(marker, Buffer.from('task-dispatch-sending/1\n'));
        return { startNonce, mayHaveSent: false };
      });
      const nonce = submission.startNonce;
      if (submission.mayHaveSent) return recoverOrigin(path, requested, nonce);
      try {
        const handle = await submitDispatch(
          client,
          requested.workflowType,
          dispatchOptions(requested.workflowId, requested.route.taskQueue, prepared.input, nonce),
        );
        const origin = { request: requested, runId: handle.firstExecutionRunId };
        await confirm(origin, nonce);
        return establishOrigin(path, origin, nonce);
      } catch {
        throw new Error('task-dispatch-origin-unknown');
      }
    }
    if (action === '/reconcile') {
      const origin = value as Origin;
      authorizedProject(fingerprint, origin.request, 'start');
      checkRepair(origin);
      const path = file(origin.request);
      const intent = readIntent(path, origin.request);
      requireContract(intent?.mayHaveSent, 'task-dispatch-origin-unknown');
      await confirm(origin, intent.startNonce);
      return establishOrigin(path, origin, intent.startNonce);
    }
    if (action === '/command') {
      exactFields(data, ['origin', 'runId', 'command']);
      const origin = data.origin as Origin;
      const command = parseTaskDispatchCommand(data.command);
      const runId = identifier(data.runId);
      authorize(fingerprint, origin.request, command);
      const record = readOrigin(file(origin.request) + '.run.json');
      requireContract(same(record.origin, origin), 'task-dispatch-origin-conflict');
      const target = await confirm(origin, record.startNonce, runId);
      const args = command.operation === 'cancel' ? [] : readDispatchArguments(command.args);
      if (command.operation === 'update')
        validateDispatchUpdate(origin, command.name, args, target);
      const handle = client.workflow.getHandle(origin.request.workflowId, runId, {
        followRuns: false,
      });
      return client.connection.withDeadline(
        Date.now() + 4000,
        async (): Promise<TaskDispatchCommandResult> => {
          authorize(fingerprint, origin.request, command);
          try {
            if (command.operation === 'signal') await handle.signal(command.name, ...args);
            else if (command.operation === 'cancel') await handle.cancel();
            else {
              const update = await handle.startUpdate(command.name, {
                updateId: command.updateId,
                waitForStage: 'ACCEPTED',
                args: args as [unknown, ...unknown[]],
              });
              requireContract(
                update.updateId === command.updateId && update.workflowRunId === runId,
                'task-dispatch-command-receipt',
              );
            }
            return { status: 'accepted', runId };
          } catch (error) {
            return rejectedDispatchCommand(error);
          }
        },
      );
    }
    requireContract(
      action === '/issue-terminate' || action === '/terminate',
      'task-dispatch-method',
    );
    const requested = (action === '/issue-terminate' ? data : object(data.grant)) as {
      origin: Origin;
      reasonHash: string;
      token?: string;
      operation?: string;
    };
    const origin = requested.origin;
    authorize(fingerprint, origin.request, 'terminate');
    const recorded = readOrigin(file(origin.request) + '.run.json');
    requireContract(same(recorded.origin, origin), 'task-dispatch-origin-conflict');
    const { reasonHash } = requested;
    const bound = { origin, reasonHash };
    if (action === '/issue-terminate')
      return {
        ...bound,
        operation: 'TerminateWorkflowExecution',
        token: issue(fingerprint, 'terminate', bound),
      };
    const reason = data.reason === undefined ? undefined : text(data.reason);
    requireContract(
      requested.operation === 'TerminateWorkflowExecution' &&
        reasonHash === digest(JSON.stringify(reason ?? null)),
      'task-dispatch-grant-invalid',
    );
    consume(fingerprint, 'terminate', bound, text(requested.token));
    await confirm(origin, recorded.startNonce);
    return client.connection.withDeadline(Date.now() + 4500, () => {
      const handle = client.workflow.getHandle(origin.request.workflowId, origin.runId, {
        followRuns: false,
      });
      authorize(fingerprint, origin.request, 'terminate');
      return handle.terminate(reason);
    });
  }
  const server = createServer(
    { ...settings.tls, requestCert: true, rejectUnauthorized: true },
    (req, res) => {
      void (async () => {
        const socket = req.socket;
        requireContract(
          req.method === 'POST' && socket instanceof TLSSocket && socket.authorized,
          'task-dispatch-not-authorized',
        );
        const fingerprint = dispatchFingerprint(
          socket.getPeerCertificate().fingerprint256.replaceAll(':', '').toLowerCase(),
        );
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of req) {
          const data = Buffer.from(chunk as Buffer);
          bytes += data.length;
          requireContract(bytes <= dispatchBodyLimit, 'task-dispatch-request-size');
          chunks.push(data);
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        const result = await dispatch(req.url ?? '', fingerprint, payload);
        if (!res.destroyed) res.end(JSON.stringify(result));
      })().catch((error: unknown) => {
        if (res.destroyed) return;
        const reason =
          error instanceof Error && /^task-[a-z0-9-]+$/u.test(error.message)
            ? error.message
            : 'task-dispatch-refused';
        res.statusCode = reason === 'task-dispatch-origin-unknown' ? 503 : 403;
        res.end(JSON.stringify({ error: reason }));
      });
    },
  );
  function trialSender(fingerprint: string) {
    return {
      client,
      route,
      fingerprint: dispatchFingerprint(fingerprint),
      checkQueues,
      authorize: (target: Start['target']) =>
        authorizedProject(
          fingerprint,
          { target, route, workflowType: 'LocalTaskWorkflow' },
          'start',
        ).registration,
    };
  }
  // Local trusted host only. These methods are deliberately absent from dispatch()
  // and grant no additional operation to remote peers.
  return Object.assign(server, {
    preparedChat(
      host: Omit<Parameters<typeof hostStartAdmission>[0], 'directory' | 'source'> & {
        source: Parameters<typeof hostStartAdmission>[0]['source'] | PinnedPreparedTaskSource;
      },
      fingerprint: string,
      temporalTls: PrivateTlsFiles,
      pipes: PreparedChatPipes,
      deadline: Date,
    ) {
      const { workflowId } = host.scope.target;
      const until = new Date(Math.min(deadline.getTime(), Date.now() + 120_000));
      return answerPreparedChat(pipes, async (request) => {
        let gate: ReturnType<typeof hostStartAdmission> | undefined;
        let submitting = false;
        try {
          requireContract(Date.now() < until.getTime(), 'task-prepared-host-expired');
          const preparation = host.preparation;
          requireContract(
            request.workflowId === workflowId && preparation && host.currentInstance,
            'task-prepared-host-binding',
          );
          // Recheck the caller's references against host-owned inputs inside the gate locks.
          gate = hostStartAdmission({
            ...host,
            source: preparedChatNativeSource(host.source),
            directory: root,
            preparation: {
              readInput() {
                const value = preparation.readInput();
                requireContract(
                  digest(JSON.stringify(value)) === request.inputHash,
                  'task-prepared-host-input',
                );
                return value;
              },
              consent() {
                const consent = preparation.consent();
                requireContract(
                  request.action === 'start' && same(consent.signature, request.templateApproval),
                  'task-prepared-host-approval',
                );
                return consent;
              },
            },
          });
          const sender = trialSender(fingerprint);
          requireContract(
            sender.authorize(host.scope.target).preparedWorkflowVersion === 2,
            'task-prepared-host-registration',
          );
          if (request.action === 'preview') {
            gate.registerVerifiedPreparation();
            const { revoke, previewDigest, publicationText, approvalText } = gate.preview();
            requireContract(
              previewDigest && publicationText && approvalText,
              'task-prepared-host-preview',
            );
            return {
              status: 'preview',
              workflowId,
              revoke,
              previewDigest,
              publicationText,
              approvalText,
            };
          }
          requireContract(
            request.previewDigest === host.scope.summary.sha256,
            'task-prepared-host-preview',
          );
          const trial = gate.verifiedTrial(sender, temporalTls);
          const nonce = await gate.reserveVerified(until);
          submitting = true;
          const { runId } = await trial.send(nonce, until);
          const { receipt } = await trial.record(nonce, runId);
          requireContract(receipt, 'task-dispatch-origin-unknown');
          return { status: 'accepted', workflowId, runId, receipt };
        } catch (error) {
          const unknown =
            submitting ||
            (error instanceof Error && error.message === 'task-dispatch-origin-unknown') ||
            (request.action === 'start' && gate?.status(null).mayHaveSent !== false);
          return {
            status: unknown ? 'unknown' : 'refused',
            workflowId: request.workflowId,
            reason: unknown ? 'task-dispatch-origin-unknown' : 'task-prepared-host-refused',
          };
        }
      });
    },
    preparedRevocation(host: Omit<Parameters<typeof hostStartAdmission>[0], 'directory'>) {
      return hostStartAdmission({ ...host, directory: root }).receiveRevocation;
    },
    preparedTrial(
      host: Omit<Parameters<typeof hostStartAdmission>[0], 'directory'>,
      fingerprint: string,
    ) {
      return hostStartAdmission({ ...host, directory: root }).trial(trialSender(fingerprint));
    },
    verifiedTrial(
      host: Omit<Parameters<typeof hostStartAdmission>[0], 'directory'>,
      fingerprint: string,
      temporalTls: PrivateTlsFiles,
      recovery?: PreparedRecoveryAuthority,
    ) {
      return hostStartAdmission({ ...host, directory: root }).verifiedTrial(
        trialSender(fingerprint),
        temporalTls,
        recovery,
      );
    },
  });
}

function validateDispatchUpdate(
  origin: Origin,
  name: string,
  args: unknown[],
  target: { revision: number; role: string } | undefined,
) {
  const task = name === 'taskExecutionControl' || name === 'taskPlanningControl';
  const human = name === 'taskHuman';
  if (!task && !human && name !== 'readerControl') return;
  const typed = human
    ? parseTaskHumanCommand(args[0])
    : task
      ? parsePayloadReaderCommand(args[0])
      : parseReaderCommand(args[0]);
  const canonical = human
    ? taskHumanCommandText(parseTaskHumanCommand(typed))
    : readerCommandText(task ? parsePayloadReaderCommand(typed) : parseReaderCommand(typed));
  requireContract(
    args.length === 1 &&
      target !== undefined &&
      origin.request.workflowType ===
        (task || human ? 'LocalTaskWorkflow' : 'ControlledReaderWorkflow') &&
      typed.author === origin.request.target.owner &&
      typed.hash === digest(canonical) &&
      same(typed.target, {
        ...origin.request.target,
        workflowId: origin.request.workflowId,
        roleId: target.role,
        requirementsRevision: target.revision,
      }),
    'task-dispatch-origin-conflict',
  );
}
