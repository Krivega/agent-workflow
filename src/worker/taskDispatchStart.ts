import { isDeepStrictEqual as same } from 'node:util';
import type { Client } from '@temporalio/client';
import {
  defaultPayloadConverter,
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
} from '@temporalio/common';
import { digest } from '../adapters/artifacts/files.js';
import type { TaskBackendRoute } from '../adapters/project/taskBackend.js';
import { followTaskBackendRuns } from '../client/taskBackend.js';
import type { StartScope } from '../client/taskStartRevocation.js';
import type { ArtifactRef, LocalProjectRegistration } from '../contracts/preparation.js';
import { object, requireContract, text } from '../contracts/project.js';
import type { inspectHostPreparation } from './hostStartPreparation.js';

export function dispatchOptions(
  workflowId: string,
  taskQueue: string,
  input: unknown,
  nonce: string,
  workflowIdConflictPolicy: WorkflowIdConflictPolicy = WorkflowIdConflictPolicy.USE_EXISTING,
) {
  return {
    args: [input],
    workflowId,
    taskQueue,
    workflowIdConflictPolicy,
    workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
    memo: { agentWorkflowDispatch: nonce },
  };
}

export function submitDispatch(
  client: Client,
  type: string,
  options: ReturnType<typeof dispatchOptions>,
) {
  return client.connection.withDeadline(Date.now() + 4500, () =>
    client.workflow.start(type, options),
  );
}

// An unqualified handle is only a locator. Both protocols verify the exact
// original execution on the registered server before accepting its identity.
export async function locateOriginal(client: Client, workflowId: string) {
  const { events } = await client.workflow.getHandle(workflowId).fetchHistory();
  return text(events?.[0]?.workflowExecutionStartedEventAttributes?.firstExecutionRunId);
}

type Checked = ReturnType<typeof inspectHostPreparation>;
export type PreparedReservation = {
  startNonce: string;
  admission: ArtifactRef;
  dispatch?: (Checked['dispatch'] & { consent: ReturnType<Checked['verify']> }) | undefined;
};

export type TrialSender = {
  client: Client;
  fingerprint: string;
  route: TaskBackendRoute;
  authorize(target: StartScope['target']): LocalProjectRegistration;
};

const conflict = 'task-dispatch-origin-conflict';
const workflowType = 'PreparedLocalTaskWorkflowV1';
export function trialQueue(queue: string) {
  return /^aw-prepared-trial-[a-f0-9]{32}$/u.test(queue);
}

export function preparedAssignment(
  sender: TrialSender,
  directory: string,
  scope: StartScope,
  reservation: PreparedReservation,
  reserved: string,
) {
  const { dispatch, admission, startNonce } = reservation;
  requireContract(
    dispatch !== undefined && same(dispatch.input.startAdmission, admission),
    conflict,
  );
  const { registration, ...route } = dispatch.route;
  const connection = object(object(sender.client.connection).options);
  const workflow = sender.client.workflow.options;
  const { identity, loadedDataConverter } = workflow;
  // An SDK interceptor can retry an ambiguous Start. grpc-js also supports
  // transparent retries below that interceptor. Require both to be disabled
  // on the dedicated sender connection before committing the decision.
  requireContract(
    connection.address === route.address &&
      same(connection.interceptors, []) &&
      object(connection.channelArgs)['grpc.enable_retries'] === 0 &&
      workflow.namespace === route.namespace &&
      same(workflow.interceptors, []) &&
      loadedDataConverter.payloadConverter === defaultPayloadConverter &&
      same(loadedDataConverter.payloadCodecs, []) &&
      loadedDataConverter.externalStorage === undefined,
    'task-dispatch-trial-required',
  );
  // No handler or public route exists for this version. Only an explicitly
  // isolated local SDK trial may place an execution on its own unused queue.
  requireContract(
    /^127\.0\.0\.1:[0-9]+$/u.test(route.address) &&
      trialQueue(route.taskQueue) &&
      identity === route.taskQueue &&
      same(route, sender.route) &&
      same(sender.authorize(scope.target), registration),
    'task-dispatch-trial-required',
  );
  const input = {
    schemaVersion: 1,
    input: dispatch.input,
    summary: scope.summary,
    reservation: reserved,
    ...(dispatch.templateResult === undefined
      ? {}
      : { template: { prepared: dispatch.templateResult, approval: dispatch.consent.signature } }),
  };
  const options = dispatchOptions(
    scope.target.workflowId,
    route.taskQueue,
    input,
    startNonce,
    WorkflowIdConflictPolicy.FAIL,
  );
  return {
    kind: 'prepared-task-assignment/1',
    backend: 'temporal',
    sender: { directory, identity, fingerprint: sender.fingerprint },
    target: scope.target,
    route,
    workflowType,
    options,
    startNonce,
    admission,
    argumentsHash: digest(JSON.stringify(options.args)),
  };
}

export type PreparedAssignment = ReturnType<typeof preparedAssignment>;

export async function verifyPreparedRun(
  client: Client,
  assignment: PreparedAssignment,
  candidate: string | undefined,
  pinned: boolean,
) {
  const { workflowId } = assignment.options;
  return client.connection.withDeadline(Date.now() + 5000, async () => {
    const runId = candidate ?? (await locateOriginal(client, workflowId));
    await followTaskBackendRuns(
      client,
      workflowId,
      {
        ...assignment,
        runId,
        originalSender: assignment.sender.identity,
      },
      async (args) => {
        requireContract(same(args, assignment.options.args), conflict);
      },
      true,
    );
    if (!pinned) await excludeOtherRoots(client, assignment, runId);
    return runId;
  });
}

// Visibility may lag. Use it only to discover additional candidates for
// rejection. The isolated server must have one trusted sender and retain all
// histories. The current root is checked independently of the visibility list.
async function excludeOtherRoots(client: Client, assignment: PreparedAssignment, selected: string) {
  const { workflowId } = assignment.options;
  const roots = new Set([await locateOriginal(client, workflowId)]);
  async function started(runId: string) {
    const { events } = await client.workflow
      .getHandle(workflowId, runId, { followRuns: false })
      .fetchHistory();
    const first = events?.[0]?.workflowExecutionStartedEventAttributes;
    requireContract(first?.workflowId === workflowId, conflict);
    return first;
  }
  for await (const item of client.workflow.list({ query: "WorkflowId = '" + workflowId + "'" })) {
    requireContract(item.workflowId === workflowId, conflict);
    if (item.runId !== selected && !roots.has(item.runId))
      roots.add(text((await started(text(item.runId))).firstExecutionRunId));
  }
  for (const root of roots) {
    if (root === selected) continue;
    const first = await started(root);
    requireContract(
      first.firstExecutionRunId === root && first.originalExecutionRunId === root,
      conflict,
    );
    if (text(first.identity) !== assignment.sender.identity) continue;
    const nonce = first.memo?.fields?.agentWorkflowDispatch;
    requireContract(
      nonce !== undefined && defaultPayloadConverter.fromPayload(nonce) !== assignment.startNonce,
      conflict,
    );
  }
}
