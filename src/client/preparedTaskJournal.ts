import { lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { WorkflowIdConflictPolicy, WorkflowIdReusePolicy } from '@temporalio/common';
import type {
  nativeTaskSource,
  NativeTaskPrimarySource,
} from '../adapters/codex/nativeTaskSource.js';
import type { verifyTemplatePublication } from '../adapters/project/taskTemplates.js';
import { digest, readPrivateFile, syncDirectory } from '../adapters/artifacts/files.js';
import {
  taskDispatchControlPath,
  taskDispatchOriginPath,
  type scopedTaskPolicy,
} from '../adapters/project/taskBackend.js';
import type { ArtifactRef } from '../contracts/preparation.js';
import {
  preparedSuccessorWorkflowType,
  type PreparedTransfer,
  type PreparedSuccessorWithdrawal,
} from '../contracts/preparedSuccessor.js';
import { isPreparedWithdrawal, type PreparedWithdrawal } from '../contracts/preparedWithdrawal.js';
import { exactFields, identifier, object, requireContract, text } from '../contracts/project.js';
import { dispatchFingerprint } from '../adapters/project/taskDispatchTransport.js';
import { controlRef } from '../policy/readerControl.js';
import type { StartScope } from './taskStartRevocation.js';
import type { preparedTaskInput } from './taskStartPreview.js';
import type { parsePreparedTaskRegistration } from './preparedTaskRegistration.js';

type Source = ReturnType<typeof nativeTaskSource>;
type Journal = ReturnType<Source['read']>;
export type VerifiedInstance = Readonly<{
  hostId: string;
  generation: number;
  receiptSha256: string;
  observationSha256: string;
  configurationSha256: string;
  registrationsSha256: string;
  address: string;
  namespace: string;
  taskQueue: string;
  caSha256: string;
  certSha256: string;
}>;
type PollProgress = { firstNs: string[]; lastNs: string[] };
export type PreparedReservation = {
  executors?: PreparedExecutor[];
  startNonce: string;
  admission: ArtifactRef;
  instance?: { binding: VerifiedInstance; progress: PollProgress };
  dispatch?:
    | (ReturnType<typeof preparedTaskInput> & {
        route: ReturnType<typeof parsePreparedTaskRegistration>;
        consent: Pick<ReturnType<typeof verifyTemplatePublication>, 'publication' | 'prefix'> & {
          source: NativeTaskPrimarySource;
          signature?: ArtifactRef;
        };
      })
    | undefined;
};
export type Binding = StartScope & { threadId: string; workspace: string };
export type Receipt = {
  binding: Binding;
  source: NativeTaskPrimarySource;
  prefix: ArtifactRef;
  verifiedHistory: ArtifactRef;
  identity: Journal['identity'];
  admission: ArtifactRef | null;
  startNonce: string | null;
  mayHaveSent: boolean | null;
};
// Previous snapshots lacked the assignment owner's durable exclusion. They
// still identify a prohibition, but cannot be promoted to a send permission.
export const evidenceVersion = 3;
export const verifiedEvidenceVersion = 4;
export type Evidence = {
  policy: ReturnType<typeof scopedTaskPolicy>;
  origin: string;
  version: number;
};
// Both versions have independent owner pins and durable withdrawal. Only the
// original version can use an unencrypted isolated trial channel.
export function hasPreparedOwner(
  evidence: Evidence | undefined,
): evidence is Evidence & { version: typeof evidenceVersion | typeof verifiedEvidenceVersion } {
  return evidence?.version === evidenceVersion || evidence?.version === verifiedEvidenceVersion;
}
export type StartReport = {
  version: 1;
  messages: null | { publication: ArtifactRef; consent: ArtifactRef };
};
// v1 did not rule out Reset in extended descriptions and task failures.
export const runEvidenceVersion = 2;
export type PreparedExecutor = { id: string; binding: ArtifactRef };
export function preparedExecutors(value: readonly PreparedExecutor[]) {
  requireContract(Array.isArray(value) && value.length > 0, unknown);
  const executors = Array.from(value, (entry: PreparedExecutor) => {
    exactFields(object(entry), ['id', 'binding']);
    return { id: identifier(entry.id), binding: controlRef(entry.binding) };
  });
  requireContract(
    new Set(executors.map(({ id }) => id)).size === executors.length &&
      new Set(executors.map(({ binding }) => binding.sha256)).size === executors.length,
    unknown,
  );
  return executors;
}
export function preparedRosterSha256(executors: readonly PreparedExecutor[]) {
  return digest(JSON.stringify(preparedExecutors(executors)));
}

export type State = {
  executorAttempt?: string;
  executorStarts?: string[];
  executorDebits?: ArtifactRef[];
  firstAdmission?: {
    executors?: PreparedExecutor[];
    receipt: string;
    runId: string;
    history: { lastEventId: number; sha256: string };
    budget: { limit: number; used: number; required: number; manifest: ArtifactRef };
    progress: PollProgress;
  };
  handoffIntent?: PreparedTransfer;
  successorWithdrawalIntent?: PreparedSuccessorWithdrawal;
  withdrawalIntent?: PreparedWithdrawal;
  events?: {
    version: 1 | typeof runEvidenceVersion;
    receipt: string;
    terms: { daysAfterClosure: number; terms: string };
    start: ArtifactRef;
    end: ArtifactRef | null;
    heldHistory?: ArtifactRef[];
    closure: {
      status: number;
      historyLength: string;
      closeTime: { seconds: string; nanos: number };
    } | null;
  };
  report?: StartReport;
  preparation?: Evidence;
  binding: Binding;
  transcript: string;
  identity: Journal['identity'];
  prefix: ArtifactRef;
  reservation: PreparedReservation | null;
  assignment?: PreparedAssignment;
  origin?: { decision: string; runId: string; recovery?: ReturnType<typeof recoveryEvidence> };
  mayHaveSent: boolean;
  dispatchProgress?: PollProgress;
  receipt: Receipt | null;
};
const unknown = 'task-dispatch-origin-unknown';
const conflict = 'task-dispatch-origin-conflict';
// The host retains the current owner's decision under a never reused id.
// This scope is independent of Worker selection and grants no start rights.
export type RecoveryDecision = {
  hostId: string;
  projectId: string;
  policyOwner: string;
  decisionId: string;
  recoveryOperators: string[];
};

export function recoveryEvidence(
  target: Binding['target'],
  value: RecoveryDecision,
  identity: string,
) {
  const decision = structuredClone(value);
  exactFields(object(decision), [
    'hostId',
    'projectId',
    'policyOwner',
    'decisionId',
    'recoveryOperators',
  ]);
  const actor = identifier(identity);
  const { hostId, projectId, policyOwner, decisionId, recoveryOperators } = decision;
  identifier(policyOwner);
  identifier(decisionId);
  requireContract(
    hostId === target.hostId && projectId === target.projectId && Array.isArray(recoveryOperators),
    conflict,
  );
  for (const operator of recoveryOperators) identifier(operator);
  requireContract(new Set(recoveryOperators).size === recoveryOperators.length, conflict);
  const role = actor === policyOwner ? 'owner' : 'operator';
  requireContract(role === 'owner' || recoveryOperators.includes(actor), conflict);
  return { version: 1, decision, actor, role };
}

// A damaged recovery record cannot authorize a Run, but an independent
// withdrawal in this history must remain visible.
function validOrigin(state: State, decision: string | undefined) {
  try {
    const origin = state.origin!;
    const expected = { decision: text(decision), runId: text(origin.runId) };
    if (origin.recovery === undefined) return same(origin, expected);
    const { actor, decision: authority } = origin.recovery;
    return (
      state.preparation?.version === verifiedEvidenceVersion &&
      same(origin, {
        ...expected,
        recovery: recoveryEvidence(state.binding.target, authority, actor),
      })
    );
  } catch {
    return false;
  }
}

export function dispatchOptions(
  workflowId: string,
  taskQueue: string,
  input: unknown,
  nonce: string,
  workflowIdConflictPolicy: WorkflowIdConflictPolicy = WorkflowIdConflictPolicy.USE_EXISTING,
) {
  return {
    args: [input],
    workflowId,
    taskQueue,
    workflowIdConflictPolicy,
    workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
    memo: { agentWorkflowDispatch: nonce },
  };
}

export function trialQueue(queue: string) {
  return /^aw-prepared-trial-[a-f0-9]{32}$/u.test(queue);
}

export function reservedDispatch(reservation: PreparedReservation) {
  const { dispatch, admission } = reservation;
  requireContract(
    dispatch !== undefined && same(dispatch.input.startAdmission, admission),
    conflict,
  );
  return dispatch;
}

// Check the stored version separately from the presence of the pin. A missing
// pin must never select the plaintext trial transport for a verified decision.
export function assignedInstance(version: number, reservation: PreparedReservation) {
  if (version === evidenceVersion) {
    requireContract(reservation.instance === undefined, conflict);
    return undefined;
  }
  requireContract(
    version === verifiedEvidenceVersion && reservation.instance !== undefined,
    conflict,
  );
  const { binding } = reservation.instance;
  const hashes = [
    'receiptSha256',
    'observationSha256',
    'configurationSha256',
    'registrationsSha256',
    'caSha256',
    'certSha256',
  ] as const;
  exactFields(binding, ['hostId', 'generation', 'address', 'namespace', 'taskQueue', ...hashes]);
  for (const name of hashes) dispatchFingerprint(binding[name]);
  const { route } = reservedDispatch(reservation);
  requireContract(
    binding.hostId === route.registration.hostId &&
      Number.isSafeInteger(binding.generation) &&
      binding.generation > 0 &&
      binding.address === route.address &&
      binding.namespace === route.namespace &&
      binding.taskQueue === route.taskQueue,
    conflict,
  );
  return binding;
}

export function fixedAssignment(
  sender: { identity: string; fingerprint: string; directory: string },
  scope: StartScope,
  reservation: PreparedReservation,
  reserved: string,
) {
  const { admission, startNonce } = reservation;
  const dispatch = reservedDispatch(reservation);
  const { registration, ...route } = dispatch.route;
  const successor = registration.preparedWorkflowVersion === 2;
  requireContract(
    successor ? reservation.instance && reservation.executors : reservation.executors === undefined,
    conflict,
  );
  const instance = reservation.instance?.binding;
  const input = {
    schemaVersion: successor ? 2 : 1,
    ...(successor && {
      executors: preparedExecutors(reservation.executors!),
      rosterSha256: preparedRosterSha256(reservation.executors!),
    }),
    input: dispatch.input,
    summary: scope.summary,
    reservation: reserved,
    ...(instance && { instance }),
    ...(dispatch.templateResult === undefined
      ? {}
      : { template: { prepared: dispatch.templateResult, approval: dispatch.consent.signature } }),
  };
  const options = dispatchOptions(
    scope.target.workflowId,
    route.taskQueue,
    input,
    startNonce,
    WorkflowIdConflictPolicy.FAIL,
  );
  return {
    kind: instance ? 'prepared-task-assignment/2' : 'prepared-task-assignment/1',
    ...(instance && { instance }),
    backend: 'temporal',
    sender,
    target: scope.target,
    route,
    workflowType: successor ? preparedSuccessorWorkflowType : 'PreparedLocalTaskWorkflowV1',
    options,
    startNonce,
    admission,
    argumentsHash: digest(JSON.stringify(options.args)),
  };
}

export type PreparedAssignment = ReturnType<typeof fixedAssignment>;

export function preparedWithdrawal(state: State): PreparedWithdrawal {
  const { assignment, reservation, binding, receipt, origin } = state;
  requireContract(
    state.preparation?.version === verifiedEvidenceVersion &&
      assignment?.kind === 'prepared-task-assignment/2' &&
      origin !== undefined &&
      reservation !== null &&
      receipt !== null &&
      receipt.mayHaveSent === true &&
      receipt.startNonce === reservation.startNonce &&
      same(receipt.binding, binding) &&
      same(receipt.admission, reservation.admission),
    conflict,
  );
  const command: PreparedWithdrawal = {
    version: 1,
    workflowId: binding.target.workflowId,
    runId: origin.runId,
    reservation: text(object(assignment.options.args[0]).reservation),
    startNonce: reservation.startNonce,
    withdrawalSha256: digest(JSON.stringify(receipt)),
  };
  requireContract(isPreparedWithdrawal(command), conflict);
  return command;
}

export function preparedWithdrawalRequestId(command: PreparedWithdrawal) {
  return digest(JSON.stringify(command));
}

function validProgress({ firstNs, lastNs }: PollProgress, count: number) {
  const timestamp = (value: string) => typeof value === 'string' && /^\d{1,21}$/u.test(value);
  return (
    count > 0 &&
    Array.isArray(firstNs) &&
    Array.isArray(lastNs) &&
    firstNs.length === count &&
    lastNs.length === count &&
    firstNs.every(
      (start, i) => timestamp(start) && timestamp(lastNs[i]!) && BigInt(start) < BigInt(lastNs[i]!),
    )
  );
}

function validFirstAdmission(previous: State | undefined, current: State, recorded?: string) {
  if (current.firstAdmission === undefined || previous?.firstAdmission !== undefined)
    return same(previous?.firstAdmission, current.firstAdmission);
  const { firstAdmission, ...rest } = current;
  try {
    if (!same(previous, rest) || current.receipt !== null || !recorded) return false;
    if (
      current.reservation?.executors &&
      !same(firstAdmission.executors, current.reservation.executors)
    )
      return false;
    const { history, budget, progress, executors } = firstAdmission;
    const { lastEventId, sha256 } = history;
    const { limit, used, required, manifest } = budget;
    const { firstNs, lastNs } = progress;
    return (
      current.preparation!.version === verifiedEvidenceVersion &&
      current.assignment!.kind === 'prepared-task-assignment/2' &&
      current.events?.end == null &&
      Number.isSafeInteger(lastEventId) &&
      lastEventId > 0 &&
      typeof sha256 === 'string' &&
      /^[a-f0-9]{64}$/u.test(sha256) &&
      [limit, used, required].every(Number.isSafeInteger) &&
      used >= 0 &&
      required > 0 &&
      required <= limit - used &&
      validProgress(progress, current.dispatchProgress!.firstNs.length) &&
      same(firstAdmission, {
        ...(executors !== undefined && { executors: preparedExecutors(executors) }),
        receipt: recorded,
        runId: current.origin!.runId,
        history: { lastEventId, sha256 },
        budget: { limit, used, required, manifest: controlRef(manifest) },
        progress: { firstNs, lastNs },
      })
    );
  } catch {
    return false;
  }
}

function validExecutorStarts(previous: State | undefined, current: State) {
  const { executorAttempt, executorStarts, executorDebits, ...rest } = current;
  if (previous?.executorAttempt === executorAttempt)
    return (
      same(previous?.executorStarts, executorStarts) &&
      same(previous?.executorDebits, executorDebits)
    );
  if (
    !previous?.firstAdmission?.executors ||
    previous.handoffIntent !== undefined ||
    previous.receipt !== null ||
    previous.events?.end != null
  )
    return false;
  const { executorAttempt: pending, ...before } = previous;
  if (pending === undefined) {
    const { executorAttempt: id, ...unchanged } = current;
    return (
      same(previous, unchanged) &&
      previous.firstAdmission.executors.some((member) => member.id === id) &&
      !previous.executorStarts?.includes(id!)
    );
  }
  if (executorAttempt !== undefined || !Array.isArray(executorDebits)) return false;
  const prior = previous.executorStarts ?? [];
  try {
    return (
      same(before, {
        ...rest,
        ...(previous.executorStarts && {
          executorStarts: prior,
          executorDebits: previous.executorDebits,
        }),
      }) &&
      same(executorStarts, [...prior, pending]) &&
      same(executorDebits, [...(previous.executorDebits ?? []), controlRef(executorDebits.at(-1))])
    );
  } catch {
    return false;
  }
}

// The first intent consumes the only send. It must extend an already
// recorded origin and withdrawal without changing any other evidence.
export function preparedTransfer(state: State): PreparedTransfer {
  const { assignment, reservation, firstAdmission, origin } = state;
  requireContract(
    state.preparation?.version === verifiedEvidenceVersion &&
      assignment?.kind === 'prepared-task-assignment/2' &&
      assignment.workflowType === preparedSuccessorWorkflowType &&
      reservation?.instance &&
      firstAdmission?.executors &&
      origin?.runId === firstAdmission.runId,
    conflict,
  );
  const input = object(assignment.options.args[0]);
  const rosterSha256 = preparedRosterSha256(firstAdmission.executors);
  requireContract(
    input.schemaVersion === 2 &&
      input.rosterSha256 === rosterSha256 &&
      same(input.executors, firstAdmission.executors),
    conflict,
  );
  return {
    version: 2,
    workflowId: assignment.options.workflowId,
    originRunId: firstAdmission.runId,
    reservation: text(input.reservation),
    startNonce: assignment.startNonce,
    instanceReceiptSha256: reservation.instance.binding.receiptSha256,
    rosterSha256,
  };
}

export function preparedChildWithdrawal(state: State, runId: string): PreparedSuccessorWithdrawal {
  const transfer = preparedTransfer(state);
  requireContract(
    runId !== transfer.originRunId && !!text(runId) && same(state.handoffIntent, transfer),
    conflict,
  );
  return { ...transfer, runId, withdrawalSha256: preparedWithdrawal(state).withdrawalSha256 };
}

export function validChainIntents(previous: State | undefined, current: State) {
  try {
    if (!same(previous?.handoffIntent, current.handoffIntent)) {
      const { handoffIntent, ...rest } = current;
      return (
        !!previous &&
        previous.handoffIntent === undefined &&
        current.receipt === null &&
        current.executorAttempt === undefined &&
        same(previous, rest) &&
        same(handoffIntent, preparedTransfer(current))
      );
    }
    if (!same(previous?.successorWithdrawalIntent, current.successorWithdrawalIntent)) {
      const { successorWithdrawalIntent, ...rest } = current;
      return (
        !!previous &&
        previous.successorWithdrawalIntent === undefined &&
        same(previous, rest) &&
        same(
          successorWithdrawalIntent,
          preparedChildWithdrawal(current, successorWithdrawalIntent!.runId),
        )
      );
    }
    return true;
  } catch {
    return false;
  }
}

function validIntent(previous: State | undefined, current: State) {
  if (previous?.withdrawalIntent !== undefined)
    return same(previous.withdrawalIntent, current.withdrawalIntent);
  if (current.withdrawalIntent === undefined) return true;
  try {
    const { withdrawalIntent, ...rest } = current;
    return same(previous, rest) && same(withdrawalIntent, preparedWithdrawal(current));
  } catch {
    return false;
  }
}

export function preparedOwner(directory: string, evidence: Evidence) {
  const { binding: task } = evidence.policy.scope;
  return {
    registrationDirectory: dirname(task.registration.path),
    projectId: task.projectId,
    taskId: task.taskId,
    cardName: basename(task.card),
    origin: evidence.origin,
    directory,
  };
}

export function excludeLegacy(home: string, root: string, binding: Binding) {
  const { target, workspace } = binding;
  const { projectId, workflowId } = target;
  const archive = taskDispatchOriginPath(workspace, workflowId);
  const prior = join(root, digest(workflowId));
  requireContract(
    ![
      join(home, 'backend-assignments', projectId, 'assignment-lock'),
      taskDispatchControlPath(workspace, projectId, workflowId),
      archive + '.json',
      archive + '.run.json',
      prior + '.intent.json',
      prior + '.run.json',
      prior + '.sending',
    ].some((path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined),
    conflict,
  );
}

// Immutable snapshots and one mandatory head. A torn advance, extra snapshot or
// missing evidence must never fall back to an earlier permission to send.
export function readPreparedHistory(directory: string) {
  return inspectHistory(directory, true);
}

// For offline report inspection only. Never use this observation as a durable
// decision. Admission and Run recovery still require the directory barrier.
export function readStoredHistory(directory: string) {
  return inspectHistory(directory, false);
}

function inspectHistory(directory: string, durable: boolean) {
  const head = directory + '.head';
  const next = head + '.next';
  const timing = directory + '.time';
  const stop = directory + '.stop';
  const withdrawal = directory + '.withdrawal';
  // A surviving side file is evidence even if it is unreadable or a broken link.
  const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

  try {
    const names = readdirSync(directory).sort(
      (a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10),
    );
    requireContract(names.length > 0 && names.at(-1) === readPrivateFile(head).toString(), unknown);
    let latest: State | undefined;
    let enrollment: Evidence | undefined;
    let decision: string | undefined;
    let recorded: string | undefined;
    let stopped: string | undefined;
    let assigned: State | undefined;
    let reservationPublication: ArtifactRef | undefined;
    let pinned: State | undefined;
    let consistent = true;
    let eventsConsistent = true;
    let reportConsistent = true;
    for (const [index, name] of names.entries()) {
      const bytes = readPrivateFile(join(directory, name));
      requireContract(name === index + '-' + digest(bytes), unknown);
      const snapshot = object(JSON.parse(bytes.toString()) as unknown);
      requireContract(snapshot.previous === (names[index - 1] ?? null), unknown);
      const current = snapshot.state as State;
      if (consistent && !validExecutorStarts(latest, current)) consistent = false;
      if (!validIntent(latest, current) || !validChainIntents(latest, current)) consistent = false;
      if (!validFirstAdmission(latest, current, recorded)) consistent = false;
      // A damaged tail may omit or redirect the owner. Withdrawal still
      // needs the original destinations and their independent snapshot pins.
      if (index === 0) enrollment = current.preparation;
      // A refresh may extend policy, but cannot opt an existing preparation
      // into or out of mandatory instance verification.
      if (
        (latest && latest.preparation?.version !== current.preparation?.version) ||
        (current.preparation?.version === verifiedEvidenceVersion &&
          ((current.reservation !== null && !current.reservation.instance) ||
            current.mayHaveSent !== (current.dispatchProgress !== undefined) ||
            (latest?.mayHaveSent && !same(latest.dispatchProgress, current.dispatchProgress))))
      ) {
        consistent = false;
        reportConsistent = false;
      }
      // Evidence may extend a recorded start exactly once. Keep Run recovery
      // and withdrawal independent of missing or conflicting report material.
      const prior = latest?.events;
      if (
        current.events === null ||
        prior === null ||
        (current.events !== undefined &&
          (recorded === undefined ||
            (current.events.heldHistory !== undefined &&
              (current.events.version !== runEvidenceVersion ||
                current.events.end === null ||
                current.withdrawalIntent === undefined ||
                !Array.isArray(current.events.heldHistory))) ||
            current.events.receipt !== recorded ||
            current.events.end === undefined ||
            current.events.closure === undefined ||
            (current.events.end === null) !== (current.events.closure === null))) ||
        (prior !== undefined &&
          (prior.version !== current.events?.version ||
            !same(prior.start, current.events?.start) ||
            !same(prior.terms, current.events?.terms) ||
            (prior.end !== null && !same(prior, current.events))))
      )
        eventsConsistent = false;
      // Report loss must close new starts without hiding an earlier send or stop.
      // The only permitted change is pinning both messages at first reservation.
      if (
        current.report?.version !== 1 ||
        (current.report.messages === null) !== (current.reservation === null) ||
        (latest === undefined
          ? current.reservation !== null
          : !same(latest.binding, current.binding) ||
            latest.transcript !== current.transcript ||
            !same(latest.identity, current.identity) ||
            !same(latest.prefix, current.prefix) ||
            (latest.reservation !== null &&
              (!same(latest.report, current.report) ||
                !same(latest.reservation, current.reservation))))
      )
        reportConsistent = false;
      if (current.assignment !== undefined) {
        if (!assigned) {
          if (!same(latest?.reservation, current.reservation)) consistent = false;
          // The verified assignment names this predecessor. Later report
          // damage cannot replace the publication committed at reservation.
          reservationPublication = latest?.report?.messages?.publication;
        }
        decision ??= name;
        assigned ??= current;
      }
      if (current.origin !== undefined && !pinned) {
        if (!validOrigin(current, decision)) consistent = false;
        pinned = current;
      }
      // Keep prohibitions readable even when a later snapshot contradicts the
      // first assignment or origin. Such a chain can never select a Run.
      if (
        assigned &&
        !same(
          [current.assignment, current.reservation, current.binding, current.mayHaveSent],
          [assigned.assignment, assigned.reservation, assigned.binding, true],
        )
      )
        consistent = false;
      if (pinned && !same(current.origin, pinned.origin)) consistent = false;
      if (current.origin !== undefined) recorded ??= name;
      if (stopped && !same(latest!.receipt, current.receipt)) consistent = false;
      if (current.receipt !== null) stopped ??= name;
      latest = current;
    }
    if (durable) syncDirectory(dirname(head));
    // A successful observation can advance the policy between start decisions.
    // Each verified name commits to the exact predecessor, including its hash.
    const state = latest!;
    requireContract(!present(next), unknown);
    if (hasPreparedOwner(state.preparation))
      requireContract(
        state.receipt === null ? !present(stop) : readPrivateFile(stop).toString() === stopped,
        unknown,
      );
    let detached: string | null = null;
    if (present(withdrawal)) {
      const row = object(JSON.parse(readPrivateFile(withdrawal).toString()) as unknown);
      const receipt = row.receipt as Receipt;
      requireContract(
        state.receipt === null &&
          names.includes(text(row.head)) &&
          same(receipt.binding, state.binding) &&
          row.hash === digest(JSON.stringify({ head: row.head, receipt })),
        unknown,
      );
      detached = row.hash;
      state.receipt = receipt;
    }
    requireContract(state.receipt !== null || !present(timing), unknown);
    return {
      names,
      enrollment,
      state,
      detached,
      decision,
      recorded,
      consistent,
      eventsConsistent,
      reservationPublication,
      reportConsistent: reportConsistent && eventsConsistent,
    };
  } catch (cause) {
    throw new Error(unknown, { cause });
  }
}

// The prohibition must survive an interrupted time measurement. Sample the
// clock only after the receipt is durable. Missing timing never implies zero.
export function timedReceipt(path: string, receipt: Receipt) {
  try {
    const row = object(JSON.parse(readPrivateFile(path).toString()) as unknown);
    const { acceptedAtMs, delayMs } = row;
    requireContract(
      typeof acceptedAtMs === 'number' &&
        Number.isSafeInteger(acceptedAtMs) &&
        (delayMs === null ||
          (typeof delayMs === 'number' && Number.isSafeInteger(delayMs) && delayMs >= 0)) &&
        row.hash === digest(JSON.stringify({ receipt, acceptedAtMs, delayMs })),
      unknown,
    );
    return { ...receipt, acceptedAtMs, delayMs };
  } catch {
    return { ...receipt, acceptedAtMs: null, delayMs: null };
  }
}
