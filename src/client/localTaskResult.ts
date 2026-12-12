import {
  WorkflowFailedError,
  type Client,
  type WorkflowExecutionStatusName,
} from '@temporalio/client';
import type { TaskExecutionCompletion } from '../contracts/taskExecution.js';
import { requireContract } from '../contracts/project.js';
import { controlRef } from '../policy/readerControl.js';

export async function finishedTask(
  client: Client,
  workflowId: string,
  runId: string,
  executionStatus: WorkflowExecutionStatusName,
) {
  try {
    const outcome = (await client.workflow
      .getHandle(workflowId, runId, { followRuns: false })
      .result()) as TaskExecutionCompletion;
    const summary = {
      history: outcome.history.map(controlRef),
      commands: outcome.commands.map(controlRef),
      checkpoint: outcome.checkpoint === null ? null : controlRef(outcome.checkpoint),
    };
    if (outcome.status === 'done')
      return {
        status: 'done',
        reason: null,
        evidence: {
          ...summary,
          result: controlRef(outcome.result),
          projection: controlRef(outcome.projection),
        },
      } as const;
    requireContract(outcome.status === 'cancelled', 'task-chat-temporal-result-invalid');
    return {
      status: 'cancelled',
      reason: outcome.error || outcome.stopFailure || 'task-cancelled',
      evidence: {
        ...summary,
        stop: controlRef(outcome.stop),
        held: outcome.held === null ? null : controlRef(outcome.held),
      },
    } as const;
  } catch (error) {
    if (!(error instanceof WorkflowFailedError)) throw error;
    return {
      status: executionStatus === 'CANCELLED' ? 'cancelled' : 'failed',
      reason: error.cause?.message ?? error.message,
    } as const;
  }
}
