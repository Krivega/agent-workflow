import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import type { Client } from '@temporalio/client';
import { defaultPayloadConverter } from '@temporalio/common';
import proto from '@temporalio/proto';
import { readPrivateFile } from '../adapters/artifacts/files.js';
import type { ArtifactRef } from '../contracts/preparation.js';
import { object, requireContract, text } from '../contracts/project.js';
import { reportAvailability, reportAvailabilityWindow } from '../policy/reportAvailability.js';
import {
  excludeLegacy,
  runEvidenceVersion,
  fixedAssignment,
  trialQueue,
  reservedDispatch,
} from './preparedTaskJournal.js';
import { checkReportParent, protectedPath, stamp, storedStartReport } from './storedStartReport.js';

const unknown = 'task-dispatch-events-unknown';
const { HistoryEvent } = proto.temporal.api.history.v1;
const { Payload } = proto.temporal.api.common.v1;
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

function timestamp(value: Event['eventTime']) {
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

export function recordedRun(workspace: string, projectId: string, taskId: string, receipt: string) {
  const stored = storedStartReport(workspace, projectId, taskId);
  const { directory, entry, owner, report } = stored;
  const { state, names, decision, recorded } = entry;
  const { assignment, reservation, origin, binding } = state;
  checkReportParent(directory);
  excludeLegacy(stored.home, dirname(directory), binding);
  // After first capture the independently pinned terms survive loss of the
  // report texts. Surface that loss separately from execution provenance.
  let startReportAvailable = true;
  try {
    const content = object(JSON.parse(report().summary) as unknown);
    requireContract(
      content.kind === 'host-start-preparation/2' &&
        same(object(content.summary).reportAvailability, reportAvailability),
      unknown,
    );
  } catch {
    startReportAvailable = false;
  }
  requireContract(
    (state.events === undefined
      ? startReportAvailable
      : same(state.events.terms, reportAvailability)) &&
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
  protectedPath(directory, 'report');
  for (const name of names) protectedPath(join(directory, name), 'file');
  protectedPath(directory + '.head', 'file');
  return {
    ...stored,
    startReportAvailable,
    origin: { assignment, decision, receipt, runId: text(origin.runId) },
    root: directory + '.events',
  };
}
type Origin = ReturnType<typeof recordedRun>['origin'];

function matches(payload: Parameters<typeof Payload.encode>[0] | undefined, value: unknown) {
  return (
    payload !== undefined &&
    Buffer.from(Payload.encode(payload).finish()).equals(
      Payload.encode(defaultPayloadConverter.toPayload(value)).finish(),
    )
  );
}

function onlyAttributes(event: Event, key: string) {
  return same(
    Object.keys(event).filter(
      (name) => name.endsWith('EventAttributes') && Reflect.get(event, name) != null,
    ),
    [key],
  );
}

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
  const time = timestamp(last.eventTime);
  requireContract(
    Number(time.seconds) > Number(began.seconds) ||
      (time.seconds === began.seconds && time.nanos >= began.nanos),
    unknown,
  );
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
}

export async function observePreparedRun(client: Client, run: ReturnType<typeof recordedRun>) {
  const { origin } = run;
  const { assignment, runId } = origin;
  const { workflowId } = assignment.options;
  const handle = client.workflow.getHandle(workflowId, runId, { followRuns: false });
  const { events } = await handle.fetchHistory();
  const { raw } = await handle.describe();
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
  await excludeRelatedRuns(client, origin, info);
  const pair = {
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
  checkRecordedEvents(run, pair);
  return pair;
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

// A live observation may add the end but can never replace a pinned prefix.
// Check again under the writer locks since another capture may have advanced.
export function checkRecordedEvents(
  run: ReturnType<typeof recordedRun>,
  pair: {
    start: Buffer;
    end: Buffer | null;
    closure: NonNullable<typeof run.entry.state.events>['closure'];
  },
) {
  const prior = run.entry.state.events;
  if (prior === undefined) return;
  protectedPath(run.root, 'report');
  readEvent(run.root, prior.start);
  if (prior.end !== null) readEvent(run.root, prior.end);
  requireContract(
    prior.version === runEvidenceVersion &&
      same(prior.start, stamp(pair.start)) &&
      (prior.end === null
        ? prior.closure === null
        : pair.end !== null &&
          same(prior.end, stamp(pair.end)) &&
          same(prior.closure, pair.closure)),
    unknown,
  );
}

export function retainedPair(run: ReturnType<typeof recordedRun>) {
  const { entry, origin, root } = run;
  const refs = entry.state.events;
  requireContract(refs?.version === runEvidenceVersion && refs.receipt === origin.receipt, unknown);
  protectedPath(root, 'report');
  const names = [refs.start.sha256];
  if (refs.end !== null) names.push(refs.end.sha256);
  requireContract(same(readdirSync(root).sort(), names.sort()), unknown);
  const verified = verifyPair(
    origin,
    readEvent(root, refs.start),
    refs.end === null ? null : readEvent(root, refs.end),
  );
  const { end } = verified;
  requireContract(
    same(
      refs.closure,
      end === null ? null : { status: end.code, historyLength: end.eventId, closeTime: end.time },
    ),
    unknown,
  );
  return verified;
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
    const { began, end } = retainedPair(run);
    const identity = {
      startReportAvailable: run.startReportAvailable,
      receipt,
      decision: run.origin.decision,
      runId: run.origin.runId,
      began,
    };
    if (end === null)
      return { ...hold, ...identity, status: 'started', minimumWindow: null } as const;
    const earliest = Number(end.time.seconds) * 1000 + Math.ceil(end.time.nanos / 1e6);
    return {
      ...hold,
      ...identity,
      status: 'ended',
      end,
      minimumWindow: reportAvailabilityWindow(earliest, nowMs),
    } as const;
  } catch {
    return { ...hold, status: 'unknown', minimumWindow: null } as const;
  }
}
