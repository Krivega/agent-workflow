import type { WorkflowClient } from '@temporalio/client';
import type { WorkflowHandle, WorkflowUpdateHandle } from '@temporalio/client';
import type {
  QueryDefinition,
  SignalDefinition,
  UpdateDefinition,
  Workflow,
} from '@temporalio/common';
import type { WorkflowUpdateOptions } from '@temporalio/client';
import { requireContract } from '../contracts/project.js';

type UpdateOptions = WorkflowUpdateOptions & { args?: unknown[] };
type UpdateCall<Ret> = string | UpdateDefinition<Ret, unknown[]>;

export function deferredTaskDispatchHandle<T extends Workflow>(
  workflowId: string,
  runId: string | undefined,
  client: WorkflowClient,
  use: <Ret>(operation: (handle: WorkflowHandle<T>) => Promise<Ret>, run?: string) => Promise<Ret>,
): WorkflowHandle<T> {
  const resolved: WorkflowHandle<T> = {
    workflowId,
    client: new Proxy(client, {
      get(target, property, receiver: unknown) {
        if (property === 'getHandle' || property === 'result') {
          return (id: string, run?: string) => {
            requireContract(
              id === workflowId && (run === undefined || run === runId),
              'task-dispatch-origin-conflict',
            );
            return property === 'getHandle' ? resolved : resolved.result();
          };
        }
        if (property === 'connection') return { close: async () => {} };
        requireContract(property === 'options', 'task-dispatch-client-operation');
        return Reflect.get(target, property, receiver) as unknown;
      },
    }),
    result: () => use((handle) => handle.result(), runId),
    describe: () => use((handle) => handle.describe(), runId),
    fetchHistory: () => use((handle) => handle.fetchHistory(), runId),
    cancel: () => use((handle) => handle.cancel(), runId),
    terminate: (reason) => use((handle) => handle.terminate(reason), runId),
    signal<Args extends unknown[]>(definition: string | SignalDefinition<Args>, ...args: Args) {
      return use((handle) => handle.signal(definition, ...args), runId);
    },
    signalWithOptions: (name, options) =>
      use((handle) => handle.signalWithOptions(name, options), runId),
    query<Ret, Args extends unknown[] = []>(
      definition: string | QueryDefinition<Ret, Args>,
      ...args: Args
    ) {
      return use((handle) => handle.query(definition, ...args), runId);
    },
    queryWithOptions: (name, options) =>
      use((handle) => handle.queryWithOptions(name, options), runId),
    executeUpdate<Ret>(definition: UpdateCall<Ret>, options?: UpdateOptions) {
      const { args, ...values } = options ?? {};
      return use(
        (handle) =>
          handle.executeUpdate<Ret, [unknown, ...unknown[]]>(
            definition as string | UpdateDefinition<Ret, [unknown, ...unknown[]]>,
            {
              ...values,
              args: (args ?? []) as [unknown, ...unknown[]],
            },
          ),
        runId,
      );
    },
    async startUpdate<Ret>(
      definition: UpdateCall<Ret>,
      options: UpdateOptions & { waitForStage: 'ACCEPTED' },
    ) {
      const { args, ...values } = options;
      const accepted = await use(
        (handle) =>
          handle.startUpdate<Ret, [unknown, ...unknown[]]>(
            definition as string | UpdateDefinition<Ret, [unknown, ...unknown[]]>,
            {
              ...values,
              args: (args ?? []) as [unknown, ...unknown[]],
            },
          ),
        runId,
      );
      return {
        updateId: accepted.updateId,
        workflowId: accepted.workflowId,
        ...(accepted.workflowRunId === undefined ? {} : { workflowRunId: accepted.workflowRunId }),
        result: () =>
          use(
            (handle) =>
              handle
                .getUpdateHandle<Ret>(accepted.updateId, {
                  ...(accepted.workflowRunId === undefined
                    ? {}
                    : { workflowRunId: accepted.workflowRunId }),
                })
                .result(),
            accepted.workflowRunId ?? runId,
          ),
      };
    },
    getUpdateHandle<Ret>(
      updateId: string,
      options?: Parameters<WorkflowHandle['getUpdateHandle']>[1],
    ): WorkflowUpdateHandle<Ret> {
      requireContract(
        runId === undefined ||
          options?.workflowRunId === undefined ||
          options.workflowRunId === runId,
        'task-dispatch-origin-conflict',
      );
      const selected = options?.workflowRunId ?? runId;
      return {
        updateId,
        workflowId,
        ...(selected === undefined ? {} : { workflowRunId: selected }),
        result: () =>
          use((handle) => handle.getUpdateHandle<Ret>(updateId, options).result(), selected),
      };
    },
  };
  return resolved;
}
