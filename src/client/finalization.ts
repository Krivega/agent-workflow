import {
  replayTaskBackendStart,
  requireClientTaskBackend,
  startOnTaskBackend,
} from './taskBackend.js';
import type { Client } from '@temporalio/client';
import { WorkflowIdConflictPolicy, WorkflowIdReusePolicy } from '@temporalio/common';
import type { ArchiveCommand } from '../contracts/readerControl.js';
import type { FinalizationInput } from '../contracts/finalization.js';
import type { FinalizationWorkflow } from '../workflows/finalization.js';
import { finalizationKey, parseFinalization } from '../policy/finalization.js';
import { parseArchiveCommand, readerCommandText } from '../policy/readerControl.js';
import { requireContract } from '../contracts/project.js';
import { digest } from '../adapters/artifacts/files.js';

export function makeArchiveCommand(value: Omit<ArchiveCommand, 'hash'>): ArchiveCommand {
  const command = parseArchiveCommand({ ...value, hash: '0'.repeat(64) });
  return { ...command, hash: digest(readerCommandText(command)) };
}
export async function startFinalization(client: Client, value: unknown, taskQueue: string) {
  const input = parseFinalization(value);
  requireContract(
    digest(readerCommandText(input.command)) === input.command.hash,
    'archive-command-hash-invalid',
  );
  const workflowId = finalizationKey(input);
  const original = await replayTaskBackendStart<typeof FinalizationWorkflow>(
    client,
    input.preparation,
    workflowId,
    'FinalizationWorkflow',
    [input],
  );
  if (original !== undefined) return original;
  requireClientTaskBackend(client, input.preparation, taskQueue, 'FinalizationWorkflow');
  const handle = await startOnTaskBackend<typeof FinalizationWorkflow>(
    client,
    input.preparation,
    'FinalizationWorkflow',
    {
      args: [input],
      taskQueue,
      workflowId,
      workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
      workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
    },
  );
  requireContract(
    JSON.stringify(
      parseFinalization(await handle.query<FinalizationInput>('finalizationInput')),
    ) === JSON.stringify(input),
    'finalization-start-conflict',
  );
  return handle;
}
