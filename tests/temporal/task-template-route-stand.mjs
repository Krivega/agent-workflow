import {
  condition,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import { runTaskTemplatePhase } from '../../dist/workflows/taskTemplateRoute.js';

const ports = proxyActivities({
  startToCloseTimeout: '15 seconds',
  retry: { maximumAttempts: 2, initialInterval: '100 milliseconds' },
});

export async function routeStand({ steps, identity }) {
  const { workflowId, runId } = workflowInfo();
  const run = { ...identity, workflowId, runId };
  let released = false;
  let ready = false;
  setHandler(defineSignal('releaseReceiver'), () => {
    released = true;
  });
  setHandler(defineQuery('receiverReady'), () => ready);
  return runTaskTemplatePhase(run, steps, 'planning', [], {
    verifyOutput: (producer, output) => ports.verifyStepOutput(run, producer, output),
    async execute(step, inputs) {
      if (step.id === 'architect') {
        ready = true;
        await condition(() => released);
      }
      return ports.executeStep(run, step, inputs);
    },
  });
}
