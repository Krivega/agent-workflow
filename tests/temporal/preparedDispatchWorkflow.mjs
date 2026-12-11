import { proxyActivities, workflowInfo } from '@temporalio/workflow';
export {
  PreparedLocalTaskWorkflowV1,
  PreparedLocalTaskWorkflowV2,
} from '../../dist/workflows/preparedLocalTask.js';

// Occupy the single control slot in a different Run during withdrawal.
export async function OccupyPreparedControl(startToCloseTimeout = '2 minutes') {
  const activities = proxyActivities({
    taskQueue: workflowInfo().taskQueue + '.control',
    startToCloseTimeout,
    retry: { maximumAttempts: 1 },
  });
  await activities.occupyControl();
}
