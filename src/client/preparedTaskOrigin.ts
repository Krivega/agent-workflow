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
  timedReceipt,
  type PreparedAssignment,
} from './preparedTaskJournal.js';
import { revocationMessage } from './taskStartRevocation.js';
import { ownerReport, verifyLiveEvents } from './preparedRunEvidence.js';
import { followTaskBackendRuns } from './taskBackend.js';

const unknown = 'task-dispatch-origin-unknown';
type Registration = ReturnType<typeof parsePreparedTaskRegistration>;
type Route = Registration | (() => Registration);

export function verifyPreparedRoot(
  client: Client,
  assignment: PreparedAssignment,
  runId: string,
  originOnly = true,
) {
  return followTaskBackendRuns(
    client,
    assignment.options.workflowId,
    { ...assignment, runId, originalSender: assignment.sender.identity },
    async (args, previous) => {
      // V1 has no successor input or checkpoint contract.
      requireContract(previous === undefined, unknown);
      requireContract(same(args, assignment.options.args), 'task-dispatch-origin-conflict');
    },
    originOnly,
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
  const entry = readPreparedHistory(directory);
  const { state, names, decision, recorded, detached, consistent } = entry;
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
  const withdrawal = state.receipt;
  requireContract(
    withdrawal === null ||
      (same(withdrawal.binding, binding) &&
        withdrawal.startNonce === reservation.startNonce &&
        withdrawal.mayHaveSent === true),
    unknown,
  );
  return {
    directory,
    entry,
    withdrawal,
    origin: { decision, receipt: recorded, runId: text(origin.runId), assignment },
  };
}

type Recorded = NonNullable<ReturnType<typeof recordedOrigin>>;

async function readLive(client: Client, origin: Recorded['origin']) {
  async function once() {
    const { description, events } = await verifyPreparedRoot(
      client,
      origin.assignment,
      origin.runId,
      false,
    );
    const pair = await verifyLiveEvents(client, origin, events, description.raw);
    requireContract(pair.status === description.status.name, unknown);
    return pair;
  }
  const pair = await once();
  requireContract(same(pair, await once()), unknown);
  return pair;
}

async function observe<T>(
  workspace: string,
  route: Route,
  workflowId: string,
  receipt: string | undefined,
  inspect: (client: Client, origin: Recorded['origin']) => Promise<T>,
) {
  const before = recordedOrigin(workspace, route, workflowId, receipt);
  if (before === null) return null;
  const { assignment } = before.origin;
  const { address, namespace, taskQueue } = assignment.route;
  const connection = Connection.lazy({
    address,
    interceptors: [],
    channelArgs: { 'grpc.enable_retries': 0 },
  });
  let observation;
  try {
    const client = new Client({ connection, namespace, identity: taskQueue });
    observation = await connection.withDeadline(Date.now() + 5000, () =>
      inspect(client, before.origin),
    );
  } finally {
    await connection.close();
  }
  const current = recordedOrigin(workspace, route, workflowId, before.origin.receipt);
  requireContract(
    current !== null &&
      same(before.origin, current.origin) &&
      same(before.entry.names, current.entry.names.slice(0, before.entry.names.length)) &&
      (before.withdrawal === null || same(before.withdrawal, current.withdrawal)),
    unknown,
  );
  return { ...current, observation };
}

// Internal proof of the original Run only, even after Continue-As-New.
export async function selectPreparedTaskOrigin(
  workspace: string,
  route: Route,
  workflowId: string,
  receipt?: string,
) {
  try {
    const selected = await observe(
      workspace,
      route,
      workflowId,
      receipt,
      async (client, origin) =>
        (await verifyPreparedRoot(client, origin.assignment, origin.runId)).description.status.name,
    );
    return selected === null
      ? null
      : {
          ...selected.origin,
          revoked: selected.withdrawal !== null,
          originalStatus: selected.observation,
        };
  } catch (cause) {
    throw new Error(unknown, { cause });
  }
}

export async function readWithPreparedOrigin<T>(
  workspace: string,
  config: unknown,
  workflowId: string,
  receipt: string | undefined,
  legacy: () => Promise<T>,
  requiresLegacyInput = false,
) {
  const unavailable = { status: 'unknown', reason: unknown, workflowId } as const;
  const route = () => parsePreparedTaskRegistration(config, workspace);
  try {
    const selected = await observe(workspace, route, workflowId, receipt, readLive);
    if (selected !== null) {
      if (requiresLegacyInput) return unavailable;
      const { origin, withdrawal, directory, entry, observation } = selected;
      const timed = withdrawal === null ? null : timedReceipt(directory + '.time', withdrawal);
      return {
        status: 'incomplete',
        reason: 'task-prepared-state-incomplete',
        workflowId,
        receipt: origin.receipt,
        runId: origin.runId,
        executionStatus: observation.status,
        report: ownerReport(directory, entry, observation, Date.now()),
        revoked: timed !== null,
        revocation:
          timed === null
            ? null
            : {
                acceptedAtMs: timed.acceptedAtMs,
                delayMs: timed.delayMs,
                message: revocationMessage(timed, null),
              },
      } as const;
    }
  } catch {
    return unavailable;
  }
  const outcome = await legacy().then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  // A preparation can appear while the legacy SDK reads a query or result.
  try {
    requireContract(recordedOrigin(workspace, route, workflowId, receipt) === null, unknown);
  } catch {
    return unavailable;
  }
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}
