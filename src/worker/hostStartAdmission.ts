import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import type {
  nativeTaskSource,
  NativeTaskPrimarySource,
} from '../adapters/codex/nativeTaskSource.js';
import {
  digest,
  privateDirectory,
  publishFile,
  readPrivateFile,
  syncDirectory,
} from '../adapters/artifacts/files.js';
import {
  revocationMessage,
  revocationPreview,
  type StartScope,
} from '../client/taskStartRevocation.js';
import type { ArtifactRef } from '../contracts/preparation.js';
import { identifier, object, requireContract, text } from '../contracts/project.js';
import { controlRef } from '../policy/readerControl.js';
import { parseTaskHumanTarget } from '../policy/taskHuman.js';
import {
  checkTaskPolicyExtension,
  checkPreparedTask,
  checkPreparedStorage,
  independentTaskHold,
  pinPreparedTask,
  requireUnpreparedTask,
  taskBackendHome,
  taskDispatchControlPath,
  taskDispatchOriginPath,
  trustedTaskBackendRegistration,
  withTaskAssignmentLock,
} from '../adapters/project/taskBackend.js';
import { inspectHostPreparation, type HostPreparation } from './hostStartPreparation.js';
import {
  preparedAssignment,
  submitDispatch,
  trialQueue,
  verifyPreparedRun,
  withTrialClient,
  type PreparedAssignment,
  type PreparedReservation,
  type TrialSender,
} from './taskDispatchStart.js';
import { checkRegisteredTasks } from './hostTaskRegistration.js';
import {
  hasHostPreparation,
  hostPreparationDirectory,
  withAdmissionLock,
} from './taskDispatchLock.js';

type Source = ReturnType<typeof nativeTaskSource>;
type Journal = ReturnType<Source['read']>;
type Binding = StartScope & { threadId: string; workspace: string };
type Receipt = {
  binding: Binding;
  source: NativeTaskPrimarySource;
  prefix: ArtifactRef;
  verifiedHistory: ArtifactRef;
  identity: Journal['identity'];
  admission: ArtifactRef | null;
  startNonce: string | null;
  mayHaveSent: boolean | null;
};
type Checked = ReturnType<typeof inspectHostPreparation>;
// Previous snapshots lacked the assignment owner's durable exclusion. They
// still identify a prohibition, but cannot be promoted to a send permission.
const evidenceVersion = 3;
type Evidence = Pick<Checked, 'policy' | 'origin'> & { version: number };
type State = {
  preparation?: Evidence;
  binding: Binding;
  transcript: string;
  identity: Journal['identity'];
  prefix: ArtifactRef;
  reservation: PreparedReservation | null;
  assignment?: PreparedAssignment;
  origin?: { decision: string; runId: string };
  mayHaveSent: boolean;
  receipt: Receipt | null;
};
const unknown = 'task-dispatch-origin-unknown';
const conflict = 'task-dispatch-origin-conflict';
const revoked = 'task-dispatch-start-revoked';

function stamp(bytes: Buffer) {
  return { bytes: bytes.length, sha256: digest(bytes) };
}

// Immutable snapshots and one mandatory head. A torn advance, extra snapshot or
// missing evidence must never fall back to an earlier permission to send.
function history(directory: string) {
  const head = directory + '.head';
  const next = head + '.next';
  const timing = directory + '.time';
  const stop = directory + '.stop';
  const withdrawal = directory + '.withdrawal';
  // A surviving side file is evidence even if it is unreadable or a broken link.
  const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  function read() {
    try {
      const names = readdirSync(directory).sort(
        (a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10),
      );
      requireContract(
        names.length > 0 && names.at(-1) === readPrivateFile(head).toString(),
        unknown,
      );
      let latest: unknown;
      let decision: string | undefined;
      let recorded: string | undefined;
      let stopped: string | undefined;
      for (const [index, name] of names.entries()) {
        const bytes = readPrivateFile(join(directory, name));
        requireContract(name === index + '-' + digest(bytes), unknown);
        const snapshot = object(JSON.parse(bytes.toString()) as unknown);
        requireContract(snapshot.previous === (names[index - 1] ?? null), unknown);
        latest = snapshot.state;
        const current = latest as State;
        if (current.assignment !== undefined) decision ??= name;
        if (current.origin !== undefined) recorded ??= name;
        if (current.receipt !== null) stopped ??= name;
      }
      syncDirectory(dirname(head));
      // A successful observation can advance the policy between start decisions.
      // Each verified name commits to the exact predecessor, including its hash.
      const state = latest as State;
      requireContract(!present(next), unknown);
      if (state.preparation?.version === evidenceVersion)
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
      return { names, state, detached, decision, recorded };
    } catch (cause) {
      throw new Error(unknown, { cause });
    }
  }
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
    if (state.preparation?.version === evidenceVersion && prohibiting)
      publishFile(stop, Buffer.from(name));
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

// The prohibition must survive an interrupted time measurement. Sample the
// clock only after the receipt is durable. Missing timing never implies zero.
function timedReceipt(path: string, receipt: Receipt) {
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

/**
 * Internal host boundary for the next start protocol. Settings come from the
 * trusted sender, never from a transport request. authorize must synchronously
 * verify current policy, source, exact input and consent for this preparation
 * under admission-lock, or fail. The returned ref pins that checked admission.
 */
export function hostStartAdmission(settings: {
  directory: string;
  source: Source;
  transcript: string;
  scope: StartScope;
  preparation?: HostPreparation;
  authorize(binding: Binding, current: Journal): ArtifactRef;
  // Only a host that can establish comparable clocks may convert source time.
  sourceTimeMs?(created: number): number;
}) {
  const { source, transcript, authorize, sourceTimeMs, preparation } = settings;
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
  const journal = history(directory);
  const { timing } = journal;
  const preview = revocationPreview(binding);
  function locked<T>(run: () => T) {
    return withAdmissionLock(root, run);
  }
  function assigning<T>(run: () => T) {
    return locked(() =>
      withTaskAssignmentLock(taskBackendHome(binding.workspace), target.projectId, run),
    );
  }
  function deciding<T>(run: () => T) {
    return preparation === undefined ? locked(run) : assigning(run);
  }
  function ownerOf(evidence: Evidence) {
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
  function checkOwner(names: string[], state: State) {
    const evidence = state.preparation;
    if (evidence?.version === evidenceVersion) {
      const home = taskBackendHome(binding.workspace);
      requireContract(home === evidence.policy.policy.home, unknown);
      checkPreparedTask(home, ownerOf(evidence), names);
    } else if (evidence === undefined) {
      requireUnpreparedTask(taskBackendHome(binding.workspace), target.projectId, target.taskId);
    }
  }
  function append(names: string[], state: State, prohibiting = false) {
    const evidence = state.preparation;
    if (names.length > 0 && !prohibiting) checkedHead(names);
    const head = journal.append(
      names,
      state,
      (name) => {
        if (evidence?.version !== evidenceVersion) return;
        const pin = () =>
          pinPreparedTask(evidence.policy.policy.home, ownerOf(evidence), name, names.length === 0);
        if (!prohibiting) pin();
        else {
          // The sender's independent stop is already durable. A damaged inventory
          // must not prevent receipt of a prohibition or recreate lost evidence.
          try {
            pin();
          } catch {
            independentTaskHold(evidence.policy.policy.home, ownerOf(evidence), name, null, true);
          }
        }
      },
      prohibiting,
    );
    if (evidence?.version === evidenceVersion && !prohibiting) checkedHead([...names, head]);
    return head;
  }
  function checkedHead(names: string[]) {
    const entry = load();
    requireContract(same(entry.names, names), unknown);
    if (entry.state.receipt !== null) requireContract(!uncertain(entry), unknown);
  }
  function load(accepting = false) {
    const entry = journal.read();
    const { state } = entry;
    requireContract(same(state.binding, binding) && state.transcript === transcript, conflict);
    if (!accepting && state.receipt === null) checkOwner(entry.names, state);
    return entry;
  }
  // A surviving positive decision is evidence. Absence on just one side
  // cannot prove a negative, even for a previously issued receipt.
  function uncertain(entry: ReturnType<typeof load>) {
    if (entry.detached) return true;
    try {
      checkOwner(entry.names, entry.state);
      return false;
    } catch {
      return true;
    }
  }
  function reported(entry: ReturnType<typeof load>, repair: boolean) {
    const evidence = entry.state.preparation;
    const independentHold =
      evidence?.version === evidenceVersion
        ? independentTaskHold(
            evidence.policy.policy.home,
            ownerOf(evidence),
            entry.names.at(-1)!,
            entry.detached,
            repair,
          )
        : null;
    const disputed = independentHold === false || uncertain(entry);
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
      : state.preparation?.version === evidenceVersion;
  }
  function excludeLegacy(home: string) {
    const { workspace } = binding;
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
  function evidence(checked: Checked): Evidence {
    const policy = checked.currentPolicy();
    checkRegisteredTasks(root, policy);
    excludeLegacy(policy.policy.home);
    return { version: evidenceVersion, policy, origin: checked.origin };
  }
  function inspect(previous?: Evidence) {
    if (preparation === undefined) return;
    const checked = inspectHostPreparation(source, transcript, binding, preparation.readInput());
    requireContract(same(checked.scope.summary, binding.summary), conflict);
    if (previous !== undefined) {
      checkTaskPolicyExtension(previous.policy, checked.policy);
    }
    return checked;
  }
  // Remember every successfully observed extension, including on idempotent
  // operations. A later loss cannot be mistaken for the original policy.
  function refresh() {
    const { names, state } = load();
    requireContract(supported(state), conflict);
    const checked = inspect(state.preparation);
    if (checked === undefined) return;
    requireContract(state.receipt === null, revoked);
    const next = evidence(checked);
    if (!same(state.preparation, next)) append(names, { ...state, preparation: next });
    else requireContract(same(load().names, names), unknown);
    return checked.preview;
  }
  function check(state: State) {
    requireContract(state.receipt === null, revoked);
    requireContract(supported(state), conflict);
    requireContract(!state.mayHaveSent, unknown);
    requireContract(!existsSync(join(root, 'quiesced')), 'task-dispatch-quiesced');
    const observed = current(state);
    const snapshot = { ...observed.snapshot };
    const admission = controlRef(authorize(structuredClone(binding), observed));
    const consent = preparation?.consent();
    const checked = inspect(state.preparation);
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
      state.preparation = evidence(checked);
    }
    requireContract(same(current(state).snapshot, snapshot), unknown);
    requireContract(
      state.reservation === null || same(state.reservation.admission, admission),
      conflict,
    );
    return { admission, dispatch };
  }
  // Both the historical callback and the isolated SDK sender must win this
  // same decision. No recovery path can obtain the right to send it again.
  function decide<T extends PreparedAssignment | undefined>(
    startNonce: string,
    assign: (reservation: PreparedReservation, head: string) => T,
  ) {
    return deciding(() => {
      const { names, state } = load();
      const checked = check(state);
      requireContract(state.reservation?.startNonce === startNonce, conflict);
      const assignment = assign(state.reservation, names.at(-1)!);
      append(names, {
        ...state,
        mayHaveSent: true,
        ...(assignment === undefined ? {} : { assignment }),
      });
      return { ...checked, assignment };
    });
  }

  function trial(sender: TrialSender) {
    function read(startNonce: string) {
      const entry = load();
      const { state, decision, names, recorded } = entry;
      requireContract(
        !uncertain(entry) &&
          state.mayHaveSent &&
          decision !== undefined &&
          state.reservation?.startNonce === startNonce &&
          state.preparation?.version === evidenceVersion,
        unknown,
      );
      const { policy, scope } = state.preparation.policy;
      excludeLegacy(policy.home);
      trustedTaskBackendRegistration(policy, binding.workspace, scope.binding);
      const reserved = names[names.indexOf(decision) - 1]!;
      const assignment = preparedAssignment(sender, root, binding, state.reservation, reserved);
      requireContract(
        same(assignment, state.assignment) &&
          (state.origin === undefined || state.origin.decision === decision),
        conflict,
      );
      return { assignment, decision, recorded, origin: state.origin, names, state };
    }
    async function verify(
      open: () => TrialSender['client'],
      startNonce: string,
      candidate: string | undefined,
      record: boolean,
    ) {
      try {
        const before = read(startNonce);
        const runId = await verifyPreparedRun(
          open(),
          before.assignment,
          candidate ?? before.origin?.runId,
          before.origin !== undefined,
        );
        const finish = () => {
          const current = read(startNonce);
          const origin = { decision: before.decision, runId };
          requireContract(
            current.decision === before.decision &&
              (current.origin === undefined || same(current.origin, origin)),
            conflict,
          );
          const receipt =
            current.recorded ??
            (record ? append(current.names, { ...current.state, origin }) : null);
          return { ...origin, receipt, revoked: current.state.receipt !== null };
        };
        return record ? assigning(finish) : finish();
      } catch (cause) {
        throw new Error(unknown, { cause });
      }
    }
    return {
      send: (startNonce: string) =>
        withTrialClient(sender, async (open) => {
          const { assignment } = decide(startNonce, (reservation, head) => {
            const fixed = preparedAssignment(sender, root, binding, reservation, head);
            // Validate the dedicated transport before the durable decision.
            // A losing caller never even allocates a channel.
            open();
            return fixed;
          });
          try {
            const handle = await submitDispatch(
              open(),
              assignment.workflowType,
              assignment.options,
            );
            return await verify(open, startNonce, text(handle.firstExecutionRunId), false);
          } catch (cause) {
            throw new Error(unknown, { cause });
          }
        }),
      inspect: (startNonce: string, candidate?: string) =>
        withTrialClient(sender, (open) => verify(open, startNonce, candidate, false)),
      record: (startNonce: string, candidate?: string) =>
        withTrialClient(sender, (open) => verify(open, startNonce, candidate, true)),
    };
  }

  return {
    trial,
    // Only the host enrolling a known new preparation may initialize storage.
    // All resumed operations, including showing the preview, require the record.
    registerPreparation() {
      return deciding(() => {
        if (journal.exists()) refresh();
        else {
          requireContract(!existsSync(join(root, 'quiesced')), 'task-dispatch-quiesced');
          const checked = inspect();
          const observed = source.read(transcript);
          const initial = checked === undefined ? undefined : evidence(checked);
          if (initial !== undefined)
            checkPreparedStorage(initial.policy.policy.home, ownerOf(initial));
          requireUnpreparedTask(
            taskBackendHome(binding.workspace),
            target.projectId,
            target.taskId,
            checked === undefined
              ? undefined
              : { cardName: basename(checked.policy.scope.binding.card), origin: checked.origin },
          );
          mkdirSync(directory, { mode: 0o700 });
          syncDirectory(root);
          append([], {
            ...(initial === undefined ? {} : { preparation: initial }),
            binding,
            transcript,
            identity: observed.identity,
            prefix: stamp(observed.bytes),
            reservation: null,
            mayHaveSent: false,
            receipt: null,
          });
        }
        return { ...preview };
      });
    },
    preview() {
      return deciding(() => {
        return { ...preview, ...refresh() };
      });
    },
    reserve() {
      return deciding(() => {
        const { names, state } = load();
        const previous = state.preparation;
        const { admission, dispatch } = check(state);
        if (state.reservation !== null) {
          if (!same(previous, state.preparation)) append(names, state);
          else requireContract(same(load().names, names), unknown);
          return state.reservation.startNonce;
        }
        const startNonce = randomBytes(32).toString('hex');
        append(names, { ...state, reservation: { startNonce, admission, dispatch } });
        return startNonce;
      });
    },
    send<T>(
      startNonce: string,
      send: (
        nonce: string,
        admission: ArtifactRef,
        dispatch?: ReturnType<typeof check>['dispatch'],
      ) => T,
    ) {
      const { admission, dispatch } = decide(startNonce, (reservation) => {
        requireContract(
          reservation.dispatch === undefined || !trialQueue(reservation.dispatch.route.taskQueue),
          'task-dispatch-trial-required',
        );
        return undefined;
      });
      // Only this caller crossed the durable boundary. Never await transport under the lock.
      return dispatch === undefined
        ? send(startNonce, admission)
        : send(startNonce, admission, dispatch);
    },
    beginEffect<T>(startNonce: string, begin: () => T) {
      return locked(() => {
        const { state } = load();
        requireContract(
          supported(state) &&
            state.receipt === null &&
            state.assignment === undefined &&
            state.mayHaveSent &&
            state.reservation?.startNonce === startNonce,
          unknown,
        );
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
        const evidence = state.preparation;
        if (evidence?.version === evidenceVersion && uncertain(entry)) {
          // Do not fork the owner's chain from a possibly rolled-back head.
          // This independent receipt can only prohibit. Keep the original
          // measurement bound to it even if a later restore recovers a nonce.
          const detached = { ...receipt, mayHaveSent: state.mayHaveSent || null };
          const hash = journal.prohibit(names.at(-1)!, detached);
          independentTaskHold(
            evidence.policy.policy.home,
            ownerOf(evidence),
            names.at(-1)!,
            hash,
            true,
          );
        } else append(names, { ...state, receipt }, true);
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
    status(waitedMs: number | null) {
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
              receipt,
              hold: true,
              mayHaveSent: receipt?.mayHaveSent ?? (state.mayHaveSent || null),
              startNonce,
              message:
                revocationMessage(receipt, waitedMs, pending) +
                (receipt?.independentHold === false
                  ? ' Независимая отметка запрета не подтверждена. При восстановлении отправителя запрет можно потерять. Удерживайте писателей и повторите приём того же отзыва.'
                  : ' Записи назначения расходятся. Сохраните запрет и сверьте первичные сведения.'),
            };
          }
          const unsupported = !supported(state);
          const obsolete =
            state.preparation !== undefined && state.preparation.version !== evidenceVersion;
          const restriction = obsolete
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
            : obsolete
              ? 'Отправка не допущена.'
              : unsupported
                ? 'В совместимом режиме запуск ещё возможен.'
                : undefined;
          return {
            unknown: false,
            receipt,
            hold: receipt !== null || unsupported,
            mayHaveSent: state.mayHaveSent,
            startNonce: state.reservation?.startNonce ?? null,
            message: revocationMessage(receipt, waitedMs, pendingAction) + origin + restriction,
          };
        });
      } catch {
        return {
          unknown: true,
          receipt: null,
          hold: true,
          mayHaveSent: null,
          startNonce: null,
          message:
            revocationMessage(null, waitedMs) +
            ' Состояние хоста неизвестно. Удерживайте новые действия и сверьте запись без повторной отправки.',
        };
      }
    },
  };
}
