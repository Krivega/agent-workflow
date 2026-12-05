import { dispatchQueue } from '../adapters/project/taskDispatchTransport.js';
import { taskDispatchRoles, type LocalProjectRegistration } from '../contracts/preparation.js';
import { requireContract } from '../contracts/project.js';

export function hostQueues(
  primary: string,
  projects: readonly { registration: LocalProjectRegistration }[],
) {
  // Keep first appearance order for --check, including a finalizer listed before other roles.
  const names = new Set<string>();
  const readers = new Map<string, string>();
  const finalization: string[] = [];
  const pollers: { taskQueue: string; type: 'Workflow' | 'Activity' }[] = [];
  function reserve(queue: string, workflows: boolean) {
    // A lone surrogate would be replaced in UTF-8 and could alias another queue on the wire.
    requireContract(
      queue.length > 0 && Buffer.from(queue).toString() === queue && !names.has(queue),
      'task-dispatch-role-queue',
    );
    names.add(queue);
    if (workflows) pollers.push({ taskQueue: queue, type: 'Workflow' });
    pollers.push({ taskQueue: queue, type: 'Activity' });
  }
  function reader(queue: string) {
    if (readers.has(queue)) return;
    const control = queue + '.control';
    reserve(queue, true);
    reserve(control, false);
    readers.set(queue, control);
  }
  reader(primary);
  for (const { registration } of projects) {
    const endpoint = registration.taskDispatch;
    for (const role of Object.keys(endpoint?.roleQueues ?? {})) {
      // dispatchQueue also routes primary workflows, which cannot be assigned as roles.
      requireContract(
        taskDispatchRoles.some((allowed) => allowed === role),
        'task-dispatch-role-queues',
      );
      const queue = dispatchQueue(endpoint, primary, role);
      if (role === 'FinalizationWorkflow') {
        // Each finalization Worker binds one registration.
        reserve(queue, true);
        finalization.push(queue);
      } else reader(queue);
    }
  }
  return { names: [...names], readers, finalization, pollers };
}
