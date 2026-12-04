import { Client, Connection, WorkflowClient } from '@temporalio/client';
import { defaultPayloadConverter } from '@temporalio/common';
import { historyFromJSON } from '@temporalio/common/proto-utils';
import proto from '@temporalio/proto';
import { execFileSync } from 'node:child_process';
import { inspect } from 'node:util';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localTaskFixture } from './localTaskFixture.js';
import {
  bindTaskBackendClient,
  requireClientTaskBackend,
  reserveNewTaskBackend,
  followTaskBackendRuns,
  startOnTaskBackend,
  withTaskBackendHandle,
  replayTaskBackendStart,
  closeTaskBackendReadContext,
  requireClientTaskStart,
  type TaskBackendSender,
} from '../../src/client/taskBackend.js';
import {
  reserveTaskBackendOnHost as reserveTaskBackend,
  taskBackendHome,
  taskDispatchControlPath,
} from '../../src/adapters/project/taskBackend.js';
import { startPreparation } from '../../src/client/preparation.js';
import * as dispatchPort from '../../src/client/taskDispatch.js';
import type { TaskDispatchEndpoint } from '../../src/contracts/preparation.js';
import { startLocalTask } from '../../src/client/localTask.js';
import { preparationActivities } from '../../src/activities/preparation.js';
import { parsePreparation } from '../../src/policy/preparation.js';
import { digest } from '../../src/adapters/artifacts/files.js';
import { declareBackendFixture } from '../backendPolicyFixture.js';
import { controlTaskExecution, makeTaskExecutionCommand } from '../../src/client/taskExecution.js';
import { localTaskKey } from '../../src/policy/localTask.js';

afterEach(() => vi.restoreAllMocks());
const { EventType, ContinueAsNewInitiator } = proto.temporal.api.enums.v1;
const dispatchEndpoint: TaskDispatchEndpoint = {
  url: 'https://127.0.0.1:1/',
  ca: '/fixture/ca',
  cert: '/fixture/cert',
  key: '/fixture/key',
  serverFingerprint: 'a'.repeat(64),
};
function fixture() {
  const f = localTaskFixture();
  const input = parsePreparation(f.input.admission.preparation);
  const handle = { query: vi.fn(async () => input) };
  const start = vi.fn(async () => handle);
  const route = { address: '127.0.0.1:7233', namespace: 'default', taskQueue: 'queue' };
  const client = {
    workflow: { start },
    connection: { options: { address: route.address } },
    options: { namespace: route.namespace },
  } as unknown as Client;
  const home = taskBackendHome(f.workspace);
  function policy(newTasks = 'temporal') {
    declareBackendFixture(f.workspace);
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'backend-policy.json'),
      JSON.stringify({ schemaVersion: 1, newTasks }),
    );
  }
  function assign(backend: 'legacy' | 'temporal', taskDispatch?: TaskDispatchEndpoint) {
    const path = join(f.root, 'backend-registration.json');
    const bytes = Buffer.from(
      JSON.stringify({
        ...route,
        registration: {
          ...f.registration,
          ...(taskDispatch === undefined ? {} : { taskDispatch }),
        },
      }),
    );
    writeFileSync(path, bytes, { mode: 0o600 });
    const policyPath = join(home, 'backend-policy.json');
    writeFileSync(
      policyPath,
      JSON.stringify({
        schemaVersion: 3,
        newTasks: 'temporal',
        bindings: [
          {
            workspaceRoot: f.workspace,
            workspaceId: input.project.workspaceId,
            projectId: input.project.projectId,
            taskId: input.taskId,
            card: input.card,
            registration: { path, sha256: digest(bytes), bytes: bytes.length },
          },
        ],
      }),
    );
    chmodSync(policyPath, 0o600);
    return reserveTaskBackend(
      f.workspace,
      {
        schemaVersion: 1,
        projectId: input.project.projectId,
        taskId: input.taskId,
        backend,
        cardName: 'one.md',
        origin: digest(readFileSync(join(f.workspace, input.card))),
      },
      { card: input.card },
    );
  }
  return { ...f, taskInput: f.input, input, client, start, handle, home, policy, assign, route };
}
describe('SDK and Worker task backend gates', () => {
  it('uses the pinned cleartext archive in an isolated client and retains the unconfigured SDK path', async () => {
    const f = fixture();
    const { project, taskId, hostId, owner, generation } = f.input;
    const workflowId = 'aw/preparation/' + project.projectId + '/' + taskId;
    const target = {
      workflowId,
      projectId: project.projectId,
      workspaceId: project.workspaceId,
      taskId,
      hostId,
      owner,
      generation,
    };
    const result = vi.fn(async () => 'observed');
    const native = vi.fn(() => ({ result }));
    const closeCurrent = vi.fn();
    const current = {
      ...f.client,
      connection: { ...f.client.connection, close: closeCurrent },
      workflow: { getHandle: native },
    } as unknown as Client;
    bindTaskBackendClient(current, f.registration);
    await expect(withTaskBackendHandle(current, target, (handle) => handle.result())).resolves.toBe(
      'observed',
    );
    await expect(
      withTaskBackendHandle(current, target, (handle) => handle.result(), 'old'),
    ).resolves.toBe('observed');
    expect(native.mock.calls).toEqual([[workflowId], [workflowId, 'old']]);
    await expect(
      replayTaskBackendStart(current, f.input, workflowId, 'PreparationWorkflow', [f.input]),
    ).resolves.toBeUndefined();
    await expect(
      requireClientTaskStart(current, f.taskInput, f.route.taskQueue),
    ).resolves.toBeUndefined();
    f.policy();
    f.assign('temporal', dispatchEndpoint);
    expect(requireClientTaskBackend(current, f.input)?.schemaVersion).toBe(1);
    const path = taskDispatchControlPath(f.workspace, project.projectId, workflowId);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const runId = 'first';
    const workflowType = 'PreparationWorkflow';
    const request = {
      target: {
        projectId: project.projectId,
        workspaceId: project.workspaceId,
        taskId,
        hostId,
        owner,
        generation,
      },
      route: f.route,
      workflowId,
      workflowType,
      argumentsHash: digest(JSON.stringify([f.input])),
    };
    const startNonce = 'test-archive';
    const config = {
      ...f.route,
      registration: { ...f.registration, taskDispatch: dispatchEndpoint },
    };
    writeFileSync(path, JSON.stringify({ request, startNonce, config }), { mode: 0o600 });
    const getHandle = vi.spyOn(WorkflowClient.prototype, 'getHandle').mockReturnValue({
      result,
      describe: async () => ({
        workflowId,
        runId,
        type: workflowType,
        taskQueue: f.route.taskQueue,
        status: { name: 'COMPLETED' },
      }),
      fetchHistory: async () => ({
        events: [
          {
            eventId: 1,
            eventType: EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED,
            workflowExecutionStartedEventAttributes: {
              originalExecutionRunId: runId,
              firstExecutionRunId: runId,
              workflowType: { name: workflowType },
              taskQueue: { name: f.route.taskQueue },
              memo: {
                fields: { agentWorkflowDispatch: defaultPayloadConverter.toPayload(startNonce) },
              },
              input: { payloads: [defaultPayloadConverter.toPayload(f.input)] },
            },
          },
        ],
      }),
    } as never);
    await expect(withTaskBackendHandle(current, target, (handle) => handle.result())).resolves.toBe(
      'observed',
    );
    expect(getHandle).toHaveBeenLastCalledWith(workflowId, runId, { followRuns: false });
    const make = Connection.lazy.bind(Connection);
    const closes: ReturnType<typeof vi.fn>[] = [];
    const open = vi.spyOn(Connection, 'lazy').mockImplementation((options) => {
      const connection = make(options);
      const close = connection.close.bind(connection);
      const closed = vi.fn(close);
      closes.push(closed);
      vi.spyOn(connection, 'close').mockImplementation(closed);
      return connection;
    });
    const replay = () =>
      replayTaskBackendStart(current, f.input, workflowId, workflowType, [f.input]);
    getHandle.mockImplementationOnce(() => {
      throw new Error('partial read unavailable');
    });
    await expect(replay()).rejects.toThrow('partial read unavailable');
    expect(closes[0]).toHaveBeenCalledOnce();
    const [first, second] = await Promise.all([replay(), replay()]);
    expect(first?.firstExecutionRunId).toBe(runId);
    expect(second?.firstExecutionRunId).toBe(runId);
    expect(open).toHaveBeenCalledTimes(2);
    expect(closes[1]).not.toHaveBeenCalled();
    getHandle.mockImplementationOnce(() => {
      throw new Error('retained route temporarily unavailable');
    });
    await expect(replay()).rejects.toThrow('retained route temporarily unavailable');
    expect(closes[1]).not.toHaveBeenCalled();
    const conflict = join(
      f.home,
      'backend-assignments',
      '.prepared-' + project.projectId.toLowerCase(),
      'archive-' + taskId.toLowerCase(),
    );
    mkdirSync(conflict, { recursive: true });
    await expect(second?.result()).rejects.toThrow('task-dispatch-origin-unknown');
    await expect(replay()).rejects.toThrow('task-dispatch-origin-unknown');
    rmSync(conflict, { recursive: true });
    const deferred = current.workflow.getHandle(workflowId, runId);
    const failure = new Error('private earlier result', { cause: new Error('private details') });
    result.mockRejectedValueOnce(failure);
    await expect(deferred.result()).rejects.toBe(failure);
    const conflictOnClose = () =>
      open.mockImplementationOnce((options) => {
        const connection = make(options);
        const close = connection.close.bind(connection);
        vi.spyOn(connection, 'close').mockImplementation(async () => {
          await close();
          mkdirSync(conflict, { recursive: true });
        });
        return connection;
      });
    async function expectUnavailable(operation: Promise<unknown>) {
      await expect(operation).rejects.toMatchObject({
        message: 'task-dispatch-origin-unknown',
        status: 'unknown',
        workflowId,
      });
      const error = await operation.catch((cause: unknown) => cause);
      expect(inspect(error, { depth: null })).not.toMatch(
        /private earlier result|private details/u,
      );
    }
    const failHistory = () =>
      getHandle.mockReturnValueOnce({
        fetchHistory: async () => {
          throw failure;
        },
      } as never);
    failHistory();
    await expect(deferred.result()).rejects.toBe(failure);
    failHistory();
    conflictOnClose();
    await expectUnavailable(deferred.result());
    rmSync(conflict, { recursive: true });
    const fresh = { ...f.client, workflow: { getHandle: native } } as unknown as Client;
    bindTaskBackendClient(fresh, f.registration);
    const freshReplay = () =>
      replayTaskBackendStart(fresh, f.input, workflowId, workflowType, [f.input]);
    failHistory();
    await expect(freshReplay()).rejects.toBe(failure);
    failHistory();
    conflictOnClose();
    await expectUnavailable(freshReplay());
    rmSync(conflict, { recursive: true });
    // The shared route stays open when a later history read fails.
    getHandle.mockReturnValueOnce({
      fetchHistory: async () => {
        mkdirSync(conflict, { recursive: true });
        throw failure;
      },
    } as never);
    await expectUnavailable(replay());
    rmSync(conflict, { recursive: true });
    conflictOnClose();
    result.mockRejectedValueOnce(failure);
    await expectUnavailable(deferred.result());
    rmSync(conflict, { recursive: true });
    await expect(second?.result()).resolves.toBe('observed');
    await first?.client.connection.close();
    await closeTaskBackendReadContext(current);
    expect(closes[1]).toHaveBeenCalledOnce();
    expect(closeCurrent).not.toHaveBeenCalled();
    await expect(replay()).rejects.toThrow('task-dispatch-read-context-closed');
  });
  it('discards an issued grant after the external interceptor rejects without sending', async () => {
    const f = fixture();
    f.policy();
    f.assign('temporal', dispatchEndpoint);
    let release!: () => void;
    let issued!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      issued = resolve;
    });
    let late: Promise<unknown> | undefined;
    const outerError = new Error('early external failure');
    const connection = Connection.lazy({ address: f.route.address });
    const client = new Client({
      connection,
      namespace: f.route.namespace,
      interceptors: {
        workflow: [
          {
            async startWithDetails(input, next) {
              late = next(input).catch((error: unknown) => error);
              await entered;
              throw outerError;
            },
          },
        ],
      },
    });
    const issue = vi.fn<TaskBackendSender['issue']>(async (request) => {
      issued();
      await pending;
      return { request, token: 'one-grant' };
    });
    const send = vi.fn<TaskBackendSender['send']>();
    vi.spyOn(dispatchPort, 'connectTaskDispatch').mockReturnValue({ issue, send });
    bindTaskBackendClient(client, f.registration);
    try {
      await expect(startPreparation(client, f.input, f.route.taskQueue)).rejects.toBe(outerError);
      expect(issue).toHaveBeenCalledOnce();
      release();
      expect(await late).toMatchObject({ message: 'task-start-context-closed' });
      expect(send).not.toHaveBeenCalled();
    } finally {
      release();
      await connection.close();
    }
  });
  it('creates an exact-run handle and requires a separate termination grant', async () => {
    const f = fixture();
    f.policy();
    f.assign('temporal', dispatchEndpoint);
    const connection = Connection.lazy({ address: f.route.address });
    const client = new Client({ connection, namespace: f.route.namespace });
    const runId = 'origin-run';
    const getHandle = vi
      .spyOn(client.workflow, 'getHandle')
      .mockReturnValue(f.handle as unknown as ReturnType<typeof client.workflow.getHandle>);
    const issue = vi.fn<TaskBackendSender['issue']>(async (request) => ({
      request,
      token: 'start',
    }));
    const send = vi.fn<TaskBackendSender['send']>(async (request) => ({ request, runId }));
    const terminationIssue = vi.fn<NonNullable<TaskBackendSender['termination']>['issue']>();
    const execute = vi.fn<NonNullable<TaskBackendSender['termination']>['execute']>();
    vi.spyOn(dispatchPort, 'connectTaskDispatch').mockReturnValue({
      issue,
      send,
      termination: { issue: terminationIssue, execute },
    });
    bindTaskBackendClient(client, f.registration);
    try {
      const handle = await startPreparation(client, f.input, f.route.taskQueue);
      expect(send).toHaveBeenCalledOnce();
      expect(handle.firstExecutionRunId).toBe(runId);
      expect(getHandle).toHaveBeenCalledWith('aw/preparation/neutral/one', runId, {
        followRuns: false,
      });
      const origin = { request: send.mock.calls[0]![0], runId };
      terminationIssue.mockImplementationOnce(async (_origin, reasonHash) => ({
        operation: 'TerminateWorkflowExecution',
        origin: { ...origin, runId: 'foreign-run' },
        reasonHash,
        token: 'other-run',
      }));
      await expect(handle.terminate('retire')).rejects.toThrow('task-terminate-not-authorized');
      terminationIssue.mockImplementationOnce(
        async (target, reasonHash) =>
          ({
            operation: 'RequestCancelWorkflowExecution',
            origin: target,
            reasonHash,
            token: 'cancel-only',
          }) as unknown as Awaited<
            ReturnType<NonNullable<TaskBackendSender['termination']>['issue']>
          >,
      );
      await expect(handle.terminate('retire')).rejects.toThrow('task-terminate-not-authorized');
      expect(execute).not.toHaveBeenCalled();
      terminationIssue.mockImplementationOnce(async (target, reasonHash) => ({
        operation: 'TerminateWorkflowExecution',
        origin: target,
        reasonHash,
        token: 'terminate',
      }));
      execute.mockResolvedValueOnce({});
      await expect(handle.terminate('retire')).resolves.toEqual({});
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({ origin, token: 'terminate' }),
        'retire',
      );
    } finally {
      await connection.close();
    }
  });
  it('retains the original uncertain outcome when the submit observer fails after transfer', async () => {
    const f = fixture();
    f.policy();
    f.assign('temporal', dispatchEndpoint);
    const connection = Connection.lazy({ address: f.route.address });
    const client = bindTaskBackendClient(
      new Client({ connection, namespace: f.route.namespace }),
      f.registration,
    );
    const send = vi.fn<TaskBackendSender['send']>().mockRejectedValue(new Error('response lost'));
    vi.spyOn(dispatchPort, 'connectTaskDispatch').mockReturnValue({
      issue: async (request) => ({ request, token: 'issued' }),
      send,
    });
    try {
      const onSubmit = new Error('observer failed');
      await expect(
        startOnTaskBackend(
          client,
          f.input,
          'PreparationWorkflow',
          {
            workflowId: 'aw/preparation/neutral/one',
            taskQueue: f.route.taskQueue,
            args: [f.input],
          },
          undefined,
          () => {
            throw onSubmit;
          },
        ),
      ).rejects.toMatchObject({
        status: 'unknown',
        workflowId: 'aw/preparation/neutral/one',
        cause: onSubmit,
      });
      expect(send).toHaveBeenCalledOnce();
    } finally {
      await connection.close();
    }
  });
  it.each([
    'successor',
    'intermediate-update',
    'foreign',
    'cycle',
    'wrong-nonce',
    'missing-history',
    'legacy-without-arguments',
  ] as const)(
    'checks primary edges on the archived route before using a successor: %s',
    async (scenario) => {
      const workflowId = 'aw/task/project/task';
      const workflowType = 'LocalTaskWorkflow';
      const route = { address: '127.0.0.1:7233', namespace: 'namespace', taskQueue: 'tasks' };
      const historical = scenario === 'legacy-without-arguments';
      const args = historical ? [] : [{ id: 'original-input' }];
      const startNonce = historical ? undefined : 'dispatch';
      const origin = {
        runId: 'first',
        workflowType,
        route,
        ...(startNonce === undefined ? {} : { startNonce }),
        argumentsHash: digest(JSON.stringify(args)),
      };
      const convert = (value: unknown) => defaultPayloadConverter.toPayload(value);
      const getHandle = vi.fn((_workflowId: string, runId: string) => ({
        describe: async () => ({
          workflowId,
          runId,
          type: workflowType,
          taskQueue: route.taskQueue,
          status: {
            name:
              runId === 'first' || scenario === 'intermediate-update'
                ? 'CONTINUED_AS_NEW'
                : 'RUNNING',
          },
        }),
        fetchHistory: async () => ({
          events:
            scenario === 'missing-history'
              ? []
              : [
                  {
                    eventId: 1,
                    eventType: EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED,
                    workflowExecutionStartedEventAttributes: {
                      originalExecutionRunId: runId,
                      initiator:
                        runId === 'first'
                          ? undefined
                          : ContinueAsNewInitiator.CONTINUE_AS_NEW_INITIATOR_WORKFLOW,
                      workflowType: { name: workflowType },
                      taskQueue: { name: route.taskQueue },
                      firstExecutionRunId:
                        scenario === 'foreign' && runId !== 'first' ? 'another' : 'first',
                      continuedExecutionRunId: runId === 'first' ? '' : 'first',
                      memo: {
                        fields: {
                          agentWorkflowDispatch: convert(
                            scenario === 'wrong-nonce' ? 'other' : startNonce,
                          ),
                        },
                      },
                      ...(historical ? {} : { input: { payloads: args.map(convert) } }),
                    },
                  },
                  ...(runId === 'first' || scenario === 'intermediate-update'
                    ? [
                        {
                          eventId: 2,
                          eventType: EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW,
                          workflowExecutionContinuedAsNewEventAttributes: {
                            input: { payloads: args.map(convert) },
                            newExecutionRunId:
                              scenario === 'cycle'
                                ? 'first'
                                : runId === 'first'
                                  ? 'second'
                                  : 'third',
                            workflowType: { name: workflowType },
                            taskQueue: { name: route.taskQueue },
                          },
                        },
                      ]
                    : []),
                ],
        }),
      }));
      const client = {
        workflow: { getHandle },
        options: { namespace: route.namespace },
        connection: { options: { address: route.address } },
      } as unknown as Client;
      const validate = vi.fn(async () => {});
      if (scenario === 'successor' || scenario === 'intermediate-update' || historical) {
        const result = await followTaskBackendRuns(
          client,
          workflowId,
          origin,
          validate,
          false,
          scenario === 'intermediate-update' ? 'second' : undefined,
        );
        expect(result.description.runId).toBe('second');
        expect(validate.mock.calls).toEqual([
          [args, undefined],
          [args, 'first'],
        ]);
        expect(getHandle).toHaveBeenCalledTimes(2);
      } else {
        await expect(followTaskBackendRuns(client, workflowId, origin, validate)).rejects.toThrow(
          'task-start-origin-unknown',
        );
      }
      expect(getHandle.mock.calls[0]).toEqual([workflowId, 'first', { followRuns: false }]);
    },
  );
  it('rejects rehashed control commands for another host, owner or generation before acquiring an RPC handle', async () => {
    const f = fixture();
    f.policy();
    f.assign('temporal');
    const target = { ...f.command().target, roleId: 'task', workflowId: localTaskKey(f.taskInput) };
    const executeUpdate = vi.fn();
    const getHandle = vi.fn(() => ({ executeUpdate }));
    const client = { ...f.client, workflow: { getHandle } } as unknown as Client;
    bindTaskBackendClient(client, f.registration);
    for (const changed of [
      { hostId: 'foreign-host' },
      { owner: 'foreign-owner' },
      { generation: target.generation + 1 },
    ]) {
      const command = makeTaskExecutionCommand({
        ...f.command(),
        schemaVersion: 2,
        target: { ...target, ...changed },
        payload: f.proof,
      });
      await expect(controlTaskExecution(client, target.workflowId, command)).rejects.toThrow(
        'backend-client-identity',
      );
    }
    expect(getHandle).not.toHaveBeenCalled();
    expect(executeUpdate).not.toHaveBeenCalled();
    const command = makeTaskExecutionCommand({
      ...f.command(),
      schemaVersion: 2,
      target,
      payload: f.proof,
    });
    await expect(controlTaskExecution(client, target.workflowId, command)).rejects.toThrow(
      'task-dispatch-origin-unknown',
    );
    f.policy('blocked');
    await expect(controlTaskExecution(client, target.workflowId, command)).rejects.toThrow(
      'task-dispatch-origin-unknown',
    );
    await expect(client.workflow.getHandle(target.workflowId).cancel()).rejects.toThrow(
      'task-dispatch-origin-unknown',
    );
    writeFileSync(
      join(f.home, 'backend-policy.json'),
      JSON.stringify({
        schemaVersion: 2,
        newTasks: 'blocked',
        startAdmission: 'task-start-admission/1',
      }),
    );
    writeFileSync(
      join(f.home, 'backend-assignments', target.projectId, target.taskId + '.json'),
      JSON.stringify({
        schemaVersion: 2,
        projectId: target.projectId,
        taskId: target.taskId,
        backend: 'temporal',
        cardName: 'one.md',
        origin: digest(readFileSync(join(f.workspace, f.input.card))),
        startAdmission: f.proof,
        route: f.route,
      }),
    );
    await expect(
      controlTaskExecution(client, target.workflowId, command, 'same-route-unknown-run'),
    ).rejects.toThrow('task-dispatch-origin-unknown');
    expect(getHandle).not.toHaveBeenCalled();
    expect(executeUpdate).not.toHaveBeenCalled();
  });
  it('preserves the original unconfigured SDK path without allocating backend metadata', async () => {
    const f = fixture();
    expect(() => requireClientTaskBackend(f.client, f.input)).toThrow('backend-client-unbound');
    bindTaskBackendClient(f.client, f.registration);
    expect(await startPreparation(f.client, f.input, 'queue')).toBe(f.handle);
    expect(f.start).toHaveBeenCalledOnce();
  });
  it('refuses a shared archive belonging only to a different registered worktree', () => {
    const f = fixture();
    f.policy();
    f.assign('temporal');
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Stand',
        '-c',
        'user.email=stand@example.invalid',
        'commit',
        '--allow-empty',
        '-qm',
        'Isolated worktree scope',
      ],
      { cwd: f.workspace },
    );
    const linked = join(f.root, 'linked');
    execFileSync('git', ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD'], {
      cwd: f.workspace,
    });
    const workspaceRoot = realpathSync(linked);
    const { projectId, workspaceId } = f.input.project;
    const workflowId = localTaskKey(f.taskInput);
    const archive = taskDispatchControlPath(f.workspace, projectId, workflowId);
    mkdirSync(dirname(archive), { recursive: true, mode: 0o700 });
    writeFileSync(
      archive,
      JSON.stringify({
        request: { target: { projectId, workspaceId, taskId: f.input.taskId } },
      }),
      { mode: 0o600 },
    );
    const native = vi.fn();
    const client = { workflow: { getHandle: native } } as unknown as Client;
    bindTaskBackendClient(client, {
      ...f.registration,
      workspaceRoot,
      project: { ...f.input.project, workspaceId: 'linked-scope' },
    });
    expect(() => client.workflow.getHandle(workflowId)).toThrow('task-dispatch-origin-conflict');
    expect(native).not.toHaveBeenCalled();
    bindTaskBackendClient(client, f.registration);
    expect(client.workflow.getHandle(workflowId).workflowId).toBe(workflowId);
    expect(native).not.toHaveBeenCalled();
    client.workflow.getHandle('maintenance');
    client.workflow.getHandle('aw/tasks');
    client.workflow.getHandle('aw/tasks/neutral');
    expect(native.mock.calls).toEqual([['maintenance'], ['aw/tasks'], ['aw/tasks/neutral']]);
  });
  it('preserves unconfigured preparation when the old caller has no local card', async () => {
    const f = fixture();
    unlinkSync(join(f.workspace, f.input.card));
    bindTaskBackendClient(f.client, f.registration);
    expect(await startPreparation(f.client, f.input, 'queue')).toBe(f.handle);
  });
  it('returns the exact historical v1 assignment before applying a replacement policy', () => {
    const f = fixture();
    f.policy();
    bindTaskBackendClient(f.client, f.registration);
    const initial = f.assign('temporal');
    const assignment = join(
      f.home,
      'backend-assignments',
      f.input.project.projectId,
      f.input.taskId + '.json',
    );
    const bytes = readFileSync(assignment);
    f.policy('blocked');
    expect(reserveNewTaskBackend(f.client, f.input)).toEqual(initial);
    writeFileSync(
      join(f.home, 'backend-policy.json'),
      JSON.stringify({
        schemaVersion: 2,
        newTasks: 'temporal',
        startAdmission: 'task-start-admission/1',
      }),
    );
    expect(reserveNewTaskBackend(f.client, f.input)).toEqual(initial);
    writeFileSync(join(f.workspace, f.input.card), 'Different card');
    expect(() => reserveNewTaskBackend(f.client, f.input)).toThrow('backend-assignment-conflict');
    expect(readFileSync(assignment)).toEqual(bytes);
    expect(f.start).not.toHaveBeenCalled();
  });
  it('uses the recorded full v1 card and rejects a same-name substitute before preparation', async () => {
    const f = fixture();
    f.policy();
    f.assign('temporal');
    bindTaskBackendClient(f.client, f.registration);
    const lookalike = f.input.project.cardRoot + '/other/one.md';
    mkdirSync(join(f.workspace, f.input.project.cardRoot, 'other'));
    writeFileSync(join(f.workspace, lookalike), readFileSync(join(f.workspace, f.input.card)));
    await expect(
      startPreparation(f.client, { ...f.input, card: lookalike }, 'queue'),
    ).rejects.toThrow('backend-registration-binding');
    await expect(startPreparation(f.client, f.input, 'foreign-queue')).rejects.toThrow(
      'task-start-route-conflict',
    );
    await expect(startPreparation(f.client, f.input, 'queue')).rejects.toThrow(
      'task-dispatch-not-configured',
    );
    expect(f.start).not.toHaveBeenCalled();
  });
  it('requires binding an SDK client when its process belongs to an enabled project', async () => {
    const f = fixture();
    f.policy();
    await expect(startPreparation(f.client, f.input, 'queue')).rejects.toThrow(
      'backend-client-unbound',
    );
    expect(f.start).not.toHaveBeenCalled();
  });
  it('binds once, freezes identity and refuses another registration', () => {
    const f = fixture();
    expect(bindTaskBackendClient(f.client, f.registration)).toBe(f.client);
    expect(bindTaskBackendClient(f.client, f.registration)).toBe(f.client);
    expect(bindTaskBackendClient(f.client, { ...f.registration })).toBe(f.client);
    expect(() =>
      bindTaskBackendClient(f.client, { ...f.registration, owner: 'replacement' }),
    ).toThrow('backend-client-already-bound');
    f.registration.owner = 'replacement';
    expect(() => requireClientTaskBackend(f.client, f.input)).not.toThrow();
    expect(() =>
      requireClientTaskBackend(f.client, {
        projectId: 'foreign',
        workspaceId: f.input.project.workspaceId,
        hostId: f.input.hostId,
        owner: f.input.owner,
        generation: f.input.generation,
        taskId: f.input.taskId,
      }),
    ).toThrow('backend-client-project');
  });
  it('routes known Temporal starts and controls but refuses unregistered and Legacy tasks before RPC', async () => {
    const f = fixture();
    f.policy();
    bindTaskBackendClient(f.client, f.registration);
    await expect(startLocalTask(f.client, f.taskInput, 'queue')).rejects.toThrow(
      'backend-assignment-required',
    );
    await expect(startPreparation(f.client, f.input, 'queue')).rejects.toThrow(
      'backend-assignment-required',
    );
    expect(f.start).not.toHaveBeenCalled();
    f.assign('temporal');
    expect(requireClientTaskBackend(f.client, f.input, 'queue')).not.toBeNull();
    expect(f.start).not.toHaveBeenCalled();
    expect(() =>
      requireClientTaskBackend(f.client, {
        projectId: f.input.project.projectId,
        workspaceId: f.input.project.workspaceId,
        hostId: f.input.hostId,
        owner: f.input.owner,
        generation: f.input.generation,
        taskId: f.input.taskId,
      }),
    ).not.toThrow();
    const other = fixture();
    other.policy();
    other.assign('legacy');
    bindTaskBackendClient(other.client, other.registration);
    await expect(startPreparation(other.client, other.input, 'queue')).rejects.toThrow(
      'backend-route-conflict',
    );
    expect(other.start).not.toHaveBeenCalled();
  });
  it('reserves a new route once from exact card bytes without granting execution rights', () => {
    const f = fixture();
    expect(() => reserveNewTaskBackend(f.client, f.input)).toThrow('backend-client-unbound');
    bindTaskBackendClient(f.client, f.registration);
    expect(() => reserveNewTaskBackend(f.client, f.input)).toThrow('backend-policy-required');
    f.policy();
    expect(() => reserveNewTaskBackend(f.client, f.input)).toThrow('backend-registration-binding');
    const row = f.assign('temporal');
    expect(row.backend).toBe('temporal');
    expect(row.origin).toBe(digest(readFileSync(join(f.workspace, f.input.card))));
    expect(reserveNewTaskBackend(f.client, f.input)).toEqual(row);
    f.policy('blocked');
    expect(() => reserveNewTaskBackend(f.client, { ...f.input, taskId: 'new-task' })).toThrow(
      'backend-new-tasks-blocked',
    );
    expect(() => requireClientTaskBackend(f.client, f.input)).toThrow(
      'backend-registration-binding',
    );
  });
  it('checks the registered Worker before publishing preparation even after a raw Workflow start', async () => {
    const f = fixture();
    f.policy();
    const activities = preparationActivities(f.registration);
    await expect(activities.prepareProject(f.input)).rejects.toThrow('backend-assignment-required');
    f.assign('temporal');
    expect((await activities.prepareProject(f.input)).status).toBe('prepared');
    const legacy = fixture();
    legacy.policy();
    legacy.assign('legacy');
    await expect(
      preparationActivities(legacy.registration).prepareProject(legacy.input),
    ).rejects.toThrow('backend-route-conflict');
  });
  it('binds multiple projects to one SDK client without sharing their workspace authority', () => {
    const first = fixture(),
      second = fixture();
    const project = { ...second.input.project, projectId: 'second-project' };
    const registration = { ...second.registration, project };
    bindTaskBackendClient(first.client, first.registration);
    bindTaskBackendClient(first.client, registration);
    expect(() => requireClientTaskBackend(first.client, first.input)).not.toThrow();
    expect(() =>
      requireClientTaskBackend(first.client, { ...second.input, project }),
    ).not.toThrow();
    expect(() => bindTaskBackendClient(first.client, { ...registration, generation: 0 })).toThrow(
      'backend-generation-invalid',
    );
    expect(() =>
      bindTaskBackendClient(first.client, { ...registration, taskBackend: 'other' as never }),
    ).toThrow('backend-mode-invalid');
  });
  it('refuses SDK and raw Activity effects after registered Git metadata is lost', async () => {
    const f = fixture();
    bindTaskBackendClient(f.client, f.registration);
    const activities = preparationActivities(f.registration);
    f.policy();
    f.assign('legacy');
    const git = join(f.workspace, '.git');
    renameSync(git, git + '-retained');
    try {
      await expect(startPreparation(f.client, f.input, 'queue')).rejects.toThrow();
      await expect(activities.prepareProject(f.input)).rejects.toThrow();
      expect(f.start).not.toHaveBeenCalled();
    } finally {
      renameSync(git + '-retained', git);
    }
  });
  it('refuses a replacement workspace even when its absolute path stays the same', () => {
    const f = fixture();
    bindTaskBackendClient(f.client, f.registration);
    renameSync(f.workspace, f.workspace + '-retained');
    mkdirSync(f.workspace);
    try {
      expect(() => requireClientTaskBackend(f.client, f.input)).toThrow(
        'backend-workspace-changed',
      );
    } finally {
      rmSync(f.workspace, { recursive: true });
      renameSync(f.workspace + '-retained', f.workspace);
    }
  });
  it('honors a required deployment configuration across a restart without declarations', async () => {
    const f = fixture();
    bindTaskBackendClient(f.client, { ...f.registration, taskBackend: 'required' });
    await expect(startPreparation(f.client, f.input, 'queue')).rejects.toThrow();
    expect(f.start).not.toHaveBeenCalled();
  });
});

describe('Continue-As-New evidence from the retained SDK histories', () => {
  function pair() {
    function load(index: string) {
      const path = new URL(
        `./histories/task-execution-sdk-20261029/can-${index}-history.json`,
        import.meta.url,
      );
      return historyFromJSON(JSON.parse(readFileSync(path, 'utf8')) as unknown).events!;
    }
    const first = load('001'),
      second = load('002');
    const start = first[0]!.workflowExecutionStartedEventAttributes!;
    const close = first.at(-1)!.workflowExecutionContinuedAsNewEventAttributes!;
    const next = second[0]!.workflowExecutionStartedEventAttributes!;
    const workflowId = start.workflowId!,
      runId = start.firstExecutionRunId!,
      nextId = close.newExecutionRunId!;
    const route = {
      address: '127.0.0.1:7233',
      namespace: 'default',
      taskQueue: start.taskQueue!.name!,
    };
    const workflowType = start.workflowType!.name!;
    const args = start.input!.payloads!.map((payload) =>
      defaultPayloadConverter.fromPayload(payload),
    );
    const origin = { runId, route, workflowType, argumentsHash: digest(JSON.stringify(args)) };
    const description = (name: string, id = runId, firstRunId = runId) => ({
      workflowId,
      runId: id,
      type: workflowType,
      taskQueue: route.taskQueue,
      status: { name },
      raw: { workflowExecutionInfo: { firstRunId } },
    });
    const describeFirst = vi.fn(async () => description('CONTINUED_AS_NEW'));
    const describeNext = vi.fn(async () => description('COMPLETED', nextId));
    const getHandle = vi.fn((_id: string, run: string) => {
      if (run === runId)
        return { describe: describeFirst, fetchHistory: async () => ({ events: first }) };
      expect(run).toBe(nextId);
      return {
        describe: describeNext,
        fetchHistory: async () => ({ events: second }),
      };
    });
    const client = {
      workflow: { getHandle },
      options: { namespace: route.namespace },
      connection: { options: { address: route.address } },
    } as unknown as Client;
    const check = vi.fn(async () => {});
    const follow = (originOnly = false, stop?: string) =>
      followTaskBackendRuns(client, workflowId, origin, check, originOnly, stop);
    return {
      first,
      second,
      start,
      close,
      next,
      runId,
      nextId,
      description,
      describeFirst,
      describeNext,
      getHandle,
      check,
      follow,
    };
  }

  it('follows the recorded edge and checks the two received arguments against the preceding Run', async () => {
    const f = pair();
    expect((await f.follow()).description.runId).toBe(f.nextId);
    expect(f.check).toHaveBeenLastCalledWith(
      f.close.input!.payloads!.map((payload) => defaultPayloadConverter.fromPayload(payload)),
      f.runId,
    );
  });

  it('rejects a conflicting described root even when checking only the origin', async () => {
    const f = pair();
    f.describeFirst.mockResolvedValue(f.description('CONTINUED_AS_NEW', f.runId, 'other'));
    await expect(f.follow(true)).rejects.toThrow('task-start-origin-unknown');
    expect(f.check).not.toHaveBeenCalled();
  });

  it('checks the described root of the selected successor even at the end of a prefix', async () => {
    const f = pair();
    f.describeNext.mockResolvedValue(f.description('COMPLETED', f.nextId, f.nextId));
    await expect(f.follow(false, f.nextId)).rejects.toThrow('task-start-origin-unknown');
    expect(f.check).toHaveBeenCalledOnce();
  });

  it('checks the described root again when confirming a concurrent transition', async () => {
    const f = pair();
    f.describeFirst
      .mockResolvedValueOnce(f.description('RUNNING'))
      .mockResolvedValueOnce(f.description('CONTINUED_AS_NEW', f.runId, 'other'));
    await expect(f.follow()).rejects.toThrow('task-start-origin-unknown');
    expect(f.getHandle).toHaveBeenCalledOnce();
  });

  it('still checks the primary history when the described root is empty', async () => {
    const f = pair();
    f.describeNext.mockResolvedValue(f.description('COMPLETED', f.nextId, ''));
    expect((await f.follow()).description.runId).toBe(f.nextId);
    f.next.firstExecutionRunId = 'other';
    await expect(f.follow()).rejects.toThrow('task-start-origin-unknown');
  });

  const conflicts: Record<string, (f: ReturnType<typeof pair>) => void> = {
    'missing sent input': ({ close }) => {
      close.input = null;
    },
    'missing received input': ({ next }) => {
      next.input = null;
    },
    'reordered input': ({ next }) => {
      next.input!.payloads!.reverse();
    },
    metadata: ({ next }) => {
      next.input!.payloads![1]!.metadata!.extra = Buffer.from('other');
    },
    'different bytes of equal JSON': ({ next }) => {
      const payload = next.input!.payloads![1]!;
      payload.data = Buffer.concat([payload.data!, Buffer.from(' ')]);
    },
    'other workflow': ({ next }) => {
      next.workflowId = 'other';
    },
    reset: ({ next }) => {
      next.originalExecutionRunId = 'other';
    },
    'different root Run': ({ start }) => {
      start.originalExecutionRunId = 'other';
    },
    'missing backlink': ({ next }) => {
      next.continuedExecutionRunId = '';
    },
    retry: ({ next }) => {
      next.initiator = ContinueAsNewInitiator.CONTINUE_AS_NEW_INITIATOR_RETRY;
    },
    'cron close': ({ close }) => {
      close.initiator = ContinueAsNewInitiator.CONTINUE_AS_NEW_INITIATOR_CRON_SCHEDULE;
    },
    'wrong start event': ({ second }) => {
      second[0]!.eventId = second[1]!.eventId!;
    },
    'wrong start type': ({ second }) => {
      second[0]!.eventType = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED;
    },
    'truncated history': ({ first }) => {
      first.splice(1, 1);
    },
    'wrong close event': ({ first }) => {
      first.at(-1)!.eventType = EventType.EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED;
    },
    'missing close attributes': ({ first }) => {
      first.at(-1)!.workflowExecutionContinuedAsNewEventAttributes = null;
    },
    'non-final transition': (f) => {
      f.first.push(f.first[1]!);
      f.describeFirst.mockResolvedValue(f.description('RUNNING'));
    },
    'other queue': ({ close }) => {
      close.taskQueue!.name = 'other';
    },
    'other type': ({ next }) => {
      next.workflowType!.name = 'other';
    },
    'conflicting status': (f) => {
      f.describeFirst.mockResolvedValue(f.description('FAILED'));
    },
    'still open': (f) => {
      f.describeFirst.mockResolvedValue(f.description('RUNNING'));
    },
    'changed description': (f) => {
      f.describeFirst
        .mockResolvedValueOnce(f.description('RUNNING'))
        .mockResolvedValue(f.description('CONTINUED_AS_NEW', 'other'));
    },
    'missing close': ({ first }) => {
      first.pop();
    },
  };
  it.each(Object.entries(conflicts))(
    'rejects %s before checking the successor arguments',
    async (_name, change) => {
      const f = pair();
      change(f);
      await expect(f.follow()).rejects.toThrow('task-start-origin-unknown');
      expect(f.check.mock.calls.length).toBeLessThan(2);
    },
  );

  it('accepts an absent input on both sides only when the next Run also takes no arguments', async () => {
    const f = pair();
    f.close.input = null;
    f.next.input = null;
    expect((await f.follow()).description.runId).toBe(f.nextId);
    expect(f.check).toHaveBeenLastCalledWith([], f.runId);
  });

  it.each(['RUNNING', 'PAUSED'])(
    'confirms a transition after an earlier %s description',
    async (name) => {
      const f = pair();
      f.describeFirst.mockResolvedValueOnce(f.description(name));
      expect((await f.follow()).description.runId).toBe(f.nextId);
      expect(f.describeFirst).toHaveBeenCalledTimes(2);
    },
  );

  it('limits proof to the requested prefix and never substitutes a different endpoint', async () => {
    const f = pair();
    f.next.input = null;
    expect((await f.follow(true)).description.runId).toBe(f.runId);
    expect((await f.follow(false, f.runId)).description.runId).toBe(f.runId);
    expect(f.getHandle.mock.calls.map(([, run]) => run)).toEqual([f.runId, f.runId]);
    await expect(f.follow(false, f.nextId)).rejects.toThrow('task-start-origin-unknown');
    await expect(pair().follow(false, 'unreachable')).rejects.toThrow(
      'task-dispatch-origin-conflict',
    );
    await expect(f.follow(true, f.nextId)).rejects.toThrow('task-dispatch-origin-conflict');
  });
});
