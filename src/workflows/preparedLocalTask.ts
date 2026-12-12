import { condition, defineSignal, setHandler, workflowInfo } from '@temporalio/workflow';
import {
  isPreparedWithdrawal,
  preparedWithdrawalSignal,
  type PreparedWithdrawal,
} from '../contracts/preparedWithdrawal.js';

type Start = {
  schemaVersion?: unknown;
  reservation?: unknown;
  instance?: { receiptSha256?: unknown };
};

// This isolated workflow has no path to a first action. Its result binds
// the request it observed. The host checks it against the accepted withdrawal.
export async function PreparedLocalTaskWorkflowV1(input: Start | null) {
  const info = workflowInfo();
  let withdrawal: PreparedWithdrawal | undefined;
  setHandler(defineSignal<unknown[]>(preparedWithdrawalSignal), (...args) => {
    const request = args[0];
    if (
      withdrawal === undefined &&
      args.length === 1 &&
      isPreparedWithdrawal(request) &&
      input?.schemaVersion === 1 &&
      // The replay Worker supplies its own queue. The host checks the exact
      // queue and full pin against the original start event.
      typeof input.instance?.receiptSha256 === 'string' &&
      /^[a-f0-9]{64}$/u.test(input.instance.receiptSha256) &&
      info.firstExecutionRunId === info.runId &&
      info.originalExecutionRunId === info.runId &&
      request.workflowId === info.workflowId &&
      request.runId === info.runId &&
      request.reservation === input.reservation &&
      request.startNonce === info.memo?.agentWorkflowDispatch
    ) {
      withdrawal = request;
    }
  });
  await condition(() => withdrawal !== undefined);
  return { status: 'held-run-ended', withdrawal: withdrawal! } as const;
}

export { PreparedLocalTaskWorkflowV2 } from './preparedLocalTaskV2.js';
