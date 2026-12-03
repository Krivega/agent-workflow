import {
  WorkflowFailedError,
  type Client,
  type WorkflowExecutionStatusName,
} from '@temporalio/client';
import type { TaskExecutionCompletion } from '../contracts/taskExecution.js';
import { requireContract } from '../contracts/project.js';
import { controlRef } from '../policy/readerControl.js';

import { artifactStore } from '../adapters/artifacts/files.js';
import type { LocalTaskInput } from '../contracts/localTask.js';
import { taskTokenUsage } from '../policy/taskTokenUsage.js';
import { readTaskTokenUsage } from './taskTokenEvidence.js';

// A later phase can retain a previous hold. Only expose the current hold for a result read.
export function heldTaskEvidence(action: 'status' | 'result', phase: string, held: unknown) {
  if (action !== 'result' || phase !== 'waiting-human' || held === null || held === undefined)
    return {};
  return { evidence: { held: controlRef(held) } };
}

type UsageContext = { root: string; initial: LocalTaskInput };
function usage(
  context: UsageContext | undefined,
  evidence?: Parameters<typeof readTaskTokenUsage>[2],
): { tokenUsage?: ReturnType<typeof taskTokenUsage> } {
  if (!context) return {};
  if (evidence) {
    try {
      return {
        tokenUsage: readTaskTokenUsage(
          artifactStore(context.root, { existingOnly: true }),
          context.initial,
          evidence,
        ),
      };
    } catch {
      // A missing store must not change the terminal workflow outcome.
    }
  }
  return { tokenUsage: taskTokenUsage([], ['token-usage-evidence']) };
}

export async function finishedTask(
  client: Client,
  workflowId: string,
  runId: string,
  executionStatus: WorkflowExecutionStatusName,
  context?: UsageContext,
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
        ...usage(context, { ...summary, result: outcome.result }),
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
      ...usage(context, summary),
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
      ...usage(context),
      status: executionStatus === 'CANCELLED' ? 'cancelled' : 'failed',
      reason: error.cause?.message ?? error.message,
    } as const;
  }
}
