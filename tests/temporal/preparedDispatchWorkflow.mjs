import { condition } from '@temporalio/workflow';

// Isolated transport fixture. Keep the original Run open until the test terminates it.
export async function PreparedLocalTaskWorkflowV1() {
  await condition(() => false);
}
