// The fixture holds each accepted start so the test can inspect its exact Run and queue.
import {
  condition,
  defineQuery,
  defineSignal,
  defineUpdate,
  setHandler,
} from '@temporalio/workflow';

async function retainInput(query, input, completeAfterSignal = false) {
  let state = 0;
  setHandler(defineQuery(query), () => input);
  setHandler(defineQuery('dispatchValue'), () => state);
  setHandler(defineSignal('dispatchIncrement'), (amount) => {
    state += amount;
  });
  setHandler(defineUpdate('dispatchAdd'), (amount) => {
    state += amount;
    return state;
  });
  setHandler(defineUpdate('readerControl'), (command) => ({
    commandId: command.commandId,
    hash: command.hash,
    revision: command.expectedRevision + 1,
    authorization: command.source,
  }));
  await condition(() => completeAfterSignal && state > 0);
  return input;
}

export async function AuditWorkflow(input) {
  return retainInput('auditInput', input);
}
export async function ControlledReaderWorkflow(input) {
  return retainInput('readerInput', input);
}
export async function ReviewWorkflow(input) {
  return retainInput('reviewInput', input);
}
export async function LocalAdmissionWorkflow(input) {
  return retainInput('localAdmissionInput', input);
}
export async function FinalizationWorkflow(input) {
  return retainInput('finalizationInput', input, true);
}
