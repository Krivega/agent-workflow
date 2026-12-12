import { isDeepStrictEqual as same } from 'node:util';
import { defaultPayloadConverter } from '@temporalio/common';
import proto from '@temporalio/proto';
import { digest } from '../adapters/artifacts/files.js';
import { requireContract } from '../contracts/project.js';
import {
  preparedWithdrawalSignal,
  type PreparedWithdrawal,
} from '../contracts/preparedWithdrawal.js';
import { preparedWithdrawal, type State } from './preparedTaskJournal.js';

const { Payload } = proto.temporal.api.common.v1;
const { EventType: E } = proto.temporal.api.enums.v1;
type Event = proto.temporal.api.history.v1.IHistoryEvent;

export function checkedWithdrawalIntent(state: State) {
  if (state.withdrawalIntent === undefined) return undefined;
  const expected = preparedWithdrawal(state);
  requireContract(same(expected, state.withdrawalIntent), 'task-dispatch-events-unknown');
  return expected;
}

export function matches(payload: Parameters<typeof Payload.encode>[0] | undefined, value: unknown) {
  return (
    payload !== undefined &&
    Buffer.from(Payload.encode(payload).finish()).equals(
      Payload.encode(defaultPayloadConverter.toPayload(value)).finish(),
    )
  );
}

export function onlyAttributes(event: Event, key: string) {
  return same(
    Object.keys(event).filter(
      (name) => name.endsWith('EventAttributes') && Reflect.get(event, name) != null,
    ),
    [key],
  );
}

function matchesSignal(event: Event, name: string, expected: unknown) {
  const signal = event.workflowExecutionSignaledEventAttributes;
  return (
    signal?.signalName === name &&
    signal.identity === name &&
    signal.requestId === digest(JSON.stringify(expected)) &&
    !signal.externalWorkflowExecution &&
    !signal.skipGenerateWorkflowTask &&
    Object.keys(signal.header?.fields ?? {}).length === 0 &&
    signal.input?.payloads?.length === 1 &&
    matches(signal.input.payloads[0], expected)
  );
}

// The caller verifies the exact root, complete history and server description.
// Without an expected signal only Workflow Tasks are allowed. Otherwise
// only Workflow Tasks may surround the one signal. A result can acknowledge it
// only if the task that produced the result started after the signal.
export function withdrawalDelivery(
  events: readonly Event[],
  expected: PreparedWithdrawal | undefined,
): 'unknown' | 'absent' | 'received' | 'held-run-ended' {
  return preparedSignalDelivery(events, preparedWithdrawalSignal, expected);
}

export function preparedSignalDelivery(
  events: readonly Event[],
  name: string,
  expected: unknown,
): 'unknown' | 'absent' | 'received' | 'held-run-ended';
export function preparedSignalDelivery(
  events: readonly Event[],
  name: string,
  expected: unknown,
  child: string,
): 'unknown' | 'absent' | 'received' | 'held-run-ended' | 'continued';
export function preparedSignalDelivery(
  events: readonly Event[],
  name: string,
  expected: unknown,
  child?: string,
): 'unknown' | 'absent' | 'received' | 'held-run-ended' | 'continued' {
  if (events[0]?.eventType !== E.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED) return 'unknown';
  let received = 0;
  let scheduled = 0;
  let started = 0;
  let acknowledgedTask = 0;
  for (const [index, event] of events.entries()) {
    const id = index + 1;
    if (String(event.eventId) !== String(id)) return 'unknown';
    switch (event.eventType) {
      case E.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED:
        if (id !== 1 || !onlyAttributes(event, 'workflowExecutionStartedEventAttributes'))
          return 'unknown';
        break;
      case E.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED:
        if (
          expected === undefined ||
          received ||
          !onlyAttributes(event, 'workflowExecutionSignaledEventAttributes') ||
          !matchesSignal(event, name, expected)
        )
          return 'unknown';
        received = id;
        break;
      case E.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED:
        if (scheduled || !onlyAttributes(event, 'workflowTaskScheduledEventAttributes'))
          return 'unknown';
        scheduled = id;
        break;
      case E.EVENT_TYPE_WORKFLOW_TASK_STARTED:
        if (
          !scheduled ||
          started ||
          !onlyAttributes(event, 'workflowTaskStartedEventAttributes') ||
          String(event.workflowTaskStartedEventAttributes!.scheduledEventId) !== String(scheduled)
        )
          return 'unknown';
        started = id;
        break;
      case E.EVENT_TYPE_WORKFLOW_TASK_TIMED_OUT:
      case E.EVENT_TYPE_WORKFLOW_TASK_COMPLETED: {
        const completed = event.eventType === E.EVENT_TYPE_WORKFLOW_TASK_COMPLETED;
        const key = completed
          ? 'workflowTaskCompletedEventAttributes'
          : 'workflowTaskTimedOutEventAttributes';
        if (!scheduled || !onlyAttributes(event, key)) return 'unknown';
        const task = event[key]!;
        if (
          String(task.scheduledEventId) !== String(scheduled) ||
          String(task.startedEventId) !== String(started) ||
          (completed && !started)
        )
          return 'unknown';
        // A signal recorded during an already running task must be processed
        // by a later task. The first event after completion is the only one
        // that can close this held Run without intervening commands.
        if (completed && received && started > received) acknowledgedTask = id;
        scheduled = 0;
        started = 0;
        break;
      }
      case E.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW: {
        const end = event.workflowExecutionContinuedAsNewEventAttributes;
        return child &&
          end?.newExecutionRunId === child &&
          id === events.length &&
          acknowledgedTask === id - 1 &&
          !!acknowledgedTask &&
          onlyAttributes(event, 'workflowExecutionContinuedAsNewEventAttributes') &&
          String(end.workflowTaskCompletedEventId) === String(acknowledgedTask)
          ? 'continued'
          : 'unknown';
      }
      case E.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED: {
        const end = event.workflowExecutionCompletedEventAttributes;
        if (
          id !== events.length ||
          !acknowledgedTask ||
          acknowledgedTask !== id - 1 ||
          !onlyAttributes(event, 'workflowExecutionCompletedEventAttributes') ||
          String(end!.workflowTaskCompletedEventId) !== String(acknowledgedTask) ||
          !!end!.newExecutionRunId ||
          end!.result?.payloads?.length !== 1 ||
          !matches(end!.result.payloads[0], { status: 'held-run-ended', withdrawal: expected })
        )
          return 'unknown';
        return 'held-run-ended';
      }
      default:
        return 'unknown';
    }
  }
  return received ? 'received' : 'absent';
}
