// A distinct type keeps previously pinned V1 histories on their original contract.
export const preparedSuccessorWorkflowType = 'PreparedLocalTaskWorkflowV2';

export const preparedTransferSignal = 'preparedTransferV2';
export const preparedSuccessorWithdrawalSignal = 'preparedSuccessorWithdrawalV2';

export type PreparedTransfer = {
  version: 2;
  workflowId: string;
  originRunId: string;
  reservation: string;
  startNonce: string;
  instanceReceiptSha256: string;
  rosterSha256: string;
};
export type PreparedSuccessorWithdrawal = PreparedTransfer & {
  runId: string;
  withdrawalSha256: string;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function hash(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

export function isPreparedTransfer(value: unknown): value is PreparedTransfer {
  return (
    record(value) &&
    Object.keys(value).length === 7 &&
    value.version === 2 &&
    typeof value.workflowId === 'string' &&
    value.workflowId.length > 0 &&
    typeof value.originRunId === 'string' &&
    value.originRunId.length > 0 &&
    typeof value.reservation === 'string' &&
    /^[0-9]+-[a-f0-9]{64}$/u.test(value.reservation) &&
    hash(value.startNonce) &&
    hash(value.instanceReceiptSha256) &&
    hash(value.rosterSha256)
  );
}

export function preparedSuccessorCheckpoint(transfer: PreparedTransfer) {
  return { schemaVersion: 2, transfer } as const;
}

export function isPreparedSuccessorCheckpoint(
  value: unknown,
): value is ReturnType<typeof preparedSuccessorCheckpoint> {
  return (
    record(value) &&
    Object.keys(value).length === 2 &&
    value.schemaVersion === 2 &&
    isPreparedTransfer(value.transfer)
  );
}

export function isPreparedSuccessorWithdrawal(
  value: unknown,
): value is PreparedSuccessorWithdrawal {
  if (!record(value)) return false;
  const { runId, withdrawalSha256, ...transfer } = value;
  return (
    typeof runId === 'string' &&
    runId.length > 0 &&
    hash(withdrawalSha256) &&
    isPreparedTransfer(transfer)
  );
}
