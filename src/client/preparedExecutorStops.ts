import { isDeepStrictEqual as same } from 'node:util';
import { independentTaskHold } from '../adapters/project/taskBackend.js';
import { inspectPreparedCheckStop } from '../adapters/project/preparedCheckExecutor.js';
import { requireContract } from '../contracts/project.js';
import type { ArtifactRef } from '../contracts/preparation.js';
import { preparedWithdrawal, type PreparedExecutor } from './preparedTaskJournal.js';
import { activePreparedRoute } from './preparedActiveRoute.js';
import { recordedAssignment } from './preparedRunEvidence.js';

type Key = [workspace: string, projectId: string, taskId: string, receipt: string];

function sources(key: Key) {
  const { entry, origin, home, owner } = recordedAssignment(...key);
  const { state, names } = entry;
  const withdrawal = preparedWithdrawal(state);
  const route = activePreparedRoute(key[0], state.preparation!, state.reservation!);
  const first = state.firstAdmission;
  requireContract(
    first?.executors?.length &&
      first.receipt === origin.receipt &&
      first.runId === origin.runId &&
      independentTaskHold(home, owner, names, null, false),
    'task-executor-stop-unknown',
  );
  const participants = first.executors.map((executor) => ({
    artifactRoot: route.registration.artifactRoot,
    executor,
    started: state.executorStarts?.includes(executor.id) === true,
    receipt: first.receipt,
    runId: origin.runId,
    withdrawal,
  }));
  return {
    participants,
    recordedRun: route.registration.preparedWorkflowVersion === 2 ? origin.runId : undefined,
  };
}

export function stopResults(
  roster: readonly PreparedExecutor[],
  results: PromiseSettledResult<ArtifactRef | null>[],
  recordedRun?: string,
) {
  return roster.map(({ id }, index) => {
    const result = results[index]!;
    const ack = result.status === 'fulfilled' ? result.value : null;
    const status = ack === null ? ('unknown' as const) : ('confirmed' as const);
    return { id, status, ...(recordedRun && { runId: recordedRun, ...(ack && { ack }) }) };
  });
}

// A missing participant must not suppress delivery to the rest of the roster.
// Recheck the independent assignment and the prohibition after all observations.
export async function collectPreparedExecutorStops(
  key: Key,
  check: typeof inspectPreparedCheckStop,
) {
  try {
    const before = sources(key);
    const results = await Promise.allSettled(
      before.participants.map(async (source) => check(source)),
    );
    requireContract(same(before, sources(key)), 'task-executor-stop-unknown');
    const executors = stopResults(
      before.participants.map(({ executor }) => executor),
      results,
      before.recordedRun,
    );
    return {
      status: executors.every((row) => row.status === 'confirmed')
        ? ('confirmed' as const)
        : ('unknown' as const),
      executors,
    };
  } catch {
    return { status: 'unknown' as const, executors: [] };
  }
}

export function inspectPreparedExecutorStops(...key: Key) {
  return collectPreparedExecutorStops(key, inspectPreparedCheckStop);
}
