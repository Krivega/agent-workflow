import { isDeepStrictEqual as same } from 'node:util';
import proto from '@temporalio/proto';
import { digest } from '../adapters/artifacts/files.js';
import { independentTaskHold } from '../adapters/project/taskBackend.js';
import {
  preparedSuccessorCheckpoint,
  preparedTransferSignal,
  preparedSuccessorWithdrawalSignal,
} from '../contracts/preparedSuccessor.js';
import { requireContract } from '../contracts/project.js';
import { activePreparedRoute } from './preparedActiveRoute.js';
import { inspectPreparedExecutorStops } from './preparedExecutorStops.js';
import {
  checkAdmissionPrefix,
  checkPinnedObservation,
  preparedReadOptions,
  recordedAssignment,
  verifyLiveEvents,
  withPreparedReader,
} from './preparedRunEvidence.js';
import { verifyPreparedSuccessor } from './preparedSuccessor.js';
import {
  preparedChildWithdrawal,
  preparedTransfer,
  runEvidenceVersion,
} from './preparedTaskJournal.js';
import { stamp } from './storedStartReport.js';
import { preparedSignalDelivery } from './preparedWithdrawal.js';

export type PreparedRunKey = [
  workspace: string,
  projectId: string,
  taskId: string,
  receipt: string,
];
const unknown = 'task-prepared-successor-unknown';

function historyDigest(events: readonly proto.temporal.api.history.v1.IHistoryEvent[]) {
  return digest(proto.temporal.api.history.v1.History.encode({ events: [...events] }).finish());
}
export function sameClosedRoot(
  expected: readonly proto.temporal.api.history.v1.IHistoryEvent[],
  current: readonly proto.temporal.api.history.v1.IHistoryEvent[],
) {
  requireContract(historyDigest(expected) === historyDigest(current), unknown);
}

export function successorSource(key: PreparedRunKey) {
  const run = recordedAssignment(...key);
  const { entry, origin } = run;
  const { state } = entry;
  const transfer = preparedTransfer(state);
  requireContract(state.firstAdmission!.receipt === origin.receipt, unknown);
  activePreparedRoute(key[0], state.preparation!, state.reservation!);
  const options = preparedReadOptions(run.readRoute);
  requireContract('tls' in options, unknown);
  if (state.receipt !== null)
    requireContract(independentTaskHold(run.home, run.owner, entry.names, null, false), unknown);
  return { run, transfer, options };
}

type Source = ReturnType<typeof successorSource>;
export function sameSuccessorSource(before: Source, after: Source, names: string[]) {
  requireContract(
    same(before.run.origin, after.run.origin) &&
      before.run.directory === after.run.directory &&
      before.run.home === after.run.home &&
      same(before.transfer, after.transfer) &&
      same(before.options, after.options) &&
      same(after.run.entry.names, names),
    unknown,
  );
}

export async function successorObservation(
  { run, transfer, options }: Source,
  mode: 'send' | 'inspect',
  deadline = Date.now() + 5000,
) {
  const {
    origin,
    entry: { state },
  } = run;
  return withPreparedReader(origin.assignment, options, (client, connection) =>
    connection.withDeadline(deadline, async () => {
      const root = client.workflow.getHandle(transfer.workflowId, origin.runId, {
        followRuns: false,
      });
      const { events } = await root.fetchHistory();
      requireContract(events?.length, unknown);
      checkAdmissionPrefix(events, state.firstAdmission);
      const last = events.at(-1)!;
      const runId = last.workflowExecutionContinuedAsNewEventAttributes?.newExecutionRunId;
      if (!runId) {
        const { raw } = await root.describe();
        const pair = await verifyLiveEvents(
          client,
          origin,
          events,
          raw,
          undefined,
          state.firstAdmission,
        );
        checkPinnedObservation(run, pair);
        requireContract(
          preparedSignalDelivery(events, preparedTransferSignal, undefined) === 'absent',
          unknown,
        );
        requireContract(
          pair.status === 'RUNNING' && !pair.pendingWork && pair.delivery === 'absent',
          unknown,
        );
        return {
          delivery: 'absent' as const,
          runId: null,
          rootHistory: historyDigest(events),
          rootStart: pair.start,
          childHistory: null,
          executionStatus: pair.status,
        };
      }
      requireContract(
        last.eventType ===
          proto.temporal.api.enums.v1.EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW &&
          same(state.handoffIntent, transfer) &&
          preparedSignalDelivery(events, preparedTransferSignal, transfer, runId) === 'continued',
        unknown,
      );
      const rootStart = Buffer.from(
        proto.temporal.api.history.v1.HistoryEvent.encode(events[0]!).finish(),
      );
      const pinned = state.events;
      requireContract(
        pinned === undefined ||
          (pinned.version === runEvidenceVersion &&
            same(pinned.start, stamp(rootStart)) &&
            pinned.end === null &&
            pinned.closure === null),
        unknown,
      );
      const child = await verifyPreparedSuccessor(
        client,
        origin,
        { previousRunId: origin.runId, runId },
        (args, previous) => {
          requireContract(
            previous === origin.runId && same(args, [preparedSuccessorCheckpoint(transfer)]),
            unknown,
          );
        },
        mode,
        (rootEvents) => sameClosedRoot(events, rootEvents),
      );
      const intent = state.successorWithdrawalIntent;
      if (intent) requireContract(same(intent, preparedChildWithdrawal(state, runId)), unknown);
      const delivery = preparedSignalDelivery(
        child.events,
        preparedSuccessorWithdrawalSignal,
        intent,
      );
      requireContract(
        delivery !== 'unknown' &&
          (child.status === 'COMPLETED') === (delivery === 'held-run-ended'),
        unknown,
      );
      return {
        delivery,
        runId: child.runId,
        rootHistory: historyDigest(events),
        rootStart,
        childHistory: historyDigest(child.events),
        executionStatus: child.status,
      };
    }),
  );
}

export async function inspectPreparedTransfer(...key: PreparedRunKey) {
  try {
    const before = successorSource(key);
    requireContract(before.run.entry.state.handoffIntent !== undefined, unknown);
    const { runId } = await successorObservation(before, 'inspect');
    requireContract(runId !== null, unknown);
    sameSuccessorSource(before, successorSource(key), before.run.entry.names);
    return { status: 'transferred' as const, previousRunId: before.transfer.originRunId, runId };
  } catch {
    return { status: 'unknown' as const };
  }
}

export async function readSuccessorDelivery(key: PreparedRunKey, deadline?: number) {
  try {
    const current = successorSource(key);
    requireContract(
      current.run.entry.state.receipt !== null &&
        current.run.entry.state.handoffIntent !== undefined,
      unknown,
    );
    const result = await successorObservation(current, 'inspect', deadline);
    sameSuccessorSource(current, successorSource(key), current.run.entry.names);
    return {
      runId: result.runId,
      delivery:
        result.delivery === 'held-run-ended'
          ? ('held-run-ended' as const)
          : result.delivery === 'received'
            ? ('signal-recorded' as const)
            : ('unknown' as const),
    };
  } catch {
    return { runId: null, delivery: 'unknown' as const };
  }
}

export async function inspectPreparedSuccessorWithdrawal(...key: PreparedRunKey) {
  const [delivery, executorStops] = await Promise.all([
    readSuccessorDelivery(key),
    inspectPreparedExecutorStops(...key),
  ]);
  return { ...delivery, executorStops };
}
