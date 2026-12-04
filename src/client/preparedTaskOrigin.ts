import { dirname } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { Client, Connection } from '@temporalio/client';
import { checkRegistration } from '../policy/preparation.js';
import { taskStartTarget } from '../policy/taskStartAdmission.js';
import { identifier, parseProject, requireContract, text } from '../contracts/project.js';
import {
  checkPreparedTask,
  preparedTaskDirectory,
  taskBackendPolicy,
  trustedTaskBackendRegistration,
} from '../adapters/project/taskBackend.js';
import { dispatchFingerprint } from './taskDispatch.js';
import { parsePreparedTaskRegistration } from './preparedTaskRegistration.js';
import {
  evidenceVersion,
  excludeLegacy,
  fixedAssignment,
  preparedOwner,
  readPreparedHistory,
  trialQueue,
  type PreparedAssignment,
} from './preparedTaskJournal.js';
import { followTaskBackendRuns } from './taskBackend.js';

const unknown = 'task-dispatch-origin-unknown';
type Registration = ReturnType<typeof parsePreparedTaskRegistration>;
type Route = Registration | (() => Registration);

export function verifyPreparedRoot(client: Client, assignment: PreparedAssignment, runId: string) {
  return followTaskBackendRuns(
    client,
    assignment.options.workflowId,
    { ...assignment, runId, originalSender: assignment.sender.identity },
    async (args) => {
      requireContract(same(args, assignment.options.args), 'task-dispatch-origin-conflict');
    },
    true,
  );
}

// There is one immutable journal per registered task. Never use the caller's
// receipt as a path, a start permission or a hint to the latest execution.
function recordedOrigin(
  workspace: string,
  registration: Route,
  workflowId: string,
  receipt: string | undefined,
) {
  const parts = workflowId.split('/');
  const projectId = identifier(parts[2]),
    taskId = identifier(parts[3]);
  requireContract(workflowId === 'aw/task/' + projectId + '/' + taskId, unknown);
  const directory = preparedTaskDirectory(workspace, projectId, taskId);
  if (directory === null) {
    requireContract(receipt === undefined, unknown);
    return null;
  }
  const route = typeof registration === 'function' ? registration() : registration;
  const policy = taskBackendPolicy(workspace);
  requireContract(
    policy !== null && parseProject(route.registration.project).projectId === projectId,
    unknown,
  );
  const { state, names, decision, recorded, detached, consistent } = readPreparedHistory(directory);
  const { preparation, binding, reservation, origin, assignment } = state;
  requireContract(
    consistent &&
      detached === null &&
      preparation?.version === evidenceVersion &&
      decision !== undefined &&
      recorded !== undefined &&
      names.indexOf(recorded) > names.indexOf(decision) &&
      (receipt === undefined || receipt === recorded) &&
      origin?.decision === decision &&
      assignment !== undefined &&
      reservation?.dispatch !== undefined &&
      binding.workspace === workspace &&
      binding.target.workflowId === workflowId &&
      binding.target.projectId === projectId &&
      binding.target.taskId === taskId,
    unknown,
  );
  const owner = preparedOwner(directory, preparation);
  requireContract(
    owner.projectId === projectId &&
      owner.taskId === taskId &&
      preparation.policy.policy.home === policy.home,
    unknown,
  );
  checkPreparedTask(policy.home, owner, names);
  const pinned = preparation.policy.scope.binding;
  const active = policy.bindings?.find(
    (row) => row.projectId === projectId && row.taskId === taskId,
  );
  requireContract(same(active, pinned), unknown);
  const registered = parsePreparedTaskRegistration(
    trustedTaskBackendRegistration(policy, workspace, pinned),
    workspace,
  );
  requireContract(
    same(route, registered) &&
      same(route, reservation.dispatch.route) &&
      /^127\.0\.0\.1:[0-9]+$/u.test(route.address) &&
      trialQueue(route.taskQueue),
    unknown,
  );
  const input = reservation.dispatch.input.admission.preparation;
  checkRegistration(input, registered.registration);
  requireContract(
    input.card === pinned.card && same(taskStartTarget(input), binding.target),
    unknown,
  );
  const root = dirname(directory);
  excludeLegacy(policy.home, root, binding);
  const reserved = text(names[names.indexOf(decision) - 1]);
  const sender = {
    directory: root,
    identity: route.taskQueue,
    fingerprint: dispatchFingerprint(assignment.sender.fingerprint),
  };
  requireContract(
    same(assignment, fixedAssignment(sender, binding, reservation, reserved)),
    unknown,
  );
  return {
    decision,
    receipt: recorded,
    runId: text(origin.runId),
    assignment,
    revoked: state.receipt !== null,
  };
}

// This observation covers the original Run only, even after Continue-As-New.
// A future full reader must verify successors before publishing their state.
export async function selectPreparedTaskOrigin(
  workspace: string,
  route: Route,
  workflowId: string,
  receipt?: string,
) {
  try {
    const before = recordedOrigin(workspace, route, workflowId, receipt);
    if (before === null) return null;
    const { address, namespace, taskQueue } = before.assignment.route;
    const connection = Connection.lazy({
      address,
      interceptors: [],
      channelArgs: { 'grpc.enable_retries': 0 },
    });
    try {
      const client = new Client({ connection, namespace, identity: taskQueue });
      const { description } = await connection.withDeadline(Date.now() + 5000, () =>
        verifyPreparedRoot(client, before.assignment, before.runId),
      );
      const current = recordedOrigin(workspace, route, workflowId, before.receipt);
      requireContract(
        current !== null &&
          same({ ...before, revoked: current.revoked }, current) &&
          (!before.revoked || current.revoked),
        unknown,
      );
      return { ...current, originalStatus: description.status.name };
    } finally {
      await connection.close();
    }
  } catch (cause) {
    throw new Error(unknown, { cause });
  }
}
