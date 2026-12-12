// Test choreography only. The host supplies every Activity, including actual ledger debits.
import {
  condition,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';

export async function BudgetProbe(input, rounds, controlQueue) {
  const options = { startToCloseTimeout: '1 minute', retry: { maximumAttempts: 1 } };
  const models = proxyActivities(options);
  const controls = proxyActivities({
    ...options,
    taskQueue: controlQueue ?? workflowInfo().taskQueue + '.control',
  });
  const receipts = [];
  let releases = 0;
  setHandler(defineSignal('advance'), () => {
    releases++;
  });
  setHandler(defineQuery('receipts'), () => receipts);
  async function load({ reader, key }) {
    const permit = await controls.registerReader(reader, key);
    const epoch = { permit, revision: 0, attempt: 0 };
    const prepared = await models.prepareControlledReader(reader, epoch);
    const session = await models.createReader(reader, prepared, epoch);
    return models.loadReader(reader, prepared, session, epoch);
  }
  // Probe the identical input without issuing STOP against the other Run.
  if (rounds === null) return controls.prepareTaskExecution(input);
  if (!rounds.length) {
    try {
      return await controls.prepareTaskExecution(input);
    } catch (error) {
      // A rejected preparation must still allow inspection and confirmation of STOP.
      await controls.captureTaskExecutionBudget(input, null);
      await controls.stopLocalTask(input);
      throw error;
    }
  }
  for (const [index, round] of rounds.entries()) {
    if (index) await condition(() => releases >= index);
    const admission = await controls.prepareTaskExecution(input);
    const previous = receipts.at(-1)?.after.manifest ?? null;
    const before = await controls.captureTaskExecutionBudget(input, previous);
    await load(round);
    const after = await controls.captureTaskExecutionBudget(input, before.manifest);
    receipts.push({ admission, before, after });
  }
  const extra = rounds.at(-1).extra;
  if (extra) {
    try {
      await load(extra);
    } catch (error) {
      if (!error.cause?.message.includes('reader-model-budget-exhausted')) throw error;
    }
  }
  const final = await controls.captureTaskExecutionBudget(input, receipts.at(-1).after.manifest);
  return { receipts, final, stop: await controls.stopLocalTask(input) };
}
