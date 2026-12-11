import { isDeepStrictEqual as same } from 'node:util';
import type { Client, WorkflowExecutionDescription } from '@temporalio/client';
import proto from '@temporalio/proto';
import { preparedSuccessorWorkflowType } from '../contracts/preparedSuccessor.js';
import { requireContract } from '../contracts/project.js';
import {
  endingTimestamp,
  type recordedAssignment,
  requireUnresetDescription,
  requireUnresetHistory,
  timestamp,
} from './preparedRunEvidence.js';
import { matches, onlyAttributes } from './preparedWithdrawal.js';
import { followTaskBackendRuns } from './taskBackend.js';

const unknown = 'task-dispatch-origin-unknown';
const { EventType: E, WorkflowExecutionStatus: S } = proto.temporal.api.enums.v1;
const closingEvents = new Set([
  E.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED,
  E.EVENT_TYPE_WORKFLOW_EXECUTION_FAILED,
  E.EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED,
  E.EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED,
  E.EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT,
  E.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW,
]);

type Event = proto.temporal.api.history.v1.IHistoryEvent;
type Origin = Pick<ReturnType<typeof recordedAssignment>['origin'], 'assignment' | 'runId'>;

function consistentEvent(event: Event) {
  const name = E[event.eventType!];
  if (!name || event.eventType === E.EVENT_TYPE_UNSPECIFIED) return false;
  const attribute =
    name
      .slice('EVENT_TYPE_'.length)
      .toLowerCase()
      .replace(/_(.)/gu, (_separator, letter: string) => letter.toUpperCase()) + 'EventAttributes';
  return onlyAttributes(event, attribute);
}

function checkDescription(
  origin: Origin,
  runId: string,
  description: WorkflowExecutionDescription,
  events: readonly Event[],
  status: 'RUNNING' | 'CONTINUED_AS_NEW' | 'COMPLETED',
) {
  const { assignment } = origin;
  const { workflowId } = assignment.options;
  const info = description.raw.workflowExecutionInfo;
  requireUnresetDescription(description.raw);
  const began = timestamp(events[0]!.eventTime);
  requireContract(
    description.workflowId === workflowId &&
      description.runId === runId &&
      description.type === assignment.workflowType &&
      description.taskQueue === assignment.route.taskQueue &&
      info?.execution?.workflowId === workflowId &&
      info.execution.runId === runId &&
      info.firstRunId === origin.runId &&
      info.type?.name === assignment.workflowType &&
      info.taskQueue === assignment.route.taskQueue &&
      String(info.historyLength) === String(events.length) &&
      description.status.name === status &&
      info.status === S[`WORKFLOW_EXECUTION_STATUS_${status}`] &&
      same(timestamp(info.startTime), began) &&
      (status === 'RUNNING'
        ? info.closeTime == null
        : same(timestamp(info.closeTime), endingTimestamp(began, events.at(-1)!.eventTime))),
    unknown,
  );
}

/**
 * Re-read the pinned assignment and call this at delivery. The caller validates
 * the checkpoint at every hop. This observation grants no workflow operation.
 * Inspect also admits a completed exact recipient for receipt reconciliation.
 */
export async function verifyPreparedSuccessor(
  client: Client,
  origin: Origin,
  target: { previousRunId: string; runId: string },
  checkSuccessorInput: (args: unknown[], previousRunId: string) => void | Promise<void>,
  mode: 'send' | 'inspect' = 'send',
  checkRootEvents?: (events: readonly Event[]) => void,
) {
  const { assignment } = origin;
  const { workflowId } = assignment.options;
  requireContract(
    assignment.workflowType === preparedSuccessorWorkflowType && target.runId !== origin.runId,
    unknown,
  );
  const visited = new Set<string>();
  const { description, events } = await followTaskBackendRuns(
    client,
    workflowId,
    { ...assignment, runId: origin.runId, originalSender: assignment.sender.identity },
    async (args, previous) => {
      if (previous === undefined) requireContract(same(args, assignment.options.args), unknown);
      else await checkSuccessorInput(args, previous);
    },
    false,
    target.runId,
    (description, events, previous, initial) => {
      const { runId } = description;
      if (initial !== description) {
        const length = Number(initial.raw.workflowExecutionInfo?.historyLength);
        requireContract(
          Number.isSafeInteger(length) && length > 0 && length < events.length,
          unknown,
        );
        checkDescription(origin, runId, initial, events.slice(0, length), 'RUNNING');
      }
      requireUnresetHistory(events);
      const first = events[0]!;
      const start = first.workflowExecutionStartedEventAttributes!;
      requireContract(
        start.workflowId === workflowId &&
          start.attempt === 1 &&
          !start.cronSchedule &&
          start.retryPolicy == null &&
          start.parentWorkflowExecution == null,
        unknown,
      );
      if (previous === undefined) {
        checkRootEvents?.(events);
        requireContract(
          !start.initiator &&
            matches(start.input?.payloads?.[0], assignment.options.args[0]) &&
            matches(start.memo?.fields?.agentWorkflowDispatch, assignment.startNonce),
          unknown,
        );
      }
      const selected = runId === target.runId;
      const completed = selected && mode === 'inspect' && description.status.name === 'COMPLETED';
      const last = events.at(-1)!;
      const status = selected ? (completed ? 'COMPLETED' : 'RUNNING') : 'CONTINUED_AS_NEW';
      checkDescription(origin, runId, description, events, status);
      const terminal = !selected || completed;
      requireContract(
        events.every(
          (event, index) =>
            String(event.eventId) === String(index + 1) &&
            consistentEvent(event) &&
            (index === 0 || event.eventType !== E.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED) &&
            closingEvents.has(event.eventType!) === (terminal && index === events.length - 1),
        ),
        unknown,
      );
      if (selected) {
        requireContract(previous === target.previousRunId, unknown);
        if (completed)
          requireContract(
            last.eventType === E.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED &&
              !last.workflowExecutionCompletedEventAttributes!.newExecutionRunId,
            unknown,
          );
      }
      visited.add(runId);
    },
  );
  // Visibility may lag. Only the pinned history selects the recipient.
  for await (const item of client.workflow.list({ query: "WorkflowId = '" + workflowId + "'" })) {
    requireContract(item.workflowId === workflowId && visited.has(item.runId), unknown);
  }
  const current = await client.workflow.getHandle(workflowId).describe();
  const status = description.status.name === 'COMPLETED' ? 'COMPLETED' : 'RUNNING';
  checkDescription(origin, target.runId, current, events, status);
  return {
    previousRunId: target.previousRunId,
    runId: description.runId,
    status: description.status.name,
    events,
  };
}
