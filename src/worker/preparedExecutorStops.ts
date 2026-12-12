import { collectPreparedExecutorStops } from '../client/preparedExecutorStops.js';
import { stopPreparedCheckExecutor } from '../adapters/project/preparedCheckExecutor.js';

// Host-only delivery to the immutable roster works independently of the
// Workflow signal, including when the original Run is no longer reachable.
export function deliverPreparedExecutorStops(
  workspace: string,
  projectId: string,
  taskId: string,
  receipt: string,
) {
  return collectPreparedExecutorStops(
    [workspace, projectId, taskId, receipt],
    stopPreparedCheckExecutor,
  );
}
