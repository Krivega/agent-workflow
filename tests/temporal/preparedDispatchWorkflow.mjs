import { proxyActivities, workflowInfo } from '@temporalio/workflow';
export { PreparedLocalTaskWorkflowV1 } from '../../dist/workflows/preparedLocalTask.js';

// Occupy the single control slot in a different Run during withdrawal.
export async function OccupyPreparedControl() {
  const activities = proxyActivities({
    taskQueue: workflowInfo().taskQueue + '.control',
    startToCloseTimeout: '2 minutes',
    retry: { maximumAttempts: 1 },
  });
  await activities.occupyControl();
}
