import { dirname } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import type { Client } from '@temporalio/client';
import { checkRegistration } from '../policy/preparation.js';
import { taskStartTarget } from '../policy/taskStartAdmission.js';
import { identifier, parseProject, requireContract, text } from '../contracts/project.js';
import { checkPreparedTask, preparedTaskDirectory } from '../adapters/project/taskBackend.js';
import { activePreparedRoute } from './preparedActiveRoute.js';
import {
  readSuccessorDelivery,
  successorSource,
  successorObservation,
} from './preparedSuccessorStatus.js';
import { inspectPreparedExecutorStops } from './preparedExecutorStops.js';
export { activePreparedRoute } from './preparedActiveRoute.js';
import { dispatchFingerprint } from './taskDispatch.js';
import { parsePreparedTaskRegistration } from './preparedTaskRegistration.js';
import {
  assignedInstance,
  hasPreparedOwner,
  excludeLegacy,
  fixedAssignment,
  preparedOwner,
  readPreparedHistory,
  timedReceipt,
  type PreparedAssignment,
} from './preparedTaskJournal.js';
import { revocationMessage } from './taskStartRevocation.js';
import { checkedWithdrawalIntent } from './preparedWithdrawal.js';
import {
  ownerReport,
  preparedReadOptions,
  verifyLiveEvents,
  withPreparedReader,
} from './preparedRunEvidence.js';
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
  requireContract(parseProject(route.registration.project).projectId === projectId, unknown);
  const entry = readPreparedHistory(directory);
  const { state, names, decision, recorded, detached, consistent } = entry;
  const { preparation, binding, reservation, origin, assignment } = state;
  requireContract(
    consistent &&
      detached === null &&
      hasPreparedOwner(preparation) &&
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
  requireContract(owner.projectId === projectId && owner.taskId === taskId, unknown);
  const registered = activePreparedRoute(workspace, preparation, reservation);
  requireContract(same(route, registered), unknown);
  const home = preparation.policy.policy.home;
  checkPreparedTask(home, owner, names);
  const pinned = preparation.policy.scope.binding;
  const input = reservation.dispatch.input.admission.preparation;
  checkRegistration(input, registered.registration);
  requireContract(
    input.card === pinned.card && same(taskStartTarget(input), binding.target),
    unknown,
  );
  const root = dirname(directory);
  excludeLegacy(home, root, binding);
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
    readRoute: { route: registered, instance: assignedInstance(preparation.version, reservation) },
    origin: { decision, receipt: recorded, runId: text(origin.runId), assignment },
  };
}

type Recorded = NonNullable<ReturnType<typeof recordedOrigin>>;

async function readLive(client: Client, { origin, entry }: Recorded, deadline: number) {
  const intent = checkedWithdrawalIntent(entry.state);
  async function once() {
    if (entry.state.handoffIntent) {
      const { workspace, target } = entry.state.binding;
      const source = successorSource([workspace, target.projectId, target.taskId, origin.receipt]);
      requireContract(same(source.run.entry.names, entry.names), unknown);
      const child = await successorObservation(source, 'inspect', deadline);
      if (child.runId !== null) {
        const successor = {
          runId: child.runId,
          delivery:
            child.delivery === 'held-run-ended'
              ? ('held-run-ended' as const)
              : child.delivery === 'received'
                ? ('signal-recorded' as const)
                : ('unknown' as const),
        };
        // The root start remains the report anchor. Closing the receiving
        // Workflow after withdrawal does not establish a whole-task end.
        return {
          successor,
          rootHistory: child.rootHistory,
          childHistory: child.childHistory,
          status: child.executionStatus,
          delivery: 'absent' as const,
          start: child.rootStart,
          end: null,
          closure: null,
          heldHistory: undefined,
        };
      }
    }
    const { description, events } = await verifyPreparedRoot(
      client,
      origin.assignment,
      origin.runId,
      false,
    );
    const pair = await verifyLiveEvents(
      client,
      origin,
      events,
      description.raw,
      intent,
      entry.state.firstAdmission,
    );
    requireContract(pair.status === description.status.name, unknown);
    return { ...pair, successor: undefined };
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
  inspect: (client: Client, recorded: Recorded, deadline: number) => Promise<T>,
  deadline = Date.now() + 5000,
) {
  const before = recordedOrigin(workspace, route, workflowId, receipt);
  if (before === null) return null;
  const { assignment } = before.origin;
  const intent = checkedWithdrawalIntent(before.entry.state);
  const options = preparedReadOptions(before.readRoute);
  const observation = await withPreparedReader(assignment, options, (client, connection) =>
    connection.withDeadline(deadline, () => inspect(client, before, deadline)),
  );
  const current = recordedOrigin(workspace, route, workflowId, before.origin.receipt);
  requireContract(
    current !== null &&
      same(before.origin, current.origin) &&
      same(before.entry.state.firstAdmission, current.entry.state.firstAdmission) &&
      same(intent, checkedWithdrawalIntent(current.entry.state)) &&
      same(before.entry.state.handoffIntent, current.entry.state.handoffIntent) &&
      (!before.entry.state.handoffIntent || same(before.entry.names, current.entry.names)) &&
      same(options, preparedReadOptions(current.readRoute)) &&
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
      async (client, { origin }) =>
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
  const deadline = Date.now() + 5000;
  const unavailable = { status: 'unknown', reason: unknown, workflowId } as const;
  const route = () => parsePreparedTaskRegistration(config, workspace);
  try {
    const selected = await observe(workspace, route, workflowId, receipt, readLive, deadline);
    if (selected !== null) {
      if (requiresLegacyInput) return unavailable;
      const { origin, withdrawal, directory, entry, observation } = selected;
      const timed = withdrawal === null ? null : timedReceipt(directory + '.time', withdrawal);
      const delivery = observation.delivery === 'absent' ? 'unknown' : observation.delivery;
      const executors =
        timed !== null && entry.state.firstAdmission?.executors
          ? await inspectPreparedExecutorStops(
              workspace,
              entry.state.binding.target.projectId,
              entry.state.binding.target.taskId,
              origin.receipt,
            )
          : undefined;
      const successor = observation.successor &&
        executors && {
          ...observation.successor,
          executorStops: executors,
        };
      const progress = origin.assignment.instance
        ? ({ delivery, ...(executors && { executors }), ...(successor && { successor }) } as const)
        : {};
      return {
        status: 'incomplete',
        reason: 'task-prepared-state-incomplete',
        workflowId,
        receipt: origin.receipt,
        runId: origin.runId,
        executionStatus: observation.status,
        ...(observation.successor && {
          originRunId: origin.runId,
          successorRunId: observation.successor.runId,
        }),
        ...(entry.state.firstAdmission && { firstAdmission: 'recorded' as const }),
        report: ownerReport(directory, entry, observation, Date.now()),
        revoked: timed !== null,
        revocation:
          timed === null
            ? null
            : {
                acceptedAtMs: timed.acceptedAtMs,
                delayMs: timed.delayMs,
                ...progress,
                message: revocationMessage({ ...timed, ...progress }, null),
              },
      } as const;
    }
  } catch {
    // An unreachable or continued Run cannot acknowledge a Workflow signal.
    // The independently pinned host roster can still account for local stops.
    try {
      const current = recordedOrigin(workspace, route, workflowId, receipt);
      if (
        !requiresLegacyInput &&
        current?.withdrawal &&
        current.entry.state.firstAdmission?.executors
      ) {
        const { target } = current.entry.state.binding;
        const executors = await inspectPreparedExecutorStops(
          workspace,
          target.projectId,
          target.taskId,
          current.origin.receipt,
        );
        const successor = current.entry.state.handoffIntent && {
          ...(await readSuccessorDelivery(
            [workspace, target.projectId, target.taskId, current.origin.receipt],
            deadline,
          )),
          executorStops: executors,
        };
        const timed = timedReceipt(current.directory + '.time', current.withdrawal);
        const delivery = 'unknown' as const;
        return {
          ...unavailable,
          reason: 'task-prepared-history-unknown' as const,
          receipt: current.origin.receipt,
          runId: current.origin.runId,
          revoked: true,
          revocation: {
            acceptedAtMs: timed.acceptedAtMs,
            delayMs: timed.delayMs,
            delivery,
            executors,
            ...(successor && { successor }),
            message: revocationMessage(
              { ...timed, delivery, executors, ...(successor && { successor }) },
              null,
            ),
          },
        };
      }
    } catch {
      // The local binding is unavailable too.
    }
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
