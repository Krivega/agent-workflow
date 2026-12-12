import { isDeepStrictEqual as same } from 'node:util';
import {
  taskBackendPolicy,
  trustedTaskBackendRegistration,
} from '../adapters/project/taskBackend.js';
import { requireContract } from '../contracts/project.js';
import { parsePreparedTaskRegistration } from './preparedTaskRegistration.js';
import {
  reservedDispatch,
  trialQueue,
  type Evidence,
  type PreparedReservation,
} from './preparedTaskJournal.js';

const unknown = 'task-dispatch-origin-unknown';

// Recovery requires the current project binding even if start authority has
// expired. Use the route in that binding and match it to the original reserve.
export function activePreparedRoute(
  workspace: string,
  preparation: Evidence,
  reservation: PreparedReservation,
) {
  const policy = taskBackendPolicy(workspace);
  requireContract(policy !== null && preparation.policy.policy.home === policy.home, unknown);
  const pinned = preparation.policy.scope.binding;
  const active = policy.bindings?.find(
    (row) => row.projectId === pinned.projectId && row.taskId === pinned.taskId,
  );
  requireContract(same(active, pinned), unknown);
  const route = parsePreparedTaskRegistration(
    trustedTaskBackendRegistration(policy, workspace, pinned),
    workspace,
  );
  requireContract(
    same(route, reservedDispatch(reservation).route) &&
      /^127\.0\.0\.1:[0-9]+$/u.test(route.address) &&
      trialQueue(route.taskQueue),
    unknown,
  );
  return route;
}
