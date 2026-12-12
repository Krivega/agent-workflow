import type { Client, WorkflowClient, WorkflowHandle } from '@temporalio/client';
import { defineUpdate } from '@temporalio/workflow';
import { expect, it, vi } from 'vitest';
import { deferredTaskDispatchHandle } from '../../src/client/taskDispatchHandle.js';
import {
  protectedTaskHandle,
  type OriginRun,
  type TaskBackendSender,
} from '../../src/client/taskBackend.js';

it('resolves each SDK operation and an accepted Update against the selected Run', async () => {
  const updated = vi.fn(async () => 'confirmed');
  const accepted = {
    updateId: 'update',
    workflowId: 'workflow',
    workflowRunId: 'B',
    result: updated,
  };
  const operations = {
    result: vi.fn(async () => 'done'),
    describe: vi.fn(async () => 'described'),
    fetchHistory: vi.fn(async () => 'history'),
    cancel: vi.fn(async () => ({})),
    terminate: vi.fn(async () => ({})),
    signal: vi.fn(async () => {}),
    signalWithOptions: vi.fn(async () => {}),
    query: vi.fn(async () => 'observed'),
    queryWithOptions: vi.fn(async () => 'with options'),
    executeUpdate: vi.fn(async () => 'completed'),
    startUpdate: vi.fn(async () => accepted),
    getUpdateHandle: vi.fn(() => accepted),
  } as unknown as WorkflowHandle;
  const exact: (string | undefined)[] = [];
  const client = { options: { namespace: 'primary' } } as WorkflowClient;
  const selected = deferredTaskDispatchHandle('workflow', 'B', client, (operation, run) => {
    exact.push(run);
    return operation(operations);
  });
  expect(selected.client.getHandle('workflow', 'B')).toBe(selected);
  expect(() => selected.client.getHandle('workflow', 'C')).toThrow('task-dispatch-origin-conflict');
  expect(() => selected.client.getHandle('different')).toThrow('task-dispatch-origin-conflict');
  expect(() => selected.client.start).toThrow('task-dispatch-client-operation');
  expect(selected.client.options.namespace).toBe('primary');
  await selected.client.connection.close();
  await expect(selected.client.result('workflow', 'B')).resolves.toBe('done');
  await expect(selected.describe()).resolves.toBe('described');
  await expect(selected.fetchHistory()).resolves.toBe('history');
  await selected.cancel();
  await selected.terminate('requested');
  await selected.signal('signal', 4);
  await selected.signalWithOptions('signal', { args: [8] });
  await expect(selected.query('query')).resolves.toBe('observed');
  await expect(selected.queryWithOptions('query', {})).resolves.toBe('with options');
  await expect(selected.executeUpdate('command')).resolves.toBe('completed');
  const update = await selected.startUpdate('command', { waitForStage: 'ACCEPTED', args: [3] });
  expect(update).toMatchObject({ updateId: 'update', workflowId: 'workflow', workflowRunId: 'B' });
  await expect(update.result()).resolves.toBe('confirmed');
  await expect(selected.getUpdateHandle('update').result()).resolves.toBe('confirmed');
  expect(() => selected.getUpdateHandle('update', { workflowRunId: 'C' })).toThrow(
    'task-dispatch-origin-conflict',
  );
  expect(exact.every((run) => run === 'B')).toBe(true);

  const noRun = deferredTaskDispatchHandle('workflow', undefined, client, (operation, run) => {
    exact.push(run);
    return operation({ ...operations, startUpdate: async () => accepted } as WorkflowHandle);
  });
  expect(noRun.getUpdateHandle('update').workflowRunId).toBeUndefined();
  const opened = await noRun.startUpdate('command', { waitForStage: 'ACCEPTED' });
  await opened.result();
  expect(exact.slice(-2)).toEqual([undefined, 'B']);
  const legacyReceipt = { updateId: 'legacy', workflowId: 'workflow', result: updated };
  const retained = deferredTaskDispatchHandle('workflow', 'B', client, (operation, run) => {
    exact.push(run);
    return operation({ ...operations, startUpdate: async () => legacyReceipt } as WorkflowHandle);
  });
  const legacy = await retained.startUpdate('command', { waitForStage: 'ACCEPTED' });
  expect(legacy.workflowRunId).toBeUndefined();
  await expect(legacy.result()).resolves.toBe('confirmed');
  expect(exact.slice(-2)).toEqual(['B', 'B']);
  expect(operations.getUpdateHandle).toHaveBeenLastCalledWith('legacy', {});
});

it('permits only operations bound to the returned protected handle and preserves SDK replies', async () => {
  const raw = {
    result: vi.fn(async () => 'done'),
    fetchHistory: vi.fn(async () => ({ events: [] })),
    queryWithOptions: vi.fn(async () => 'observed'),
    getUpdateHandle: vi.fn(() => ({ result: async () => 'updated' })),
  };
  const client = {
    connection: {
      withDeadline: async (_deadline: number, run: () => Promise<unknown>) => run(),
      withAbortSignal: async (_signal: AbortSignal, run: () => Promise<unknown>) => run(),
    },
    workflow: { getHandle: vi.fn(() => raw), options: { namespace: 'primary' } },
  } as unknown as Client;
  const target = {
    projectId: 'p',
    workspaceId: 'w',
    taskId: 'one',
    hostId: 'worker',
    owner: 'operator',
    generation: 1,
  };
  const origin: OriginRun = {
    runId: 'run-A',
    request: {
      target,
      route: { namespace: 'primary', address: '127.0.0.1:7233', taskQueue: 'tasks' },
      workflowType: 'LocalTaskWorkflow',
      workflowId: 'aw/task/p/one',
      argumentsHash: 'a'.repeat(64),
      optionsHash: 'b'.repeat(64),
    },
  };
  const command = vi.fn<NonNullable<TaskBackendSender['command']>>(async (_origin, runId) => ({
    status: 'accepted',
    runId,
  }));
  const issue = vi.fn<NonNullable<TaskBackendSender['termination']>['issue']>(
    async (origin, reasonHash) => ({
      operation: 'TerminateWorkflowExecution',
      origin,
      reasonHash,
      token: 'valid',
    }),
  );
  const execute = vi.fn(async () => ({}));
  const sender: TaskBackendSender = {
    issue: vi.fn(),
    send: vi.fn(),
    command,
    termination: { issue, execute },
  };
  const handle = protectedTaskHandle(client, origin, sender);
  expect(handle.client.getHandle(origin.request.workflowId)).toBe(handle);
  expect(await handle.client.result(origin.request.workflowId)).toBe('done');
  expect(await handle.client.result(origin.request.workflowId, origin.runId)).toBe('done');
  expect(() => handle.client.result(origin.request.workflowId, 'replacement')).toThrow(
    'task-dispatch-origin-conflict',
  );
  expect(() => handle.client.result('foreign')).toThrow('task-dispatch-origin-conflict');
  expect(handle.client.options.namespace).toBe('primary');
  expect(await handle.client.connection.withDeadline(1, async () => 'deadline')).toBe('deadline');
  expect(
    await handle.client.connection.withAbortSignal(
      new AbortController().signal,
      async () => 'abort',
    ),
  ).toBe('abort');
  expect(() => handle.client.connection.workflowService).toThrow('task-dispatch-client-operation');
  expect(await handle.fetchHistory()).toEqual({ events: [] });
  expect(await handle.queryWithOptions('phase', {})).toBe('observed');
  await handle.signalWithOptions('first', {});
  await handle.signalWithOptions('second', { args: [1] });
  expect(await handle.executeUpdate(defineUpdate<unknown>('third'))).toBe('updated');
  expect(command.mock.calls.map((call) => call[1])).toEqual(['run-A', 'run-A', 'run-A']);
  await expect(handle.terminate()).resolves.toEqual({});
  expect(issue).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({ origin }), undefined);
  const successor = protectedTaskHandle(client, origin, sender, 'successor');
  await expect(successor.terminate()).rejects.toThrow('task-dispatch-origin-conflict');
  await expect(
    protectedTaskHandle(client, origin, { issue: vi.fn(), send: vi.fn() }).cancel(),
  ).rejects.toThrow('task-dispatch-not-authorized');
});
