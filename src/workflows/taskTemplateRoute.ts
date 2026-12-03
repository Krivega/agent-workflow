import { requireContract } from '../contracts/project.js';
import type { RouteStep, TaskRouteRun, TaskRouteStoredOutput } from '../contracts/taskTemplates.js';
import {
  checkedTaskRouteOutputs,
  sameRouteOutput,
  validateTaskTemplateGraph,
} from '../policy/taskTemplates.js';

/** Temporal replays the producer promises before it schedules a dependent step. */
export async function runTaskTemplatePhase(
  run: TaskRouteRun,
  steps: readonly RouteStep[],
  phase: RouteStep['phase'],
  prior: readonly TaskRouteStoredOutput[],
  ports: {
    verifyOutput(producer: RouteStep, output: TaskRouteStoredOutput): Promise<void>;
    execute(
      step: RouteStep,
      inputs: readonly TaskRouteStoredOutput[],
    ): Promise<TaskRouteStoredOutput[]>;
  },
): Promise<TaskRouteStoredOutput[]> {
  validateTaskTemplateGraph(steps);
  const byId = new Map(steps.map((step) => [step.id, step]));
  const completed = new Map<string, TaskRouteStoredOutput[]>();
  if (phase === 'acceptance') {
    for (const step of steps)
      if (step.phase === 'planning')
        completed.set(
          step.id,
          checkedTaskRouteOutputs(
            run,
            step,
            prior.filter(({ step: id }) => id === step.id),
          ),
        );
  }
  requireContract(
    prior.length === [...completed.values()].reduce((count, values) => count + values.length, 0),
    'task-template-route-output-prior-phase',
  );
  const executing = new Map<string, Promise<TaskRouteStoredOutput[]>>();
  function schedule(step: RouteStep): Promise<TaskRouteStoredOutput[]> {
    const existing = executing.get(step.id);
    if (existing !== undefined) return existing;
    const pending = Promise.all(
      step.inputs.map(async (input) => {
        const producer = byId.get(input.step)!;
        const outputs = completed.get(input.step) ?? (await schedule(producer));
        const output = outputs.find((value) => sameRouteOutput(input, value.output))!;
        return { producer, output };
      }),
    ).then(async (dependencies) => {
      for (const { producer, output } of dependencies) await ports.verifyOutput(producer, output);
      return checkedTaskRouteOutputs(
        run,
        step,
        await ports.execute(
          step,
          dependencies.map(({ output }) => output),
        ),
      );
    });
    executing.set(step.id, pending);
    return pending;
  }
  const done = await Promise.allSettled(steps.filter((step) => step.phase === phase).map(schedule));
  return done.flatMap((step) => {
    if (step.status === 'rejected') throw step.reason;
    return step.value;
  });
}
