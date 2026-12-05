import { parsePreparedTaskRegistration } from '../../src/client/preparedTaskRegistration.js';
import { Connection } from '@temporalio/client';
import {
  dispatchInstanceStore,
  initializeDispatchInstanceStore,
} from '../../src/worker/dispatchInstanceStore.js';
import {
  pinDispatchInstance,
  checkDispatchInstance,
  parseDispatchObservation,
  type DispatchInstanceState,
} from '../../src/worker/dispatchInstance.js';
import {
  observePollerProgress,
  observePollers,
  observePollerTimes,
} from '../../src/worker/observePollers.js';
import type { TaskTemplateRouteActivities } from '../../src/contracts/taskTemplates.js';
import { CancelledFailure, CompleteAsyncError } from '@temporalio/common';
import type { TaskProgressAuditActivities } from '../../src/contracts/progressAudit.js';
import type { TaskContinuationControls } from '../../src/contracts/taskContinuation.js';
import type { TaskExecutionControls } from '../../src/contracts/taskExecution.js';
import type { TaskHumanActivities } from '../../src/contracts/taskHuman.js';
import type { LocalAdmissionActivities } from '../../src/contracts/localAdmission.js';
import type { PreparationActivities } from '../../src/contracts/preparation.js';
import type { TaskStageAuditActivities } from '../../src/contracts/stageAudit.js';
import type { TaskAuditActivities } from '../../src/contracts/taskAudit.js';
import type { TaskPlanningProgressActivities } from '../../src/contracts/taskAudit.js';
import { taskAuditFixture } from './taskAuditFixture.js';
import { reviewActivities } from '../../src/activities/review.js';
import { join } from 'node:path';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  chmodSync,
  linkSync,
  symlinkSync,
  renameSync,
  rmdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import * as files from '../../src/adapters/artifacts/files.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeConnection, Worker, WorkerOptions } from '@temporalio/worker';
import type {
  ControlledReaderActivities,
  ReaderControlActivities,
} from '../../src/contracts/readerControl.js';
import { controlFixture } from './controlFixture.js';
import { hostIdentity, registrationsSha256 } from '../../src/worker/hostIdentity.js';
import { createReaderHost } from '../../src/worker/readerHost.js';
import { readerKey } from '../../src/policy/readerControl.js';
import type { ReviewActivities, ReviewInput } from '../../src/contracts/review.js';
import { requireScoped } from '../../src/policy/review.js';
import * as tasks from '../../src/activities/localTask.js';
import { localTaskFixture } from './localTaskFixture.js';
import { taskHumanLocalFixture } from './taskHumanLocalFixture.js';
import { substantialTaskFixture } from './substantialTaskFixture.js';
import type { ManagedTaskInput, AnyManagedTaskInput } from '../../src/contracts/localTask.js';
import type { LocalTaskActivities, LocalTaskControls } from '../../src/contracts/localTask.js';
import * as audits from '../../src/activities/audit.js';
import type { AuditorActivities, AuditorControls } from '../../src/contracts/audit.js';
import { auditParentProfile } from '../../src/adapters/codex/nativeAudit.js';
import { readerBudget } from '../../src/adapters/codex/readerBudget.js';
import { taskFiles } from '../../src/adapters/project/taskFiles.js';
import { captureTaskBudget, extendTaskBudget } from '../../src/worker/taskBudget.js';
import { taskGate, taskGateBinding } from '../../src/adapters/project/taskGate.js';
import { object, text } from '../../src/contracts/project.js';
import { taskAdmissionIdentity } from '../../src/policy/taskRecovery.js';
import { parseLocalTask } from '../../src/policy/localTask.js';
import { readerExecution } from '../../src/policy/readerExecution.js';

const sdk = vi.hoisted(() => ({
  execution: { workflowId: 'fixture', runId: 'run' } as
    { workflowId: string; runId: string } | undefined,
  route: {} as Record<string, string | undefined>,
  abort: new AbortController(),
  sleep: vi.fn<(ms: number) => Promise<void>>(),
  create: vi.fn<(_options: WorkerOptions) => Promise<ReturnType<typeof fakeWorker>>>(),
}));
vi.mock('@temporalio/activity', () => ({
  Context: {
    current: () => ({
      heartbeat() {},
      sleep: sdk.sleep,
      cancellationSignal: sdk.abort.signal,
      get info() {
        return { ...sdk.route, workflowExecution: sdk.execution, activityId: 'writer' };
      },
    }),
  },
}));
vi.mock('@temporalio/worker', () => ({ Worker: { create: sdk.create } }));
function deferred() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function fakeWorker() {
  const ended = deferred();
  let state: ReturnType<Worker['getState']> = 'INITIALIZED';
  const stop = () => {
    state = 'STOPPED';
    ended.resolve();
  };
  return {
    run: vi.fn(() => {
      state = 'RUNNING';
      return ended.promise;
    }),
    getState: vi.fn(() => state),
    shutdown: vi.fn(stop),
    fail(error: Error) {
      state = 'FAILED';
      ended.reject(error);
    },
    stop,
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  sdk.route = {
    taskQueue: 'q.control',
    namespace: 'default',
    activityNamespace: 'default',
    workflowNamespace: 'default',
  };
  sdk.abort = new AbortController();
  sdk.execution = { workflowId: 'fixture', runId: 'run' };
  sdk.create.mockImplementation(async () => fakeWorker());
});
const connection = {} as NativeConnection;
async function fixture(clientVersion = '0.154.0') {
  const f = controlFixture(),
    root = join(f.root, 'host');
  f.profile.clientVersion = clientVersion;
  const host = await createReaderHost(
    connection,
    'models',
    'workflow.js',
    [{ registration: f.registration, rpc: f.rpc, authority: f.authority }],
    f.profile,
    root,
    2,
  );
  const controls = sdk.create.mock.calls.at(-2)![0].activities as ReaderControlActivities,
    models = sdk.create.mock.calls.at(-1)![0].activities as ControlledReaderActivities &
      ReviewActivities;
  return { ...f, root, host, controls, models };
}
describe('shared reader host', () => {
  it.each(
    [
      // JavaScript callers can supply extra keys alongside a valid role.
      [{ ReviewWorkflow: 'reviews', LocalTaskWorkflow: 'wrong' }],
      [{ ReviewWorkflow: 'reviews', PreparationWorkflow: 'wrong' }],
      [{ ReviewWorkflow: 'primary' }],
      [{ ReviewWorkflow: '\ud800' }, { AuditWorkflow: '\ufffd.control' }],
      [{ ReviewWorkflow: 'primary.control' }],
      [{ ReviewWorkflow: 'shared' }, { AuditWorkflow: 'shared.control' }],
      [{ AuditWorkflow: 'shared.control' }, { ReviewWorkflow: 'shared' }],
      [{ FinalizationWorkflow: 'archive' }, { FinalizationWorkflow: 'archive' }],
      [{ FinalizationWorkflow: 'primary' }],
      [{ FinalizationWorkflow: 'primary.control' }],
      [{ FinalizationWorkflow: 'shared' }, { ReviewWorkflow: 'shared' }],
      [{ ReviewWorkflow: 'shared' }, { FinalizationWorkflow: 'shared.control' }],
    ].map((roles) => ({ roles })),
  )('rejects $roles before claiming the host', async ({ roles }) => {
    const f = controlFixture();
    const root = join(f.root, 'host');
    const projects = roles.map((roleQueues, index) => ({
      rpc: f.rpc,
      authority: f.authority,
      registration: {
        ...f.registration,
        project: { ...f.input.preparation.project, projectId: 'project' + index },
        taskDispatch: {
          url: 'https://localhost/',
          ca: '/unused',
          cert: '/unused',
          key: '/unused',
          serverFingerprint: 'a'.repeat(64),
          roleQueues,
        },
      },
    }));
    await expect(
      createReaderHost(connection, 'primary', 'w', projects, f.profile, root, 2),
    ).rejects.toThrow('task-dispatch-role-queue');
    expect(existsSync(root)).toBe(false);
    expect(sdk.create).not.toHaveBeenCalled();
  });
  it('shares reader pairs across projects, leaves finalization external and refuses preparations after shutdown', async () => {
    const f = controlFixture();
    const registration = {
      ...f.registration,
      taskDispatch: {
        url: 'https://localhost/',
        ca: '/unused',
        cert: '/unused',
        key: '/unused',
        serverFingerprint: 'a'.repeat(64),
        roleQueues: {
          ControlledReaderWorkflow: 'dedicated',
          ReviewWorkflow: 'dedicated',
          FinalizationWorkflow: 'archive',
        },
      },
    };
    const host = await createReaderHost(
      connection,
      'primary',
      'workflows.js',
      [
        { registration, rpc: f.rpc, authority: f.authority },
        {
          registration: {
            ...registration,
            project: { ...f.input.preparation.project, projectId: 'other' },
            taskDispatch: {
              ...registration.taskDispatch,
              roleQueues: { ReviewWorkflow: 'dedicated', FinalizationWorkflow: 'other-archive' },
            },
          },
          rpc: f.rpc,
          authority: f.authority,
        },
      ],
      f.profile,
      join(f.root, 'host'),
      2,
      undefined,
      'default',
      'a'.repeat(64),
    );
    const owner = object(JSON.parse(readFileSync(join(f.root, 'host', 'host-owner'), 'utf8')));
    expect(host.identity).toBe(process.pid + '@aw-' + text(owner.id) + '-' + 'a'.repeat(64));
    for (const [options] of sdk.create.mock.calls) expect(options.identity).toBe(host.identity);
    expect(() => hostIdentity(process.pid, text(owner.id), 'bad')).toThrow(
      'invalid-host-configuration-digest',
    );
    const one = { registration, threadId: 'one' },
      two = { registration, threadId: 'two' };
    expect(registrationsSha256([one, two])).toBe(files.digest(JSON.stringify([one, two])));
    expect(registrationsSha256([two, one])).not.toBe(registrationsSha256([one, two]));
    expect(sdk.create.mock.calls.map(([options]) => options.taskQueue)).toEqual([
      'primary.control',
      'primary',
      'dedicated.control',
      'dedicated',
    ]);
    const activities = sdk.create.mock.calls.at(-1)![0].activities as PreparationActivities &
      LocalAdmissionActivities;
    const { preparation } = f.input;
    const admission = {
      schemaVersion: 1 as const,
      preparation,
      plan: { path: 'tasks/one.md', sha256: '0'.repeat(64) },
      acceptance: f.proof,
    };
    await host.runUntil(async () => {
      await expect(activities.prepareProject(preparation)).resolves.toMatchObject({
        status: 'prepared',
      });
      await expect(activities.prepareLocalAdmission(admission)).rejects.toThrow(
        'local-plan-source-changed',
      );
    });
    expect(() => activities.prepareProject(preparation)).toThrow('reader-host-closing');
    expect(() => activities.prepareLocalAdmission(admission)).toThrow('reader-host-closing');
  });
  it('hands the original B1 Activity to the configured observer without creating a local Writer', async () => {
    const f = localTaskFixture(),
      dispatchObservedWrite = vi.fn(async () => {});
    const host = await createReaderHost(
      connection,
      'q',
      'w',
      [
        {
          registration: f.registration,
          rpc: f.rpc,
          authority: f.authority,
          localTasks: f.host,
          dispatchObservedWrite,
        },
      ],
      f.profile,
      join(f.root, 'host'),
      5,
    );
    const model = sdk.create.mock.calls.at(-1)![0].activities as LocalTaskActivities;
    await host.runUntil(async () => {
      await expect(model.writeLocalTask(f.input, f.proof)).rejects.toBeInstanceOf(
        CompleteAsyncError,
      );
      expect(dispatchObservedWrite).toHaveBeenCalledWith(
        expect.objectContaining({
          workerPid: process.pid,
          activityId: 'writer',
          input: f.input,
          snapshot: f.proof,
        }),
      );
    });
  });
  it('keeps one registration snapshot before lazy model factories and preserves the live RPC port', async () => {
    const f = await fixture(),
      other = controlFixture();
    f.registration.workspaceRoot = other.workspace;
    f.registration.owner = 'replacement';
    f.registration.commands.syntax.executable = '';
    const original = f.rpc.request.getMockImplementation()!;
    f.rpc.request.mockImplementation(async (method, params) => {
      if (method === 'model/list')
        return {
          data: [
            {
              model: f.profile.model,
              supportedReasoningEfforts: [{ reasoningEffort: f.profile.effort }],
            },
          ],
        };
      if (method === 'thread/start') return structuredClone(f.response);
      return original(method, params);
    });
    try {
      const permit = await f.controls.registerReader(f.input, readerKey(f.input));
      const epoch = { permit, revision: 0, attempt: 0 };
      const prepared = await f.models.prepareControlledReader(f.input, epoch);
      expect((await f.models.createReader(f.input, prepared, epoch)).id).toBe('session');
      expect(f.rpc.request.mock.calls.find(([method]) => method === 'thread/start')![1].cwd).toBe(
        f.workspace,
      );
    } finally {
      await f.host.runUntil(async () => {});
    }
  });
  it('binds task admissions and primary budget snapshots to the actual host without starting a writer', async () => {
    const f = substantialTaskFixture(),
      root = join(f.root, 'budget-host'),
      input: ManagedTaskInput = {
        ...f.substantialInput,
        schemaVersion: 11,
        continuation: { attempt: 0, previous: null },
      },
      host = await createReaderHost(
        connection,
        'q',
        'w',
        [{ registration: f.registration, rpc: f.rpc, authority: f.authority, localTasks: f.host }],
        f.profile,
        root,
        5,
      ),
      controls = sdk.create.mock.calls.at(-2)![0].activities as TaskExecutionControls,
      publish = files.publishFile;
    let admissionFailure: 'denied' | 'lost-response' | null = 'denied';
    const publication = vi.spyOn(files, 'publishFile').mockImplementation((path, bytes) => {
      if (path.includes('/task-admissions-v2/') && admissionFailure !== null) {
        const failure = admissionFailure;
        admissionFailure = failure === 'denied' ? 'lost-response' : null;
        if (failure === 'denied')
          throw Object.assign(new Error('task admission disk denied'), { code: 'EACCES' });
        publish(path, bytes);
        throw Object.assign(new Error('identical admission already persisted'), { code: 'EEXIST' });
      }
      publish(path, bytes);
    });
    try {
      await host.runUntil(async () => {
        await expect(controls.captureTaskExecutionBudget(input, null)).rejects.toThrow(
          'task admission disk denied',
        );
        expect(f.state.creates).toBe(0);
        expect(f.state.starts).toBe(0);
        const snapshot = await controls.captureTaskExecutionBudget(input, null);
        expect(snapshot).toMatchObject({ limit: 5, used: 0 });
        expect(await controls.captureTaskExecutionBudget(input, snapshot.manifest)).toEqual(
          snapshot,
        );
        expect(f.state.creates).toBe(0);
        expect(f.state.starts).toBe(0);
        expect(JSON.parse(readFileSync(join(root, 'host-owner'), 'utf8'))).toHaveProperty(
          'taskBindings',
          3,
        );
      });
    } finally {
      publication.mockRestore();
    }
  });
  it('binds preparation to the primary control queue and both namespaces before admission', async () => {
    const f = await taskHumanLocalFixture(),
      root = join(f.root, 'managed'),
      input = f.input,
      registration = {
        ...f.registration,
        taskDispatch: {
          url: 'https://localhost/',
          ca: '/unused',
          cert: '/unused',
          key: '/unused',
          serverFingerprint: 'a'.repeat(64),
          roleQueues: { ReviewWorkflow: 'review' },
        },
      },
      host = await createReaderHost(
        connection,
        'test',
        'w',
        [{ registration, rpc: f.rpc, authority: f.authority, localTasks: f.host }],
        f.profile,
        root,
        1,
        undefined,
        f.namespace,
      ),
      primary = sdk.create.mock.calls[0]![0].activities as TaskExecutionControls,
      other = sdk.create.mock.calls[2]![0].activities as TaskExecutionControls & LocalTaskControls,
      route = {
        taskQueue: f.taskQueue,
        namespace: f.namespace,
        activityNamespace: f.namespace,
        workflowNamespace: f.namespace,
      },
      admission = join(host.taskAdmissionsDirectory!, files.digest(taskAdmissionIdentity(input))),
      gate = taskGateBinding(
        input,
        taskFiles(f.registration.artifactRoot).binding(f.workspace),
        readerExecution(f.host.profile).profile,
        f.registration.artifactRoot,
        'unused',
      ).directory;
    await host.runUntil(async () => {
      expect(sdk.create.mock.calls[2]![0].taskQueue).toBe('review.control');
      for (const field of Object.keys(route)) {
        for (const value of [undefined, '', field === 'taskQueue' ? 'review.control' : 'foreign']) {
          sdk.route = { ...route, [field]: value };
          await expect(other.prepareTaskExecution(input)).rejects.toThrow(
            'task-execution-route-mismatch',
          );
          expect(existsSync(admission)).toBe(false);
          expect(existsSync(gate)).toBe(false);
        }
      }
      sdk.route = route;
      const admitted = await primary.prepareTaskExecution(input);
      sdk.route = { ...route, taskQueue: 'review.control' };
      await expect(other.prepareTaskExecution(input)).rejects.toThrow(
        'task-execution-route-mismatch',
      );
      await expect(other.captureTaskExecutionBudget(input, null)).resolves.toMatchObject({
        used: 0,
      });
      await other.stopLocalTask(input);
      expect(existsSync(join(gate, 'stopped.json'))).toBe(true);
      sdk.route = route;
      expect(await primary.prepareTaskExecution(input)).toEqual(admitted);
    });
    expect(f.state.starts).toBe(0);
  });
  it('checks the live Run before preparation, including a restart, exhaustion and STOP', async () => {
    const f = substantialTaskFixture(),
      root = join(f.root, 'managed'),
      directory = join(root, 'turn-credits'),
      input: ManagedTaskInput = {
        ...f.substantialInput,
        schemaVersion: 11,
        continuation: { attempt: 0, previous: null },
      },
      create = () =>
        createReaderHost(
          connection,
          'q',
          'w',
          [
            {
              registration: f.registration,
              rpc: f.rpc,
              authority: f.authority,
              localTasks: f.host,
            },
          ],
          f.profile,
          root,
          1,
          undefined,
          'custom',
        ),
      controls = () =>
        sdk.create.mock.calls.at(-2)![0].activities as TaskExecutionControls & LocalTaskControls,
      store = files.artifactStore(f.registration.artifactRoot);
    sdk.route = {
      taskQueue: 'q.control',
      namespace: 'custom',
      activityNamespace: 'custom',
      workflowNamespace: 'custom',
    };
    readerBudget(directory, 0);
    const before = captureTaskBudget(directory, store, null);
    extendTaskBudget(directory, store, before, 1, 'original');
    const first = await create(),
      gate = taskGateBinding(
        input,
        taskFiles(f.registration.artifactRoot).binding(f.workspace),
        readerExecution(f.host.profile).profile,
        f.registration.artifactRoot,
        'unused',
      ).directory;
    await first.runUntil(async () => {
      const forged = { ...input, runId: 'original' };
      await expect(controls().prepareTaskExecution(forged)).rejects.toThrow(
        'task-budget-run-mismatch',
      );
      await expect(
        controls().prepareTaskExecution({ ...input, schemaVersion: 12, startAdmission: f.proof }),
      ).rejects.toThrow('task-budget-run-mismatch');
      sdk.execution = undefined;
      await expect(controls().prepareTaskExecution(input)).rejects.toThrow(
        'task-budget-run-required',
      );
      expect(existsSync(gate)).toBe(false);
      expect(
        existsSync(
          join(first.taskAdmissionsDirectory!, files.digest(taskAdmissionIdentity(input))),
        ),
      ).toBe(false);
    });
    const second = await create();
    const retained = await second.runUntil(async () => {
      sdk.execution = { workflowId: 'fixture', runId: 'run' };
      await expect(controls().prepareTaskExecution(input)).rejects.toThrow(
        'task-budget-run-mismatch',
      );
      sdk.execution = { workflowId: 'fixture', runId: 'original' };
      const extension = join(directory, 'extension.json'),
        bytes = readFileSync(extension);
      unlinkSync(extension);
      writeFileSync(join(directory, 'limit'), JSON.stringify({ schemaVersion: 1, limit: 1 }));
      await expect(controls().prepareTaskExecution(input)).rejects.toThrow(
        'task-budget-host-changed',
      );
      writeFileSync(join(directory, 'limit'), JSON.stringify({ schemaVersion: 1, limit: 0 }));
      writeFileSync(extension, bytes);
      const lock = join(directory, 'lock');
      mkdirSync(lock);
      sdk.sleep.mockImplementationOnce(async () => {
        sdk.route.taskQueue = 'other.control';
      });
      await expect(controls().prepareTaskExecution(input)).rejects.toThrow(
        'task-execution-route-mismatch',
      );
      expect(sdk.sleep).toHaveBeenCalledTimes(1);
      expect(existsSync(gate)).toBe(false);
      sdk.route.taskQueue = 'q.control';
      sdk.sleep.mockRejectedValueOnce(new CancelledFailure('cancelled'));
      await expect(controls().prepareTaskExecution(input)).rejects.toBeInstanceOf(CancelledFailure);
      await expect(controls().prepareTaskExecution(input)).rejects.toThrow(
        'task-budget-operation-pending',
      );
      expect(existsSync(lock)).toBe(true);
      expect(existsSync(gate)).toBe(false);
      let now = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
      try {
        sdk.sleep.mockClear().mockImplementation(async () => {
          now += 2001;
        });
        await expect(controls().prepareTaskExecution(input)).rejects.toThrow(
          'task-budget-operation-pending',
        );
        expect(sdk.sleep).toHaveBeenCalledTimes(1);
      } finally {
        clock.mockRestore();
      }
      let elapsed = 0;
      sdk.sleep.mockImplementation(async (ms) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        elapsed += ms;
        if (elapsed < 450) return;
        rmdirSync(lock);
        readerBudget(directory, 1)(files.digest('last'), files.digest('request'));
      });
      const admitted = await controls().prepareTaskExecution(input);
      expect(await controls().prepareTaskExecution(input)).toEqual(admitted);
      expect(await controls().captureTaskExecutionBudget(input, before.manifest)).toMatchObject({
        used: 1,
        limit: 1,
        extendedFrom: { runId: 'original' },
      });
      const stopped = await controls().stopLocalTask(input);
      expect(existsSync(join(gate, 'stopped.json'))).toBe(true);
      return { admitted, stopped };
    });
    const reopened = await create();
    await reopened.runUntil(async () => {
      expect(await controls().prepareTaskExecution(input)).toEqual(retained.admitted);
      expect(await controls().stopLocalTask(input)).toEqual(retained.stopped);
    });
    expect(f.state.starts).toBe(0);
  });
  it('refuses replacement of the running ledger even at the same limit and rechecks ownership after waiting', async () => {
    const f = substantialTaskFixture(),
      root = join(f.root, 'managed'),
      directory = join(root, 'turn-credits'),
      input: ManagedTaskInput = {
        ...f.substantialInput,
        schemaVersion: 11,
        continuation: { attempt: 0, previous: null },
      },
      host = await createReaderHost(
        connection,
        'q',
        'w',
        [{ registration: f.registration, rpc: f.rpc, authority: f.authority, localTasks: f.host }],
        f.profile,
        root,
        1,
      ),
      controls = sdk.create.mock.calls.at(-2)![0].activities as TaskExecutionControls;
    await host.runUntil(async () => {
      renameSync(directory, directory + '-old');
      readerBudget(directory, 1);
      await expect(controls.prepareTaskExecution(input)).rejects.toThrow(
        'task-budget-host-changed',
      );
      renameSync(directory, directory + '-new');
      renameSync(directory + '-old', directory);
      const owner = join(root, 'host-owner'),
        bytes = readFileSync(owner),
        lock = join(directory, 'lock');
      mkdirSync(lock);
      sdk.sleep.mockImplementationOnce(async () => {
        rmdirSync(lock);
        writeFileSync(owner, 'changed');
      });
      try {
        await expect(controls.prepareTaskExecution(input)).rejects.toThrow(
          'reader-host-owner-changed',
        );
      } finally {
        writeFileSync(owner, bytes);
      }
      sdk.execution = { workflowId: 'fixture', runId: ' ' };
      await expect(controls.prepareTaskExecution(input)).rejects.toThrow('invalid-identifier');
      sdk.execution = { workflowId: 'fixture', runId: 'run' };
      await expect(controls.prepareTaskExecution(input)).resolves.toHaveProperty('sha256');
    });
  });
  it.each(['cancel', 'owner'])('blocks late %s during the final ledger read', async (mode) => {
    const f = substantialTaskFixture(),
      root = join(f.root, 'managed'),
      owner = join(root, 'host-owner'),
      input: ManagedTaskInput = {
        ...f.substantialInput,
        schemaVersion: 11,
        continuation: { attempt: 0, previous: null },
      },
      host = await createReaderHost(
        connection,
        'q',
        'w',
        [{ registration: f.registration, rpc: f.rpc, authority: f.authority, localTasks: f.host }],
        f.profile,
        root,
        1,
      ),
      controls = sdk.create.mock.calls.at(-2)![0].activities as TaskExecutionControls;
    await host.runUntil(async () => {
      const original = readFileSync(owner),
        read = files.readPrivateFile;
      let reads = 0;
      const changed = vi.spyOn(files, 'readPrivateFile').mockImplementation((path) => {
        const bytes = read(path);
        if (path === join(root, 'turn-credits', 'limit') && ++reads === 2) {
          if (mode === 'cancel') sdk.abort.abort(new CancelledFailure('late cancellation'));
          else writeFileSync(owner, 'changed');
        }
        return bytes;
      });
      try {
        await expect(controls.prepareTaskExecution(input)).rejects.toThrow(
          mode === 'cancel' ? 'late cancellation' : 'reader-host-owner-changed',
        );
        expect(
          existsSync(
            join(host.taskAdmissionsDirectory!, files.digest(taskAdmissionIdentity(input))),
          ),
        ).toBe(false);
      } finally {
        changed.mockRestore();
        writeFileSync(owner, original);
      }
    });
  });
  it('reopens the same host root with retained task evidence and the original spent credit', async () => {
    const f = substantialTaskFixture(),
      root = join(f.root, 'replacement-host'),
      input: ManagedTaskInput = {
        ...f.substantialInput,
        schemaVersion: 11,
        continuation: { attempt: 0, previous: null },
      },
      projects = [
        { registration: f.registration, rpc: f.rpc, authority: f.authority, localTasks: f.host },
      ],
      create = () => createReaderHost(connection, 'q', 'w', projects, f.profile, root, 2),
      controls = () => sdk.create.mock.calls.at(-2)![0].activities as TaskExecutionControls,
      first = await create(),
      owner = object(JSON.parse(readFileSync(join(root, 'host-owner'), 'utf8'))),
      instance = text(owner.id),
      key = files.digest(taskAdmissionIdentity(input)),
      gate = taskGate(
        parseLocalTask(input),
        taskFiles(f.registration.artifactRoot).binding(f.workspace),
        readerExecution(f.host.profile).profile,
        f.registration.artifactRoot,
        instance,
      );
    expect(first.taskAdmissionsDirectory).toBe(join(root, 'task-admissions-v2', instance));
    const firstBudget = await first.runUntil(async () => {
      readerBudget(join(root, 'turn-credits'), 2)('a'.repeat(64), 'b'.repeat(64));
      const budget = await controls().captureTaskExecutionBudget(input, null);
      const credit = join(root, 'turn-credits', '0.credit'),
        bytes = readFileSync(credit);
      unlinkSync(credit);
      await expect(controls().prepareTaskExecution(input)).rejects.toThrow('task-budget-rewound');
      writeFileSync(credit, bytes);
      gate.install();
      return budget;
    });
    expect(firstBudget).toMatchObject({ limit: 2, used: 1 });
    expect(existsSync(join(root, 'host-owner'))).toBe(false);
    const firstPath = join(first.taskAdmissionsDirectory!, key),
      previous = readFileSync(firstPath),
      grant = readFileSync(join(gate.directory, 'grant.json')),
      stop = readFileSync(join(gate.directory, 'stopped.json')),
      second = await create();
    expect(first.identity).toBe(process.pid + '@aw-' + instance);
    expect(second.identity).not.toBe(first.identity);
    expect(second.taskAdmissionsDirectory).not.toBe(first.taskAdmissionsDirectory);
    await second.runUntil(async () => {
      expect(await controls().captureTaskExecutionBudget(input, firstBudget.manifest)).toEqual(
        firstBudget,
      );
      expect(
        JSON.parse(readFileSync(join(second.taskAdmissionsDirectory!, key), 'utf8')),
      ).toMatchObject({
        gate: { mode: 'retained', directory: gate.directory },
      });
    });
    expect(readFileSync(firstPath)).toEqual(previous);
    expect(readFileSync(join(gate.directory, 'grant.json'))).toEqual(grant);
    expect(readFileSync(join(gate.directory, 'stopped.json'))).toEqual(stop);
    expect(f.state.creates).toBe(0);
    expect(f.state.starts).toBe(0);
  });
  it('captures registered and primary planning observations on the reserved controls queue', async () => {
    const f = taskAuditFixture(),
      { planning } = await f.prepare();
    const selection = await reviewActivities(f.registration, f.rpc, f.profile).prepareReviewPlan(
      planning,
    );
    const reader = selection.decisions.find((row) => row.action === 'review')!.input!;
    const host = await createReaderHost(
      connection,
      'q',
      'w',
      [{ registration: f.registration, rpc: f.rpc, authority: f.authority, localTasks: f.host }],
      f.profile,
      join(f.root, 'progress-host'),
      2,
    );
    const models = sdk.create.mock.calls.at(-1)![0].activities as ControlledReaderActivities;
    const controls = sdk.create.mock.calls.at(-2)![0].activities as ReaderControlActivities &
      TaskPlanningProgressActivities;
    await host.runUntil(async () => {
      const permit = await controls.registerReader(reader, readerKey(reader));
      const first = f.read(await controls.captureTaskPlanningProgress(f.input, planning));
      expect(first.roles).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ roleId: reader.roleId, observation: 'registered' }),
        ]),
      );
      const epoch = { permit, revision: 0, attempt: 0 };
      const prepared = await models.prepareControlledReader(reader, epoch);
      await models.createReader(reader, prepared, epoch);
      const observed = f.read(await controls.captureTaskPlanningProgress(f.input, planning));
      expect(observed.roles).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ roleId: reader.roleId, observation: 'session-observed' }),
        ]),
      );
    });
    expect(() => controls.captureTaskPlanningProgress(f.input, planning)).toThrow(
      'reader-host-closing',
    );
    const unregistered = await fixture();
    await unregistered.host.runUntil(async () => {
      const controls = unregistered.controls as ReaderControlActivities &
        TaskPlanningProgressActivities;
      expect(() =>
        controls.captureTaskPlanningProgress(
          {
            ...f.input,
            admission: { ...f.input.admission, preparation: unregistered.input.preparation },
          },
          planning,
        ),
      ).toThrow('local-task-host-unregistered');
    });
  });
  it('routes native audit activities through an explicitly registered host and keeps its owner until all children stop', async () => {
    const f = controlFixture(),
      root = join(f.root, 'audit-host');
    const names = [
      'preflightAuditor',
      'registerAuditor',
      'launchAuditor',
      'observeAuditorLoad',
      'prepareAuditQuestion',
      'answerAuditor',
      'observeAuditAnswer',
      'finishAudit',
      'verifyAuditResult',
      'prepareTaskPlanningAudit',
      'finishTaskPlanningAudit',
      'prepareTaskStageAudit',
      'finishTaskStageAudit',
      'prepareTaskProgressAudit',
      'finishTaskProgressAudit',
    ] as const;
    const activities = Object.fromEntries(
      names.map((name) => [name, vi.fn(async () => f.proof)]),
    ) as unknown as AuditorActivities &
      TaskAuditActivities &
      TaskStageAuditActivities &
      TaskProgressAuditActivities;
    const controls = { stopAuditor: vi.fn(async () => f.proof) },
      stopAll = vi.fn(async () => {});
    const spy = vi
      .spyOn(audits, 'auditorActivities')
      .mockReturnValue({ activities, controls, stopAll });
    try {
      const host = await createReaderHost(
        connection,
        'q.audit',
        'w',
        [{ registration: f.registration, rpc: f.rpc, authority: f.authority, auditor: true }],
        auditParentProfile,
        root,
        4,
      );
      const models = sdk.create.mock.calls.at(-1)![0].activities as AuditorActivities &
          TaskAuditActivities &
          TaskStageAuditActivities &
          TaskProgressAuditActivities,
        control = sdk.create.mock.calls.at(-2)![0].activities as AuditorControls;
      const input = {
        schemaVersion: 1 as const,
        preparation: f.input.preparation,
        auditId: 'one',
        card: f.proof,
        preflight: f.proof,
      };
      await host.runUntil(async () => {
        expect(JSON.parse(readFileSync(join(root, 'host-owner'), 'utf8'))).toHaveProperty(
          'audits',
          true,
        );
        for (const name of names) {
          const invoke = models[name] as (...args: unknown[]) => Promise<unknown>;
          await invoke(
            name === 'preflightAuditor'
              ? input.preparation
              : name === 'prepareTaskStageAudit' || name === 'prepareTaskProgressAudit'
                ? { input: { admission: { preparation: input.preparation } } }
                : name === 'finishTaskStageAudit' || name === 'finishTaskProgressAudit'
                  ? { context: { input: { admission: { preparation: input.preparation } } } }
                  : name === 'prepareTaskPlanningAudit'
                    ? { admission: { preparation: input.preparation } }
                    : name === 'finishTaskPlanningAudit'
                      ? { input: { admission: { preparation: input.preparation } } }
                      : input,
            null,
            null,
            null,
            null,
            null,
            null,
          );
          expect(activities[name]).toHaveBeenCalled();
        }
        expect(await control.stopAuditor(input, f.proof)).toEqual(f.proof);
      });
      expect(stopAll).toHaveBeenCalledTimes(1);
      expect(existsSync(join(root, 'host-owner'))).toBe(false);
      await expect(models.registerAuditor(input)).rejects.toThrow('reader-host-closing');
    } finally {
      spy.mockRestore();
    }
  });
  it('refuses audit effects and stops on a host without the explicit capability', async () => {
    const f = await fixture(),
      input = {
        schemaVersion: 1 as const,
        preparation: f.input.preparation,
        auditId: 'one',
        card: f.proof,
        preflight: f.proof,
      };
    const models = f.models as unknown as AuditorActivities,
      controls = f.controls as unknown as AuditorControls;
    await f.host.runUntil(async () => {
      await expect(models.registerAuditor(input)).rejects.toThrow('auditor-host-unregistered');
      expect(() => controls.stopAuditor(input, f.proof)).toThrow('auditor-host-unregistered');
    });
  });
  it('routes all task effects through the shared model slot and reserved controls, with a writer-aware owner', async () => {
    const f = localTaskFixture(),
      root = join(f.root, 'task-host');
    const names = [
      'prepareInitialArbitration',
      'finishInitialArbitration',
      'prepareLocalArbitration',
      'finishLocalArbitration',
      'prepareLocalCorrection',
      'prepareSubstantialPlanning',
      'prepareLocalTask',
      'checkLocalTask',
      'recheckIntegratedTask',
      'writeLocalTask',
      'planLocalIntegration',
      'integrateLocalTask',
      'prepareLocalAcceptance',
      'finishLocalTask',
    ] as const;
    const activities = Object.fromEntries(
      names.map((name) => [name, vi.fn(async () => f.proof)]),
    ) as unknown as LocalTaskActivities;
    const controls = { stopLocalTask: vi.fn(async () => f.proof) },
      continuationControls = {
        holdTaskPlanning: vi.fn(async () => f.proof),
        resumeTaskPlanning: vi.fn(async () => f.proof),
      } as unknown as TaskContinuationControls,
      stopAll = vi.fn(async () => {});
    const ack = { commandId: 'one', hash: 'a'.repeat(64), revision: 1, authorization: f.proof };
    const executionControls: TaskExecutionControls = {
      captureTaskExecutionBudget: vi.fn(async () => ({ limit: 15, used: 0, manifest: f.proof })),
      saveTaskExecutionCheckpoint: vi.fn(async () => f.proof),
      loadTaskExecutionCheckpoint: vi.fn(async (initial: ManagedTaskInput) => ({
        initial,
        input: initial,
        revision: 0,
        held: f.proof,
        history: [],
        commands: [],
        previous: null,
        budget: { limit: 15, used: 0, manifest: f.proof },
        beganAt: 0,
        diagnostics: [],
        stop: f.proof,
      })),
      prepareTaskExecution: vi.fn(async () => f.proof),
      findTaskExecutionCommand: vi.fn(async () => null),
      interruptTaskExecution: vi.fn(async () => ack),
      holdTaskExecution: vi.fn(async () => ({ status: 'held' as const, held: f.proof })),
      resumeTaskExecution: vi.fn(async (input: AnyManagedTaskInput) => ({ input, ack })),
    };
    const humanNames = [
      'prepareTaskHuman',
      'verifyTaskHumanCommand',
      'controlTaskHumanExecution',
      'finishTaskHuman',
      'saveTaskHumanCheckpoint',
      'loadTaskHumanCheckpoint',
    ] as const;
    const humanActivities = Object.fromEntries(
      humanNames.map((name) => [name, vi.fn(async () => f.proof)]),
    ) as unknown as TaskHumanActivities;
    const routeNames = [
      'loadTaskTemplateRoute',
      'readTaskTemplatePlanning',
      'prepareTaskTemplateStep',
      'verifyTaskTemplateStepOutput',
      'finishTaskTemplateStep',
      'recoverTaskTemplateStep',
    ] as const;
    const routeActivities = Object.fromEntries(
      routeNames.map((name) => [name, vi.fn(async () => f.proof)]),
    ) as unknown as TaskTemplateRouteActivities;
    const spy = vi.spyOn(tasks, 'localTaskActivities').mockReturnValue({
      activities,
      controls,
      routeActivities,
      continuationControls,
      executionControls,
      humanActivities,
      stopAll,
    });
    try {
      const host = await createReaderHost(
        connection,
        'q',
        'w',
        [{ registration: f.registration, rpc: f.rpc, authority: f.authority, localTasks: f.host }],
        f.profile,
        root,
        5,
        undefined,
        't7-custom',
      );
      expect(
        sdk.create.mock.calls.map(([options]) => [options.taskQueue, options.namespace]),
      ).toEqual([
        ['q.control', 't7-custom'],
        ['q', 't7-custom'],
      ]);
      const model = sdk.create.mock.calls.at(-1)![0].activities as LocalTaskActivities &
          TaskTemplateRouteActivities,
        control = sdk.create.mock.calls.at(-2)![0].activities as LocalTaskControls &
          TaskContinuationControls &
          TaskExecutionControls &
          TaskHumanActivities;
      await host.runUntil(async () => {
        expect(JSON.parse(readFileSync(join(root, 'host-owner'), 'utf8'))).toHaveProperty(
          'tasks',
          true,
        );
        for (const name of names) {
          const invoke = model[name] as (...args: unknown[]) => Promise<unknown>;
          expect(await invoke(f.input, f.proof, null, null, null, null, null, null)).toEqual(
            f.proof,
          );
          expect(activities[name]).toHaveBeenCalled();
        }
        for (const name of routeNames) {
          const invoke = model[name] as (...args: unknown[]) => Promise<unknown>;
          expect(await invoke(f.input, f.proof, null, null, null)).toEqual(f.proof);
          expect(routeActivities[name]).toHaveBeenCalled();
        }
        expect(
          await model.writeLocalTask(
            {
              schemaVersion: 2,
              admission: { ...f.input.admission, schemaVersion: 2, accepted: f.proof },
              baseline: 'smoke',
            },
            f.proof,
          ),
        ).toEqual(f.proof);
        expect(await control.stopLocalTask(f.input)).toEqual(f.proof);
        for (const name of humanNames) {
          expect(model).not.toHaveProperty(name);
          const invoke = control[name] as (...args: unknown[]) => Promise<unknown>;
          const context = { input: f.input };
          const first = [
            'verifyTaskHumanCommand',
            'controlTaskHumanExecution',
            'finishTaskHuman',
            'saveTaskHumanCheckpoint',
          ].includes(name)
            ? context
            : f.input;
          expect(await invoke(first, f.proof, 'previous-run')).toEqual(f.proof);
          expect(humanActivities[name]).toHaveBeenCalledTimes(1);
        }
        expect(spy.mock.calls[0]![5]).toMatchObject({
          taskQueue: 'q.control',
          namespace: 't7-custom',
        });
        for (const name of ['holdTaskPlanning', 'resumeTaskPlanning'] as const) {
          const invoke = control[name] as (...args: unknown[]) => Promise<unknown>;
          expect(await invoke(f.input, f.proof, f.proof, 0)).toEqual(f.proof);
          expect(continuationControls[name]).toHaveBeenCalled();
        }
        for (const name of Object.keys(executionControls) as (keyof TaskExecutionControls)[]) {
          const invoke = control[name] as (...args: unknown[]) => Promise<unknown>;
          if (name === 'saveTaskExecutionCheckpoint') await invoke({ input: f.input });
          else await invoke(f.input, f.proof, f.proof, 0, null);
          expect(executionControls[name]).toHaveBeenCalledTimes(1);
        }
      });
      expect(stopAll).toHaveBeenCalledTimes(1);
      await expect(model.prepareLocalTask(f.input)).rejects.toThrow('reader-host-closing');
    } finally {
      spy.mockRestore();
      vi.restoreAllMocks();
    }
  });
  it('rejects task effects on a reader-only project', async () => {
    const f = await fixture(),
      input = {
        schemaVersion: 1,
        admission: {
          schemaVersion: 1,
          preparation: f.input.preparation,
          plan: { path: 'plan.json', sha256: f.proof.sha256 },
          acceptance: f.proof,
        },
        executor: { path: 'executor.md', sha256: f.proof.sha256 },
        baseline: 'smoke',
      } as const;
    await f.host.runUntil(async () => {
      await expect(
        (f.models as unknown as LocalTaskActivities).prepareLocalTask(input),
      ).rejects.toThrow('local-task-host-unregistered');
      expect(() => (f.controls as unknown as LocalTaskControls).stopLocalTask(input)).toThrow(
        'local-task-host-unregistered',
      );
    });
  });
  it('rechecks immutable admissions and propagates storage errors before model work', async () => {
    const f = await fixture();
    await f.host.runUntil(async () => {
      const permit = await f.controls.registerReader(f.input, readerKey(f.input));
      expect(await f.controls.registerReader(f.input, readerKey(f.input))).toEqual(permit);
      const publish = vi.spyOn(files, 'publishFile').mockImplementation(() => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      });
      await expect(f.controls.registerReader(f.input, readerKey(f.input))).rejects.toThrow(
        'disk full',
      );
      publish.mockRestore();
    });
  });
  it.each(['0.154.0', '0.165.0-alpha.1.2', '0.169.1'])(
    'runs scoped preflight, preparation and final verification without creating a native actor: %s',
    async (clientVersion) => {
      const f = await fixture(clientVersion),
        input: ReviewInput = {
          schemaVersion: 1,
          preparation: f.input.preparation,
          reviewId: 'scoped',
          request: f.save({
            schemaVersion: 1,
            phase: 'planning',
            scope: 'scope',
            sharedPaths: [],
            roles: [
              {
                roleId: 'reviewer',
                applies: true,
                reason: 'Own scope',
                paths: [],
                complete: true,
                attestedBy: 'adapter',
                discoveryRule: 'declared',
                history: { complete: true, answers: [] },
              },
            ],
          }),
        };
      await f.host.runUntil(async () => {
        const plan = await f.models.prepareReviewPlan(input),
          reader = requireScoped(plan.decisions[0]!.input);
        const permit = await f.controls.registerReader(reader, readerKey(reader));
        expect(
          (await f.models.prepareControlledReader(reader, { permit, revision: 0, attempt: 0 }))
            .status,
        ).toBe('prepared');
        expect(
          (
            await f.models.finishReview({
              schemaVersion: 1,
              input,
              plan: plan.manifest,
              answers: [{ roleId: 'reviewer', answer: null }],
            })
          ).complete,
        ).toBe(false);
      });
      expect(() => f.models.prepareReviewPlan(input)).toThrow('reader-host-closing');
      expect(() =>
        f.models.finishReview({ schemaVersion: 1, input, plan: f.proof, answers: [] }),
      ).toThrow('reader-host-closing');
      expect(f.rpc.request).not.toHaveBeenCalled();
    },
  );
  it('reserves a separate control Worker and one model slot across projects and stops before releasing owner', async () => {
    const f = controlFixture(),
      second = controlFixture(),
      root = join(f.root, 'host');
    second.registration.project.projectId = 'second';
    const host = await createReaderHost(
      connection,
      'models',
      'workflow.js',
      [
        { registration: f.registration, rpc: f.rpc, authority: f.authority },
        { registration: second.registration, rpc: second.rpc, authority: second.authority },
      ],
      f.profile,
      root,
      2,
    );
    expect(
      sdk.create.mock.calls.map(([o]) => ({
        queue: o.taskQueue,
        slots: o.maxConcurrentActivityTaskExecutions,
      })),
    ).toEqual([
      { queue: 'models.control', slots: 1 },
      { queue: 'models', slots: 1 },
    ]);
    const controls = sdk.create.mock.calls[0]![0].activities as ReaderControlActivities,
      models = sdk.create.mock.calls[1]![0].activities as ControlledReaderActivities;
    await host.runUntil(async () => {
      const permit = await controls.registerReader(f.input, readerKey(f.input)),
        epoch = { permit, revision: 0, attempt: 0 };
      const prepared = await models.prepareControlledReader(f.input, epoch);
      expect(prepared.status).toBe('prepared');
      expect(() => models.createReader(f.input, prepared, undefined)).toThrow(
        'reader-epoch-required',
      );
      const absentSession = { id: 'absent', creation: f.proof };
      await expect(models.loadReader(f.input, prepared, absentSession, epoch)).rejects.toThrow();
      await expect(
        models.answerReader(f.input, prepared, absentSession, f.proof, epoch),
      ).rejects.toThrow();
      await expect(models.createReader(f.input, prepared, epoch)).rejects.toThrow(
        'unexpected-rpc:model/list',
      );
      await expect(
        models.prepareControlledReader(
          {
            ...f.input,
            preparation: {
              ...f.input.preparation,
              project: { ...f.input.preparation.project, projectId: 'unknown' },
            },
          },
          epoch,
        ),
      ).rejects.toThrow('reader-host-project-unregistered');
      expect((await controls.applyReaderCommand(f.input, permit, f.command())).revision).toBe(1);
      expect((await controls.stopReader(f.input, permit, 1)).status).toBe('stopped');
      expect(await controls.freezeReader(f.input, permit)).toBe(2);
      expect(existsSync(join(root, 'host-owner'))).toBe(true);
    });
    expect(existsSync(join(root, 'host-owner'))).toBe(false);
    await expect(controls.registerReader(f.input, readerKey(f.input))).rejects.toThrow(
      'reader-host-closing',
    );
    await expect(models.prepareControlledReader(f.input, f.epoch)).rejects.toThrow(
      'reader-host-closing',
    );
    expect(() =>
      models.createReader(f.input, { status: 'prepared', manifest: f.proof }, f.epoch),
    ).toThrow('reader-host-closing');
  });
  it('rejects duplicate host owners, unsupported profiles and inconsistent registrations', async () => {
    const f = await fixture();
    await expect(createReaderHost(connection, 'q', 'w', [], f.profile, f.root, 1)).rejects.toThrow(
      'EEXIST',
    );
    await f.host.runUntil(async () => {});
    for (const [projects, profile, cap, error] of [
      [[], f.profile, 1, 'reader-host-projects-required'],
      [
        [{ registration: f.registration, rpc: f.rpc, authority: f.authority }],
        { ...f.profile, clientVersion: 'other' },
        1,
        'unsupported-codex-client',
      ],
      [
        [{ registration: f.registration, rpc: f.rpc, authority: f.authority }],
        f.profile,
        -1,
        'reader-model-budget-invalid',
      ],
      [
        [
          { registration: f.registration, rpc: f.rpc, authority: f.authority },
          { registration: f.registration, rpc: f.rpc, authority: f.authority },
        ],
        f.profile,
        2,
        'reader-host-project-duplicate',
      ],
      [
        [
          { registration: f.registration, rpc: f.rpc, authority: f.authority },
          {
            registration: { ...f.registration, hostId: 'other' },
            rpc: f.rpc,
            authority: f.authority,
          },
        ],
        f.profile,
        2,
        'reader-host-owner-mismatch',
      ],
      [
        [
          { registration: f.registration, rpc: f.rpc, authority: f.authority },
          {
            registration: { ...f.registration, owner: 'other' },
            rpc: f.rpc,
            authority: f.authority,
          },
        ],
        f.profile,
        2,
        'reader-host-owner-mismatch',
      ],
    ] as const) {
      await expect(
        createReaderHost(connection, 'q', 'w', projects as never, profile, f.root, cap),
      ).rejects.toThrow(error);
      expect(existsSync(join(f.root, 'host-owner'))).toBe(false);
    }
  });
  it('waits for in-flight registration and refuses automatic takeover after an unknown native effect', async () => {
    const f = await fixture();
    let admission: Promise<unknown> | undefined;
    await f.host.runUntil(async () => {
      admission = f.controls.registerReader(f.input, readerKey(f.input));
    });
    await admission;
    expect(existsSync(join(f.root, 'host-owner'))).toBe(false);
    const g = await fixture();
    const primary = g.rpc.request.getMockImplementation()!;
    g.rpc.request.mockImplementation((m, p) =>
      m === 'model/list'
        ? Promise.resolve({
            data: [
              {
                model: g.profile.model,
                supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
              },
            ],
          })
        : m === 'thread/start'
          ? Promise.reject(new Error('lost'))
          : primary(m, p),
    );
    await expect(
      g.host.runUntil(async () => {
        const permit = await g.controls.registerReader(g.input, readerKey(g.input)),
          epoch = { permit, revision: 0, attempt: 0 };
        const prepared = await g.models.prepareControlledReader(g.input, epoch);
        await expect(g.models.createReader(g.input, prepared, epoch)).rejects.toThrow('lost');
      }),
    ).rejects.toThrow('reader-stop-unknown');
    expect(existsSync(join(g.root, 'host-owner'))).toBe(true);
  });
  it('exposes closing to the losing callback while stopAll still holds the owner', async () => {
    const f = localTaskFixture(),
      root = join(f.root, 'task-host');
    const stopping = deferred(),
      resume = deferred(),
      reader = fakeWorker();
    sdk.create.mockResolvedValueOnce(reader);
    const create = tasks.localTaskActivities;
    const spy = vi.spyOn(tasks, 'localTaskActivities').mockImplementation((...args) => {
      const service = create(...args);
      return {
        ...service,
        async stopAll() {
          stopping.resolve();
          await resume.promise;
          await service.stopAll();
        },
      };
    });
    try {
      const host = await createReaderHost(
        connection,
        'q',
        'w',
        [{ registration: f.registration, rpc: f.rpc, authority: f.authority, localTasks: f.host }],
        f.profile,
        root,
        5,
      );
      expect(host.isClosing()).toBe(false);
      const observed = vi.fn();
      const primary = Error('worker failed');
      await expect(
        host.runUntil(async () => {
          reader.fail(primary);
          await stopping.promise;
          observed(host.isClosing(), existsSync(join(root, 'host-owner')));
          resume.resolve();
        }),
      ).rejects.toBe(primary);
      expect(observed).toHaveBeenCalledWith(true, true);
      expect(host.isClosing()).toBe(true);
    } finally {
      resume.resolve();
      spy.mockRestore();
    }
  });
  it.each(['reader', 'finalizer'])(
    'joins all runs after %s failure and preserves the first error',
    async (side) => {
      const reader = fakeWorker(),
        control = fakeWorker(),
        finalizer = fakeWorker();
      sdk.create.mockResolvedValueOnce(control).mockResolvedValueOnce(reader);
      const { host, root } = await fixture();
      const owner = join(root, 'host-owner'),
        original = readFileSync(owner);
      const failed = side === 'reader' ? reader : finalizer;
      const late = side === 'reader' ? finalizer : reader;
      const primary = new Error(side);
      const stopping = deferred();
      control.shutdown.mockImplementation(() => {
        control.stop();
        throw Error('shutdown');
      });
      late.shutdown.mockImplementation(stopping.resolve);
      const closed = vi.fn();
      const result = host
        .runUntil(async () => {
          failed.fail(primary);
          return new Promise(() => {});
        }, finalizer)
        .finally(closed);
      const checked = expect(result).rejects.toMatchObject({
        cause: primary,
        errors: [primary, expect.objectContaining({ message: 'shutdown' })],
      });
      await stopping.promise;
      expect(failed.shutdown).not.toHaveBeenCalled();
      expect(control.shutdown).toHaveBeenCalledOnce();
      expect(closed).not.toHaveBeenCalled();
      expect(readFileSync(owner)).toEqual(original);
      late.stop();
      await checked;
      expect(closed).toHaveBeenCalledOnce();
      expect(readFileSync(owner)).toEqual(original);
    },
  );
  it('keeps the callback failure and a rejected native cleanup even after STOPPED', async () => {
    const { host, root } = await fixture(),
      finalizer = fakeWorker();
    const primary = Error('callback'),
      native = Error('native cleanup');
    finalizer.shutdown.mockImplementation(() => {
      finalizer.getState.mockReturnValue('STOPPED');
      finalizer.fail(native);
    });
    await expect(
      host.runUntil(() => {
        throw primary;
      }, finalizer),
    ).rejects.toMatchObject({ cause: primary, errors: [primary, native] });
    expect(existsSync(join(root, 'host-owner'))).toBe(true);
  });
  it.each(['start', 'reject'])(
    'stops independent workers while a plugin delays startup until %s',
    async (mode) => {
      const delayed = fakeWorker(),
        other = fakeWorker(),
        gate = deferred(),
        stopping = deferred();
      const next = delayed.run.getMockImplementation()!;
      delayed.run.mockImplementation(() => gate.promise.then(next));
      other.shutdown.mockImplementation(() => {
        other.stop();
        stopping.resolve();
      });
      sdk.create.mockResolvedValueOnce(delayed).mockResolvedValueOnce(other);
      const { host, root } = await fixture();
      const owner = join(root, 'host-owner'),
        primary = Error('plugin refused');
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      try {
        const result = host.runUntil(async () => 42);
        const checked = Promise.allSettled([result]);
        await stopping.promise;
        await vi.advanceTimersToNextTimerAsync();
        expect(delayed.getState()).toBe('INITIALIZED');
        expect(delayed.shutdown).not.toHaveBeenCalled();
        expect(existsSync(owner)).toBe(true);
        if (mode === 'start') gate.resolve();
        else gate.reject(primary);
        await vi.advanceTimersToNextTimerAsync();
        expect(delayed.shutdown).toHaveBeenCalledTimes(mode === 'start' ? 1 : 0);
        expect(await checked).toEqual([
          mode === 'start'
            ? { status: 'fulfilled', value: 42 }
            : { status: 'rejected', reason: primary },
        ]);
        expect(vi.getTimerCount()).toBe(0);
        expect(existsSync(owner)).toBe(mode === 'reject');
      } finally {
        delayed.stop();
        vi.useRealTimers();
      }
    },
  );
  it('joins a draining finalizer before releasing ownership and returning the callback value', async () => {
    const { host, root } = await fixture(),
      finalizer = fakeWorker();
    const owner = join(root, 'host-owner');
    const draining = deferred();
    finalizer.getState.mockImplementationOnce(() => {
      draining.resolve();
      return 'DRAINING';
    });
    const result = host.runUntil(async () => 42, finalizer);
    await draining.promise;
    expect(existsSync(owner)).toBe(true);
    expect(finalizer.shutdown).not.toHaveBeenCalled();
    finalizer.stop();
    expect(await result).toBe(42);
    expect(existsSync(owner)).toBe(false);
    await expect(host.runUntil(async () => {})).rejects.toThrow('reader-host-already-started');
  });
  it.each(['start', 'shutdown', 'run', 'state'])(
    'retains ownership on %s failure even during cleanup',
    async (mode) => {
      const first = fakeWorker(),
        second = fakeWorker();
      sdk.create.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      const { host, root } = await fixture();
      const callback = vi.fn(async () => {});
      if (mode === 'start')
        second.run.mockImplementation(() => {
          throw Error('start');
        });
      if (mode === 'shutdown')
        first.shutdown.mockImplementation(() => {
          first.stop();
          throw Error('shutdown');
        });
      if (mode === 'run') first.shutdown.mockImplementation(() => first.fail(Error('run')));
      if (mode === 'state') first.getState.mockReturnValueOnce('RUNNING').mockReturnValue('FAILED');
      await expect(host.runUntil(callback)).rejects.toThrow(
        mode === 'state' ? 'reader-host-stop-unconfirmed' : mode,
      );
      expect(first.shutdown).toHaveBeenCalledOnce();
      if (mode === 'start') expect(callback).not.toHaveBeenCalled();
      else expect(second.shutdown).toHaveBeenCalledOnce();
      expect(existsSync(join(root, 'host-owner'))).toBe(true);
    },
  );
  it('keeps a foreign owner and reports both construction and rollback failures', async () => {
    const f = controlFixture(),
      root = join(f.root, 'host'),
      owner = join(root, 'host-owner');
    const primary = Error('construction');
    sdk.create.mockImplementationOnce(async () => {
      writeFileSync(owner, 'foreign');
      throw primary;
    });
    await expect(
      createReaderHost(
        connection,
        'q',
        'w',
        [{ registration: f.registration, rpc: f.rpc, authority: f.authority }],
        f.profile,
        root,
        1,
      ),
    ).rejects.toMatchObject({
      cause: primary,
      errors: [primary, expect.objectContaining({ message: 'reader-host-owner-changed' })],
    });
    expect(readFileSync(owner, 'utf8')).toBe('foreign');
  });
  it('releases ownership after partial worker construction', async () => {
    const f = controlFixture(),
      root = join(f.root, 'host');
    sdk.create.mockResolvedValueOnce(fakeWorker()).mockRejectedValueOnce(Error('partial'));
    await expect(
      createReaderHost(
        connection,
        'q',
        'w',
        [{ registration: f.registration, rpc: f.rpc, authority: f.authority }],
        f.profile,
        root,
        1,
      ),
    ).rejects.toThrow('partial');
    expect(existsSync(join(root, 'host-owner'))).toBe(false);
  });
  it('releases on worker construction failure, propagates unexpected stop, and preserves a changed owner', async () => {
    const f = controlFixture(),
      root = join(f.root, 'host');
    sdk.create.mockRejectedValueOnce(new Error('connection'));
    await expect(
      createReaderHost(
        connection,
        'q',
        'w',
        [{ registration: f.registration, rpc: f.rpc, authority: f.authority }],
        f.profile,
        root,
        1,
      ),
    ).rejects.toThrow('connection');
    expect(existsSync(join(root, 'host-owner'))).toBe(false);
    const worker = fakeWorker();
    sdk.create.mockResolvedValueOnce(worker);
    const host = await createReaderHost(
      connection,
      'q',
      'w',
      [{ registration: f.registration, rpc: f.rpc, authority: f.authority }],
      f.profile,
      root,
      1,
    );
    await expect(
      host.runUntil(async () => {
        worker.stop();
        return new Promise(() => {});
      }),
    ).rejects.toThrow('reader-host-stopped');
    sdk.create.mockImplementation(async () => fakeWorker());
    const next = await createReaderHost(
      connection,
      'q',
      'w',
      [{ registration: f.registration, rpc: f.rpc, authority: f.authority }],
      f.profile,
      root,
      1,
    );
    await expect(
      next.runUntil(async () => {
        writeFileSync(join(root, 'host-owner'), 'foreign');
      }),
    ).rejects.toThrow('reader-host-owner-changed');
  });
});

describe('Temporal poller observation', () => {
  const owner = { pid: 123, id: '12345678-1234-4234-8234-123456789abc' };
  const configuration = {
    schemaVersion: 1,
    address: 'server',
    namespace: 'target',
    taskQueue: 'main',
    registrationsSha256: 'b'.repeat(64),
    configurationSha256: 'a'.repeat(64),
    pollers: [
      { taskQueue: 'main', type: 'Workflow' },
      { taskQueue: 'main', type: 'Activity' },
      { taskQueue: 'main.control', type: 'Activity' },
      { taskQueue: 'final', type: 'Workflow' },
      { taskQueue: 'final', type: 'Activity' },
    ],
  };
  const identity = '123@aw-' + owner.id + '-' + configuration.configurationSha256;
  const exact = { pollers: [{ identity }] };

  it('observes every ordered pair on the selected namespace and reports retained identities separately', async () => {
    const describeTaskQueue = vi
      .fn()
      .mockResolvedValue(exact)
      .mockResolvedValueOnce({ pollers: [{ identity: 'old' }, { identity }, { identity: 'old' }] });
    expect(await observePollers({ describeTaskQueue }, configuration, owner)).toEqual({
      identity,
      others: [{ taskQueue: 'main', type: 'Workflow', identities: ['old'] }],
    });
    expect(describeTaskQueue.mock.calls).toEqual(
      configuration.pollers.map(({ taskQueue: name, type }) => [
        {
          namespace: 'target',
          taskQueue: { name, kind: 1 },
          taskQueueType: type === 'Workflow' ? 1 : 2,
        },
      ]),
    );
    expect(await observePollers({ describeTaskQueue }, configuration, owner, true)).toEqual({
      identity,
      others: [],
    });
    describeTaskQueue.mockResolvedValueOnce({ pollers: [{ identity }, { identity: 'old' }] });
    await expect(observePollers({ describeTaskQueue }, configuration, owner, true)).rejects.toThrow(
      'unexpected-poller',
    );
  });

  it('rejects missing, malformed, stale and similar identities even on just the last pair', async () => {
    for (const last of [
      {},
      { pollers: [] },
      { pollers: [{}] },
      { pollers: [{ identity }, { identity: '' }] },
      ...[
        '123@',
        identity + 'x',
        identity.replace('12345678', '12345679'),
        identity.slice(0, -1) + 'b',
      ].map((value) => ({ pollers: [{ identity: value }] })),
    ]) {
      const describeTaskQueue = vi
        .fn()
        .mockResolvedValueOnce(exact)
        .mockResolvedValueOnce(exact)
        .mockResolvedValueOnce(exact)
        .mockResolvedValueOnce(exact)
        .mockResolvedValueOnce(last);
      await expect(observePollers({ describeTaskQueue }, configuration, owner)).rejects.toThrow();
    }
  });
  it('fails closed on invalid inputs and service errors', async () => {
    const service = { describeTaskQueue: vi.fn().mockRejectedValue(new Error('offline')) };
    for (const change of [
      { schemaVersion: 2 },
      { address: '' },
      { namespace: '' },
      { taskQueue: '' },
      { registrationsSha256: 'bad' },
      { configurationSha256: undefined },
      { pollers: [] },
      { pollers: [{ taskQueue: '', type: 'Activity' }] },
      { pollers: [{ taskQueue: 'main', type: 'Unknown' }] },
      { pollers: [...configuration.pollers, ...configuration.pollers] },
    ]) {
      await expect(
        observePollers(service, { ...configuration, ...change } as typeof configuration, owner),
      ).rejects.toThrow();
    }
    for (const change of [{ pid: 0 }, { pid: 1.5 }, { id: 'bad' }])
      await expect(
        observePollers(service, configuration, { ...owner, ...change }),
      ).rejects.toThrow();
    expect(service.describeTaskQueue).not.toHaveBeenCalled();
    await expect(observePollers(service, configuration, owner)).rejects.toThrow('offline');
  });

  it('requires progress for every pair, rejects intermediate changes and bounds even a stalled RPC', async () => {
    vi.useFakeTimers();
    try {
      const pairConfig = { ...configuration, pollers: configuration.pollers.slice(0, 2) };
      const describeTaskQueue = vi.fn();
      const connection = {
        workflowService: { describeTaskQueue },
        withDeadline: <T>(_: Date, run: () => Promise<T>) => run(),
      };
      const check = (ms = 10000) =>
        observePollerProgress(connection, pairConfig, owner, new Date(Date.now() + ms));
      const record = (nanos: number) => ({
        identity,
        lastAccessTime: { seconds: '1796000000', nanos },
      });
      const series = (...times: number[]) => {
        for (const time of times)
          describeTaskQueue.mockResolvedValueOnce({ pollers: [record(time)] });
      };
      series(0, 1, 2, 1, 2, 2);
      const success = check();
      await vi.advanceTimersByTimeAsync(4000);
      expect(await success).toEqual({
        firstNs: ['1796000000000000000', '1796000000000000001'],
        lastNs: ['1796000000000000002', '1796000000000000002'],
      });
      for (const pollers of [
        [],
        [record(2), record(2)],
        [record(2), { identity: 'old' }],
        [record(1)],
      ]) {
        series(0, 1, 2, 1);
        describeTaskQueue.mockResolvedValueOnce({ pollers });
        series(2);
        const failure = expect(check()).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(4000);
        await failure;
        describeTaskQueue.mockReset();
      }
      await expect(check(0)).rejects.toThrow('deadline');
      series(1, 1);
      const stale = expect(check(1000)).rejects.toThrow('deadline');
      await vi.advanceTimersByTimeAsync(2000);
      await stale;
      describeTaskQueue.mockReturnValue(new Promise(() => {}));
      const stalled = expect(check()).rejects.toThrow('deadline');
      await vi.advanceTimersByTimeAsync(10000);
      await stalled;
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns exact nanoseconds for one unambiguous expected poller per pair', async () => {
    const describeTaskQueue = vi.fn();
    const record = {
      identity,
      lastAccessTime: { seconds: { toString: () => '1796000000' }, nanos: 123 },
    };
    describeTaskQueue.mockResolvedValue({ pollers: [record] });
    expect(await observePollerTimes({ describeTaskQueue }, configuration, owner)).toEqual(
      configuration.pollers.map(() => 1796000000000000123n),
    );
    for (const pollers of [
      [record, record],
      [record, { identity: 'other' }],
      [{ identity }],
      ...[
        {},
        { seconds: 'x', nanos: 0 },
        { seconds: '1', nanos: -1 },
        { seconds: '1', nanos: 1e9 },
        { seconds: '1', nanos: 0.1 },
      ].map((lastAccessTime) => [{ identity, lastAccessTime }]),
    ]) {
      describeTaskQueue.mockResolvedValueOnce({ pollers });
      await expect(
        observePollerTimes({ describeTaskQueue }, configuration, owner),
      ).rejects.toThrow();
    }
  });
});

describe('dispatch instance pin', () => {
  const owner = { pid: 123, id: '12345678-1234-4234-8234-123456789abc' };
  const local = {
    schemaVersion: 1,
    address: 'server:7233',
    namespace: 'target',
    taskQueue: 'main',
    pollers: [{ taskQueue: 'main', type: 'Workflow' }],
    registrationsSha256: 'b'.repeat(64),
  };
  const configuration = { ...local, configurationSha256: 'a'.repeat(64) };
  const identity = '123@aw-' + owner.id + '-' + configuration.configurationSha256;
  const row = {
    kind: 'worker-update-observation',
    schemaVersion: 1,
    archiveSha256: 'c'.repeat(64),
    lockfileSha256: 'd'.repeat(64),
    configuration,
    owner,
    identity,
    others: [{ ...local.pollers[0], identities: ['earlier'] }],
  };
  const bytes = Buffer.from(JSON.stringify(row) + '\n');

  it('shares the exact updater line with the packaged observer', () => {
    const parse = (input: Buffer) => parseDispatchObservation(input, files.digest(input), local);
    expect(parse(bytes)).toMatchObject({ configuration, owner, historicalOtherPairs: 1 });
    expect(() => parse(bytes.subarray(0, -1))).toThrow();
    expect(() => parseDispatchObservation(bytes, 'e'.repeat(64), local)).toThrow();
    for (const change of [
      { archiveSha256: 'invalid' },
      { others: {} },
      { others: [...row.others, ...row.others] },
      { others: [{ ...row.others[0], taskQueue: 'unknown' }] },
      ...[null, [], ['a', 'a'], [identity], ['\ud800']].map((identities) => ({
        others: [{ ...row.others[0], identities }],
      })),
    ])
      expect(() => parse(Buffer.from(JSON.stringify({ ...row, ...change }) + '\n'))).toThrow();
  });

  function fixture() {
    const f = controlFixture();
    const directory = files.privateDirectory(join(f.root, 'sender'));
    const route = {
      taskQueue: local.taskQueue,
      namespace: local.namespace,
      address: local.address,
    };
    const { registration } = parsePreparedTaskRegistration(
      { schemaVersion: 1, ...route, registration: { ...f.registration, taskBackend: 'required' } },
      f.workspace,
    );
    const entry = { registration, threadId: 'thread', route };
    const currentConfiguration = {
      ...configuration,
      pollers: [
        ...local.pollers,
        { taskQueue: 'main', type: 'Activity' },
        { taskQueue: 'main.control', type: 'Activity' },
      ],
      registrationsSha256: registrationsSha256([entry]),
    };
    const line = Buffer.from(
      JSON.stringify({ ...row, configuration: currentConfiguration }) + '\n',
    );
    const observation = join(directory, 'dispatch-instance.json');
    writeFileSync(observation, line, { mode: 0o600 });
    const temporalTls = {
      ca: join(directory, 'ca'),
      cert: join(directory, 'cert'),
      key: join(directory, 'key'),
    };
    for (const [name, path] of Object.entries(temporalTls))
      writeFileSync(path, name, { mode: 0o600 });
    const current: DispatchInstanceState = {
      temporalTls,
      policyOwner: 'owner',
      hostId: registration.hostId,
      operators: ['operator'],
      generation: 1,
      previous: null,
      receiptSha256: null,
      observationSha256: files.digest(line),
      protection: 'held',
      entries: [entry],
    };
    let actor = 'owner';
    let nanos = 0;
    const describe = vi.fn(async () => ({
      pollers: [{ identity, lastAccessTime: { seconds: '123', nanos: nanos++ } }],
    }));
    const connection = {
      options: { address: local.address },
      close: vi.fn(async () => {}),
      workflowService: { describeTaskQueue: describe },
      withDeadline: <T>(_: Date, run: () => Promise<T>) => run(),
    };
    const open = vi.spyOn(Connection, 'lazy').mockReturnValue(connection as unknown as Connection);
    const host = {
      directory,
      current: () => current,
      authenticatedActor: () => actor,
      confirm: vi.fn((before: DispatchInstanceState, sha256: string) => {
        expect(current).toEqual(before);
        expect(existsSync(join(directory, 'admission-lock'))).toBe(true);
        current.receiptSha256 = sha256;
      }),
    };
    const deadline = () => new Date(Date.now() + 10000);
    return {
      host,
      current,
      describe,
      observation,
      connection,
      open,
      entry,
      currentConfiguration,
      line,
      deadline,
      receipt: (generation: number) => join(directory, 'dispatch-pin-' + generation),
      as: (name: string) => {
        actor = name;
      },
      pin: () => pinDispatchInstance(host, deadline()),
      check: () => checkDispatchInstance({ directory, current: host.current }, deadline()),
    };
  }

  async function advance<T>(pending: Promise<T>) {
    await vi.advanceTimersByTimeAsync(2000);
    return pending;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    return () => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    };
  });

  it('pins once as owner, recovers a lost confirmation and checks afresh without the actor', async () => {
    const f = fixture();
    f.host.confirm.mockImplementationOnce((_, hash) => {
      f.current.receiptSha256 = hash;
      throw new Error('lost');
    });
    await advance(expect(f.pin()).rejects.toThrow('lost'));
    const original = readFileSync(f.receipt(1));
    expect(files.digest(original)).toBe(f.current.receiptSha256);
    const pinned = await advance(f.pin());
    expect(f.host.confirm).toHaveBeenCalledTimes(1);
    expect(readFileSync(f.receipt(1))).toEqual(original);
    f.as('service');
    const verify = await advance(f.check());
    expect(verify(f.host.directory, f.entry)).toMatchObject({
      receiptSha256: f.current.receiptSha256,
      configuration: f.currentConfiguration,
    });
    expect(() => verify(f.host.directory, f.entry)).toThrow();
    expect(pinned).toMatchObject({ receiptSha256: f.current.receiptSha256 });
    expect(f.describe).toHaveBeenCalledTimes(18);
    expect(f.open).toHaveBeenCalledWith({
      address: local.address,
      tls: {
        serverRootCACertificate: Buffer.from('ca'),
        clientCertPair: { crt: Buffer.from('cert'), key: Buffer.from('key') },
      },
    });
    expect(f.connection.close).toHaveBeenCalledTimes(3);
    await expect(f.pin()).rejects.toThrow();
  });

  function durableFixture() {
    const f = fixture();
    const options = {
      directory: f.host.directory,
      store: join(f.host.directory, '..', 'store'),
      witness: join(f.host.directory, '..', 'witness'),
      authority: f.host.current,
      authenticatedActor: f.host.authenticatedActor,
    };
    const genesis = initializeDispatchInstanceStore(options);
    const reopen = () => dispatchInstanceStore({ ...options, genesis });
    const host = reopen();
    const check = () => checkDispatchInstance(reopen(), f.deadline());
    const pin = () => reopen().pin(f.deadline());
    return { ...f, options, genesis, reopen, host, check, pin };
  }

  it('reopens a durable pin, closes it before replacement and binds each new generation', async () => {
    const f = durableFixture();
    expect(f.host.head()).toBe(f.genesis);
    await expect(f.check()).rejects.toThrow();
    f.as('operator');
    const selected = f.host.select(f.genesis);
    expect(f.reopen().select(f.genesis)).toBe(selected);
    await expect(f.check()).rejects.toThrow();
    const pinned = await advance(f.pin());
    expect(f.reopen().current()).toMatchObject({
      receiptSha256: pinned.receiptSha256,
      generation: 1,
    });
    expect((await advance(f.pin())).receiptSha256).toBe(pinned.receiptSha256);
    const verify = await advance(f.check());
    expect(verify(f.host.directory, f.entry)).toMatchObject({
      receiptSha256: pinned.receiptSha256,
    });
    const stale = await advance(f.check());
    const first = f.host.head();
    expect(() => f.host.select(first)).toThrow();
    const closed = f.host.invalidate(first);
    expect(f.reopen().invalidate(first)).toBe(closed);
    expect(() => stale(f.host.directory, f.entry)).toThrow();
    await expect(f.check()).rejects.toThrow();
    f.current.protection = 'second';
    f.host.select(closed);
    expect(f.host.current()).toMatchObject({
      generation: 2,
      previous: pinned.receiptSha256,
      receiptSha256: null,
    });
    expect((await advance(f.pin())).generation).toBe(2);
    expect(() => f.host.invalidate(first)).toThrow();
    f.current.operators = [];
    await expect(f.check()).rejects.toThrow();
    expect(() => f.host.invalidate(f.host.head())).toThrow();
    f.as('owner');
    const next = f.host.invalidate(f.host.head());
    f.current.protection = 'held';
    expect(() => f.host.select(next)).toThrow();
  });

  it('requires separate private roots, explicit enrollment and a retained genesis', () => {
    const f = durableFixture();
    expect(() => initializeDispatchInstanceStore(f.options)).toThrow();
    expect(() => dispatchInstanceStore({ ...f.options, genesis: '0'.repeat(64) }).head()).toThrow();
    for (const path of [f.options.store, f.options.witness]) {
      for (const name of readdirSync(path)) unlinkSync(join(path, name));
    }
    expect(() => f.reopen().head()).toThrow();
    expect(() => initializeDispatchInstanceStore(f.options)).toThrow();
    const store = f.options.store + '2';
    const witness = f.options.witness + '2';
    f.as('operator');
    expect(() => initializeDispatchInstanceStore({ ...f.options, store, witness })).toThrow();
    f.as('owner');
    for (const nested of [store, join(f.options.directory, 'nested'), join(store, 'nested')])
      expect(() =>
        initializeDispatchInstanceStore({ ...f.options, store, witness: nested }),
      ).toThrow();
    expect(existsSync(store)).toBe(false);
    symlinkSync(f.options.directory, store);
    expect(() =>
      initializeDispatchInstanceStore({
        ...f.options,
        directory: store,
        store: store + '3',
        witness,
      }),
    ).toThrow();
  });

  it('rejects tampering, links, rollback of either record and replacement of a root', () => {
    const f = durableFixture();
    f.host.select(f.genesis);
    const [first, last] = readdirSync(f.options.store).sort();
    const path = join(f.options.store, first!);
    const bytes = readFileSync(path);
    writeFileSync(path, '{}');
    expect(() => f.host.current()).toThrow();
    writeFileSync(path, bytes);
    chmodSync(path, 0o644);
    expect(() => f.host.current()).toThrow();
    chmodSync(path, 0o600);
    linkSync(path, path + '.link');
    renameSync(path + '.link', f.options.store + '-link');
    expect(() => f.host.current()).toThrow();
    unlinkSync(f.options.store + '-link');
    for (const root of [f.options.store, f.options.witness]) {
      const tail = join(root, last!);
      renameSync(tail, root + '-tail');
      expect(() => f.host.current()).toThrow();
      renameSync(root + '-tail', tail);
    }
    renameSync(f.options.store, f.options.store + '-old');
    mkdirSync(f.options.store, { mode: 0o700 });
    for (const name of readdirSync(f.options.witness))
      writeFileSync(join(f.options.store, name), readFileSync(join(f.options.witness, name)), {
        mode: 0o600,
      });
    expect(() => f.host.current()).toThrow();
  });

  it('serializes replacement with admission and rejects reuse of a closed protection period', async () => {
    const f = durableFixture();
    f.as('registrar');
    expect(() => f.host.select(f.genesis)).toThrow();
    f.as('owner');
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementationOnce((...args) => {
      expect(() => f.reopen().select(f.genesis)).toThrow();
      publish(...args);
    });
    const selected = f.host.select(f.genesis);
    const pending = expect(f.pin()).rejects.toThrow();
    const closed = f.host.invalidate(selected);
    expect(() => f.host.select(closed)).toThrow();
    f.current.protection = 'again';
    f.host.select(closed);
    await advance(pending);
    expect(existsSync(f.receipt(1))).toBe(false);
    await advance(f.pin());
  });

  it('retires a local receipt stranded by loss of delegation without ever confirming it', async () => {
    const f = durableFixture();
    f.as('operator');
    const selected = f.host.select(f.genesis);
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementationOnce((...args) => {
      publish(...args);
      f.current.operators = [];
    });
    await advance(expect(f.pin()).rejects.toThrow());
    const orphan = files.digest(readFileSync(f.receipt(1)));
    f.as('owner');
    await expect(f.check()).rejects.toThrow();
    expect(() => f.host.invalidate(selected)).toThrow();
    expect(() => f.host.invalidate(selected, 'a'.repeat(64))).toThrow();
    f.current.protection = 'replacement';
    const closed = f.host.invalidate(selected, orphan);
    f.host.select(closed);
    expect(f.host.current()).toMatchObject({
      generation: 2,
      previous: orphan,
      receiptSha256: null,
    });
    await advance(f.pin());
    expect(() => f.host.invalidate(f.host.head(), orphan)).toThrow();
  });

  it('repairs only the independently identified final mirror write and keeps revocation effective', async () => {
    const f = durableFixture();
    f.as('operator');
    f.host.select(f.genesis);
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementation((...args) => {
      if (args[0].startsWith(f.options.store + '/')) throw Error('mirror unavailable');
      publish(...args);
    });
    await advance(expect(f.pin()).rejects.toThrow('mirror unavailable'));
    vi.mocked(files.publishFile).mockRestore();
    const tail = readdirSync(f.options.witness).sort().at(-1)!;
    const expected = files.digest(readFileSync(join(f.options.witness, tail)));
    await expect(f.check()).rejects.toThrow();
    expect(() => f.host.repair(expected)).toThrow();
    f.as('owner');
    expect(() => f.host.repair(f.genesis)).toThrow();
    f.current.operators = [];
    f.current.protection = 'later';
    expect(f.reopen().repair(expected)).toBe(expected);
    expect(f.reopen().repair(expected)).toBe(expected);
    await expect(f.check()).rejects.toThrow();
    const closed = f.host.invalidate(expected);
    f.host.select(closed);
    await advance(f.pin());
  });

  it('reestablishes durability after a lost reply, including the final directory sync', async () => {
    const f = durableFixture();
    const sync = files.syncDirectory;
    let fail = false;
    const spy = vi.spyOn(files, 'syncDirectory').mockImplementation((root) => {
      if (fail && root === f.options.store) throw Error('sync failed');
      sync(root);
    });
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementation((...args) => {
      publish(...args);
      if (args[0].startsWith(f.options.store + '/')) fail = true;
    });
    expect(() => f.host.select(f.genesis)).toThrow('sync failed');
    expect(() => f.host.select(f.genesis)).toThrow('sync failed');
    fail = false;
    expect(f.host.select(f.genesis)).toBe(f.host.head());
    await advance(expect(f.pin()).rejects.toThrow('sync failed'));
    await expect(f.check()).rejects.toThrow('sync failed');
    await expect(f.pin()).rejects.toThrow('sync failed');
    fail = false;
    spy.mockClear();
    await advance(f.pin());
    expect(spy).toHaveBeenCalledWith(f.options.witness);
    expect(spy).toHaveBeenCalledWith(f.options.store);
    await advance(f.check());
  });

  it('refuses extra records, missing predecessors, a divergent mirror and changed authority during publication', () => {
    const f = durableFixture();
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementation((...args) => {
      publish(...args);
      if (args[0].startsWith(f.options.witness + '/')) f.current.policyOwner = 'other';
    });
    expect(() => f.host.select(f.genesis)).toThrow();
    f.current.policyOwner = 'owner';
    vi.mocked(files.publishFile).mockRestore();
    const [first, last] = readdirSync(f.options.witness).sort();
    const digest = files.digest(readFileSync(join(f.options.witness, last!)));
    f.host.repair(digest);
    writeFileSync(join(f.options.store, 'extra'), '');
    expect(() => f.host.current()).toThrow();
    unlinkSync(join(f.options.store, 'extra'));
    writeFileSync(join(f.options.store, last!), 'wrong');
    expect(() => f.host.repair(digest)).toThrow();
    unlinkSync(join(f.options.store, last!));
    unlinkSync(join(f.options.store, first!));
    expect(() => f.host.repair(digest)).toThrow();
    unlinkSync(join(f.options.witness, first!));
    expect(() => f.host.repair(digest)).toThrow();
  });

  it('keeps the enrolled paths fixed across trusted callbacks', () => {
    const f = durableFixture();
    const other = files.privateDirectory(f.options.store + '-other');
    const options = {
      ...f.options,
      genesis: f.genesis,
      authority() {
        this.store = other;
        return f.current;
      },
    };
    const host = dispatchInstanceStore(options);
    const selected = host.select(f.genesis);
    expect(host.head()).toBe(selected);
    expect(readdirSync(other)).toEqual([]);
  });

  it('rejects a concurrent change of names before returning the observed head', () => {
    const f = durableFixture();
    const sync = files.syncDirectory;
    vi.spyOn(files, 'syncDirectory').mockImplementationOnce((root) => {
      sync(root);
      writeFileSync(join(f.options.witness, 'foreign'), '');
    });
    expect(() => f.host.head()).toThrow();
  });

  it('recovers a lost invalidation reply and never restores the old permission from the mirror', async () => {
    const f = durableFixture();
    f.host.select(f.genesis);
    await advance(f.pin());
    const before = f.host.head();
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementation((...args) => {
      publish(...args);
      if (args[0].startsWith(f.options.store + '/')) throw Error('lost reply');
    });
    expect(() => f.host.invalidate(before)).toThrow('lost reply');
    vi.mocked(files.publishFile).mockRestore();
    const closed = f.reopen().invalidate(before);
    expect(() => f.host.repair(before)).toThrow();
    expect(f.host.repair(closed)).toBe(closed);
    await expect(f.check()).rejects.toThrow();
    const last = readdirSync(f.options.witness).sort().at(-1)!;
    unlinkSync(join(f.options.witness, last));
    expect(() => f.host.repair(before)).toThrow();
    await expect(f.check()).rejects.toThrow();
  });

  it('keeps a witnessed invalidation closed after mirror failure and rollback of the witness alone', async () => {
    const f = durableFixture();
    f.host.select(f.genesis);
    await advance(f.pin());
    const before = f.host.head();
    const stale = await advance(f.check());
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementation((...args) => {
      if (args[0].startsWith(f.options.store + '/')) throw Error('mirror failed');
      publish(...args);
    });
    expect(() => f.host.invalidate(before)).toThrow('mirror failed');
    vi.mocked(files.publishFile).mockRestore();
    const name = readdirSync(f.options.witness).sort().at(-1)!;
    const path = join(f.options.witness, name);
    const closed = files.digest(readFileSync(path));
    renameSync(path, f.options.witness + '-retained');
    expect(() => stale(f.host.directory, f.entry)).toThrow();
    await expect(f.check()).rejects.toThrow();
    expect(() => f.host.repair(before)).toThrow();
    expect(f.host.repair(closed)).toBe(closed);
    await expect(f.check()).rejects.toThrow();
    expect(() => f.host.select(closed)).toThrow();
    f.current.protection = 'later';
    f.host.select(closed);
    await advance(f.pin());
  });

  it('syncs a stranded local receipt before committing its retirement and retries after failure', async () => {
    const f = durableFixture();
    const selected = f.host.select(f.genesis);
    const sync = files.syncDirectory;
    const fail = vi.spyOn(files, 'syncDirectory').mockImplementation((root) => {
      if (root === f.host.directory && existsSync(f.receipt(1))) throw Error('unsynced receipt');
      sync(root);
    });
    await advance(expect(f.pin()).rejects.toThrow('unsynced receipt'));
    const orphan = files.digest(readFileSync(f.receipt(1)));
    fail.mockRestore();
    const read = files.readPrivateFile;
    let checked = false;
    vi.spyOn(files, 'readPrivateFile').mockImplementation((path) => {
      if (path === f.receipt(1)) checked = true;
      return read(path);
    });
    const failAfterRead = vi.spyOn(files, 'syncDirectory').mockImplementation((root) => {
      if (checked && root === f.host.directory) throw Error('unsynced receipt');
      sync(root);
    });
    expect(() => f.host.invalidate(selected, orphan)).toThrow('unsynced receipt');
    failAfterRead.mockRestore();
    expect(f.reopen().head()).toBe(selected);
    const closed = f.host.invalidate(selected, orphan);
    f.current.protection = 'later';
    f.host.select(closed);
    expect(f.host.current()).toMatchObject({
      previous: orphan,
      generation: 2,
      receiptSha256: null,
    });
  });

  it('completes only the exact stranded closure before the witness, including an orphan', async () => {
    const f = durableFixture();
    f.as('operator');
    const selected = f.host.select(f.genesis);
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementationOnce((...args) => {
      publish(...args);
      f.current.operators = [];
    });
    await advance(expect(f.pin()).rejects.toThrow());
    f.as('owner');
    const orphan = files.digest(readFileSync(f.receipt(1)));
    vi.spyOn(files, 'publishFile').mockImplementation((...args) => {
      if (args[0].startsWith(f.options.witness + '/')) throw Error('no witness');
      publish(...args);
    });
    expect(() => f.host.invalidate(selected, orphan)).toThrow('no witness');
    vi.mocked(files.publishFile).mockRestore();
    const intent = readdirSync(f.host.directory).find((name) =>
      name.startsWith('dispatch-intent-2-'),
    )!;
    const expected = files.digest(readFileSync(join(f.host.directory, intent)));
    expect(() => f.reopen().head()).toThrow();
    expect(() => f.host.repair(selected)).toThrow();
    renameSync(f.receipt(1), f.receipt(1) + '.saved');
    writeFileSync(f.receipt(1), 'changed', { mode: 0o600 });
    expect(() => f.host.repair(expected)).toThrow();
    renameSync(f.receipt(1), f.receipt(1) + '.changed');
    renameSync(f.receipt(1) + '.saved', f.receipt(1));
    expect(f.host.repair(expected)).toBe(expected);
    await expect(f.check()).rejects.toThrow();
    f.current.protection = 'replacement';
    f.host.select(expected);
    expect(f.host.current()).toMatchObject({
      generation: 2,
      previous: orphan,
      receiptSha256: null,
    });
  });

  it('retires a pending selection without a local receipt even when only its closure intent survived', () => {
    const f = durableFixture();
    const selected = f.host.select(f.genesis);
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementation((...args) => {
      if (args[0].startsWith(f.options.witness + '/')) throw Error('no witness');
      publish(...args);
    });
    expect(() => f.host.invalidate(selected)).toThrow('no witness');
    vi.mocked(files.publishFile).mockRestore();
    const intent = readdirSync(f.host.directory).find((name) =>
      name.startsWith('dispatch-intent-2-'),
    )!;
    const expected = files.digest(readFileSync(join(f.host.directory, intent)));
    expect(f.host.repair(expected)).toBe(expected);
    expect(() => f.host.current()).toThrow();
    f.current.protection = 'later';
    f.host.select(expected);
    expect(f.host.current()).toMatchObject({ generation: 1, previous: null, receiptSha256: null });
  });

  it('never promotes a confirmation intent without the primary witness or accepts a missing sender intent', async () => {
    const f = durableFixture();
    f.host.select(f.genesis);
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementation((...args) => {
      if (args[0].startsWith(f.options.witness + '/')) throw Error('no witness');
      publish(...args);
    });
    await advance(expect(f.pin()).rejects.toThrow('no witness'));
    vi.mocked(files.publishFile).mockRestore();
    const intent = readdirSync(f.host.directory).find((name) =>
      name.startsWith('dispatch-intent-2-'),
    )!;
    const expected = files.digest(readFileSync(join(f.host.directory, intent)));
    expect(() => f.host.repair(expected)).toThrow();
    await expect(f.check()).rejects.toThrow();
    const initial = join(f.host.directory, 'dispatch-intent-0-' + f.genesis);
    unlinkSync(initial);
    expect(() => f.reopen().head()).toThrow();
    expect(() =>
      initializeDispatchInstanceStore({
        ...f.options,
        store: f.options.store + '2',
        witness: f.options.witness + '2',
      }),
    ).toThrow();
  });

  it('requires the explicitly assigned operator through publication and later use', async () => {
    const f = fixture();
    f.as('registrar');
    await expect(f.pin()).rejects.toThrow();
    expect(f.describe).not.toHaveBeenCalled();
    f.as('operator');
    const pending = expect(f.pin()).rejects.toThrow();
    expect(existsSync(join(f.host.directory, 'admission-lock'))).toBe(false);
    f.current.operators = [];
    await advance(pending);
    expect(f.host.confirm).not.toHaveBeenCalled();
    f.current.operators = ['operator'];
    f.host.confirm.mockImplementationOnce(() => {
      throw new Error('interrupted');
    });
    await advance(expect(f.pin()).rejects.toThrow('interrupted'));
    await expect(f.check()).rejects.toThrow();
    f.as('owner');
    await expect(f.pin()).rejects.toThrow();
    f.as('operator');
    await advance(f.pin());
    const verify = await advance(f.check());
    f.current.operators = [];
    expect(() => verify(f.host.directory, f.entry)).toThrow();
    await expect(f.check()).rejects.toThrow();
  });

  it('fails on altered evidence, a changed fence, expiration and an unconfirmed write', async () => {
    const f = fixture();
    f.host.confirm.mockImplementationOnce(() => {});
    await advance(expect(f.pin()).rejects.toThrow());
    await advance(f.pin());
    const changed = expect(f.check()).rejects.toThrow();
    writeFileSync(f.observation, Buffer.concat([f.line, Buffer.from(' ')]));
    await advance(changed);
    writeFileSync(f.observation, f.line);
    const expired = await advance(f.check());
    await vi.advanceTimersByTimeAsync(10000);
    expect(() => expired(f.host.directory, f.entry)).toThrow();
    const verify = await advance(f.check());
    f.current.protection = 'new';
    expect(() => verify(f.host.directory, f.entry)).toThrow();
    await expect(f.check()).rejects.toThrow();
    f.current.protection = 'held';
    f.describe.mockRejectedValueOnce(new Error('unreachable'));
    await expect(f.check()).rejects.toThrow('unreachable');
  });

  it('rejects a foreign endpoint, root, replaced TLS file, actor change or missing protection', async () => {
    const f = fixture();
    f.connection.options.address = 'foreign:7233';
    await expect(f.pin()).rejects.toThrow();
    expect(f.connection.close).toHaveBeenCalledOnce();
    f.connection.options.address = local.address;
    const pending = expect(f.pin()).rejects.toThrow();
    f.as('operator');
    await advance(pending);
    expect(f.host.confirm).not.toHaveBeenCalled();
    await advance(f.pin());
    const verify = await advance(f.check());
    expect(() => verify(f.host.directory + '-other', f.entry)).toThrow();
    const changed = expect(f.check()).rejects.toThrow();
    writeFileSync(f.current.temporalTls.ca, 'ca');
    await advance(changed);
    f.current.protection = '';
    await expect(f.check()).rejects.toThrow();
  });

  it('matches the exact registration, route and thread when consuming a check', async () => {
    const f = fixture();
    await advance(f.pin());
    for (const change of [
      { threadId: 'other' },
      { registration: { ...f.entry.registration, generation: 55 } },
      { route: { ...f.entry.route, namespace: 'other' } },
    ]) {
      const verify = await advance(f.check());
      expect(() => verify(f.host.directory, { ...f.entry, ...change })).toThrow();
      expect(() => verify(f.host.directory, f.entry)).toThrow();
    }
    f.current.entries = [f.entry, f.entry];
    await expect(f.check()).rejects.toThrow();
    f.current.entries = [];
    await expect(f.check()).rejects.toThrow();
  });

  it('rejects replacement of the registered workspace under the same path', async () => {
    const f = fixture();
    await advance(f.pin());
    const verify = await advance(f.check());
    const workspace = f.entry.registration.workspaceRoot;
    renameSync(workspace, workspace + '-old');
    mkdirSync(workspace);
    expect(() => verify(f.host.directory, f.entry)).toThrow();
    await expect(f.check()).rejects.toThrow();
  });

  it('bounds a stalled close by the original deadline and leaves the head unconfirmed', async () => {
    const f = fixture();
    const close = deferred();
    f.connection.close.mockReturnValueOnce(close.promise);
    let failed = false;
    const result = f.pin().catch(() => {
      failed = true;
    });
    await vi.advanceTimersByTimeAsync(10010);
    const expired = failed;
    close.resolve();
    await result;
    expect(expired).toBe(true);
    expect(f.host.confirm).not.toHaveBeenCalled();
  });

  it('preserves the original poll refusal alongside a failed close', async () => {
    const f = fixture();
    const poll = new Error('poll failed');
    const close = new Error('close failed');
    f.describe.mockRejectedValueOnce(poll);
    f.connection.close.mockRejectedValueOnce(close);
    await expect(f.pin()).rejects.toMatchObject({ cause: poll, errors: [poll, close] });
    expect(f.host.confirm).not.toHaveBeenCalled();
  });

  it('rechecks delegation after local publication and before confirming the independent head', async () => {
    const f = fixture();
    f.as('operator');
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementationOnce((...args) => {
      publish(...args);
      f.current.operators = [];
    });
    await advance(expect(f.pin()).rejects.toThrow('dispatch-instance-denied'));
    expect(existsSync(f.receipt(1))).toBe(true);
    expect(f.host.confirm).not.toHaveBeenCalled();
    await expect(f.check()).rejects.toThrow();
  });

  it('refuses a different template thread and a shared finalizer even with matching update bytes', async () => {
    const f = fixture();
    const registration = f.entry.registration;
    registration.taskTemplates = {
      path: 'catalog',
      commit: 'a'.repeat(40),
      approval: {
        socket: '/socket',
        threadId: 'other',
        observerKey: 'a'.repeat(59) + '=',
        publisherKey: 'b'.repeat(59) + '=',
        journal: {
          sessionsRoot: '/sessions',
          path: '/sessions/chat',
          uid: 1,
          device: 1,
          inode: 1,
          prefix: { sha256: 'a'.repeat(64), bytes: 1 },
        },
      },
    };
    const update = (pollers = f.currentConfiguration.pollers) => {
      const configuration = {
        ...f.currentConfiguration,
        pollers,
        registrationsSha256: registrationsSha256(f.current.entries),
      };
      const bytes = Buffer.from(JSON.stringify({ ...row, configuration }) + '\n');
      writeFileSync(f.observation, bytes);
      f.current.observationSha256 = files.digest(bytes);
    };
    update();
    await expect(f.pin()).rejects.toThrow('dispatch-instance-unverified');
    f.entry.threadId = 'other';
    registration.taskDispatch = {
      url: 'https://localhost/',
      ca: '/ca',
      cert: '/cert',
      key: '/key',
      serverFingerprint: 'a'.repeat(64),
      roleQueues: { FinalizationWorkflow: 'final' },
    };
    const other = structuredClone(f.entry);
    other.registration.project = { ...object(registration.project), projectId: 'other' };
    delete other.registration.taskDispatch;
    f.current.entries = [f.entry, other];
    const pollers = [
      ...f.currentConfiguration.pollers,
      { taskQueue: 'final', type: 'Workflow' },
      { taskQueue: 'final', type: 'Activity' },
    ];
    update(pollers);
    await expect(f.pin()).rejects.toThrow('dispatch-instance-unverified');
    expect(f.open).not.toHaveBeenCalled();
    f.current.entries = [f.entry];
    update(pollers);
    await advance(f.pin());
  });

  it('requires the entire chain and the independent current generation even after local rollback', async () => {
    const f = fixture();
    await advance(f.pin());
    const first = structuredClone(f.current);
    f.current.previous = first.receiptSha256;
    f.current.receiptSha256 = null;
    f.current.generation = 2;
    f.current.protection = 'replacement';
    await advance(f.pin());
    const second = structuredClone(f.current);
    Object.assign(f.current, first);
    await expect(f.check()).rejects.toThrow();
    Object.assign(f.current, second);
    const old = readFileSync(f.receipt(1));
    writeFileSync(f.receipt(1), '{}');
    await expect(f.check()).rejects.toThrow();
    writeFileSync(f.receipt(1), old);
    unlinkSync(f.receipt(2));
    await expect(f.check()).rejects.toThrow();
    await expect(f.pin()).rejects.toThrow();
    f.current.generation = 0;
    await expect(f.pin()).rejects.toThrow();
  });
});
