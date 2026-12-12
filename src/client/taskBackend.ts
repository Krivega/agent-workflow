import type {
  Client,
  WorkflowHandle,
  WorkflowExecutionDescription,
  WorkflowClient,
  GetWorkflowHandleOptions,
  WorkflowHandleDefinitionOptions,
  WorkflowUpdateHandle,
  WorkflowUpdateOptions,
  WorkflowHandleWithStartDetails,
  WorkflowStartOptions,
} from '@temporalio/client';
import { Client as TemporalClient, Connection } from '@temporalio/client';
import {
  defaultPayloadConverter,
  type Workflow,
  type WorkflowResultType,
} from '@temporalio/common';
import { payloadToJSON, type History } from '@temporalio/common/proto-utils';
import proto from '@temporalio/proto';
import type { WorkflowClientInterceptor, WorkflowStartInput } from '@temporalio/client';
import { lstatSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import type { LocalProjectRegistration, PreparationInput } from '../contracts/preparation.js';
import type { ReaderTarget } from '../contracts/readerControl.js';
import type { HumanManagedTaskInput, LocalTaskInput } from '../contracts/localTask.js';
import { parseLocalTask } from '../policy/localTask.js';
import type { ArtifactRef } from '../contracts/preparation.js';
import type { TaskStartPrincipalAuthority } from '../contracts/taskStartAdmission.js';
import type {
  TaskBackendAssignment,
  TaskBackendAssignmentV2,
} from '../adapters/project/taskBackend.js';
import { checkTaskStartAdmission } from '../adapters/project/taskStartAdmission.js';
import { identifier, object, parseProject, requireContract, text } from '../contracts/project.js';
import { checkRegistration, parsePreparation } from '../policy/preparation.js';
import { digest, readPrivateFile, readProjectFile } from '../adapters/artifacts/files.js';
import {
  connectTaskDispatch,
  dispatchQueue,
  parsePrivateTlsFiles,
  parseTaskDispatchEndpoint,
  temporalClientTls,
} from './taskDispatch.js';
import {
  checkDispatchCommandResult,
  dispatchArguments,
  type TaskDispatchCommand,
  type TaskDispatchCommandResult,
} from './taskDispatchCommand.js';
import { deferredTaskDispatchHandle } from './taskDispatchHandle.js';
import {
  historicalTaskBackendV1,
  requireLegacyTask,
  parseTaskBackendRoute,
  privateBackendFileOwner,
  requireOrdinaryTaskCard,
  taskBackendGuard,
  reserveTaskBackend,
  taskBackendPolicy,
  taskDispatchControlPath,
  requireTaskBackendBinding,
  trustedTaskBackendRegistration,
} from '../adapters/project/taskBackend.js';
export { reserveTaskBackend, taskBackendPolicy } from '../adapters/project/taskBackend.js';
export {
  checkTaskStartAdmission,
  prepareTaskStartAdmission,
} from '../adapters/project/taskStartAdmission.js';
export { taskStartConsentText } from '../policy/taskStartAdmission.js';
export type {
  TaskStartPrincipalAuthority,
  TaskStartDeclaration,
  VerifiedStartAdmission,
} from '../contracts/taskStartAdmission.js';
export type {
  TaskBackendAssignment,
  TaskBackendAssignmentV2,
  AnyTaskBackendAssignment,
  TaskBackendRoute,
} from '../adapters/project/taskBackend.js';

export type TaskBackendRegistration = Pick<
  LocalProjectRegistration,
  'project' | 'hostId' | 'owner' | 'generation' | 'workspaceRoot' | 'taskBackend'
> &
  Partial<Pick<LocalProjectRegistration, 'artifactRoot'>>;
type BoundRegistration = {
  registration: TaskBackendRegistration;
  guard: ReturnType<typeof taskBackendGuard>;
  principal?: Pick<TaskStartPrincipalAuthority, 'verify'>;
};
type BackendTarget = Pick<
  ReaderTarget,
  'projectId' | 'workspaceId' | 'taskId' | 'hostId' | 'owner' | 'generation'
>;
const registrations = new WeakMap<Client, Map<string, BoundRegistration>>();
const nativeHandleFactories = new WeakMap<WorkflowClient, WorkflowClient['getHandle']>();
function key(projectId: string, workspaceId: string) {
  return projectId + '/' + workspaceId;
}

export function bindTaskBackendClient(
  client: Client,
  value: TaskBackendRegistration,
  principal?: Pick<TaskStartPrincipalAuthority, 'verify'>,
) {
  const project = parseProject(value.project);
  requireContract(
    Number.isSafeInteger(value.generation) && value.generation > 0,
    'backend-generation-invalid',
  );
  requireContract(
    value.taskBackend === undefined || value.taskBackend === 'required',
    'backend-mode-invalid',
  );
  requireContract(
    principal === undefined || value.artifactRoot !== undefined,
    'task-start-artifact-root-required',
  );
  const registration = {
    project,
    hostId: identifier(value.hostId),
    owner: identifier(value.owner),
    generation: value.generation,
    workspaceRoot: realpathSync(value.workspaceRoot),
    ...(principal === undefined || value.artifactRoot === undefined
      ? {}
      : { artifactRoot: realpathSync(value.artifactRoot) }),
    ...(value.taskBackend === undefined ? {} : { taskBackend: value.taskBackend }),
  };
  const all = registrations.get(client) ?? new Map<string, BoundRegistration>();
  const id = key(project.projectId, project.workspaceId),
    prior = all.get(id);
  requireContract(
    prior === undefined ||
      (JSON.stringify(prior.registration) === JSON.stringify(registration) &&
        prior.principal === principal),
    'backend-client-already-bound',
  );
  if (prior === undefined)
    all.set(id, {
      registration,
      guard: taskBackendGuard(registration.workspaceRoot, registration.taskBackend === 'required'),
      ...(principal === undefined ? {} : { principal }),
    });
  else prior.guard.assert();
  registrations.set(client, all);
  bindDispatchHandles(client, all);
  return client;
}
function registered(client: Client, input: PreparationInput | BackendTarget) {
  const projectId = 'project' in input ? input.project.projectId : input.projectId;
  const workspaceId = 'project' in input ? input.project.workspaceId : input.workspaceId;
  const bound = registrationForProject(client, { projectId, workspaceId });
  const { registration } = bound;
  if ('project' in input) checkRegistration(input, registration);
  else
    requireContract(
      input.hostId === registration.hostId &&
        input.owner === registration.owner &&
        input.generation === registration.generation,
      'backend-client-identity',
    );
  return bound;
}

function registrationForProject(
  client: Client,
  project: { projectId: string; workspaceId: string },
) {
  const all = registrations.get(client);
  requireContract(all !== undefined, 'backend-client-unbound');
  const bound = all.get(key(project.projectId, project.workspaceId));
  requireContract(bound !== undefined, 'backend-client-project');
  return bound;
}

export function taskBackendHistoryRegistration(client: Client, preparation: PreparationInput) {
  return registrationForProject(client, preparation.project).registration;
}
export function requireClientTaskBackend(
  client: Client,
  input: PreparationInput | BackendTarget,
  taskQueue?: string,
  workflowType = 'LocalTaskWorkflow',
  templateInput?: HumanManagedTaskInput,
) {
  const { registration, guard } = registered(client, input);
  const project = parseProject(registration.project);
  const assignment = guard.require(
    project.projectId,
    input.taskId,
    'temporal',
    'sdk',
    'project' in input ? input.card : undefined,
  );
  if ('project' in input) {
    const policy = guard.assert();
    if (policy?.bindings !== undefined) {
      requireContract(policy.newTasks === 'temporal', 'backend-new-tasks-blocked');
      requireContract(assignment !== null, 'backend-assignment-required');
      const trusted = object(
        requireTaskBackendBinding(
          policy,
          registration.workspaceRoot,
          { ...project, taskId: input.taskId, card: input.card },
          assignment,
        ),
      );
      const pinned = object(trusted.registration);
      requireContract(
        workflowType !== 'LocalTaskWorkflow' || pinned.preparedWorkflowVersion !== 2,
        'task-prepared-host-required',
      );
      requireContract(
        same(parseProject(pinned.project), project) &&
          pinned.workspaceRoot === registration.workspaceRoot &&
          pinned.hostId === registration.hostId &&
          pinned.owner === registration.owner &&
          pinned.generation === registration.generation &&
          (registration.artifactRoot === undefined ||
            pinned.artifactRoot === registration.artifactRoot),
        'backend-registration-binding',
      );
      if (taskQueue !== undefined || assignment.schemaVersion === 2) {
        const route = parseTaskBackendRoute({
          address: trusted.address,
          namespace: trusted.namespace,
          taskQueue: trusted.taskQueue,
        });
        const endpoint =
          pinned.taskDispatch === undefined
            ? undefined
            : parseTaskDispatchEndpoint(pinned.taskDispatch);
        requireContract(
          (assignment.schemaVersion !== 2 || same(assignment.route, route)) &&
            (taskQueue === undefined ||
              same(taskStartRoute(client, taskQueue), {
                ...route,
                taskQueue: dispatchQueue(endpoint, route.taskQueue, workflowType),
              })),
          'task-start-route-conflict',
        );
      }
    } else {
      requireContract(policy === null, 'backend-registration-binding');
    }
    const templateInputHash =
      assignment?.schemaVersion === 2 ? assignment.templateInputHash : undefined;
    requireContract(
      templateInput === undefined
        ? templateInputHash === undefined
        : workflowType === 'LocalTaskWorkflow' &&
            templateInput.templateRoute !== undefined &&
            same(templateInput.admission.preparation, input) &&
            templateInputHash === digest(JSON.stringify(templateInput)),
      'task-template-input-binding',
    );
    const card =
      templateInput === undefined
        ? requireOrdinaryTaskCard(registration.workspaceRoot, input.card, policy === null)
        : readProjectFile(registration.workspaceRoot, input.card);
    if (assignment !== null)
      requireContract(
        card !== undefined && digest(card) === assignment.origin,
        'backend-card-conflict',
      );
  }
  return assignment;
}

type TaskBackendStartOptions = {
  taskQueue: string;
  checkInputs(): void;
  templateInput?: HumanManagedTaskInput;
};

function taskStartRoute(client: Client, taskQueue: string) {
  return parseTaskBackendRoute({
    address: object(object(client.connection).options).address,
    namespace: object(client.options).namespace,
    taskQueue,
  });
}

type ProtectedStart = {
  target: BackendTarget;
  route: ReturnType<typeof taskStartRoute>;
  workflowType: string;
  workflowId: string;
  argumentsHash: string;
  optionsHash: string;
};
export type OriginRun = { request: ProtectedStart; runId: string };

function readControlArchive(
  workspace: string,
  projectId: string,
  taskId: string,
  workflowId: string,
) {
  requireLegacyTask(workspace, workflowId, { projectId, taskId });
  const path = taskDispatchControlPath(workspace, projectId, workflowId);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return;
  requireContract(
    stat.isFile() &&
      stat.nlink === 1 &&
      privateBackendFileOwner(path, stat) &&
      lstatSync(dirname(path)).uid === stat.uid &&
      lstatSync(dirname(dirname(path))).uid === stat.uid,
    'task-dispatch-origin-unknown',
  );
  return object(JSON.parse(readPrivateFile(path).toString()) as unknown);
}

function bindDispatchHandles(client: Client, scopes: Map<string, BoundRegistration>) {
  const workflow = client.workflow;
  if (typeof workflow?.getHandle !== 'function' || nativeHandleFactories.has(workflow)) return;
  const ordinary = workflow.getHandle.bind(workflow);
  nativeHandleFactories.set(workflow, ordinary);
  type Arguments<T extends Workflow> = [
    workflowId: string,
    runId?: string,
    options?: GetWorkflowHandleOptions<WorkflowResultType<T>> | WorkflowHandleDefinitionOptions<T>,
  ];
  workflow.getHandle = <T extends Workflow>(...args: Arguments<T>): WorkflowHandle<T> => {
    const [workflowId, runId] = args;
    const direct = () => (ordinary as (...values: Arguments<T>) => WorkflowHandle<T>)(...args);
    const [prefix, , projectId, taskId] = workflowId.split('/');
    if (prefix !== 'aw' || projectId === undefined || taskId === undefined) return direct();
    const owners = [...scopes.values()].filter(
      ({ registration }) => parseProject(registration.project).projectId === projectId,
    );
    let configured = false;
    let selected: BackendTarget | undefined;
    for (const { registration, guard } of owners) {
      const active = guard.assert();
      if (active === null) continue;
      configured = true;
      const archive = readControlArchive(registration.workspaceRoot, projectId, taskId, workflowId);
      const project = parseProject(registration.project);
      const target =
        archive === undefined
          ? {
              projectId,
              taskId,
              workspaceId: project.workspaceId,
              hostId: registration.hostId,
              owner: registration.owner,
              generation: registration.generation,
            }
          : (archive.request as ProtectedStart).target;
      if (target.workspaceId !== project.workspaceId) continue;
      requireContract(selected === undefined, 'task-dispatch-origin-conflict');
      selected = target;
    }
    if (!configured) return direct();
    requireContract(selected !== undefined, 'task-dispatch-origin-conflict');
    const target = { ...selected, workflowId };
    return deferredTaskDispatchHandle<T>(workflowId, runId, workflow, (operation, exactRun) =>
      withTaskBackendHandle(
        client,
        target,
        (handle) => operation(handle as WorkflowHandle<T>),
        exactRun,
      ),
    );
  };
}

function rawWorkflowHandle<T extends Workflow>(client: Client, workflowId: string, runId: string) {
  const get =
    nativeHandleFactories.get(client.workflow) ?? client.workflow.getHandle.bind(client.workflow);
  return get<T>(workflowId, runId, { followRuns: false });
}

export async function withTaskBackendHandle<Ret>(
  current: Client,
  target: BackendTarget & { workflowId: string },
  operation: (handle: WorkflowHandle) => Promise<Ret>,
  runId?: string,
): Promise<Ret> {
  const { registration, guard } = registrationForProject(current, target);
  const policy = guard.assert();
  const archive =
    policy === null
      ? undefined
      : readControlArchive(
          registration.workspaceRoot,
          target.projectId,
          target.taskId,
          target.workflowId,
        );
  if (archive === undefined) {
    requireClientTaskBackend(current, target);
    requireContract(policy === null, 'task-dispatch-origin-unknown');
    const get = current.workflow.getHandle.bind(current.workflow);
    return operation(
      runId === undefined ? get(target.workflowId) : get(target.workflowId, identifier(runId)),
    );
  }
  const { handle, connection, check } = await openTaskDispatchHandle(
    registration,
    target,
    archive,
    runId,
  );
  try {
    return await operation(handle);
  } finally {
    await closeDispatchReadConnection(connection);
    // A rejection can carry the previous Run's private result too.
    check();
  }
}

export async function replayTaskBackendStart<T extends Workflow>(
  current: Client,
  preparation: PreparationInput,
  workflowId: string,
  workflowType: string,
  args: unknown[],
): Promise<WorkflowHandleWithStartDetails<T> | undefined> {
  const { registration, guard } = registrationForProject(current, preparation.project);
  if (guard.assert() === null) return;
  const {
    project: { projectId, workspaceId },
    taskId,
    hostId,
    owner,
    generation,
  } = preparation;
  const archive = readControlArchive(registration.workspaceRoot, projectId, taskId, workflowId);
  if (archive === undefined) return;
  const request = archive.request as ProtectedStart;
  requireContract(
    request.workflowType === workflowType && request.argumentsHash === digest(JSON.stringify(args)),
    'task-dispatch-origin-conflict',
  );
  const { handle } = await openTaskDispatchHandle<T>(
    registration,
    {
      workflowId,
      projectId,
      workspaceId,
      taskId,
      hostId,
      owner,
      generation,
    },
    archive,
    undefined,
    current,
  );
  return handle;
}

type OwnedReadRoute = { client: Client; pending: number; retained: boolean };
type TaskBackendReadContext = { routes: Map<string, OwnedReadRoute>; closed: boolean };
const taskBackendReadContexts = new WeakMap<Client, TaskBackendReadContext>();

function taskBackendReadContext(client: Client) {
  const existing = taskBackendReadContexts.get(client);
  if (existing !== undefined) return existing;
  const created: TaskBackendReadContext = { routes: new Map(), closed: false };
  taskBackendReadContexts.set(client, created);
  return created;
}

export async function closeTaskBackendReadContext(client: Client) {
  const context = taskBackendReadContext(client);
  context.closed = true;
  const owned = [...context.routes.values()];
  context.routes.clear();
  await Promise.all(owned.map(({ client }) => closeDispatchReadConnection(client.connection)));
}

async function closeDispatchReadConnection(connection: Client['connection']) {
  try {
    await connection.close();
  } catch {
    // The command or observation has its own outcome.
  }
}

async function openTaskDispatchHandle<T extends Workflow>(
  registration: TaskBackendRegistration,
  target: BackendTarget & { workflowId: string },
  archive: Record<string, unknown>,
  runId?: string,
  owner?: Client,
) {
  const { projectId, taskId, workflowId } = target;
  const check = () =>
    requireLegacyTask(registration.workspaceRoot, workflowId, { projectId, taskId });
  check();
  const request = archive.request as ProtectedStart;
  const config = object(archive.config);
  const pinned = object(config.registration);
  const expected = {
    projectId: target.projectId,
    workspaceId: target.workspaceId,
    taskId: target.taskId,
    hostId: target.hostId,
    owner: target.owner,
    generation: target.generation,
  };
  requireContract(
    same(request.target, expected) &&
      request.workflowId === target.workflowId &&
      target.owner === registration.owner &&
      same(parseProject(pinned.project), registration.project) &&
      request.route.address === config.address &&
      request.route.namespace === config.namespace &&
      pinned.workspaceRoot === registration.workspaceRoot &&
      pinned.hostId === target.hostId &&
      pinned.generation === target.generation,
    'task-dispatch-origin-conflict',
  );
  const endpoint = parseTaskDispatchEndpoint(pinned.taskDispatch);
  requireContract(
    dispatchQueue(endpoint, text(config.taskQueue), request.workflowType) ===
      request.route.taskQueue,
    'task-dispatch-origin-conflict',
  );
  const connectionOptions = {
    address: request.route.address,
    ...(pinned.temporalReadTls === undefined
      ? {}
      : { tls: temporalClientTls(parsePrivateTlsFiles(pinned.temporalReadTls)) }),
  };
  const context = owner === undefined ? undefined : taskBackendReadContext(owner);
  requireContract(!context?.closed, 'task-dispatch-read-context-closed');
  const routeKey = digest(JSON.stringify([request.route.namespace, connectionOptions]));
  const cached = context?.routes.get(routeKey);
  const route = cached ?? {
    client: new TemporalClient({
      connection: Connection.lazy(connectionOptions),
      namespace: request.route.namespace,
    }),
    pending: 0,
    retained: false,
  };
  context?.routes.set(routeKey, route);
  route.pending++;
  const { client } = route;
  const { connection } = client;
  try {
    const origin = await connection.withDeadline(Date.now() + 5000, async () => {
      const { events } = await client.workflow.getHandle(target.workflowId).fetchHistory();
      const firstExecutionRunId = text(
        events?.[0]?.workflowExecutionStartedEventAttributes?.firstExecutionRunId,
      );
      const verified = await followTaskBackendRuns(
        client,
        request.workflowId,
        {
          ...request,
          startNonce: text(archive.startNonce),
          runId: firstExecutionRunId,
        },
        async () => {},
        false,
        runId,
      );
      requireContract(
        runId === undefined || verified.description.runId === runId,
        'task-dispatch-origin-conflict',
      );
      return {
        origin: { request, runId: firstExecutionRunId },
        selected: verified.description.runId,
      };
    });
    requireContract(!context?.closed, 'task-dispatch-read-context-closed');
    const handle = protectedTaskHandle<T>(
      client,
      origin.origin,
      connectTaskDispatch(endpoint),
      origin.selected,
      owner === undefined ? undefined : () => closeTaskBackendReadContext(owner),
      check,
    );
    route.retained = true;
    return { handle, connection, check };
  } catch (error) {
    if (
      context === undefined ||
      (!route.retained && route.pending === 1 && context.routes.get(routeKey) === route)
    ) {
      context?.routes.delete(routeKey);
      await closeDispatchReadConnection(connection);
    }
    check();
    throw error;
  } finally {
    route.pending--;
  }
}

const { EventType, ContinueAsNewInitiator } = proto.temporal.api.enums.v1;
const unknownRun = 'task-start-origin-unknown';

function taskContinuation(events: NonNullable<History['events']>) {
  const index = events.findIndex(
    (event) =>
      event.eventType === EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW ||
      event.workflowExecutionContinuedAsNewEventAttributes != null,
  );
  if (index < 0) return;
  const close = events[index]!;
  const next = close.workflowExecutionContinuedAsNewEventAttributes;
  requireContract(
    index === events.length - 1 &&
      String(close.eventId) === String(events.length) &&
      close.eventType === EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW &&
      next != null &&
      (!next.initiator ||
        next.initiator === ContinueAsNewInitiator.CONTINUE_AS_NEW_INITIATOR_WORKFLOW),
    unknownRun,
  );
  return next;
}

export async function followTaskBackendRuns(
  client: Client,
  workflowId: string,
  origin: {
    runId: string;
    workflowType: string;
    route: ReturnType<typeof taskStartRoute>;
    argumentsHash: string;
    startNonce?: string;
    originalSender?: string;
  },
  checkArgs: (args: unknown[], previous: string | undefined) => Promise<void>,
  originOnly = false,
  stopRunId?: string,
  observeRun?: (
    description: WorkflowExecutionDescription,
    events: NonNullable<History['events']>,
    previous: string | undefined,
    initial: WorkflowExecutionDescription,
  ) => void,
) {
  requireContract(
    same(taskStartRoute(client, origin.route.taskQueue), origin.route),
    'task-start-route-conflict',
  );
  const visited = new Set<string>();
  let runId = origin.runId;
  let incoming: { previous: string; input: ReturnType<typeof payloadToJSON>[] } | undefined;
  for (;;) {
    requireContract(runId.length > 0 && !visited.has(runId), unknownRun);
    visited.add(runId);
    const handle = rawWorkflowHandle(client, workflowId, runId);
    async function describe() {
      const description = await handle.describe();
      const firstRunId = description.raw?.workflowExecutionInfo?.firstRunId;
      requireContract(
        description.workflowId === workflowId &&
          description.runId === runId &&
          (firstRunId == null || firstRunId === '' || firstRunId === origin.runId) &&
          description.type === origin.workflowType &&
          description.taskQueue === origin.route.taskQueue,
        unknownRun,
      );
      return description;
    }
    const initial = await describe();
    let description = initial;
    const { events } = await handle.fetchHistory();
    const first = events?.[0];
    const start = first?.workflowExecutionStartedEventAttributes;
    const previous = incoming?.previous;
    requireContract(
      events != null &&
        first?.eventType === EventType.EVENT_TYPE_WORKFLOW_EXECUTION_STARTED &&
        String(first.eventId) === '1' &&
        start?.workflowType?.name === origin.workflowType &&
        start.taskQueue?.name === origin.route.taskQueue &&
        // Temporal added workflowId to the start event in 1.21.
        (!start.workflowId || start.workflowId === workflowId) &&
        start.originalExecutionRunId === runId &&
        start.firstExecutionRunId === origin.runId &&
        (start.continuedExecutionRunId || undefined) === previous,
      unknownRun,
    );
    const payloads = start.input?.payloads ?? [];
    if (incoming !== undefined) {
      requireContract(
        start.initiator === ContinueAsNewInitiator.CONTINUE_AS_NEW_INITIATOR_WORKFLOW &&
          same(incoming.input, payloads.map(payloadToJSON)),
        unknownRun,
      );
    }
    const args = payloads.map((payload) => defaultPayloadConverter.fromPayload(payload));
    if (previous === undefined) {
      requireContract(digest(JSON.stringify(args)) === origin.argumentsHash, unknownRun);
      if (origin.originalSender !== undefined) {
        const payload = payloads[0];
        requireContract(
          start.workflowId === workflowId &&
            start.identity === origin.originalSender &&
            start.parentWorkflowExecution == null &&
            payload?.data != null &&
            Buffer.from(payload.data).equals(Buffer.from(JSON.stringify(args[0]))),
          unknownRun,
        );
      }
      if (origin.startNonce !== undefined) {
        const nonce = start.memo?.fields?.agentWorkflowDispatch;
        requireContract(
          nonce !== undefined && defaultPayloadConverter.fromPayload(nonce) === origin.startNonce,
          unknownRun,
        );
      }
    }
    await checkArgs(args, previous);
    // A pinned prefix proves the incoming edge only. A missing target cannot
    // silently select the last available Run.
    const selected = originOnly || runId === stopRunId;
    const successor = selected ? undefined : taskContinuation(events);
    if (successor === undefined) {
      requireContract(selected || description.status.name !== 'CONTINUED_AS_NEW', unknownRun);
      requireContract(
        stopRunId === undefined || runId === stopRunId,
        'task-dispatch-origin-conflict',
      );
      observeRun?.(description, events, previous, initial);
      return { handle, description, events };
    }
    // The Run can close between describe and fetchHistory. Confirm the same exact Run once.
    if (description.status.name === 'RUNNING' || description.status.name === 'PAUSED')
      description = await describe();
    requireContract(
      description.status.name === 'CONTINUED_AS_NEW' &&
        typeof successor.newExecutionRunId === 'string' &&
        successor.workflowType?.name === origin.workflowType &&
        successor.taskQueue?.name === origin.route.taskQueue,
      unknownRun,
    );
    observeRun?.(description, events, previous, initial);
    // Preserve order, bytes and metadata before decoding. No input and zero payloads
    // both mean no arguments in the SDK.
    incoming = { previous: runId, input: (successor.input?.payloads ?? []).map(payloadToJSON) };
    runId = successor.newExecutionRunId;
  }
}

type TerminationGrant = {
  operation: 'TerminateWorkflowExecution';
  origin: OriginRun;
  reasonHash: string;
  token: string;
};
export type TaskBackendSender = {
  issue(
    request: ProtectedStart,
    input: WorkflowStartInput,
  ): Promise<{ request: ProtectedStart; token: string }>;
  send(
    request: ProtectedStart,
    grant: { request: ProtectedStart; token: string },
    input: WorkflowStartInput,
  ): Promise<OriginRun>;
  reconcile?(origin: OriginRun): Promise<OriginRun>;
  command?(
    origin: OriginRun,
    runId: string,
    command: TaskDispatchCommand,
  ): Promise<TaskDispatchCommandResult>;
  termination?: {
    issue(origin: OriginRun, reasonHash: string): Promise<TerminationGrant>;
    execute(
      grant: TerminationGrant,
      reason?: string,
    ): ReturnType<WorkflowHandleWithStartDetails['terminate']>;
  };
};

function assertStartInput(input: WorkflowStartInput, request: ProtectedStart) {
  requireContract(
    input.workflowType === request.workflowType &&
      input.options.workflowId === request.workflowId &&
      input.options.taskQueue === request.route.taskQueue &&
      digest(JSON.stringify(input.options.args)) === request.argumentsHash &&
      digest(JSON.stringify(input)) === request.optionsHash,
    'task-start-interceptor-changed',
  );
}

export function protectedTaskHandle<T extends Workflow>(
  client: Client,
  origin: OriginRun,
  sender: TaskBackendSender,
  runId = origin.runId,
  closeReadContext?: () => Promise<void>,
  check: () => void = () => {},
): WorkflowHandleWithStartDetails<T> {
  check();
  const handle = rawWorkflowHandle<T>(client, origin.request.workflowId, runId);
  async function observed<R>(read: () => Promise<R>) {
    check();
    try {
      return await read();
    } finally {
      check();
    }
  }
  function checkedUpdate<R>(update: WorkflowUpdateHandle<R>) {
    return { ...update, result: () => observed(() => update.result()) };
  }
  async function send(command: TaskDispatchCommand) {
    check();
    requireContract(sender.command !== undefined, 'task-dispatch-not-authorized');
    const receipt = await sender.command(origin, runId, command);
    checkDispatchCommandResult(receipt, runId);
  }
  async function signal(def: string | { name: string; typeInfo?: unknown }, args: unknown[]) {
    requireContract(
      typeof def === 'string' || def.typeInfo === undefined,
      'task-dispatch-command-options',
    );
    await send({
      operation: 'signal',
      name: typeof def === 'string' ? def : def.name,
      args: dispatchArguments(args),
    });
  }
  async function update<Ret>(
    def: string | { name: string; typeInfo?: unknown },
    options?: WorkflowUpdateOptions & { args?: unknown[]; waitForStage?: 'ACCEPTED' },
  ): Promise<WorkflowUpdateHandle<Ret>> {
    requireContract(
      (typeof def === 'string' || def.typeInfo === undefined) && options?.typeInfo === undefined,
      'task-dispatch-command-options',
    );
    const updateId = options?.updateId ?? randomUUID();
    await send({
      operation: 'update',
      name: typeof def === 'string' ? def : def.name,
      args: dispatchArguments(options?.args ?? []),
      updateId,
    });
    check();
    return checkedUpdate(handle.getUpdateHandle<Ret>(updateId, { workflowRunId: runId }));
  }
  const protectedHandle: WorkflowHandleWithStartDetails<T> = {
    ...handle,
    client: new Proxy(client.workflow, {
      get(target, property, receiver: unknown) {
        if (property === 'getHandle') {
          return (workflowId: string, requestedRun?: string) => {
            requireContract(
              workflowId === origin.request.workflowId &&
                (requestedRun === undefined || requestedRun === runId),
              'task-dispatch-origin-conflict',
            );
            check();
            return protectedHandle;
          };
        }
        if (property === 'result') {
          return (workflowId: string, requestedRun?: string) => {
            requireContract(
              workflowId === origin.request.workflowId &&
                (requestedRun === undefined || requestedRun === runId),
              'task-dispatch-origin-conflict',
            );
            return protectedHandle.result();
          };
        }
        if (property === 'connection')
          return closeableDispatchConnection(client.connection, closeReadContext);
        requireContract(property === 'options', 'task-dispatch-client-operation');
        return Reflect.get(target, property, receiver) as unknown;
      },
    }),
    result: () => observed(() => handle.result()),
    describe: () => observed(() => handle.describe()),
    fetchHistory: () => observed(() => handle.fetchHistory()),
    query: (definition, ...args) => observed(() => handle.query(definition, ...args)),
    queryWithOptions: (name, options) => observed(() => handle.queryWithOptions(name, options)),
    getUpdateHandle<Ret>(id: string, options?: Parameters<WorkflowHandle['getUpdateHandle']>[1]) {
      requireContract(
        options?.workflowRunId === undefined || options.workflowRunId === runId,
        'task-dispatch-origin-conflict',
      );
      check();
      return checkedUpdate(handle.getUpdateHandle<Ret>(id, options));
    },
    firstExecutionRunId: origin.runId,
    eagerlyStarted: false,
    async cancel() {
      await send({ operation: 'cancel' });
      return {};
    },
    signal: (def, ...args) => signal(def, args),
    signalWithOptions: (name, options) =>
      signal({ name, typeInfo: options.typeInfo }, options.args ?? []),
    startUpdate: update,
    async executeUpdate<Ret>(
      def: string | { name: string; typeInfo?: unknown },
      options?: WorkflowUpdateOptions & { args?: unknown[] },
    ) {
      return (await update<Ret>(def, options)).result();
    },
    async terminate(reason?: string) {
      requireContract(runId === origin.runId, 'task-dispatch-origin-conflict');
      const termination = sender.termination;
      requireContract(termination !== undefined, 'task-terminate-not-authorized');
      const reasonHash = digest(JSON.stringify(reason ?? null));
      check();
      const grant = await termination.issue(structuredClone(origin), reasonHash);
      requireContract(
        grant.operation === 'TerminateWorkflowExecution' &&
          same(grant.origin, origin) &&
          grant.reasonHash === reasonHash &&
          typeof grant.token === 'string' &&
          grant.token.length > 0,
        'task-terminate-not-authorized',
      );
      check();
      return termination.execute(grant, reason);
    },
  };
  return protectedHandle;
}

function closeableDispatchConnection(
  connection: Client['connection'],
  closeReadContext?: () => Promise<void>,
): Client['connection'] {
  return new Proxy(connection, {
    get(target, property) {
      if (property === 'close' && closeReadContext !== undefined) return closeReadContext;
      requireContract(
        property === 'close' || property === 'withDeadline' || property === 'withAbortSignal',
        'task-dispatch-client-operation',
      );
      return target[property].bind(target);
    },
  });
}

/** Protected starts give the final interceptor the sender, never an RPC continuation. */
export async function startOnTaskBackend<T extends Workflow>(
  client: Client,
  preparation: PreparationInput,
  workflowType: string,
  options: WorkflowStartOptions<T>,
  beforeSend?: () => void,
  possible?: () => void,
): Promise<WorkflowHandleWithStartDetails<T>> {
  const { guard, registration } = registered(client, preparation);
  beforeSend?.();
  const policy = guard.assert();
  const pinned =
    policy?.bindings === undefined
      ? undefined
      : object(
          object(
            trustedTaskBackendRegistration(policy, registration.workspaceRoot, {
              ...preparation.project,
              taskId: preparation.taskId,
              card: preparation.card,
            }),
          ).registration,
        ).taskDispatch;
  const local =
    workflowType === 'LocalTaskWorkflow' ? parseLocalTask(options.args?.[0]) : undefined;
  const templateInput =
    local?.schemaVersion === 12 && local.templateRoute !== undefined ? local : undefined;
  const sender =
    pinned === undefined ? undefined : connectTaskDispatch(parseTaskDispatchEndpoint(pinned));
  requireContract(sender !== undefined || policy === null, 'task-dispatch-not-configured');
  if (sender === undefined) {
    requireContract(templateInput === undefined, 'task-dispatch-not-configured');
    possible?.();
    return client.workflow.start<T>(workflowType, options);
  }
  const assignment = requireClientTaskBackend(
    client,
    preparation,
    options.taskQueue,
    workflowType,
    templateInput,
  );
  requireContract(
    assignment !== null && policy?.bindings !== undefined,
    'backend-registration-binding',
  );
  const route = taskStartRoute(client, options.taskQueue);
  const args = options.args;
  requireContract(Array.isArray(args), 'task-start-interceptor-changed');
  const { projectId, workspaceId } = preparation.project;
  const { taskId, hostId, owner, generation } = preparation;
  const request = (input: WorkflowStartInput): ProtectedStart => ({
    target: { projectId, workspaceId, taskId, hostId, owner, generation },
    route,
    workflowType,
    workflowId: options.workflowId,
    argumentsHash: digest(JSON.stringify(args)),
    optionsHash: digest(JSON.stringify(input)),
  });
  let expected: ProtectedStart | undefined;
  let origin: OriginRun | undefined;
  let closed = false;
  let requested = false;
  let transferred = false;
  const outer: WorkflowClientInterceptor = {
    async startWithDetails(input, next) {
      expected = request(input);
      return await next(input);
    },
  };
  const terminal: WorkflowClientInterceptor = {
    async startWithDetails(input) {
      const fixed = expected;
      requireContract(!closed && !requested && fixed !== undefined, 'task-start-context-closed');
      requested = true;
      assertStartInput(input, fixed);
      const grant = await sender.issue(structuredClone(fixed), structuredClone(input));
      requireContract(
        !closed &&
          same(grant.request, fixed) &&
          typeof grant.token === 'string' &&
          grant.token.length > 0,
        'task-start-context-closed',
      );
      beforeSend?.();
      requireContract(
        !closed &&
          !transferred &&
          same(
            requireClientTaskBackend(
              client,
              preparation,
              options.taskQueue,
              workflowType,
              templateInput,
            ),
            assignment,
          ) &&
          same(registered(client, preparation).guard.assert(), policy) &&
          same(taskStartRoute(client, options.taskQueue), route),
        'task-start-context-closed',
      );
      assertStartInput(input, fixed);
      transferred = true;
      const pending = sender.send(structuredClone(fixed), grant, input);
      try {
        possible?.();
      } catch (error) {
        // The sender retains ownership of a request whose outcome is already uncertain.
        void pending.catch(() => {});
        throw error;
      }
      const response = await pending;
      requireContract(
        same(response.request, fixed) &&
          typeof response.runId === 'string' &&
          response.runId.length > 0,
        'task-start-origin-unknown',
      );
      origin = { request: fixed, runId: response.runId };
      return { runId: origin.runId, eagerlyStarted: false };
    },
  };
  const { WorkflowClient } = await import('@temporalio/client');
  class ProtectedWorkflowClient extends WorkflowClient {
    protected override getOrMakeInterceptors(workflowId: string, runId?: string) {
      return [outer, ...super.getOrMakeInterceptors(workflowId, runId), terminal];
    }
  }
  const workflow = new ProtectedWorkflowClient({
    ...client.workflow.options,
    connection: client.connection,
  });
  try {
    const started = await workflow.start<T>(workflowType, options);
    const confirmed: OriginRun | undefined = origin;
    requireContract(
      confirmed !== undefined && started.firstExecutionRunId === confirmed.runId,
      'task-start-origin-unknown',
    );
    return protectedTaskHandle<T>(client, confirmed, sender, confirmed.runId, undefined, () =>
      requireLegacyTask(
        registration.workspaceRoot,
        confirmed.request.workflowId,
        confirmed.request.target,
      ),
    );
  } catch (error) {
    if (!transferred) throw error;
    const failure = new Error(
      error instanceof Error && error.message === 'task-dispatch-origin-unknown'
        ? error.message
        : 'task-start-origin-unknown',
      { cause: error },
    );
    throw Object.assign(failure, { status: 'unknown' as const, workflowId: options.workflowId });
  } finally {
    closed = true;
  }
}

export function reserveNewTaskBackend(client: Client, value: unknown): TaskBackendAssignment;
export function reserveNewTaskBackend(
  client: Client,
  value: unknown,
  startAdmission: ArtifactRef,
  options?: TaskBackendStartOptions,
): Promise<TaskBackendAssignmentV2>;
export function reserveNewTaskBackend(
  client: Client,
  value: unknown,
  startAdmission?: ArtifactRef,
  options?: TaskBackendStartOptions,
): TaskBackendAssignment | Promise<TaskBackendAssignmentV2> {
  const input = parsePreparation(value);
  const { registration, guard, principal } = registered(client, input);
  guard.assert();
  const policy = taskBackendPolicy(registration.workspaceRoot);
  requireContract(policy !== null, 'backend-policy-required');
  if (startAdmission === undefined && options === undefined) {
    const historical = historicalTaskBackendV1(policy.home, input.project.projectId, input.taskId);
    if (historical !== null) {
      requireContract(
        historical.backend === 'temporal' &&
          historical.cardName === basename(input.card) &&
          historical.origin === digest(readProjectFile(registration.workspaceRoot, input.card)),
        'backend-assignment-conflict',
      );
      return historical;
    }
  }
  requireContract(policy.newTasks === 'temporal', 'backend-new-tasks-blocked');
  if (policy.startAdmission !== undefined) {
    requireContract(
      startAdmission !== undefined &&
        principal !== undefined &&
        registration.artifactRoot !== undefined,
      'task-start-admission-required',
    );
    const templateInput =
      options?.templateInput === undefined ? undefined : parseLocalTask(options.templateInput);
    requireContract(
      templateInput === undefined ||
        (templateInput.schemaVersion === 12 &&
          templateInput.templateRoute !== undefined &&
          templateInput.continuation.attempt === 0 &&
          same(templateInput.admission.preparation, input) &&
          same(templateInput.startAdmission, startAdmission)),
      'task-template-input-binding',
    );
    const pinned = object(
      trustedTaskBackendRegistration(policy, registration.workspaceRoot, {
        ...input.project,
        taskId: input.taskId,
        card: input.card,
      }),
    );
    const route = parseTaskBackendRoute({
      address: pinned.address,
      namespace: pinned.namespace,
      taskQueue: pinned.taskQueue,
    });
    requireContract(
      options === undefined || same(taskStartRoute(client, options.taskQueue), route),
      'task-start-route-conflict',
    );
    return reserveTaskBackend(
      registration.workspaceRoot,
      {
        schemaVersion: 2,
        projectId: input.project.projectId,
        taskId: input.taskId,
        backend: 'temporal',
        cardName: basename(input.card),
        origin: digest(readProjectFile(registration.workspaceRoot, input.card)),
        startAdmission,
        route,
        ...(templateInput === undefined
          ? {}
          : { templateInputHash: digest(JSON.stringify(templateInput)) }),
      },
      {
        registration: { ...registration, artifactRoot: registration.artifactRoot },
        authority: principal,
        preparation: input,
        ...(templateInput?.schemaVersion !== 12 ? {} : { templateInput }),
        ...(options === undefined ? {} : { checkInputs: () => options.checkInputs() }),
      },
    );
  }
  requireContract(
    startAdmission === undefined && options === undefined,
    'task-start-policy-required',
  );
  return reserveTaskBackend(
    registration.workspaceRoot,
    {
      schemaVersion: 1,
      projectId: input.project.projectId,
      taskId: input.taskId,
      backend: policy.newTasks,
      cardName: basename(input.card),
      origin: digest(readProjectFile(registration.workspaceRoot, input.card)),
    },
    { card: input.card },
  );
}

export async function requireClientTaskStart(
  client: Client,
  input: LocalTaskInput,
  taskQueue?: string,
) {
  const preparation = input.admission.preparation;
  const { registration, guard, principal } = registered(client, preparation);
  const templateInput =
    input.schemaVersion === 12 && input.templateRoute !== undefined ? input : undefined;
  const policy = guard.assert(),
    assignment = requireClientTaskBackend(
      client,
      preparation,
      taskQueue,
      'LocalTaskWorkflow',
      templateInput,
    );
  if (input.schemaVersion !== 12) {
    requireContract(
      policy?.startAdmission === undefined && assignment?.schemaVersion !== 2,
      'task-start-admission-required',
    );
    return;
  }
  requireContract(
    assignment?.schemaVersion === 2 &&
      principal !== undefined &&
      registration.artifactRoot !== undefined,
    'task-start-admission-required',
  );
  const { route } = assignment;
  requireContract(route !== undefined, 'task-start-route-conflict');
  function verifyRoute() {
    requireContract(
      taskQueue !== undefined &&
        JSON.stringify(taskStartRoute(client, taskQueue)) === JSON.stringify(route),
      'task-start-route-conflict',
    );
  }
  verifyRoute();
  const admitted = await checkTaskStartAdmission(
    { ...registration, artifactRoot: registration.artifactRoot },
    principal,
    input.startAdmission,
    preparation,
    assignment,
  );
  requireContract(
    same(
      requireClientTaskBackend(client, preparation, taskQueue, 'LocalTaskWorkflow', templateInput),
      assignment,
    ) && same(guard.assert(), policy),
    'task-start-assignment-changed',
  );
  verifyRoute();
  return admitted;
}
