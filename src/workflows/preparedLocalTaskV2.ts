import {
  condition,
  continueAsNew,
  defineSignal,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import {
  isPreparedWithdrawal,
  preparedWithdrawalSignal,
  type PreparedWithdrawal,
} from '../contracts/preparedWithdrawal.js';
import {
  isPreparedSuccessorCheckpoint,
  isPreparedSuccessorWithdrawal,
  isPreparedTransfer,
  preparedSuccessorCheckpoint,
  preparedSuccessorWithdrawalSignal,
  preparedTransferSignal,
  type PreparedSuccessorWithdrawal,
  type PreparedTransfer,
} from '../contracts/preparedSuccessor.js';

type Root = {
  schemaVersion?: unknown;
  instance?: { receiptSha256?: unknown };
  reservation?: unknown;
  rosterSha256?: unknown;
  executors?: unknown;
};

// The host pins the roster digest at reservation and protects the transfer
// signal with its sender credential. Neither Run has an activity or child.
export async function PreparedLocalTaskWorkflowV2(input: unknown, ...extra: unknown[]) {
  if (extra.length) return condition(() => false);
  const info = workflowInfo();
  let transfer: PreparedTransfer | undefined;
  let withdrawal: PreparedWithdrawal | PreparedSuccessorWithdrawal | undefined;
  if (isPreparedSuccessorCheckpoint(input)) {
    const expected = input.transfer;
    if (
      info.workflowId === expected.workflowId &&
      info.firstExecutionRunId === expected.originRunId &&
      info.continuedFromExecutionRunId === expected.originRunId &&
      info.runId !== expected.originRunId &&
      info.originalExecutionRunId === info.runId
    ) {
      setHandler(defineSignal<unknown[]>(preparedSuccessorWithdrawalSignal), (...args) => {
        const request = args[0];
        if (
          withdrawal === undefined &&
          args.length === 1 &&
          isPreparedSuccessorWithdrawal(request) &&
          request.runId === info.runId &&
          request.workflowId === expected.workflowId &&
          request.originRunId === expected.originRunId &&
          request.reservation === expected.reservation &&
          request.startNonce === expected.startNonce &&
          request.instanceReceiptSha256 === expected.instanceReceiptSha256 &&
          request.rosterSha256 === expected.rosterSha256
        )
          withdrawal = request;
      });
    }
  } else {
    const root = input as Root | null;
    if (
      root?.schemaVersion === 2 &&
      Array.isArray(root.executors) &&
      root.executors.length > 0 &&
      info.firstExecutionRunId === info.runId &&
      info.originalExecutionRunId === info.runId &&
      info.continuedFromExecutionRunId === undefined &&
      typeof root.instance?.receiptSha256 === 'string' &&
      /^[a-f0-9]{64}$/u.test(root.instance.receiptSha256) &&
      typeof root.rosterSha256 === 'string' &&
      /^[a-f0-9]{64}$/u.test(root.rosterSha256)
    ) {
      setHandler(defineSignal<unknown[]>(preparedTransferSignal), (...args) => {
        const request = args[0];
        if (
          transfer === undefined &&
          args.length === 1 &&
          isPreparedTransfer(request) &&
          request.workflowId === info.workflowId &&
          request.originRunId === info.runId &&
          request.reservation === root.reservation &&
          request.startNonce === info.memo?.agentWorkflowDispatch &&
          request.instanceReceiptSha256 === root.instance!.receiptSha256 &&
          request.rosterSha256 === root.rosterSha256
        )
          transfer = request;
      });
      setHandler(defineSignal<unknown[]>(preparedWithdrawalSignal), (...args) => {
        const request = args[0];
        if (
          withdrawal === undefined &&
          args.length === 1 &&
          isPreparedWithdrawal(request) &&
          request.workflowId === info.workflowId &&
          request.runId === info.runId &&
          request.reservation === root.reservation &&
          request.startNonce === info.memo?.agentWorkflowDispatch
        )
          withdrawal = request;
      });
    }
  }
  await condition(() => withdrawal !== undefined || transfer !== undefined);
  if (withdrawal !== undefined) return { status: 'held-run-ended', withdrawal } as const;
  return continueAsNew<typeof PreparedLocalTaskWorkflowV2>(preparedSuccessorCheckpoint(transfer!));
}
