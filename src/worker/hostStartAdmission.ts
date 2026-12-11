import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { deliverPreparedExecutorStops } from './preparedExecutorStops.js';
import { inspectPreparedExecutorStops } from '../client/preparedExecutorStops.js';
import type {
  nativeTaskSource,
  NativeTaskPrimarySource,
} from '../adapters/codex/nativeTaskSource.js';
import {
  artifactStore,
  digest,
  privateDirectory,
  publishFile,
  syncDirectory,
} from '../adapters/artifacts/files.js';
import {
  revocationMessage,
  revocationPreview,
  type StartScope,
} from '../client/taskStartRevocation.js';
import type { ArtifactRef, PrivateTlsFiles } from '../contracts/preparation.js';
import {
  dispatchFingerprint,
  parsePrivateTlsFiles,
} from '../adapters/project/taskDispatchTransport.js';
import { activePreparedRoute } from '../client/preparedTaskOrigin.js';
import {
  checkFirstAdmissionArchive,
  preparedReadOptions,
  recordedRun,
  verifyFirstAdmissionHistory,
  withPreparedReader,
} from '../client/preparedRunEvidence.js';
import { answerRevocation, type RevocationPipes } from '../client/taskStartRevocationDelivery.js';
import { exactFields, identifier, object, requireContract, text } from '../contracts/project.js';
import { controlRef } from '../policy/readerControl.js';
import { parseTaskHumanTarget } from '../policy/taskHuman.js';
import {
  checkTaskPolicyExtension,
  beginPreparationInventory,
  checkPreparedTask,
  checkPreparedStorage,
  independentTaskHold,
  pinPreparedTask,
  preparedTaskDirectoryAt,
  requireUnpreparedTask,
  taskBackendHome,
  trustedTaskBackendRegistration,
  withTaskAssignmentLock,
} from '../adapters/project/taskBackend.js';
import {
  assignedInstance,
  preparedExecutors,
  type PreparedExecutor,
  recoveryEvidence,
  type RecoveryDecision,
  fixedAssignment,
  evidenceVersion,
  verifiedEvidenceVersion,
  hasPreparedOwner,
  preparedOwner,
  excludeLegacy,
  readPreparedHistory,
  timedReceipt,
  trialQueue,
  type Binding,
  type Receipt,
  type Evidence,
  type State,
  type PreparedAssignment,
  type PreparedReservation,
  type VerifiedInstance,
} from '../client/preparedTaskJournal.js';
import {
  checkReportParent,
  retainStartSummary,
  retainStartMessages,
  checkStartReport,
  checkRetainedReport,
} from './hostStartReport.js';
import { inspectHostPreparation, type HostPreparation } from './hostStartPreparation.js';
import {
  preparedAssignment,
  submitDispatch,
  verifyPreparedRun,
  withTrialClient,
  type TrialSender,
} from './taskDispatchStart.js';
import { checkRegisteredTasks } from './hostTaskRegistration.js';
import { withFirstTaskBudget, type FirstTaskBudget } from './taskBudget.js';
import { checkDispatchInstance, type DispatchInstanceState } from './dispatchInstance.js';
import {
  hasHostPreparation,
  hasQuiescenceMarker,
  hostPreparationDirectory,
  withAdmissionLock,
  withPolicyAdmissionLock,
} from './taskDispatchLock.js';

// Only the trusted host supplies the actor and current owner's decision.
// Hold both stable under the admission lock through the journal append.
export type PreparedRecoveryAuthority = {
  authenticatedActor(): string;
  current(): RecoveryDecision;
};

function recoverySummary(evidence: ReturnType<typeof recoveryEvidence>) {
  // The full delegation stays in the private journal.
  const {
    version,
    actor,
    role,
    decision: { hostId, projectId, policyOwner, decisionId },
  } = evidence;
  return { version, actor, role, decision: { hostId, projectId, policyOwner, decisionId } };
}

type Source = ReturnType<typeof nativeTaskSource>;
type Journal = ReturnType<Source['read']>;
type Checked = ReturnType<typeof inspectHostPreparation>;
const unknown = 'task-dispatch-origin-unknown';
const conflict = 'task-dispatch-origin-conflict';
const revoked = 'task-dispatch-start-revoked';

function stamp(bytes: Buffer) {
  return { bytes: bytes.length, sha256: digest(bytes) };
}

export function hostJournal(directory: string) {
  const head = directory + '.head',
    next = head + '.next',
    timing = directory + '.time',
    stop = directory + '.stop',
    withdrawal = directory + '.withdrawal';
  const read = () => readPreparedHistory(directory);
  function append(
    names: string[],
    state: State,
    pin: (name: string) => void,
    prohibiting: boolean,
  ) {
    const bytes = Buffer.from(JSON.stringify({ previous: names.at(-1) ?? null, state }));
    const name = names.length + '-' + digest(bytes);
    // Publish the exclusion before advancing the sender. A torn advance
    // cannot restore the preceding permission, even if the sender rolls back.
    if (hasPreparedOwner(state.preparation) && prohibiting) publishFile(stop, Buffer.from(name));
    pin(name);
    publishFile(join(directory, name), bytes);
    publishFile(next, Buffer.from(name));
    renameSync(next, head);
    syncDirectory(dirname(head));
    return name;
  }
  function prohibit(head: string, receipt: Receipt) {
    const hash = digest(JSON.stringify({ head, receipt }));
    publishFile(withdrawal, Buffer.from(JSON.stringify({ head, receipt, hash })));
    return hash;
  }
  return { read, append, prohibit, timing, exists: () => hasHostPreparation(directory) };
}

/**
 * Internal host boundary for the next start protocol. Settings come from the
 * trusted sender, never from a transport request. authorize must synchronously
 * verify current policy, source, exact input and consent for this preparation
 * under admission-lock, or fail. The returned ref pins that checked admission.
 * For every new operational preparation the trusted host must explicitly use
 * registerVerifiedPreparation and provide currentInstance. It holds external
 * exclusion continuously through dispatch and completion or safe handoff.
 * Missing settings never select a fallback for an enrolled preparation.
 */
export function hostStartAdmission(settings: {
  directory: string;
  source: Source;
  transcript: string;
  scope: StartScope;
  preparation?: HostPreparation;
  currentInstance?(): DispatchInstanceState;
  authorize(binding: Binding, current: Journal): ArtifactRef;
  // Only for the original held Run. The host must independently establish
  // exclusive ownership, no earlier action through any route, unspent consent
  // and current action authority. Keep these and the budget witness stable
  // through the synchronous handoff under the locks.
  authorizeFirst?(binding: Binding, current: Journal, runId: string): ArtifactRef;
  firstBudget?(runId: string): FirstTaskBudget;
  // The trusted host supplies the complete ordered roster for one operation.
  // Each immutable binding identifies the specific action and executor instance.
  reservedExecutors?(): readonly PreparedExecutor[];
  executors?(runId: string): readonly PreparedExecutor[];
  authorizeExecutor?(
    binding: Binding,
    current: Journal,
    runId: string,
    executor: PreparedExecutor,
  ): ArtifactRef;
  executorBudget?(runId: string, executor: PreparedExecutor): FirstTaskBudget;
  // Only a host that can establish comparable clocks may convert source time.
  sourceTimeMs?(created: number): number;
}) {
  const { source, transcript, authorize, sourceTimeMs, preparation, currentInstance } = settings;
  const version = currentInstance ? verifiedEvidenceVersion : evidenceVersion;
  const { target, preparationId, consentId, summaryRevision, summary } = settings.scope;
  const binding = {
    target: parseTaskHumanTarget(target),
    preparationId: identifier(preparationId),
    consentId: identifier(consentId),
    summaryRevision,
    summary: controlRef(summary),
    threadId: source.issuer.threadId,
    workspace: source.issuer.chatWorkspace,
  };
  requireContract(
    target.owner === source.issuer.owner &&
      target.workflowId === `aw/task/${target.projectId}/${target.taskId}` &&
      Number.isSafeInteger(summaryRevision) &&
      summaryRevision > 0,
    conflict,
  );
  const root = privateDirectory(settings.directory);
  const directory = hostPreparationDirectory(root, target.projectId, target.taskId);
  const journal = hostJournal(directory);
  const { timing } = journal;
  const preview = revocationPreview(binding);
  function requireOpen() {
    requireContract(!hasQuiescenceMarker(root), 'task-dispatch-quiesced');
  }
  function locked<T>(run: () => T) {
    return withAdmissionLock(root, run);
  }
  function assignment<T>(run: () => T) {
    return withTaskAssignmentLock(taskBackendHome(binding.workspace), target.projectId, run);
  }
  function assigning<T>(run: () => T) {
    return locked(() => assignment(run));
  }
  function enrolling<T>(run: (check: () => void) => T) {
    return withPolicyAdmissionLock(root, binding.workspace, (check) =>
      preparation === undefined ? run(check) : assignment(() => run(check)),
    );
  }
  function deciding<T>(run: () => T) {
    return preparation === undefined ? locked(run) : assigning(run);
  }
  const ownerOf = (evidence: Evidence) => preparedOwner(directory, evidence);
  function checkOwner({ names, state, enrollment }: ReturnType<typeof journal.read>) {
    const evidence = state.preparation;
    if (hasPreparedOwner(evidence)) {
      const home = taskBackendHome(binding.workspace);
      const owner = ownerOf(evidence);
      requireContract(
        home === evidence.policy.policy.home &&
          home === enrollment!.policy.policy.home &&
          same(owner, ownerOf(enrollment!)),
        unknown,
      );
      checkPreparedTask(home, owner, names);
    } else {
      // A damaged first snapshot can look historical. Rule out both direct
      // task keys and a surviving card or origin pin before trusting absence.
      const home = taskBackendHome(binding.workspace);
      requireUnpreparedTask(home, target.projectId, target.taskId);
      requireContract(
        preparedTaskDirectoryAt(home, target.projectId, target.taskId) === null,
        unknown,
      );
    }
  }
  function append(
    names: string[],
    state: State,
    action: 'start' | 'record' | 'stop' | { summary: Buffer } = 'start',
  ) {
    const prohibiting = action === 'stop';
    const starting = action === 'start' && preparation !== undefined;
    const evidence = state.preparation;
    if (names.length > 0 && !prohibiting) checkedHead(names);
    const head = journal.append(
      names,
      state,
      (name) => {
        if (!hasPreparedOwner(evidence)) return;
        if (starting) checkStartReport(directory, state);
        const pin = () =>
          pinPreparedTask(evidence.policy.policy.home, ownerOf(evidence), name, names.length === 0);
        if (!prohibiting) pin();
        else {
          // The sender's independent stop is already durable. A damaged inventory
          // must not prevent receipt of a prohibition or recreate lost evidence.
          try {
            pin();
          } catch {
            independentTaskHold(
              evidence.policy.policy.home,
              ownerOf(evidence),
              [...names, name],
              null,
              true,
            );
          }
        }
      },
      prohibiting,
    );
    if (hasPreparedOwner(evidence) && !prohibiting) {
      // Pin the initial exclusion first. Even a failed summary write must
      // leave a revocable preparation and prevent fallback to another sender.
      if (typeof action === 'object') retainStartSummary(directory, action.summary);
      const current = checkedHead([...names, head]);
      if (starting || typeof action === 'object') checkRetainedReport(directory, current);
    }
    return head;
  }
  function checkedHead(names: string[]) {
    const entry = load();
    requireContract(same(entry.names, names), unknown);
    if (entry.state.receipt !== null) requireContract(!uncertain(entry), unknown);
    return entry;
  }
  function load(accepting = false) {
    const entry = journal.read();
    const { state } = entry;
    requireContract(same(state.binding, binding) && state.transcript === transcript, conflict);
    if (!accepting && state.receipt === null) {
      requireContract(entry.consistent, unknown);
      checkOwner(entry);
    }
    return entry;
  }
  // A surviving positive decision is evidence. Absence on just one side
  // cannot prove a negative, even for a previously issued receipt.
  function uncertain(entry: ReturnType<typeof load>) {
    if (entry.detached || !entry.consistent) return true;
    try {
      checkOwner(entry);
      return false;
    } catch {
      return true;
    }
  }
  function hold(evidence: Evidence, names: string[], detached: string | null, repair: boolean) {
    try {
      return independentTaskHold(
        evidence.policy.policy.home,
        ownerOf(evidence),
        names,
        detached,
        repair,
      );
    } catch {
      // A malformed enrollment must not suppress the durable local warning.
      return false;
    }
  }
  function reported(entry: ReturnType<typeof load>, repair: boolean) {
    const disputedOwner = uncertain(entry);
    const independentHold = hasPreparedOwner(entry.enrollment)
      ? hold(entry.enrollment, entry.names, entry.detached, repair)
      : disputedOwner
        ? false
        : null;
    const disputed = independentHold === false || disputedOwner;
    const { state } = entry;
    const receipt = state.receipt!;
    const timed = { ...timedReceipt(timing, receipt), independentHold };
    if (!disputed) return { receipt: timed, disputed };
    return {
      disputed,
      receipt: {
        ...timed,
        mayHaveSent: state.mayHaveSent || receipt.mayHaveSent || null,
        startNonce: receipt.startNonce ?? state.reservation?.startNonce ?? null,
        admission: receipt.admission ?? state.reservation?.admission ?? null,
      },
    };
  }
  function current(state: State) {
    const observed = source.read(transcript);
    const bytes = observed.bytes.subarray(0, state.prefix.bytes);
    requireContract(
      same(observed.identity, state.identity) &&
        bytes.length === state.prefix.bytes &&
        digest(bytes) === state.prefix.sha256,
      unknown,
    );
    return observed;
  }
  function supported(state: State) {
    return preparation === undefined
      ? state.preparation === undefined
      : state.preparation?.version === version;
  }
  function evidence(checked: Checked, retainedVersion: number): Evidence {
    const policy = checked.currentPolicy();
    checkRegisteredTasks(root, policy);
    excludeLegacy(policy.policy.home, root, binding);
    return { version: retainedVersion, policy, origin: checked.origin };
  }
  function inspect(
    previous?: Evidence,
    purpose: 'start' | 'retained' = 'start',
    input = { value: preparation?.readInput() },
  ) {
    if (preparation === undefined) return;
    const checked = inspectHostPreparation(source, transcript, binding, input.value, purpose);
    requireContract(same(checked.scope.summary, binding.summary), conflict);
    if (previous !== undefined) {
      checkTaskPolicyExtension(previous.policy, checked.policy);
    }
    return checked;
  }
  // Remember every successfully observed extension, including on idempotent
  // operations. A later loss cannot be mistaken for the original policy.
  function refresh(purpose: 'start' | 'retained' = 'start', enrolling = false) {
    const entry = load();
    const { names, state } = entry;
    // Retained previews include the withdrawal instructions. Preserve their
    // version even when the host has lost the ability to verify a new start.
    requireContract(
      supported(state) ||
        (!enrolling && preparation !== undefined && hasPreparedOwner(state.preparation)),
      conflict,
    );
    const checked = inspect(state.preparation, state.mayHaveSent ? 'retained' : purpose);
    if (checked === undefined) return;
    requireContract(state.receipt === null, revoked);
    const next = evidence(checked, state.preparation!.version);
    if (!same(state.preparation, next)) {
      checkRetainedReport(directory, entry);
      append(names, { ...state, preparation: next });
    } else checkRetainedReport(directory, checkedHead(names));
    return checked.preview;
  }
  type Verify = Awaited<ReturnType<typeof checkDispatchInstance>>;
  function observe(deadline: Date) {
    requireContract(preparation && currentInstance, conflict);
    return checkDispatchInstance({ directory: root, current: currentInstance }, deadline);
  }
  function check(
    entry: ReturnType<typeof load>,
    verify?: Verify,
    firstRunId?: string,
    executor?: PreparedExecutor,
  ) {
    const { state } = entry;
    requireContract(state.receipt === null, revoked);
    requireContract(
      supported(state) && (verify !== undefined) === (currentInstance !== undefined),
      conflict,
    );
    requireContract(state.mayHaveSent === (firstRunId !== undefined), unknown);
    requireOpen();
    const observed = current(state);
    const snapshot = { ...observed.snapshot };
    const admission = controlRef(
      firstRunId === undefined
        ? authorize(structuredClone(binding), observed)
        : executor
          ? settings.authorizeExecutor!(
              structuredClone(binding),
              observed,
              firstRunId,
              structuredClone(executor),
            )
          : settings.authorizeFirst!(structuredClone(binding), observed, firstRunId),
    );
    // Resolve the trusted sender and instance before the final policy, card,
    // consent and transcript checks. Only a first reservation needs a
    // preliminary inspection to find the route for the instance check.
    return function finish() {
      const consent = preparation?.consent();
      const input = { value: preparation?.readInput() };
      let selectedRoute: NonNullable<PreparedReservation['dispatch']>['route'] | undefined;
      let instance: PreparedReservation['instance'];
      let executors: PreparedExecutor[] | undefined;
      if (verify) {
        const selected =
          state.reservation === null
            ? inspect(state.preparation, 'start', input)!.dispatch
            : state.reservation.dispatch!;
        selectedRoute = selected.route;
        const { registration, ...route } = selectedRoute;
        if (state.reservation === null && registration.preparedWorkflowVersion === 2) {
          requireContract(settings.reservedExecutors, conflict);
          executors = preparedExecutors(settings.reservedExecutors());
          const store = artifactStore(registration.artifactRoot, { existingOnly: true });
          for (const member of executors) store.read(member.binding);
        }
        const { configuration, progress, ...pinned } = verify(root, {
          registration,
          route,
          threadId: binding.threadId,
        });
        const { configurationSha256, registrationsSha256 } = configuration;
        const fixed = Object.freeze({
          ...pinned,
          ...route,
          configurationSha256,
          registrationsSha256,
        });
        requireContract(
          state.reservation === null || same(state.reservation.instance?.binding, fixed),
          conflict,
        );
        instance = { binding: fixed, progress };
      }
      // Authority providers hold their answers stable through the decision.
      // Re-read the files under the lock after the last authority callback.
      const checked = inspect(state.preparation, 'start', input);
      if (selectedRoute) requireContract(same(selectedRoute, checked!.dispatch.route), conflict);
      let dispatch: NonNullable<State['reservation']>['dispatch'];
      if (checked !== undefined) {
        requireContract(
          consent !== undefined && same(admission, checked.dispatch.input.startAdmission),
          conflict,
        );
        dispatch = { ...checked.dispatch, consent: checked.verify(consent, state.prefix) };
        requireContract(
          state.reservation === null || same(state.reservation.dispatch, dispatch),
          conflict,
        );
        state.preparation = evidence(checked, version);
      }
      requireContract(
        state.reservation === null || same(state.reservation.admission, admission),
        conflict,
      );
      if (checked !== undefined) checkRetainedReport(directory, entry);
      requireContract(same(current(state).snapshot, snapshot), unknown);
      requireOpen();
      return { admission, dispatch, preview: checked?.preview, instance, executors };
    };
  }
  // Both the historical callback and the isolated SDK sender must win this
  // same decision. No recovery path can obtain the right to send it again.
  function decide<T extends PreparedAssignment | undefined>(
    startNonce: string,
    assign: (reservation: PreparedReservation, head: string) => T,
    verify?: Verify,
  ) {
    return deciding(() => {
      const entry = load();
      const { names, state } = entry;
      const finish = check(entry, verify);
      requireContract(state.reservation?.startNonce === startNonce, conflict);
      const assignment = assign(state.reservation, names.at(-1)!);
      const checked = finish();
      if (assignment?.instance) {
        preparedReadOptions({ route: checked.dispatch!.route, instance: assignment.instance });
      }
      verify?.timely();
      append(names, {
        ...state,
        mayHaveSent: true,
        ...(checked.instance && { dispatchProgress: checked.instance.progress }),
        ...(assignment === undefined ? {} : { assignment }),
      });
      return { ...checked, assignment };
    });
  }

  function sdkTrial(
    sender: TrialSender,
    files?: PrivateTlsFiles,
    authority?: PreparedRecoveryAuthority,
  ) {
    type Action = 'inspect' | 'record' | 'recover';
    function authorizeRecovery() {
      requireContract(authority !== undefined, conflict);
      const actor = authority.authenticatedActor();
      return recoveryEvidence(binding.target, authority.current(), actor);
    }
    const trialVersion = files ? verifiedEvidenceVersion : evidenceVersion;
    function read(startNonce: string, action: Action) {
      const recovery = action === 'recover' ? authorizeRecovery() : undefined;
      const record = action === 'record';
      const entry = load();
      const { state, decision, names, recorded } = entry;
      requireContract(
        !uncertain(entry) &&
          state.mayHaveSent &&
          decision !== undefined &&
          state.reservation?.startNonce === startNonce &&
          state.preparation?.version === trialVersion,
        unknown,
      );
      const { policy, scope } = state.preparation.policy;
      const reserved = names[names.indexOf(decision) - 1]!;
      const instance = assignedInstance(trialVersion, state.reservation);
      let options: ReturnType<typeof preparedReadOptions> | undefined;
      let assignment: PreparedAssignment;
      if (instance) {
        const authorized = record && sender.authorize(binding.target);
        const route = activePreparedRoute(binding.workspace, state.preparation, state.reservation);
        const { registration, ...address } = route;
        requireContract(same(address, sender.route), conflict);
        if (record) requireContract(same(authorized, registration), conflict);
        options = preparedReadOptions({ route, instance });
        assignment = fixedAssignment(
          {
            directory: root,
            identity: route.taskQueue,
            fingerprint: recovery
              ? dispatchFingerprint(state.assignment!.sender.fingerprint)
              : sender.fingerprint,
          },
          binding,
          state.reservation,
          reserved,
        );
      } else {
        assignment = preparedAssignment(sender, root, binding, state.reservation, reserved);
        trustedTaskBackendRegistration(policy, binding.workspace, scope.binding);
      }
      excludeLegacy(policy.home, root, binding);
      requireContract(
        same(assignment, state.assignment) &&
          (state.origin === undefined || state.origin.decision === decision),
        conflict,
      );
      return {
        assignment,
        decision,
        recorded,
        origin: state.origin,
        names,
        state,
        options,
        recovery,
      };
    }
    async function verify(
      open: (assignment: PreparedAssignment) => TrialSender['client'],
      startNonce: string,
      candidate: string | undefined,
      action: Action,
    ) {
      const record = action !== 'inspect';
      try {
        const before = read(startNonce, action);
        const inspect = (client: TrialSender['client']) =>
          verifyPreparedRun(
            client,
            before.assignment,
            candidate ?? before.origin?.runId,
            before.origin !== undefined,
          );
        const runId = before.options
          ? await withPreparedReader(before.assignment, before.options, inspect)
          : await inspect(open(before.assignment));
        const finish = () => {
          const current = read(startNonce, action);
          // The first receipt owns its authorship, even on an authorized
          // retry by another operator or the original sender.
          const origin = current.origin ?? {
            decision: before.decision,
            runId,
            ...(current.recovery && { recovery: current.recovery }),
          };
          requireContract(
            current.decision === before.decision &&
              same(current.options, before.options) &&
              same(current.recovery, before.recovery) &&
              origin.runId === runId,
            conflict,
          );
          const receipt =
            current.recorded ??
            (record ? append(current.names, { ...current.state, origin }, 'record') : null);
          return {
            decision: origin.decision,
            runId,
            ...(origin.recovery && { recovery: recoverySummary(origin.recovery) }),
            receipt,
            revoked: current.state.receipt !== null,
          };
        };
        return record ? assigning(finish) : finish();
      } catch (cause) {
        throw new Error(unknown, { cause });
      }
    }
    return {
      send: (startNonce: string, observeInstance?: () => Promise<Verify>) =>
        withTrialClient(sender, files, async (open) => {
          const checked = observeInstance && (await observeInstance());
          const { assignment } = decide(
            startNonce,
            (reservation, head) => {
              assignedInstance(trialVersion, reservation);
              const fixed = preparedAssignment(sender, root, binding, reservation, head);
              sender.checkQueues();
              // Validate the dedicated transport before the durable decision.
              // A losing caller never even allocates a channel.
              open(fixed);
              // The service may lose its grant while preparing the SDK client.
              requireContract(
                same(sender.authorize(binding.target), reservation.dispatch!.route.registration),
                conflict,
              );
              sender.checkQueues();
              return fixed;
            },
            checked,
          );
          try {
            const handle = await submitDispatch(
              open(assignment),
              assignment.workflowType,
              assignment.options,
            );
            return await verify(open, startNonce, text(handle.firstExecutionRunId), 'inspect');
          } catch (cause) {
            throw new Error(unknown, { cause });
          }
        }),
      inspect: (startNonce: string, candidate?: string) =>
        withTrialClient(sender, files, (open) => verify(open, startNonce, candidate, 'inspect')),
      record: (startNonce: string, candidate?: string) =>
        withTrialClient(sender, files, (open) => verify(open, startNonce, candidate, 'record')),
      recover: (startNonce: string, candidate?: string) =>
        withTrialClient(sender, files, (open) => verify(open, startNonce, candidate, 'recover')),
    };
  }

  // Only the host enrolling a known new preparation may initialize storage.
  function register() {
    return enrolling((checkLock) => {
      if (journal.exists()) refresh('start', true);
      else {
        requireOpen();
        const checked = inspect();
        const observed = source.read(transcript);
        const initial = checked === undefined ? undefined : evidence(checked, version);
        if (initial !== undefined) {
          checkReportParent(directory);
          checkPreparedStorage(initial.policy.policy.home, ownerOf(initial));
        }
        requireUnpreparedTask(
          taskBackendHome(binding.workspace),
          target.projectId,
          target.taskId,
          checked === undefined
            ? undefined
            : { cardName: basename(checked.policy.scope.binding.card), origin: checked.origin },
        );
        checkLock();
        beginPreparationInventory(taskBackendHome(binding.workspace));
        checkLock();
        mkdirSync(directory, { mode: 0o700 });
        syncDirectory(root);
        append(
          [],
          {
            ...(initial === undefined
              ? {}
              : { preparation: initial, report: { version: 1, messages: null } }),
            binding,
            transcript,
            identity: observed.identity,
            prefix: stamp(observed.bytes),
            reservation: null,
            mayHaveSent: false,
            receipt: null,
          },
          checked === undefined ? 'start' : { summary: checked.summaryBytes },
        );
      }
      return { ...preview };
    });
  }
  function reserve(verify?: Verify) {
    return deciding(() => {
      const entry = load();
      const { names, state } = entry;
      const previous = state.preparation;
      const finish = check(entry, verify);
      const { admission, dispatch, preview, instance, executors } = finish();
      if (state.reservation !== null) {
        verify?.timely();
        if (!same(previous, state.preparation)) append(names, state);
        else {
          const current = checkedHead(names);
          if (preview !== undefined) checkRetainedReport(directory, current);
        }
        return state.reservation.startNonce;
      }
      requireContract(
        dispatch?.route.registration.preparedWorkflowVersion !== 2 || instance,
        conflict,
      );
      if (preview !== undefined) state.report = retainStartMessages(directory, preview);
      const startNonce = randomBytes(32).toString('hex');
      verify?.timely();
      append(names, {
        ...state,
        reservation: {
          startNonce,
          admission,
          dispatch,
          ...(instance && { instance }),
          ...(executors && { executors }),
        },
      });
      return startNonce;
    });
  }
  function callbackOnly(reservation: PreparedReservation) {
    requireContract(
      reservation.dispatch === undefined ||
        (reservation.dispatch.route.registration.preparedWorkflowVersion !== 2 &&
          !trialQueue(reservation.dispatch.route.taskQueue)),
      'task-dispatch-trial-required',
    );

    return undefined;
  }
  type FirstAdmission = NonNullable<State['firstAdmission']>;
  async function handoff<T>(
    receipt: string,
    deadline: Date,
    mode: 'legacy' | 'roster' | { id: string },
    begin: (first: FirstAdmission, executor?: PreparedExecutor) => T,
  ) {
    const member = typeof mode === 'object';
    requireContract(mode === 'legacy' ? !settings.executors : settings.executors, unknown);
    requireContract(
      member
        ? settings.authorizeExecutor && settings.executorBudget
        : settings.authorizeFirst && settings.firstBudget,
      unknown,
    );
    const read = () => recordedRun(binding.workspace, target.projectId, target.taskId, receipt);
    const run = read();
    requireContract(run.directory === directory, conflict);
    requireContract(run.entry.state.handoffIntent === undefined, unknown);
    checkFirstAdmissionArchive(run, member);
    const { runId } = run.origin;
    const options = preparedReadOptions(run.readRoute);
    const verify = await observe(deadline);
    const history = await verifyFirstAdmissionHistory(run, deadline, member);
    return assigning(() => {
      const entry = checkedHead(run.entry.names);
      const { state } = entry;
      const previous = state.preparation;
      const roster = mode === 'legacy' ? undefined : preparedExecutors(settings.executors!(runId));
      requireContract(
        state.handoffIntent === undefined &&
          (!state.reservation!.executors || same(state.reservation!.executors, roster)),
        unknown,
      );
      const executor = member ? roster!.find(({ id }) => id === mode.id) : undefined;
      if (member)
        requireContract(
          executor &&
            state.executorAttempt === undefined &&
            same(roster, state.firstAdmission!.executors) &&
            !state.executorStarts?.includes(mode.id),
          unknown,
        );
      const finish = check(entry, verify, runId, executor);
      const budgetSource = executor
        ? settings.executorBudget!(runId, structuredClone(executor))
        : settings.firstBudget!(runId);
      const store = artifactStore(run.readRoute.route.registration.artifactRoot, {
        existingOnly: true,
      });
      return withFirstTaskBudget(
        budgetSource,
        runId,
        store,
        (budget, checkBudget, charge) => {
          // Even the budget binding has an observer supplied by the host.
          // Finish the source, consent and policy checks after that callback.
          if (roster)
            requireContract(same(roster, preparedExecutors(settings.executors!(runId))), unknown);
          const { instance } = finish();
          const current = read();
          requireContract(
            same(current.entry.names, entry.names) &&
              same(current.origin, run.origin) &&
              same(preparedReadOptions(current.readRoute), options),
            unknown,
          );
          checkFirstAdmissionArchive(current, member);
          const names = [...entry.names];
          if (!same(previous, state.preparation)) names.push(append(names, state));
          const firstAdmission = state.firstAdmission ?? {
            receipt,
            runId,
            history,
            budget,
            progress: instance!.progress,
            ...(roster && { executors: roster }),
          };
          function checkHandoff() {
            for (const target of roster ?? []) store.read(target.binding);
            checkBudget();
            requireOpen();
            verify.timely();
          }
          checkHandoff();
          if (executor) {
            // Pin the attempt before any charge. A crash here must also block
            // a competing handoff with another independently valid ledger.
            names.push(append(names, { ...state, executorAttempt: executor.id }));
            checkHandoff();
            const debit = charge!();
            checkHandoff();
            append(names, {
              ...state,
              executorStarts: [...(state.executorStarts ?? []), executor.id],
              executorDebits: [...(state.executorDebits ?? []), debit],
            });
          } else append(names, { ...state, firstAdmission });
          // A lost reply or failure after publication leaves a spent decision.
          // Only the synchronous start of the handoff is protected by the locks.
          checkHandoff();
          return begin(firstAdmission, executor);
        },
        executor
          ? {
              hash: digest(JSON.stringify(['prepared-executor-debit/1', receipt, runId, executor])),
              retained: state.executorDebits ?? [],
            }
          : undefined,
      );
    });
  }
  const admission = {
    trial: (sender: TrialSender) => {
      const trial = sdkTrial(sender);
      return {
        inspect: trial.inspect,
        record: trial.record,
        send: (nonce: string) => trial.send(nonce),
      };
    },
    verifiedTrial: (
      sender: TrialSender,
      files: PrivateTlsFiles,
      recovery?: PreparedRecoveryAuthority,
    ) => {
      const trial = sdkTrial(sender, parsePrivateTlsFiles(files), recovery);
      return {
        ...trial,
        send: (nonce: string, deadline: Date) => trial.send(nonce, () => observe(deadline)),
      };
    },
    registerPreparation() {
      requireContract(currentInstance === undefined, conflict);
      return register();
    },
    registerVerifiedPreparation() {
      requireContract(preparation && currentInstance, conflict);
      return register();
    },
    preview() {
      return deciding(() => {
        return { ...preview, ...refresh() };
      });
    },
    reserve: () => reserve(),
    async reserveVerified(deadline: Date) {
      return reserve(await observe(deadline));
    },
    admitFirstVerified<T>(receipt: string, deadline: Date, begin: (first: FirstAdmission) => T) {
      return handoff(receipt, deadline, 'legacy', begin);
    },
    admitExecutorsVerified(receipt: string, deadline: Date) {
      return handoff(receipt, deadline, 'roster', (first) => first);
    },
    beginExecutorVerified<T>(
      receipt: string,
      id: string,
      deadline: Date,
      begin: (executor: PreparedExecutor, first: FirstAdmission) => T,
    ) {
      return handoff(receipt, deadline, { id }, (first, executor) => begin(executor!, first));
    },
    send<T>(
      startNonce: string,
      send: (
        nonce: string,
        admission: ArtifactRef,
        dispatch?: PreparedReservation['dispatch'],
      ) => T,
    ) {
      const { admission, dispatch } = decide(startNonce, callbackOnly);

      // Only this caller crossed the durable boundary. Never await transport under the lock.
      return dispatch === undefined
        ? send(startNonce, admission)
        : send(startNonce, admission, dispatch);
    },
    // The trusted transport must use the pinned route and certificates.
    // Once the decision is durable a lost response requires reconciliation.
    async sendVerified<T>(
      startNonce: string,
      deadline: Date,
      send: (
        nonce: string,
        admission: ArtifactRef,
        dispatch: NonNullable<PreparedReservation['dispatch']>,
        instance: VerifiedInstance,
      ) => T,
    ) {
      const { admission, dispatch, instance } = decide(
        startNonce,
        callbackOnly,
        await observe(deadline),
      );
      return send(startNonce, admission, dispatch!, instance!.binding);
    },
    beginEffect<T>(startNonce: string, begin: () => T) {
      return deciding(() => {
        const entry = load();
        const { state } = entry;
        requireContract(
          currentInstance === undefined &&
            supported(state) &&
            state.receipt === null &&
            state.assignment === undefined &&
            state.mayHaveSent &&
            state.reservation?.startNonce === startNonce,
          unknown,
        );
        if (preparation !== undefined) checkRetainedReport(directory, entry);
        return begin();
      });
    },
    accept(request: NativeTaskPrimarySource) {
      return locked(() => {
        const entry = load(true);
        const { names, state } = entry;
        if (state.receipt !== null) {
          requireContract(same(state.receipt.source, request), conflict);
          return reported(entry, true).receipt;
        }
        const observed = current(state);
        requireContract(request.transcript === transcript, conflict);
        // Check the whole observed history, including delegation after the selected
        // turn. A later unrelated turn need not erase an earlier prohibition.
        const primary = source.readPrimary(request, stamp(observed.bytes));
        const selected = object(primary.selected.record.payload);
        requireContract(
          same(primary.identity, state.identity) &&
            same(primary.snapshot, observed.snapshot) &&
            primary.rows
              .slice(0, primary.index)
              .reduce((n, row) => n + Buffer.byteLength(row.raw), 0) >= state.prefix.bytes &&
            same(selected.content, [{ type: 'input_text', text: preview.revoke }]),
          'task-dispatch-revocation-binding',
        );
        const receipt = {
          binding,
          source: structuredClone(request),
          admission: state.reservation?.admission ?? null,
          prefix: stamp(primary.prefix),
          verifiedHistory: stamp(observed.bytes),
          identity: primary.identity,
          startNonce: state.reservation?.startNonce ?? null,
          mayHaveSent: state.mayHaveSent,
        };
        if (uncertain(entry)) {
          // Do not fork the owner's chain from a possibly rolled-back head.
          // This independent receipt can only prohibit. Keep the original
          // measurement bound to it even if a later restore recovers a nonce.
          const detached = { ...receipt, mayHaveSent: state.mayHaveSent || null };
          const hash = journal.prohibit(names.at(-1)!, detached);
          if (hasPreparedOwner(entry.enrollment)) hold(entry.enrollment, names, hash, true);
        } else append(names, { ...state, receipt }, 'stop');
        const accepted = load(true);
        const stored = accepted.state.receipt!;
        try {
          const acceptedAtMs = Date.now();
          const created = object(selected.internal_chat_message_metadata_passthrough).create_time;
          requireContract(
            typeof created === 'number' && Number.isFinite(created) && created >= 0,
            unknown,
          );
          const sentAt = sourceTimeMs?.(created);

          const delayMs =
            sentAt !== undefined &&
            Number.isSafeInteger(sentAt) &&
            sentAt >= 0 &&
            sentAt <= acceptedAtMs
              ? acceptedAtMs - sentAt
              : null;
          const hash = digest(JSON.stringify({ receipt: stored, acceptedAtMs, delayMs }));
          publishFile(timing, Buffer.from(JSON.stringify({ acceptedAtMs, delayMs, hash })));
        } catch {
          // The receipt is already durable. Do not retry or invent a timestamp.
        }
        return reported(accepted, false).receipt;
      });
    },
    // The client measures elapsed time when the reply arrives. Keep one owner
    // for the host observations and let the reader format only the wait.
    status(waiting: (action: string) => string) {
      try {
        return locked(() => {
          const entry = load(true);
          const { state } = entry;
          const { receipt, disputed } =
            state.receipt === null
              ? { receipt: null, disputed: uncertain(entry) }
              : reported(entry, false);
          if (disputed) {
            const startNonce = receipt?.startNonce ?? state.reservation?.startNonce ?? null;
            const pending =
              'Сверьте исход без повтора' +
              (startNonce === null ? '' : ' по номеру ' + startNonce) +
              '.';
            return {
              unknown: true,
              executorReceipt: undefined,
              receipt,
              hold: true,
              mayHaveSent: receipt?.mayHaveSent ?? (state.mayHaveSent || null),
              startNonce,
              message:
                (receipt === null
                  ? waiting(
                      (state.mayHaveSent
                        ? 'Отправка уже допущена. '
                        : 'Неизвестно, была ли допущена отправка. ') + pending,
                    )
                  : revocationMessage(receipt, null)) +
                (receipt?.independentHold === false
                  ? ' Независимая отметка запрета не подтверждена. При восстановлении отправителя запрет можно потерять. Удерживайте писателей и повторите приём того же отзыва.'
                  : ' Записи назначения расходятся. Сохраните запрет и сверьте первичные сведения.'),
            };
          }
          const unsupported = !supported(state);
          const obsolete = state.preparation !== undefined && !hasPreparedOwner(state.preparation);
          let missingReport = false;
          if (hasPreparedOwner(state.preparation)) {
            try {
              checkRetainedReport(directory, entry);
            } catch {
              missingReport = true;
            }
          }
          const restriction = missingReport
            ? ' Материалы подготовки не подтверждены. Новый запуск запрещён. Сохраните записи и сверьте первичные источники.'
            : obsolete
              ? ' Доказательство подготовки устарело. Новые действия запрещены.'
              : unsupported
                ? ' В этом режиме отправитель не может начать новые действия.'
                : '';
          const origin =
            state.origin === undefined
              ? ''
              : ' Исходный Run ' + state.origin.runId + ' закреплён. Сверьте квитанцию с историей.';
          const pendingAction = state.mayHaveSent
            ? 'Отправка уже допущена. Сверьте исход ' +
              state.reservation!.startNonce +
              ' без повтора.'
            : 'На момент сверки отправка не допущена.' +
              (state.reservation === null
                ? ''
                : ' Сверьте номер ' + state.reservation.startNonce + '.') +
              (obsolete || missingReport
                ? ''
                : unsupported
                  ? ' В совместимом режиме запуск ещё возможен.'
                  : ' Запуск ещё возможен.');
          return {
            unknown: false,
            executorReceipt: state.firstAdmission?.executors
              ? state.firstAdmission.receipt
              : undefined,
            receipt,
            hold: receipt !== null || unsupported || missingReport,
            mayHaveSent: state.mayHaveSent,
            startNonce: state.reservation?.startNonce ?? null,
            message:
              (receipt === null ? waiting(pendingAction) : revocationMessage(receipt, null)) +
              origin +
              restriction,
          };
        });
      } catch {
        return {
          unknown: true,
          executorReceipt: undefined,
          receipt: null,
          hold: true,
          mayHaveSent: null,
          startNonce: null,
          message:
            waiting('Неизвестно, была ли допущена отправка. Запуск ещё возможен.') +
            ' Состояние хоста неизвестно. Удерживайте новые действия и сверьте запись без повторной отправки.',
        };
      }
    },
  };
  function receiveRevocation(pipes: RevocationPipes) {
    return answerRevocation(pipes, async (request) => {
      if (request.action === 'display') {
        exactFields(request, ['action']);
        deciding(() => refresh('retained'));
        const { warning, revoke } = preview;
        return { state: 'preview', message: warning + '\n' + revoke };
      }
      exactFields(request, ['action', 'revoke', 'source']);
      const source = object(request.source);
      const user = object(source.user);
      exactFields(source, ['transcript', 'turnId', 'user']);
      exactFields(user, ['line', 'sha256']);
      requireContract(
        (request.action === 'deliver' || request.action === 'inspect') &&
          request.revoke === preview.revoke &&
          source.transcript === transcript &&
          typeof user.line === 'number' &&
          Number.isSafeInteger(user.line) &&
          user.line > 0,
        conflict,
      );
      const primary = {
        transcript,
        turnId: identifier(source.turnId),
        user: { line: user.line, sha256: controlRef({ sha256: user.sha256, bytes: 0 }).sha256 },
      };
      if (request.action === 'deliver') {
        try {
          admission.accept(primary);
        } catch {
          // A partial write or another prohibition may already be durable.
          // Read only. Never repair or replay an uncertain acceptance here.
        }
      }
      const status = admission.status((action) => action);
      if (status.receipt === null)
        return {
          state: 'unknown',
          message:
            status.message +
            ' Удерживайте действия. Сверьте то же сообщение без повтора. Остановка не подтверждена.',
        };
      if (!same(status.receipt.source, primary))
        return {
          state: 'other',
          message:
            'Приём этого сообщения не подтверждён. Действует запрет по квитанции другого сообщения. ' +
            status.message,
        };
      let message = status.message;
      if (status.executorReceipt) {
        const inspect =
          request.action === 'deliver'
            ? deliverPreparedExecutorStops
            : inspectPreparedExecutorStops;
        const executors = await inspect(
          binding.workspace,
          target.projectId,
          target.taskId,
          status.executorReceipt,
        );
        message = revocationMessage({ ...status.receipt, executors }, null);
      }
      return {
        state: 'accepted',
        message:
          'Квитанция сообщения ' +
          primary.turnId +
          ', строка ' +
          primary.user.line +
          ', SHA-256 ' +
          primary.user.sha256 +
          '. ' +
          message,
      };
    });
  }
  return {
    ...admission,
    status: (waitedMs: number | null) =>
      admission.status((action) => revocationMessage(null, waitedMs, action)),
    receiveRevocation,
  };
}
