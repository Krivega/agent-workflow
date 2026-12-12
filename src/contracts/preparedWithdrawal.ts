// Shared by the host and the deterministic Workflow bundle.
export const preparedWithdrawalSignal = 'preparedWithdrawalV1';

export type PreparedWithdrawal = {
  version: 1;
  workflowId: string;
  runId: string;
  reservation: string;
  startNonce: string;
  withdrawalSha256: string;
};

export function isPreparedWithdrawal(value: unknown): value is PreparedWithdrawal {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const hash = (field: unknown) => typeof field === 'string' && /^[a-f0-9]{64}$/u.test(field);
  return (
    Object.keys(row).length === 6 &&
    row.version === 1 &&
    typeof row.workflowId === 'string' &&
    row.workflowId.length > 0 &&
    typeof row.runId === 'string' &&
    row.runId.length > 0 &&
    typeof row.reservation === 'string' &&
    /^[0-9]+-[a-f0-9]{64}$/u.test(row.reservation) &&
    hash(row.startNonce) &&
    hash(row.withdrawalSha256)
  );
}
