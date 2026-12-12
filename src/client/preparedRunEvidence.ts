import { lstatSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { Client, Connection } from '@temporalio/client';
import proto from '@temporalio/proto';
import { digest, readPrivateFile } from '../adapters/artifacts/files.js';
import { parsePrivateTlsFiles, temporalClientTls } from './taskDispatch.js';
import type { ArtifactRef } from '../contracts/preparation.js';
import type { PreparedWithdrawal } from '../contracts/preparedWithdrawal.js';
import {
  checkedWithdrawalIntent,
  matches,
  onlyAttributes,
  withdrawalDelivery,
} from './preparedWithdrawal.js';
import { object, requireContract, text } from '../contracts/project.js';
import { reportAvailability, reportAvailabilityWindow } from '../policy/reportAvailability.js';
import {
  type State,
  type PreparedAssignment,
  assignedInstance,
  excludeLegacy,
  runEvidenceVersion,
  fixedAssignment,
  trialQueue,
  reservedDispatch,
} from './preparedTaskJournal.js';
import {
  inspectStartMaterials,
  checkReportParent,
  protectedPath,
  stamp,
  storedStartReport,
} from './storedStartReport.js';

const unknown = 'task-dispatch-events-unknown';
const { HistoryEvent } = proto.temporal.api.history.v1;
const { EventType: E, WorkflowExecutionStatus: S, RetryState: R } = proto.temporal.api.enums.v1;
type Event = Parameters<typeof HistoryEvent.encode>[0];
const endings = [
  [
    E.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED,
    'workflowExecutionCompletedEventAttributes',
    S.WORKFLOW_EXECUTION_STATUS_COMPLETED,
    'COMPLETED',
  ],
  [
    E.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED,
    'workflowExecutionFailedEventAttributes',
    S.WORKFLOW_EXECUTION_STATUS_FAILED,
    'FAILED',
  ],
  [
    E.EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED,
    'workflowExecutionCanceledEventAttributes',
    S.WORKFLOW_EXECUTION_STATUS_CANCELED,
    'CANCELED',
  ],
  [
    E.EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED,
    'workflowExecutionTerminatedEventAttributes',
    S.WORKFLOW_EXECUTION_STATUS_TERMINATED,
    'TERMINATED',
  ],
  [
    E.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT,
    'workflowExecutionTimedOutEventAttributes',
    S.WORKFLOW_EXECUTION_STATUS_TIMED_OUT,
    'TIMED_OUT',
  ],
] as const;

export function timestamp(value: Event['eventTime']) {
  requireContract(value != null, unknown);
  const seconds = String(value.seconds),
    nanos = value.nanos;
  requireContract(
    /^(0|[1-9][0-9]{0,11})$/u.test(seconds) &&
      Number(seconds) <= 253402300799 &&
      typeof nanos === 'number' &&
      Number.isInteger(nanos) &&
      nanos >= 0 &&
      nanos < 1e9,
    unknown,
  );
  return { seconds, nanos };
}

export function endingTimestamp(began: ReturnType<typeof timestamp>, end: Event['eventTime']) {
  const time = timestamp(end);
  requireContract(
    Number(time.seconds) > Number(began.seconds) ||
      (time.seconds === began.seconds && time.nanos >= began.nanos),
    unknown,
  );
  return time;
}

function checkJournalFiles(directory: string, names: string[]) {
  protectedPath(directory, 'report');
  for (const name of names) protectedPath(join(directory, name), 'file');
  protectedPath(directory + '.head', 'file');
}

function confirmedTerms(summary: string) {
  const content = object(JSON.parse(summary) as unknown);
  return (
    content.kind === 'host-start-preparation/2' &&
    same(object(content.summary).reportAvailability, reportAvailability)
  );
}

// The reservation pins the reader's registration. The sender's certificate
// identifies the original writer and need not grant access to the reader.
// Resolve secrets only for a live operation so retained events stay readable.
export function preparedReadOptions({
  route,
  instance,
}: {
  route: ReturnType<typeof reservedDispatch>['route'];
  instance: ReturnType<typeof assignedInstance>;
}) {
  const options = {
    address: route.address,
    interceptors: [],
    channelArgs: { 'grpc.enable_retries': 0 },
  };
  if (instance === undefined) return options;
  const tls = temporalClientTls(parsePrivateTlsFiles(route.registration.temporalReadTls));
  requireContract(digest(tls.serverRootCACertificate) === instance.caSha256, unknown);
  return { ...options, tls };
}

export async function withPreparedReader<T>(
  assignment: PreparedAssignment,
  options: ReturnType<typeof preparedReadOptions>,
  inspect: (client: Client, connection: Connection) => Promise<T>,
) {
  const connection = Connection.lazy(options);
  try {
    const client = new Client({
      connection,
      namespace: assignment.route.namespace,
      identity: assignment.sender.identity,
    });
    return await inspect(client, connection);
  } finally {
    await connection.close();
  }
}

// Delivery needs the original assignment and its independent pins even
// when a local copy of the owner's report has been lost.
export function recordedAssignment(
  workspace: string,
  projectId: string,
  taskId: string,
  receipt: string,
) {
  const stored = storedStartReport(workspace, projectId, taskId);
  const { directory, entry, owner } = stored;
  const { state, names, decision, recorded } = entry;
  const { assignment, reservation, origin, binding } = state;
  checkReportParent(directory);
  excludeLegacy(stored.home, dirname(directory), binding);
  requireContract(
    entry.detached === null &&
      owner.projectId === projectId &&
      owner.taskId === taskId &&
      binding.target.workflowId === 'aw/task/' + projectId + '/' + taskId &&
      decision !== undefined &&
      recorded === text(receipt) &&
      names.indexOf(recorded) > names.indexOf(decision) &&
      origin?.decision === decision &&
      state.mayHaveSent &&
      assignment !== undefined &&
      reservation !== null,
    unknown,
  );
  const { route } = reservedDispatch(reservation);
  const sender = {
    directory: dirname(directory),
    identity: route.taskQueue,
    fingerprint: assignment.sender.fingerprint,
  };
  requireContract(
    /^127\.0\.0\.1:[0-9]+$/u.test(route.address) &&
      trialQueue(route.taskQueue) &&
      same(
        assignment,
        fixedAssignment(sender, binding, reservation, text(names[names.indexOf(decision) - 1])),
      ),
    unknown,
  );
  checkJournalFiles(directory, names);
  return {
    ...stored,
    readRoute: { route, instance: assignedInstance(state.preparation!.version, reservation) },
    origin: { assignment, decision, receipt, runId: text(origin.runId) },
    root: directory + '.events',
  };
}
export function recordedRun(workspace: string, projectId: string, taskId: string, receipt: string) {
  const run = recordedAssignment(workspace, projectId, taskId, receipt);
  const { events } = run.entry.state;
  // After first capture the independently pinned terms survive loss of the
  // report texts. Surface that loss separately from execution provenance.
  let startReportAvailable = true;
  try {
    startReportAvailable = confirmedTerms(run.report().summary);
  } catch {
    startReportAvailable = false;
  }
  requireContract(
    events === undefined ? startReportAvailable : same(events.terms, reportAvailability),
    unknown,
  );
  return { ...run, startReportAvailable };
}
type Origin = ReturnType<typeof recordedRun>['origin'];

function verifyPair(origin: Origin, first: Event, last: Event | null) {
  const { assignment, runId } = origin;
  const start = first.workflowExecutionStartedEventAttributes;
  requireContract(
    first.eventType === E.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED &&
      String(first.eventId) === '1' &&
      onlyAttributes(first, 'workflowExecutionStartedEventAttributes') &&
      start?.workflowId === assignment.options.workflowId &&
      start.workflowType?.name === assignment.workflowType &&
      start.taskQueue?.name === assignment.route.taskQueue &&
      start.identity === assignment.sender.identity &&
      start.firstExecutionRunId === runId &&
      start.originalExecutionRunId === runId &&
      !start.continuedExecutionRunId &&
      !start.initiator &&
      start.attempt === 1 &&
      !start.cronSchedule &&
      start.retryPolicy == null &&
      start.parentWorkflowExecution == null &&
      start.input?.payloads?.length === 1 &&
      matches(start.input.payloads[0], assignment.options.args[0]) &&
      matches(start.memo?.fields?.agentWorkflowDispatch, assignment.startNonce),
    unknown,
  );
  const began = timestamp(first.eventTime);
  if (last === null) return { began, end: null };
  const ending = endings.find(([type]) => type === last.eventType);
  requireContract(
    ending !== undefined &&
      String(last.eventId).match(/^[1-9][0-9]*$/u) !== null &&
      Number(last.eventId) > 1,
    unknown,
  );
  const attributes = last[ending[1]];
  requireContract(
    attributes != null &&
      onlyAttributes(last, ending[1]) &&
      !('newExecutionRunId' in attributes && attributes.newExecutionRunId) &&
      !('retryState' in attributes && attributes.retryState === R.RETRY_STATE_IN_PROGRESS),
    unknown,
  );
  const time = endingTimestamp(began, last.eventTime);
  return {
    began,
    end: { status: ending[3], code: ending[2], eventId: String(last.eventId), time },
  };
}

function boundary(event: Event) {
  return (
    event.eventType === E.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED ||
    event.workflowExecutionStartedEventAttributes != null ||
    event.eventType === E.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW ||
    event.workflowExecutionContinuedAsNewEventAttributes != null ||
    endings.some(([type, key]) => event.eventType === type || event[key] != null)
  );
}

function encode(event: Event) {
  return Buffer.from(HistoryEvent.encode(event).finish());
}

// Also usable when reconciling a retained receipt with partial live data.
// A positive Reset signal overrides a lagging list and an unrelated latest Run.
export function requireUnresetDescription(
  raw: proto.temporal.api.workflowservice.v1.IDescribeWorkflowExecutionResponse,
) {
  const extra = raw.workflowExtendedInfo;
  requireContract(!extra?.resetRunId && extra?.lastResetTime == null, unknown);
}

export function requireUnresetHistory(events: readonly Event[]) {
  for (const event of events) {
    const failure = event.workflowTaskFailedEventAttributes;
    if (failure == null) continue;
    requireContract(
      failure.cause !==
        proto.temporal.api.enums.v1.WorkflowTaskFailedCause
          .WORKFLOW_TASK_FAILED_CAUSE_RESET_WORKFLOW &&
        !failure.baseRunId &&
        !failure.newRunId &&
        String(failure.forkEventVersion ?? 0) === '0',
      unknown,
    );
  }
}

// Visibility can lag. Use it only to discover contradictions in addition
// to the current Run. A later independent root never replaces the receipt.
async function excludeRelatedRuns(
  client: Client,
  origin: Origin,
  selected: proto.temporal.api.workflow.v1.IWorkflowExecutionInfo,
) {
  const { workflowId } = origin.assignment.options;
  const { raw } = await client.workflow.getHandle(workflowId).describe();
  const latest = raw.workflowExecutionInfo;
  requireContract(latest?.execution?.workflowId === workflowId, unknown);
  if (latest.execution.runId === origin.runId) {
    requireUnresetDescription(raw);
    requireContract(
      latest.firstRunId === origin.runId &&
        latest.status === selected.status &&
        same(latest.closeTime, selected.closeTime) &&
        same(latest.startTime, selected.startTime) &&
        String(latest.historyLength) === String(selected.historyLength),
      unknown,
    );
  }
  const candidates = new Set([text(latest.execution.runId)]);
  for await (const item of client.workflow.list({ query: "WorkflowId = '" + workflowId + "'" })) {
    requireContract(item.workflowId === workflowId, unknown);
    candidates.add(text(item.runId));
  }
  candidates.delete(origin.runId);
  for (const runId of candidates) {
    const handle = client.workflow.getHandle(workflowId, runId, { followRuns: false });
    const info = (await handle.describe()).raw.workflowExecutionInfo;
    requireContract(
      selected.closeTime != null &&
        info?.execution?.workflowId === workflowId &&
        info.execution.runId === runId &&
        info.firstRunId !== origin.runId,
      unknown,
    );
    const root = text(info.firstRunId);
    const candidate = (await handle.fetchHistory()).events?.[0];
    requireContract(
      candidate?.workflowExecutionStartedEventAttributes?.firstExecutionRunId === root,
      unknown,
    );
    const first =
      root === runId
        ? candidate
        : (await client.workflow.getHandle(workflowId, root, { followRuns: false }).fetchHistory())
            .events?.[0];
    const start = first?.workflowExecutionStartedEventAttributes;
    requireContract(
      first?.eventType === E.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED &&
        String(first.eventId) === '1' &&
        onlyAttributes(first, 'workflowExecutionStartedEventAttributes') &&
        start?.workflowId === workflowId &&
        start.firstExecutionRunId === root &&
        start.originalExecutionRunId === root &&
        !start.continuedExecutionRunId,
      unknown,
    );
  }
  return raw;
}

async function observeHistory(client: Client, run: ReturnType<typeof recordedRun>) {
  const { origin } = run;
  const { assignment, runId } = origin;
  const { workflowId } = assignment.options;
  const handle = client.workflow.getHandle(workflowId, runId, { followRuns: false });
  const { events } = await handle.fetchHistory();
  const { raw } = await handle.describe();
  const pair = await verifyLiveEvents(
    client,
    origin,
    events,
    raw,
    checkedWithdrawalIntent(run.entry.state),
    run.entry.state.firstAdmission,
  );
  checkRecordedEvents(run, pair);
  return { pair, events };
}

export async function observePreparedRun(client: Client, run: ReturnType<typeof recordedRun>) {
  const { pair } = await observeHistory(client, run);
  return pair;
}

function firstAdmissionPrefix(events: Event[]) {
  requireContract(withdrawalDelivery(events, undefined) === 'absent', unknown);
  const bytes = proto.temporal.api.history.v1.History.encode({ events }).finish();
  return { lastEventId: events.length, sha256: digest(bytes) };
}

export function checkAdmissionPrefix(events: readonly Event[], admission: State['firstAdmission']) {
  if (!admission) return;
  const { history } = admission;
  requireContract(
    same(firstAdmissionPrefix(events.slice(0, history.lastEventId)), history),
    unknown,
  );
}

// Recheck under the admission locks. An uncommitted observation could contain
// contradictory evidence, even when the start event still matches.
export function checkFirstAdmissionArchive(run: ReturnType<typeof recordedRun>, member = false) {
  const { state } = run.entry;
  requireContract(
    run.readRoute.instance !== undefined &&
      run.startReportAvailable &&
      state.receipt === null &&
      (member ? state.firstAdmission?.executors !== undefined : state.firstAdmission === undefined),
    unknown,
  );
  if (state.events === undefined) {
    requireContract(!lstatSync(run.root, { throwIfNoEntry: false }), unknown);
  } else {
    requireContract(retainedPair(run).end === null, unknown);
  }
}

// This proves only the observed prefix. The host excludes concurrent writers
// and rechecks the local pins and authority before consuming the first grant.
export async function verifyFirstAdmissionHistory(
  run: ReturnType<typeof recordedRun>,
  deadline: Date,
  member = false,
) {
  checkFirstAdmissionArchive(run, member);
  const options = preparedReadOptions(run.readRoute);
  return withPreparedReader(run.origin.assignment, options, (client, connection) =>
    connection.withDeadline(deadline, async () => {
      async function read() {
        const { pair, events } = await observeHistory(client, run);
        requireContract(pair.status === 'RUNNING' && !pair.pendingWork && events != null, unknown);
        return firstAdmissionPrefix(events);
      }
      const history = await read();
      requireContract(same(history, await read()), unknown);
      return history;
    }),
  );
}

// A Workflow completion cannot exclude a host action after durable admission.
function endedDelivery(admission: State['firstAdmission']) {
  return admission ? ('run-ended-after-admission' as const) : ('held-run-ended' as const);
}

export async function verifyLiveEvents(
  client: Client,
  origin: Origin,
  events: readonly Event[] | null | undefined,
  raw: proto.temporal.api.workflowservice.v1.IDescribeWorkflowExecutionResponse,
  expected: PreparedWithdrawal | undefined,
  admission: State['firstAdmission'],
) {
  const { assignment, runId } = origin;
  const { workflowId } = assignment.options;
  requireUnresetDescription(raw);
  const info = raw.workflowExecutionInfo;
  requireContract(
    events != null &&
      events.length > 0 &&
      events.every((e, i) => String(e.eventId) === String(i + 1)) &&
      info?.execution?.workflowId === workflowId &&
      info.execution.runId === runId &&
      info.firstRunId === runId &&
      info.type?.name === assignment.workflowType &&
      info.taskQueue === assignment.route.taskQueue &&
      String(info.historyLength) === String(events.length),
    unknown,
  );
  requireUnresetHistory(events);
  checkAdmissionPrefix(events, admission);
  const open = info.status === S.WORKFLOW_EXECUTION_STATUS_RUNNING;
  const first = events[0]!,
    last = open ? null : events.at(-1)!;
  requireContract(!events.slice(1, open ? events.length : -1).some(boundary), unknown);
  const { began, end } = verifyPair(origin, first, last);
  requireContract(
    same(timestamp(info.startTime), began) &&
      (end === null
        ? info.closeTime == null
        : info.status === end.code && same(timestamp(info.closeTime), end.time)),
    unknown,
  );
  const latest = await excludeRelatedRuns(client, origin, info);
  const pendingWork = [raw, latest].some((description) =>
    [
      description.pendingActivities,
      description.pendingChildren,
      description.pendingNexusOperations,
      description.callbacks,
    ].some((items) => items != null && items.length !== 0),
  );
  const delivery = expected ? withdrawalDelivery(events, expected) : ('absent' as const);
  return {
    delivery: delivery === 'held-run-ended' ? endedDelivery(admission) : delivery,
    pendingWork,
    // Two observations may span more Workflow Tasks. They must still
    // agree on the entire prefix that established receipt of the signal.
    receivedPrefix:
      delivery === 'received'
        ? events
            .slice(
              0,
              events.findIndex(
                (event) => event.eventType === E.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED,
              ) + 1,
            )
            .map(encode)
        : undefined,
    heldHistory: delivery === 'held-run-ended' ? events.slice(1, -1).map(encode) : undefined,
    status: end?.status ?? ('RUNNING' as const),
    start: encode(first),
    end: last === null ? null : encode(last),
    closure:
      end === null
        ? null
        : {
            status: info.status!,
            historyLength: String(info.historyLength),
            closeTime: timestamp(info.closeTime),
          },
  };
}

export function readEvent(root: string, ref: ArtifactRef) {
  requireContract(/^[a-f0-9]{64}$/u.test(ref.sha256), unknown);
  const path = join(root, ref.sha256);
  protectedPath(path, 'file');
  const bytes = readPrivateFile(path);
  requireContract(same(stamp(bytes), ref), unknown);
  const event = HistoryEvent.decode(bytes);
  requireContract(encode(event).equals(bytes), unknown);
  return event;
}

type LivePair = Awaited<ReturnType<typeof verifyLiveEvents>>;
type ReportEvents = Pick<LivePair, 'start' | 'heldHistory' | 'end' | 'closure'>;

function eventRefs(refs: NonNullable<State['events']>) {
  return [refs.start, ...(refs.heldHistory ?? []), ...(refs.end === null ? [] : [refs.end])];
}

// Live history must agree with the pins even when the archive is unavailable.
export function checkPinnedObservation(run: ReturnType<typeof recordedAssignment>, pair: LivePair) {
  const prior = run.entry.state.events;
  if (prior === undefined) return;
  requireContract(prior.version === runEvidenceVersion, unknown);
  matchPinned(prior, pair);
}

// Capture also requires all previously committed local bytes.
export function checkRecordedEvents(run: ReturnType<typeof recordedRun>, pair: LivePair) {
  checkPinnedObservation(run, pair);
  const prior = run.entry.state.events;
  if (prior === undefined) return;
  protectedPath(run.root, 'report');
  for (const ref of eventRefs(prior)) readEvent(run.root, ref);
}

function matchPinned(prior: NonNullable<State['events']>, pair: ReportEvents) {
  requireContract(
    same(prior.start, stamp(pair.start)) &&
      (prior.end === null
        ? prior.closure === null
        : pair.end !== null &&
          same(prior.heldHistory, pair.heldHistory?.map(stamp)) &&
          same(prior.end, stamp(pair.end)) &&
          same(prior.closure, pair.closure)),
    unknown,
  );
}

export function retainedPair(run: ReturnType<typeof recordedRun>): ReturnType<typeof verifyPair> & {
  firstAdmission?: 'recorded';
  delivery?: ReturnType<typeof endedDelivery>;
} {
  const { entry, origin, root } = run;
  const refs = entry.state.events;
  requireContract(refs?.version === runEvidenceVersion && refs.receipt === origin.receipt, unknown);
  protectedPath(root, 'report');
  const names = eventRefs(refs).map((ref) => ref.sha256);
  requireContract(same(readdirSync(root).sort(), names.sort()), unknown);
  const first = readEvent(root, refs.start);
  const last = refs.end === null ? null : readEvent(root, refs.end);
  const verified = {
    ...verifyPair(origin, first, last),
    ...(entry.state.firstAdmission && { firstAdmission: 'recorded' as const }),
  };
  const { end } = verified;
  requireContract(
    same(
      refs.closure,
      end === null ? null : { status: end.code, historyLength: end.eventId, closeTime: end.time },
    ),
    unknown,
  );
  if (!refs.heldHistory) return verified;
  const intent = checkedWithdrawalIntent(entry.state);
  requireContract(intent && last, unknown);
  const events = [first, ...refs.heldHistory.map((ref) => readEvent(root, ref)), last];
  requireUnresetHistory(events);
  checkAdmissionPrefix(events, entry.state.firstAdmission);
  requireContract(withdrawalDelivery(events, intent) === 'held-run-ended', unknown);
  return { ...verified, delivery: endedDelivery(entry.state.firstAdmission) };
}

function minimumWindow(time: { seconds: string; nanos: number }, nowMs: number) {
  const earliest = Number(time.seconds) * 1000 + Math.ceil(time.nanos / 1e6);
  return reportAvailabilityWindow(earliest, nowMs);
}

// The caller rechecks registration and both inventories after the live reads.
// A missing local copy cannot excuse a mismatch with a journal commitment.
export function ownerReport(
  directory: string,
  entry: ReturnType<typeof recordedRun>['entry'],
  pair: ReportEvents,
  nowMs: number,
) {
  checkJournalFiles(directory, entry.names);
  const { state, eventsConsistent, reportConsistent } = entry;
  requireContract(eventsConsistent, unknown);
  const prior = state.events;
  const issues = [
    'Полный отчёт с приложением недоступен. Окончательное закрытие задачи не подтверждено.',
  ];
  const materials = inspectStartMaterials(directory, entry);
  if (!reportConsistent || !materials.complete)
    issues.push('Материалы подготовки неполны или недоступны.');
  let terms = materials.summary !== null && confirmedTerms(materials.summary);
  if (prior === undefined) issues.push('Первичные события исполнения не закреплены.');
  else {
    requireContract(
      (prior.version === 1 || prior.version === runEvidenceVersion) &&
        same(prior.terms, reportAvailability),
      unknown,
    );
    matchPinned(prior, pair);
    requireContract(materials.summary === null || terms, unknown);
    terms = true;
    if (prior.version === 1)
      issues.push(
        'Запись версии 1 не подтверждает проверку Reset при закреплении. Сейчас проверена живая история.',
      );
    if (prior.end === null && pair.end !== null)
      issues.push('Окончание исполнения ещё не закреплено.');
    try {
      const root = directory + '.events';
      protectedPath(root, 'report');
      const refs = eventRefs(prior);
      for (const ref of refs) readEvent(root, ref);
      requireContract(readdirSync(root).length === refs.length, unknown);
    } catch {
      issues.push('Сохранённые события неполны или повреждены.');
    }
  }
  if (!terms) issues.push('Согласованный срок выдачи не подтверждён.');
  const executionEnd = pair.closure?.closeTime ?? null;
  return {
    complete: false,
    issues,
    executionEnd,
    availability: terms
      ? {
          ...reportAvailability,
          guarantee: reportAvailabilityWindow(null, nowMs),
          explanation:
            'Окончательное закрытие всей задачи не подтверждено. Обязательство остаётся открытым. Конец исполнения даёт только нижнюю границу срока выдачи в миллисекундах Unix включительно.',
          minimumWindow: executionEnd === null ? null : minimumWindow(executionEnd, nowMs),
        }
      : null,
  } as const;
}

// No whole-task closure contract exists for this protocol. Even after the
// earliest possible deadline, keep the obligation open pending reconciliation.
export function readPreparedRetention(
  workspace: string,
  projectId: string,
  taskId: string,
  receipt: string,
  nowMs: number,
) {
  const hold = { retain: true, guarantee: reportAvailabilityWindow(null, nowMs) } as const;
  try {
    const run = recordedRun(workspace, projectId, taskId, receipt);
    const { began, end, delivery, firstAdmission } = retainedPair(run);
    const identity = {
      startReportAvailable: run.startReportAvailable,
      ...(firstAdmission && { firstAdmission }),
      receipt,
      decision: run.origin.decision,
      runId: run.origin.runId,
      began,
    };
    if (end === null)
      return { ...hold, ...identity, status: 'started', minimumWindow: null } as const;
    return {
      ...hold,
      ...identity,
      status: 'ended',
      ...(delivery && { delivery }),
      end,
      minimumWindow: minimumWindow(end.time, nowMs),
    } as const;
  } catch {
    return { ...hold, status: 'unknown', minimumWindow: null } as const;
  }
}
