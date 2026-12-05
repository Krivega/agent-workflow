import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync } from 'node:fs';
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
  syncDirectory,
} from '../adapters/artifacts/files.js';
import {
  revocationMessage,
  revocationPreview,
  type StartScope,
} from '../client/taskStartRevocation.js';
import type { ArtifactRef } from '../contracts/preparation.js';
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
  requireUnpreparedTask,
  taskBackendHome,
  trustedTaskBackendRegistration,
  withTaskAssignmentLock,
} from '../adapters/project/taskBackend.js';
import {
  evidenceVersion,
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
import {
  hasHostPreparation,
  hostPreparationDirectory,
  withAdmissionLock,
  withPolicyAdmissionLock,
} from './taskDispatchLock.js';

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
  const journal = hostJournal(directory);
  const { timing } = journal;
  const preview = revocationPreview(binding);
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
        if (evidence?.version !== evidenceVersion) return;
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
            independentTaskHold(evidence.policy.policy.home, ownerOf(evidence), name, null, true);
          }
        }
      },
      prohibiting,
    );
    if (evidence?.version === evidenceVersion && !prohibiting) {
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
  function evidence(checked: Checked): Evidence {
    const policy = checked.currentPolicy();
    checkRegisteredTasks(root, policy);
    excludeLegacy(policy.policy.home, root, binding);
    return { version: evidenceVersion, policy, origin: checked.origin };
  }
  function inspect(previous?: Evidence, purpose: 'start' | 'retained' = 'start') {
    if (preparation === undefined) return;
    const checked = inspectHostPreparation(
      source,
      transcript,
      binding,
      preparation.readInput(),
      purpose,
    );
    requireContract(same(checked.scope.summary, binding.summary), conflict);
    if (previous !== undefined) {
      checkTaskPolicyExtension(previous.policy, checked.policy);
    }
    return checked;
  }
  // Remember every successfully observed extension, including on idempotent
  // operations. A later loss cannot be mistaken for the original policy.
  function refresh(purpose: 'start' | 'retained' = 'start') {
    const entry = load();
    const { names, state } = entry;
    requireContract(supported(state), conflict);
    const checked = inspect(state.preparation, state.mayHaveSent ? 'retained' : purpose);
    if (checked === undefined) return;
    requireContract(state.receipt === null, revoked);
    const next = evidence(checked);
    if (!same(state.preparation, next)) {
      checkRetainedReport(directory, entry);
      append(names, { ...state, preparation: next });
    } else checkRetainedReport(directory, checkedHead(names));
    return checked.preview;
  }
  function check(entry: ReturnType<typeof load>) {
    const { state } = entry;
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
    if (checked !== undefined) checkRetainedReport(directory, entry);
    return { admission, dispatch, preview: checked?.preview };
  }
  // Both the historical callback and the isolated SDK sender must win this
  // same decision. No recovery path can obtain the right to send it again.
  function decide<T extends PreparedAssignment | undefined>(
    startNonce: string,
    assign: (reservation: PreparedReservation, head: string) => T,
  ) {
    return deciding(() => {
      const entry = load();
      const { names, state } = entry;
      const checked = check(entry);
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
        entry.consistent &&
          !uncertain(entry) &&
          state.mayHaveSent &&
          decision !== undefined &&
          state.reservation?.startNonce === startNonce &&
          state.preparation?.version === evidenceVersion,
        unknown,
      );
      const { policy, scope } = state.preparation.policy;
      excludeLegacy(policy.home, root, binding);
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
            (record ? append(current.names, { ...current.state, origin }, 'record') : null);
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
            sender.checkQueues();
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

  const admission = {
    trial,
    // Only the host enrolling a known new preparation may initialize storage.
    // All resumed operations, including showing the preview, require the record.
    registerPreparation() {
      return enrolling((checkLock) => {
        if (journal.exists()) refresh();
        else {
          requireContract(!existsSync(join(root, 'quiesced')), 'task-dispatch-quiesced');
          const checked = inspect();
          const observed = source.read(transcript);
          const initial = checked === undefined ? undefined : evidence(checked);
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
    },
    preview() {
      return deciding(() => {
        return { ...preview, ...refresh() };
      });
    },
    reserve() {
      return deciding(() => {
        const entry = load();
        const { names, state } = entry;
        const previous = state.preparation;
        const { admission, dispatch, preview } = check(entry);
        if (state.reservation !== null) {
          if (!same(previous, state.preparation)) append(names, state);
          else {
            const current = checkedHead(names);
            if (preview !== undefined) checkRetainedReport(directory, current);
          }
          return state.reservation.startNonce;
        }
        if (preview !== undefined) state.report = retainStartMessages(directory, preview);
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
      return deciding(() => {
        const entry = load();
        const { state } = entry;
        requireContract(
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
          const obsolete =
            state.preparation !== undefined && state.preparation.version !== evidenceVersion;
          let missingReport = false;
          if (state.preparation?.version === evidenceVersion) {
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
    return answerRevocation(pipes, (request) => {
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
          status.message,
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
