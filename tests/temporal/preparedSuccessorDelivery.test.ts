import { expect, it } from 'vitest';
import proto from '@temporalio/proto';
import { defaultPayloadConverter as payload } from '@temporalio/common';
import { digest } from '../../src/adapters/artifacts/files.js';
import { preparedSignalDelivery } from '../../src/client/preparedWithdrawal.js';

const E = proto.temporal.api.enums.v1.EventType;
const name = 'preparedTransferV2',
  value = { runId: 'original' };
const fixtures = [
  {
    eventId: 1,
    eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED,
    workflowExecutionStartedEventAttributes: {},
  },
  {
    eventId: 2,
    eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED,
    workflowExecutionSignaledEventAttributes: {
      signalName: name,
      identity: name,
      requestId: digest(JSON.stringify(value)),
      input: { payloads: [payload.toPayload(value)] },
    },
  },
  {
    eventId: 3,
    eventType: E.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED,
    workflowTaskScheduledEventAttributes: {},
  },
  {
    eventId: 4,
    eventType: E.EVENT_TYPE_WORKFLOW_TASK_STARTED,
    workflowTaskStartedEventAttributes: { scheduledEventId: 3 },
  },
  {
    eventId: 5,
    eventType: E.EVENT_TYPE_WORKFLOW_TASK_COMPLETED,
    workflowTaskCompletedEventAttributes: { scheduledEventId: 3, startedEventId: 4 },
  },
  {
    eventId: 6,
    eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW,
    workflowExecutionContinuedAsNewEventAttributes: {
      workflowTaskCompletedEventId: 5,
      newExecutionRunId: 'child',
    },
  },
];
const events = fixtures.map((value) =>
  proto.temporal.api.history.v1.HistoryEvent.fromObject(value),
);
it('requires a single authenticated transfer and a causally later continue as new to the exact child', () => {
  expect(preparedSignalDelivery(events, name, value, 'child')).toBe('continued');
  expect(preparedSignalDelivery(events, name, value, 'another')).toBe('unknown');
  expect(preparedSignalDelivery(events, name, { runId: 'other' }, 'child')).toBe('unknown');
  expect(
    preparedSignalDelivery(
      [
        events[0]!,
        events[1]!,
        proto.temporal.api.history.v1.HistoryEvent.fromObject({ ...fixtures[1], eventId: 3 }),
      ],
      name,
      value,
      'child',
    ),
  ).toBe('unknown');
});

it('rejects a second closed root snapshot with a changed admission or transfer even when it points to the same child', async () => {
  const { sameClosedRoot } = await import('../../src/client/preparedSuccessorStatus.js');
  const changed = events.map((event, index) =>
    index === 1
      ? proto.temporal.api.history.v1.HistoryEvent.fromObject({
          ...fixtures[1],
          workflowExecutionSignaledEventAttributes: {
            ...fixtures[1]!.workflowExecutionSignaledEventAttributes,
            identity: 'other',
          },
        })
      : event,
  );
  expect(() => sameClosedRoot(events, changed)).toThrow('task-prepared-successor-unknown');
});

import type { Client, Connection } from '@temporalio/client';
import type { PreparedTransfer } from '../../src/contracts/preparedSuccessor.js';
import {
  preparedSuccessorCheckpoint,
  preparedSuccessorWithdrawalSignal,
} from '../../src/contracts/preparedSuccessor.js';
import * as evidence from '../../src/client/preparedRunEvidence.js';
import * as route from '../../src/client/preparedActiveRoute.js';
import * as chain from '../../src/client/preparedSuccessor.js';
import * as journal from '../../src/client/preparedTaskJournal.js';
import * as backend from '../../src/adapters/project/taskBackend.js';
import * as start from '../../src/worker/hostStartAdmission.js';
import * as locks from '../../src/worker/taskDispatchLock.js';
import * as transport from '../../src/worker/preparedWithdrawal.js';
import * as stops from '../../src/worker/preparedExecutorStops.js';
import * as readStops from '../../src/client/preparedExecutorStops.js';
import {
  readSuccessorDelivery,
  inspectPreparedSuccessorWithdrawal,
  type PreparedRunKey,
} from '../../src/client/preparedSuccessorStatus.js';
import {
  deliverPreparedSuccessorWithdrawal,
  transferPreparedRun,
} from '../../src/worker/preparedSuccessor.js';
import { afterEach, vi } from 'vitest';

afterEach(() => vi.restoreAllMocks());

function scenario() {
  const sha = digest('assignment'),
    runId = 'origin',
    receipt = '2-' + sha,
    executor = { id: 'check', binding: { bytes: 2, sha256: sha } };
  const key: PreparedRunKey = ['/workspace', 'project', 'task', receipt];
  const tls = { ca: 'ca', cert: 'cert', key: 'key' };
  const reservation = '1-' + sha;
  const input = {
    schemaVersion: 2,
    reservation,
    executors: [executor],
    rosterSha256: journal.preparedRosterSha256([executor]),
  };
  const workflowId = 'aw/task/project/task';
  const binding = { target: { workflowId } };
  const assignment = {
    kind: 'prepared-task-assignment/2',
    workflowType: 'PreparedLocalTaskWorkflowV2',
    startNonce: sha,
    options: { workflowId, args: [input] },
    route: { namespace: 'namespace' },
  };
  const origin = { runId, receipt, assignment };
  const base = {
    preparation: { version: 4 },
    origin,
    binding,
    assignment,
    receipt: null,
    firstAdmission: { receipt, runId, executors: [executor] },
    reservation: {
      startNonce: sha,
      admission: executor.binding,
      instance: { binding: { receiptSha256: sha } },
    },
  };
  let state = base as unknown as journal.State;
  let names = ['original'];
  const source = () =>
    ({
      home: '/host',
      owner: {},
      directory: '/host/task',
      origin,
      entry: { state, names },
      readRoute: {},
    }) as unknown as ReturnType<typeof evidence.recordedAssignment>;
  vi.spyOn(evidence, 'recordedAssignment').mockImplementation(source);
  vi.spyOn(route, 'activePreparedRoute').mockImplementation(
    () => ({}) as ReturnType<typeof route.activePreparedRoute>,
  );
  vi.spyOn(evidence, 'preparedReadOptions').mockReturnValue({ tls: {} } as ReturnType<
    typeof evidence.preparedReadOptions
  >);
  vi.spyOn(backend, 'independentTaskHold').mockReturnValue(true);
  vi.spyOn(evidence, 'checkAdmissionPrefix').mockImplementation(() => {});
  vi.spyOn(evidence, 'checkPinnedObservation').mockImplementation(() => {});
  vi.spyOn(evidence, 'verifyLiveEvents').mockResolvedValue({
    status: 'RUNNING',
    pendingWork: false,
    delivery: 'absent',
  } as Awaited<ReturnType<typeof evidence.verifyLiveEvents>>);
  const event = (v: Record<string, unknown>) =>
    proto.temporal.api.history.v1.HistoryEvent.fromObject(v);
  let root = [events[0]!],
    child = [events[0]!],
    closed = false;
  const readRoot = vi.fn(() => root);
  const client = {
    workflow: {
      getHandle: () => ({
        fetchHistory: () => ({ events: readRoot() }),
        describe: () => ({ raw: {} }),
      }),
    },
  } as unknown as Client;
  const deadline = (_deadline: Date, call: () => Promise<unknown>) => call();
  vi.spyOn(evidence, 'withPreparedReader').mockImplementation(
    async (_assignment, _options, inspect) =>
      inspect(client, { withDeadline: deadline } as Connection),
  );
  const verify = vi
    .spyOn(chain, 'verifyPreparedSuccessor')
    .mockImplementation(async (_client, _origin, target, check, _mode, checkRoot) => {
      checkRoot!(root);
      await check([preparedSuccessorCheckpoint(state.handoffIntent!)], runId);
      return { ...target, status: closed ? 'COMPLETED' : 'RUNNING', events: child };
    });
  vi.spyOn(locks, 'withAdmissionLock').mockImplementation((_root, call) => call());
  vi.spyOn(locks, 'hasQuiescenceMarker').mockReturnValue(false);
  vi.spyOn(backend, 'withTaskAssignmentLock').mockImplementation((_h, _p, call) => call());
  vi.spyOn(backend, 'pinPreparedTask').mockImplementation(() => {});
  vi.spyOn(start, 'hostJournal').mockImplementation(
    () =>
      ({
        append: (_names: string[], next: journal.State, pin: (n: string) => void) => {
          const id = String(names.length);
          state = next;
          names = [...names, id];
          pin(id);
          return id;
        },
      }) as unknown as ReturnType<typeof start.hostJournal>,
  );
  const signals = vi.fn(
    async (request: proto.temporal.api.workflowservice.v1.ISignalWorkflowExecutionRequest) => {
      const transfer = request.signalName === name;
      const cmd = payload.fromPayload(request.input!.payloads![0]!);
      expect(request.workflowExecution).toEqual({ workflowId, runId: transfer ? runId : 'child' });
      expect(request.requestId).toBe(digest(JSON.stringify(cmd)));
      expect(request.identity).toBe(request.signalName);
      const signal = event({
        ...fixtures[1],
        workflowExecutionSignaledEventAttributes: { ...request, signalName: request.signalName },
      });
      if (transfer) root = [events[0]!, signal, ...events.slice(2)];
      else child = [events[0]!, signal];
      throw new Error('reply-lost');
    },
  );
  vi.spyOn(transport, 'preparedSignalConnection').mockImplementation(() => ({
    check: () => {},
    connection: {
      withDeadline: deadline,
      workflowService: { signalWorkflowExecution: signals },
      close: async () => {},
    } as unknown as Connection,
  }));
  const partial = {
    status: 'unknown',
    executors: [{ id: executor.id, status: 'unknown' }],
  } as const;
  const report = { status: partial.status, executors: [...partial.executors] };
  vi.spyOn(stops, 'deliverPreparedExecutorStops').mockResolvedValue(report);
  vi.spyOn(readStops, 'inspectPreparedExecutorStops').mockResolvedValue(report);
  return {
    key,
    tls,
    signals,
    verify,
    readRoot,
    report,
    source,
    request: () => state.handoffIntent as PreparedTransfer,
    transfer: () => transferPreparedRun(...key, tls),
    halt: () => deliverPreparedSuccessorWithdrawal(...key, tls),
    withdraw() {
      state = {
        ...state,
        receipt: {
          binding: state.binding,
          startNonce: sha,
          mayHaveSent: true,
          admission: executor.binding,
        } as journal.Receipt,
      };
    },
    finish() {
      closed = true;
      child.push(
        ...events.slice(2, 5),
        event({
          eventId: 6,
          eventType: E.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED,
          workflowExecutionCompletedEventAttributes: {
            workflowTaskCompletedEventId: 5,
            result: {
              payloads: [
                payload.toPayload({
                  status: 'held-run-ended',
                  withdrawal: state.successorWithdrawalIntent,
                }),
              ],
            },
          },
        }),
      );
    },
  };
}

it('recovers both lost responses without a second send, and reports original executor uncertainty independently', async () => {
  const t = scenario();
  expect(await t.transfer()).toEqual({
    status: 'transferred',
    previousRunId: 'origin',
    runId: 'child',
  });
  expect(await t.transfer()).toMatchObject({ status: 'transferred' });
  t.withdraw();
  const report = await t.halt();
  expect(report).toEqual({ delivery: 'signal-recorded', runId: 'child', executorStops: t.report });
  t.finish();
  expect(await t.halt()).toEqual({
    delivery: 'held-run-ended',
    runId: 'child',
    executorStops: t.report,
  });
  expect(await inspectPreparedSuccessorWithdrawal(...t.key)).toEqual(await t.halt());
  expect(t.signals.mock.calls.map(([r]) => r.signalName)).toEqual([
    name,
    preparedSuccessorWithdrawalSignal,
  ]);
});

it('delivers no workflow signal on a changed recipient or contradictory repeated snapshot', async () => {
  const t = scenario();
  await t.transfer();
  t.withdraw();
  const root = t.readRoot();
  const changed = root.map((item, index) =>
    index === 1
      ? proto.temporal.api.history.v1.HistoryEvent.fromObject({
          ...fixtures[1],
          workflowExecutionSignaledEventAttributes: { identity: 'fake' },
        })
      : item,
  );
  t.verify.mockImplementationOnce(async (_client, _origin, target, _check, _mode, checkRoot) => {
    checkRoot!(changed);
    return { ...target, status: 'RUNNING', events: [events[0]!] };
  });
  expect((await t.halt()).executorStops).toEqual(t.report);
  expect(t.signals).toHaveBeenCalledTimes(1);
  t.verify.mockImplementationOnce(async (_client, _origin, target, check) => {
    await check([preparedSuccessorCheckpoint(t.request())], 'wrong');
    return { ...target, status: 'RUNNING', events: [events[0]!] };
  });
  expect((await t.halt()).delivery).toBe('unknown');
  expect(t.signals).toHaveBeenCalledTimes(1);
  expect(await readSuccessorDelivery(t.key)).toEqual({ delivery: 'unknown', runId: 'child' });
});

it('never sends a handoff after revocation or without a matching open root', async () => {
  const t = scenario();
  t.readRoot.mockReturnValueOnce([]);
  expect(await t.transfer()).toEqual({ status: 'unknown' });
  t.withdraw();
  expect(await t.transfer()).toEqual({ status: 'unknown' });
  expect(await readSuccessorDelivery(t.key)).toEqual({ delivery: 'unknown', runId: null });
  expect(t.signals).not.toHaveBeenCalled();
});
it('limits recovery of an uncertain transfer to history inspection', async () => {
  const f = scenario();
  f.signals.mockRejectedValueOnce(new Error('not delivered'));
  expect(await f.transfer()).toEqual({ status: 'unknown' });
  expect(await f.transfer()).toEqual({ status: 'unknown' });
  expect(f.signals).toHaveBeenCalledTimes(1);
});

it('rejects a conflicting archived start even when the child still points back to the original Run', async () => {
  const f = scenario();
  expect(await f.transfer()).toMatchObject({ status: 'transferred' });
  f.withdraw();
  const startBytes = proto.temporal.api.history.v1.HistoryEvent.encode(events[0]!).finish();
  const pinned = {
    version: 2,
    start: { sha256: digest(startBytes), bytes: startBytes.length },
    end: null,
    closure: null,
  };
  f.source().entry.state.events = pinned as NonNullable<journal.State['events']>;
  expect(await readSuccessorDelivery(f.key)).toMatchObject({ runId: 'child' });
  pinned.start.sha256 = digest('other');
  expect(await f.halt()).toMatchObject({ runId: null, delivery: 'unknown' });
  expect(f.signals).toHaveBeenCalledTimes(1);
});
it('requires two matching root snapshots before publishing a transfer intent', async () => {
  const t = scenario();
  t.readRoot
    .mockReturnValueOnce([events[0]!])
    .mockReturnValueOnce([
      events[0]!,
      proto.temporal.api.history.v1.HistoryEvent.fromObject({ ...fixtures[2], eventId: 2 }),
    ]);
  expect(await t.transfer()).toEqual({ status: 'unknown' });
  expect(t.source().entry.state.handoffIntent).toBeUndefined();
  expect(t.signals).not.toHaveBeenCalled();
});
it('rejects reopened, redirected or partially rewritten send intents when replaying the host journal', async () => {
  const t = scenario();
  const first = t.source().entry.state;
  expect(journal.validChainIntents(undefined, first)).toBe(true);
  await t.transfer();
  const next = t.source().entry.state;
  expect(journal.validChainIntents(undefined, next)).toBe(false);
  expect(journal.validChainIntents(first, next)).toBe(true);
  expect(journal.validChainIntents(next, first)).toBe(false);
  t.withdraw();
  const stopped = t.source().entry.state;
  expect(
    journal.validChainIntents(
      { ...stopped, handoffIntent: undefined } as unknown as journal.State,
      stopped,
    ),
  ).toBe(false);
  await t.halt();
  const final = t.source().entry.state;
  expect(journal.validChainIntents(stopped, final)).toBe(true);
  expect(journal.validChainIntents(final, stopped)).toBe(false);
  expect(
    journal.validChainIntents(stopped, {
      ...final,
      successorWithdrawalIntent: { ...final.successorWithdrawalIntent!, runId: 'origin' },
    }),
  ).toBe(false);
});
