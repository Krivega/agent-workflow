// Uses the three original Activity names and arguments before an explicit handoff hold.
import {
  condition,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
} from '@temporalio/workflow';

const activities = proxyActivities({ startToCloseTimeout: '15 seconds' });
export async function LocalTaskWorkflow(input) {
  let written = false,
    resume = false,
    finish = false,
    observation = null;
  setHandler(defineQuery('handoffWritten'), () => written);
  setHandler(defineSignal('handoffResume'), () => {
    resume = true;
  });
  setHandler(defineQuery('handoffObserved'), () => observation);
  setHandler(defineSignal('handoffFinish'), () => {
    finish = true;
  });
  const snapshot = await activities.prepareLocalTask(input);
  await activities.checkLocalTask(input, snapshot, 'baseline', null, null);
  await activities.writeLocalTask(input, snapshot);
  written = true;
  await condition(() => resume);
  observation = await activities.confirmHandoff(input, snapshot);
  await condition(() => finish);
  return observation;
}
