import { isDeepStrictEqual as same } from 'node:util';
import { dirname } from 'node:path';
import { defaultPayloadConverter } from '@temporalio/common';
import { digest } from '../adapters/artifacts/files.js';
import { pinPreparedTask, withTaskAssignmentLock } from '../adapters/project/taskBackend.js';
import { preparedChildWithdrawal, validChainIntents } from '../client/preparedTaskJournal.js';
import {
  inspectPreparedTransfer,
  readSuccessorDelivery,
  sameSuccessorSource,
  successorObservation,
  successorSource,
  type PreparedRunKey,
} from '../client/preparedSuccessorStatus.js';
import {
  preparedSuccessorWithdrawalSignal,
  preparedTransferSignal,
} from '../contracts/preparedSuccessor.js';
import type { PrivateTlsFiles } from '../contracts/preparation.js';
import { requireContract } from '../contracts/project.js';
import { hostJournal } from './hostStartAdmission.js';
import { deliverPreparedExecutorStops } from './preparedExecutorStops.js';
import { preparedSignalConnection } from './preparedWithdrawal.js';
import { hasQuiescenceMarker, withAdmissionLock } from './taskDispatchLock.js';

const unknown = 'task-prepared-successor-unknown';
async function submit(
  key: PreparedRunKey,
  signalTls: PrivateTlsFiles,
  kind: 'handoff' | 'withdrawal',
) {
  const before = successorSource(key);
  const { run, transfer, options } = before;
  const { entry, owner, home, directory } = run;
  const state = entry.state;
  if (kind === 'handoff' ? state.handoffIntent : state.successorWithdrawalIntent) return;
  const handoff = kind === 'handoff';
  requireContract(
    handoff
      ? state.receipt === null &&
          !hasQuiescenceMarker(dirname(directory)) &&
          state.executorAttempt === undefined
      : state.handoffIntent !== undefined && state.receipt !== null,
    unknown,
  );
  const observed = await successorObservation(before, 'send');
  requireContract(same(observed, await successorObservation(before, 'send')), unknown);
  requireContract(observed.delivery === 'absent' && (observed.runId === null) === handoff, unknown);
  const runId = observed.runId ?? transfer.originRunId;
  const name = handoff ? preparedTransferSignal : preparedSuccessorWithdrawalSignal;
  const change = handoff
    ? { handoffIntent: transfer }
    : { successorWithdrawalIntent: preparedChildWithdrawal(state, runId) };
  const command = change.handoffIntent ?? change.successorWithdrawalIntent;
  const { connection, check } = preparedSignalConnection(options, signalTls);
  try {
    await withAdmissionLock(dirname(directory), () =>
      withTaskAssignmentLock(home, key[1], () => {
        sameSuccessorSource(before, successorSource(key), entry.names);
        requireContract(!handoff || !hasQuiescenceMarker(dirname(directory)), unknown);
        check();
        requireContract(validChainIntents(state, { ...state, ...change }), unknown);
        const next = hostJournal(directory).append(
          entry.names,
          { ...state, ...change },
          (n) => pinPreparedTask(home, owner, n, false),
          false,
        );
        sameSuccessorSource(before, successorSource(key), [...entry.names, next]);
        check();
        return connection.withDeadline(Date.now() + 5000, () =>
          connection.workflowService.signalWorkflowExecution({
            namespace: run.origin.assignment.route.namespace,
            workflowExecution: { workflowId: transfer.workflowId, runId },
            signalName: name,
            identity: name,
            requestId: digest(JSON.stringify(command)),
            input: { payloads: [defaultPayloadConverter.toPayload(command)] },
          }),
        );
      }),
    );
  } finally {
    await connection.close();
  }
}

export async function transferPreparedRun(
  workspace: string,
  projectId: string,
  taskId: string,
  receipt: string,
  signalTls: PrivateTlsFiles,
) {
  const key: PreparedRunKey = [workspace, projectId, taskId, receipt];
  try {
    await submit(key, signalTls, 'handoff');
  } catch {
    /* Reconcile any committed intent. */
  }
  return inspectPreparedTransfer(...key);
}

export async function deliverPreparedSuccessorWithdrawal(
  workspace: string,
  projectId: string,
  taskId: string,
  receipt: string,
  signalTls: PrivateTlsFiles,
) {
  const key: PreparedRunKey = [workspace, projectId, taskId, receipt];
  const [delivery, executorStops] = await Promise.all([
    (async () => {
      try {
        await submit(key, signalTls, 'withdrawal');
      } catch {
        /* Reconcile without repeating the signal. */
      }
      return readSuccessorDelivery(key);
    })(),
    deliverPreparedExecutorStops(...key),
  ]);
  return { ...delivery, executorStops };
}
