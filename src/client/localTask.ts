import {
  bindTaskBackendClient,
  requireClientTaskStart,
  reserveNewTaskBackend,
  startOnTaskBackend,
  followTaskBackendRuns,
  protectedTaskHandle,
  taskBackendHistoryRegistration,
} from './taskBackend.js';
import { Client, Connection } from '@temporalio/client';
import { WorkflowIdConflictPolicy, WorkflowIdReusePolicy } from '@temporalio/common';
import { homedir } from 'node:os';
import { isDeepStrictEqual as same } from 'node:util';
import { dirname, resolve } from 'node:path';
import { lstatSync } from 'node:fs';
import type { LocalTaskInput } from '../contracts/localTask.js';
import type {
  ArtifactRef,
  LocalProjectRegistration,
  PreparationInput,
} from '../contracts/preparation.js';
import type {
  TaskStartAssignment,
  VerifiedStartAdmission,
} from '../contracts/taskStartAdmission.js';
import type { LocalTaskWorkflow } from '../workflows/localTask.js';
import { localTaskKey, parseLocalTask } from '../policy/localTask.js';
import { checkRegistration } from '../policy/preparation.js';
import { finishedTask, heldTaskEvidence } from './localTaskResult.js';
import {
  exactFields,
  identifier,
  object,
  parseProject,
  requireContract,
  text,
} from '../contracts/project.js';
import {
  nativeTaskSource,
  type NativeTaskPrimarySource,
} from '../adapters/codex/nativeTaskSource.js';
import type { TemplatedTaskStart } from '../contracts/taskTemplates.js';
import { parseTaskTemplateCatalog } from '../policy/taskTemplates.js';
import {
  connectTaskDispatch,
  parsePrivateTlsFiles,
  parseTaskDispatchEndpoint,
  temporalClientTls,
} from './taskDispatch.js';
import { controlRef } from '../policy/readerControl.js';
import { parseDefinitionFiles } from '../adapters/project/preparation.js';
import { artifactStore, digest, readPrivateFile } from '../adapters/artifacts/files.js';
import {
  taskBackendPolicy,
  privateBackendFileOwner,
  taskDispatchOriginPath,
  requireOrdinaryTaskCard,
  trustedTaskBackendRegistration,
} from '../adapters/project/taskBackend.js';
import {
  resolveRegisteredTaskTemplate,
  taskTemplateApproval,
  taskTemplateArtifacts,
  templateStartPrincipalAuthority,
} from '../adapters/project/taskTemplates.js';
import { checkTaskStartAdmission } from '../adapters/project/taskStartAdmission.js';
import { checkSubstantialStartInputs } from '../activities/substantialTask.js';
import { buildPreparedTaskPreview } from './taskStartPreview.js';

export async function startLocalTask(
  client: Client,
  value: unknown,
  taskQueue: string,
  checkInputs?: () => void,
  onSubmit?: (workflowId: string) => void,
) {
  const input = parseLocalTask(value);
  requireContract(
    (input.schemaVersion !== 10 && input.schemaVersion !== 11 && input.schemaVersion !== 12) ||
      input.continuation.attempt === 0,
    'task-continuation-start-forbidden',
  );
  if (input.schemaVersion === 12) {
    const historical = await archivedLocalTaskHandle(client, input);
    if (historical !== undefined) return historical;
  }
  await requireClientTaskStart(client, input, taskQueue);
  const workflowId = localTaskKey(input);
  const handle = await startOnTaskBackend<typeof LocalTaskWorkflow>(
    client,
    input.admission.preparation,
    'LocalTaskWorkflow',
    {
      args: [input],
      taskQueue,
      workflowId,
      workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
      workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
    },
    checkInputs,
    onSubmit === undefined ? undefined : () => onSubmit(workflowId),
  );
  const current = await handle.query<LocalTaskInput>('localTaskInput');
  requireContract(
    JSON.stringify(parseLocalTask(current)) === JSON.stringify(input),
    'local-task-start-conflict',
  );
  return handle;
}

function preparedRegistration(value: unknown, workspace: string): LocalProjectRegistration {
  const row = object(value);
  exactFields(row, [
    'project',
    'hostId',
    'owner',
    'generation',
    'workspaceRoot',
    'artifactRoot',
    'commands',
    'taskBackend',
    ...(Object.hasOwn(row, 'taskTemplates') ? ['taskTemplates'] : []),
    ...(Object.hasOwn(row, 'taskDispatch') ? ['taskDispatch'] : []),
    ...(Object.hasOwn(row, 'temporalReadTls') ? ['temporalReadTls'] : []),
  ]);
  const generation = row.generation;
  requireContract(row.workspaceRoot === workspace, 'task-chat-temporal-workspace');
  requireContract(row.taskBackend === 'required', 'backend-registration-invalid');
  requireContract(
    typeof generation === 'number' && Number.isSafeInteger(generation) && generation > 0,
    'backend-generation-invalid',
  );
  const commands = Object.fromEntries(
    Object.entries(object(row.commands)).map(([id, value]) => {
      const command = object(value),
        timeoutMs = command.timeoutMs;
      exactFields(command, [
        'executable',
        'args',
        ...(timeoutMs === undefined ? [] : ['timeoutMs']),
        ...(command.definitionFiles === undefined ? [] : ['definitionFiles']),
      ]);
      requireContract(
        Array.isArray(command.args) &&
          command.args.every((arg: unknown) => typeof arg === 'string' && !arg.includes('\0')) &&
          (timeoutMs === undefined ||
            (typeof timeoutMs === 'number' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0)),
        'invalid-registered-command',
      );
      return [
        identifier(id),
        {
          executable: text(command.executable),
          args: command.args as string[],
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(command.definitionFiles === undefined
            ? {}
            : { definitionFiles: parseDefinitionFiles(command.definitionFiles) }),
        },
      ];
    }),
  );
  return {
    project: parseProject(row.project),
    hostId: identifier(row.hostId),
    owner: identifier(row.owner),
    generation,
    workspaceRoot: workspace,
    artifactRoot: text(row.artifactRoot),
    commands,
    taskBackend: 'required',
    ...(row.taskTemplates === undefined
      ? {}
      : { taskTemplates: parseTaskTemplateCatalog(row.taskTemplates) }),
    ...(row.taskDispatch === undefined
      ? {}
      : { taskDispatch: parseTaskDispatchEndpoint(row.taskDispatch) }),
    ...(row.temporalReadTls === undefined
      ? {}
      : { temporalReadTls: parsePrivateTlsFiles(row.temporalReadTls) }),
  };
}

export function parsePreparedTaskRegistration(config: unknown, workspace: string) {
  const settings = object(config);
  exactFields(settings, ['schemaVersion', 'address', 'namespace', 'taskQueue', 'registration']);
  requireContract(settings.schemaVersion === 1, 'task-chat-temporal-registration-version');
  const address = text(settings.address),
    namespace = text(settings.namespace),
    taskQueue = text(settings.taskQueue),
    registration = preparedRegistration(settings.registration, workspace);
  return { address, namespace, taskQueue, registration };
}

function preparedTaskInput(value: unknown) {
  const envelope = object(value);
  let templateResult: ArtifactRef | undefined;
  if (envelope.kind === 'templated-task-start') {
    exactFields(envelope, ['schemaVersion', 'kind', 'input', 'result']);
    requireContract(envelope.schemaVersion === 1, 'task-template-input-version');
    templateResult = controlRef(envelope.result);
    value = envelope.input;
  }
  const input = parseLocalTask(value);
  requireContract(input.schemaVersion === 12, 'task-chat-temporal-input-version');
  requireContract(input.continuation.attempt === 0, 'task-continuation-start-forbidden');
  requireContract(input.templateRoute === undefined, 'task-template-prepared-input-required');
  return { input, ...(templateResult === undefined ? {} : { templateResult }) };
}

function preparedTaskStart(
  workspace: string,
  value: unknown,
  config: unknown,
  registrationPath?: string,
) {
  const policy = taskBackendPolicy(workspace);
  requireContract(policy?.startAdmission !== undefined, 'task-start-policy-required');
  requireContract(policy.newTasks === 'temporal', 'backend-new-tasks-blocked');
  const route = parsePreparedTaskRegistration(config, workspace);
  const { input, templateResult } = preparedTaskInput(value);
  const preparation = input.admission.preparation;
  if (
    policy.bindings !== undefined ||
    templateResult !== undefined ||
    route.registration.taskTemplates !== undefined
  ) {
    const trusted = trustedTaskBackendRegistration(
      policy,
      workspace,
      {
        ...preparation.project,
        taskId: preparation.taskId,
        card: preparation.card,
      },
      registrationPath,
    );
    requireContract(
      same(route, parsePreparedTaskRegistration(trusted, workspace)),
      'backend-registration-binding',
    );
  }
  return { policy, route, input, ...(templateResult === undefined ? {} : { templateResult }) };
}

function preparedTaskAuthority(registration: LocalProjectRegistration, threadId: string) {
  const approval = registration.taskTemplates?.approval;
  if (approval !== undefined) {
    requireContract(approval.threadId === threadId, 'task-native-principal-owner');
    return templateStartPrincipalAuthority(approval);
  }
  return nativeTaskSource(artifactStore(registration.artifactRoot, { existingOnly: true }), {
    sessionsRoot: resolve(process.env.CODEX_HOME ?? resolve(homedir(), '.codex'), 'sessions'),
    chatWorkspace: registration.workspaceRoot,
    threadId,
    owner: registration.owner,
  });
}

export function verifyPreparedTaskAdmission(
  registration: LocalProjectRegistration,
  ref: ArtifactRef,
  preparation: PreparationInput,
  threadId: string,
  assignment: TaskStartAssignment,
) {
  return checkTaskStartAdmission(
    registration,
    preparedTaskAuthority(registration, threadId),
    ref,
    preparation,
    assignment,
    { card: 'retained' },
  );
}

function checkedPreview(
  prepared: ReturnType<typeof preparedTaskStart>,
  admission: VerifiedStartAdmission,
) {
  const { route, input, templateResult } = prepared;
  const { summary, fingerprint, taskTemplate } = buildPreparedTaskPreview(
    route.registration,
    input,
    admission,
    templateResult === undefined
      ? undefined
      : () => {
          const expected = registeredTemplate(prepared);
          const { sha256, bytes } = admission.admission.card;
          requireContract(
            same(expected.target.content, { sha256, bytes }),
            'task-start-card-changed',
          );
          return taskTemplateArtifacts(route.registration, prepared.policy.home).verify(
            templateResult,
            expected,
          );
        },
  );
  if (taskTemplate === undefined) {
    requireOrdinaryTaskCard(route.registration.workspaceRoot, input.admission.preparation.card);
    const previewDigest = digest(JSON.stringify({ ...prepared, fingerprint }));
    return { summary, previewDigest };
  }
  const templated = {
    ...summary,
    taskTemplate,
    effects: {
      preview: summary.effects.preview,
      start:
        'Сверяет закреплённый маршрут, исходный вход и согласие владельца, затем запрашивает запуск в Temporal.',
      worker: [
        'Выполняет шаги закреплённого маршрута. Независимые шаги работают параллельно, зависимые получают проверенные результаты.',
        ...summary.effects.worker,
      ],
    },
  };
  const previewDigest = digest(JSON.stringify({ ...prepared, fingerprint, summary: templated }));
  const approvalText =
    'Подтверждаю сводку задачи ' + input.admission.preparation.taskId + ' ' + previewDigest;
  const publicationText = JSON.stringify({ summary: templated, previewDigest, approvalText });
  return { summary: templated, previewDigest, approvalText, publicationText };
}

export function verifyCurrentTaskTemplate(
  workspace: string,
  value: unknown,
  admitted: VerifiedStartAdmission,
) {
  const input = parseLocalTask(value);
  requireContract(input.schemaVersion === 12 && same(input, value), 'task-template-input-binding');
  const { templateRoute, ...underlying } = input;
  requireContract(templateRoute !== undefined, 'task-template-prepared-input-required');
  const policy = taskBackendPolicy(workspace);
  requireContract(policy?.bindings !== undefined, 'backend-registration-binding');
  const { preparation } = input.admission;
  const config = trustedTaskBackendRegistration(policy, workspace, {
    ...preparation.project,
    taskId: preparation.taskId,
    card: preparation.card,
  });
  const prepared = preparedTaskStart(
    workspace,
    {
      schemaVersion: 1,
      kind: 'templated-task-start',
      input: underlying,
      result: templateRoute.prepared,
    },
    config,
  );
  const preview = checkedPreview(prepared, admitted);
  requireContract(
    'approvalText' in preview &&
      preview.approvalText !== undefined &&
      preview.previewDigest === templateRoute.previewDigest,
    'task-chat-temporal-preview-changed',
  );
  const registration = prepared.route.registration;
  const publisher = registration.taskTemplates?.approval;
  requireContract(publisher !== undefined, 'task-template-approval-authority-required');
  taskTemplateApproval(registration, publisher, preview).verify(templateRoute.approval);
  requireContract(same(taskBackendPolicy(workspace), policy), 'backend-policy-changed');
  return input;
}

function registeredTemplate(prepared: ReturnType<typeof preparedTaskStart>) {
  const {
    route: { registration },
    input,
  } = prepared;
  requireContract(registration.taskTemplates !== undefined, 'task-template-catalog-required');
  return resolveRegisteredTaskTemplate(
    registration,
    input.admission.preparation,
    registration.taskTemplates,
  );
}

function checkTemplateInputs(
  prepared: ReturnType<typeof preparedTaskStart>,
  workspace: string,
  value: unknown,
  config: unknown,
  registrationPath?: string,
) {
  requireContract(
    same(prepared, preparedTaskStart(workspace, value, config, registrationPath)),
    'task-chat-temporal-preview-changed',
  );
}

async function initialTaskAdmission(prepared: ReturnType<typeof preparedTaskStart>) {
  const {
    input,
    route: { registration },
  } = prepared;
  const authority = preparedTaskAuthority(registration, identifier(process.env.CODEX_THREAD_ID));
  const admission = await checkTaskStartAdmission(
    registration,
    authority,
    input.startAdmission,
    input.admission.preparation,
  );
  requireContract(admission.admission.previous === null, 'task-start-initial-required');
  return { authority, admission };
}

export async function prepareTemplatedLocalTask(
  workspace: string,
  value: unknown,
  config: unknown,
  options?: { registrationPath?: string },
): Promise<TemplatedTaskStart> {
  const prepared = preparedTaskStart(workspace, value, config, options?.registrationPath);
  requireContract(prepared.templateResult === undefined, 'task-template-already-prepared');
  const { admission } = await initialTaskAdmission(prepared);
  checkTemplateInputs(prepared, workspace, value, config, options?.registrationPath);
  buildPreparedTaskPreview(prepared.route.registration, prepared.input, admission);
  const result = registeredTemplate(prepared);
  requireContract(
    same(result.target.content, {
      sha256: admission.admission.card.sha256,
      bytes: admission.admission.card.bytes,
    }),
    'task-chat-temporal-preview-changed',
  );
  checkTemplateInputs(prepared, workspace, value, config, options?.registrationPath);
  return {
    schemaVersion: 1,
    kind: 'templated-task-start',
    input: prepared.input,
    result: taskTemplateArtifacts(prepared.route.registration, prepared.policy.home).publish(
      result,
    ),
  };
}

export async function previewPreparedLocalTask(
  workspace: string,
  value: unknown,
  config: unknown,
  options?: { registrationPath?: string },
) {
  const prepared = preparedTaskStart(workspace, value, config, options?.registrationPath);
  const { admission } = await initialTaskAdmission(prepared);
  const preview = checkedPreview(prepared, admission);
  if (prepared.templateResult !== undefined) {
    checkTemplateInputs(prepared, workspace, value, config, options?.registrationPath);
  }
  return {
    status: 'preview',
    backend: 'temporal',
    workflowId: localTaskKey(prepared.input),
    ...preview,
  };
}

export async function approveTemplatedLocalTask(
  workspace: string,
  value: unknown,
  config: unknown,
  source: NativeTaskPrimarySource,
  options?: { registrationPath?: string },
) {
  const prepared = preparedTaskStart(workspace, value, config, options?.registrationPath);
  const { admission } = await initialTaskAdmission(prepared);
  const preview = checkedPreview(prepared, admission);
  requireContract(
    'approvalText' in preview && preview.approvalText !== undefined,
    'task-template-prepared-input-required',
  );
  const authority = prepared.route.registration.taskTemplates?.approval;
  requireContract(authority !== undefined, 'task-template-approval-authority-required');
  return taskTemplateApproval(prepared.route.registration, authority, preview).issue(source, () => {
    checkTemplateInputs(prepared, workspace, value, config, options?.registrationPath);
    requireContract(
      checkedPreview(prepared, admission).previewDigest === preview.previewDigest,
      'task-chat-temporal-preview-changed',
    );
  });
}

function readOriginFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return;
  requireContract(
    stat.isFile() &&
      stat.nlink === 1 &&
      privateBackendFileOwner(path, stat) &&
      lstatSync(dirname(path)).uid === stat.uid &&
      lstatSync(dirname(dirname(path))).uid === stat.uid,
    'task-start-origin-unknown',
  );
  return object(JSON.parse(readPrivateFile(path).toString('utf8')) as unknown);
}

export function readTaskDispatchOrigin(workspace: string, config: unknown, workflowId: string) {
  return readTaskOrigin(
    workspace,
    workflowId,
    () => parsePreparedTaskRegistration(config, workspace).registration,
  );
}

function readTaskOrigin(
  workspace: string,
  workflowId: string,
  identity: () => Pick<LocalProjectRegistration, 'project' | 'owner'>,
) {
  const path = taskDispatchOriginPath(workspace, workflowId);
  const row = readOriginFile(path + '.json');
  const receipt = readOriginFile(path + '.run.json');
  if (row === undefined) {
    requireContract(receipt === undefined, 'task-start-origin-unknown');
    return;
  }
  exactFields(row, [
    'config',
    'workflowId',
    'argumentsHash',
    'startNonce',
    ...(Object.hasOwn(row, 'optionsHash') ? ['optionsHash'] : []),
  ]);
  const current = identity();
  const original = parsePreparedTaskRegistration(row.config, workspace);
  const { registration, address, namespace, taskQueue } = original;
  requireContract(
    workflowId === row.workflowId &&
      same(parseProject(current.project), registration.project) &&
      current.owner === registration.owner &&
      workflowId.startsWith('aw/task/' + parseProject(registration.project).projectId + '/'),
    'task-start-origin-unknown',
  );
  return {
    registration,
    workflowId,
    optionsHash: row.optionsHash === undefined ? undefined : text(row.optionsHash),
    origin: {
      workflowType: 'LocalTaskWorkflow',
      argumentsHash: text(row.argumentsHash),
      startNonce: text(row.startNonce),
      route: { address, namespace, taskQueue },
      runId: receipt === undefined ? undefined : text(receipt.runId),
    },
  };
}

async function archivedLocalTaskHandle(
  current: Client,
  input: Extract<LocalTaskInput, { schemaVersion: 12 }>,
) {
  const preparation = input.admission.preparation;
  const identity = taskBackendHistoryRegistration(current, preparation);
  const workflowId = localTaskKey(input);
  const archive = readTaskOrigin(identity.workspaceRoot, workflowId, () => identity);
  if (archive === undefined) return;
  const { registration, origin, optionsHash } = archive;
  requireContract(
    digest(JSON.stringify([input])) === origin.argumentsHash,
    'backend-assignment-conflict',
  );
  checkRegistration(preparation, registration);
  const connection = Connection.lazy({
    address: origin.route.address,
    ...(registration.temporalReadTls === undefined
      ? {}
      : { tls: temporalClientTls(registration.temporalReadTls) }),
  });
  try {
    const client = new Client({ connection, namespace: origin.route.namespace });
    requireContract(
      optionsHash !== undefined && registration.taskDispatch !== undefined,
      'task-start-origin-unknown',
    );
    const endpoint = registration.taskDispatch;
    return await connection.withDeadline(Date.now() + 5000, async () => {
      const runId = await taskOriginRunId(client, workflowId, origin.runId);
      await followTaskBackendRuns(
        client,
        workflowId,
        { ...origin, runId },
        async (args) => {
          requireContract(same(args, [input]), 'task-start-origin-unknown');
        },
        true,
      );
      const { projectId, workspaceId } = preparation.project;
      const { taskId, hostId, generation, owner } = preparation;
      const confirmed = {
        runId,
        request: {
          workflowId,
          workflowType: origin.workflowType,
          argumentsHash: origin.argumentsHash,
          optionsHash,
          route: origin.route,
          target: { projectId, workspaceId, taskId, hostId, generation, owner },
        },
      };
      const sender = connectTaskDispatch(endpoint);
      if (origin.runId === undefined) await sender.reconcile?.(confirmed).catch(() => {});
      return protectedTaskHandle<typeof LocalTaskWorkflow>(client, confirmed, sender);
    });
  } catch (cause) {
    try {
      await connection.close();
    } catch {
      // Preserve the uncertain historical outcome.
    }
    throw Object.assign(new Error('task-start-origin-unknown', { cause }), {
      status: 'unknown' as const,
      workflowId,
    });
  }
}

async function taskOriginRunId(client: Client, workflowId: string, runId?: string) {
  return (
    runId ??
    text(
      (await client.workflow.getHandle(workflowId).fetchHistory()).events?.[0]
        ?.workflowExecutionStartedEventAttributes?.firstExecutionRunId,
    )
  );
}

export async function readDispatchedLocalTask(
  workspace: string,
  config: unknown,
  workflowId: string,
  action: 'status' | 'result' | 'start',
  originalInput?: LocalTaskInput,
) {
  const unknown = { status: 'unknown', reason: 'task-start-origin-unknown', workflowId } as const;
  let archive: ReturnType<typeof readTaskDispatchOrigin>;
  try {
    archive = readTaskDispatchOrigin(workspace, config, workflowId);
  } catch {
    return unknown;
  }
  if (archive === undefined) return;
  const { origin, registration } = archive;
  if (originalInput !== undefined)
    requireContract(
      digest(JSON.stringify([parseLocalTask(originalInput)])) === origin.argumentsHash,
      'backend-assignment-conflict',
    );
  const connection = Connection.lazy({
    address: origin.route.address,
    ...(registration.temporalReadTls === undefined
      ? {}
      : { tls: temporalClientTls(registration.temporalReadTls) }),
  });
  try {
    const client = new Client({ connection, namespace: origin.route.namespace });
    return await connection.withDeadline(Date.now() + 5000, async () => {
      const runId = await taskOriginRunId(client, workflowId, origin.runId);
      for (let attempt = 0; attempt < 2; attempt++) {
        let initial: LocalTaskInput | undefined;
        const { handle, description } = await followTaskBackendRuns(
          client,
          workflowId,
          { ...origin, runId },
          async (args, previous) => {
            const input = parseLocalTask(args[0]);
            checkRegistration(input.admission.preparation, registration);
            requireContract(
              input.schemaVersion === 12 && localTaskKey(input) === workflowId,
              'task-start-origin-unknown',
            );
            if (previous === undefined) {
              requireContract(
                args.length === 1 && input.continuation.attempt === 0,
                'task-start-origin-unknown',
              );
              const stored = artifactStore(registration.artifactRoot, { existingOnly: true });
              const admission = object(
                JSON.parse(stored.read(input.startAdmission).toString('utf8')) as unknown,
              );
              const threadId = identifier(object(admission.principal).threadId);
              const admitted = await checkTaskStartAdmission(
                registration,
                preparedTaskAuthority(registration, threadId),
                input.startAdmission,
                input.admission.preparation,
                undefined,
                { card: 'retained' },
              );
              requireContract(admitted.admission.previous === null, 'task-start-origin-unknown');
              initial = input;
            } else {
              requireContract(
                args.length === 2 && same(input, initial),
                'task-start-origin-unknown',
              );
              const store = artifactStore(registration.artifactRoot, { existingOnly: true });
              const checkpoint = object(
                JSON.parse(store.read(controlRef(args[1])).toString('utf8')) as unknown,
              );
              requireContract(
                checkpoint.schemaVersion === 2 &&
                  same(checkpoint.producer, { workflowId, runId: previous }) &&
                  same(parseLocalTask(checkpoint.initial), initial),
                'task-start-origin-unknown',
              );
              const current = parseLocalTask(checkpoint.input);
              requireContract(
                current.schemaVersion === 12 && localTaskKey(current) === workflowId,
                'task-start-origin-unknown',
              );
              const admission = object(
                JSON.parse(store.read(current.startAdmission).toString('utf8')) as unknown,
              );
              const threadId = identifier(object(admission.principal).threadId);
              const verified = await checkTaskStartAdmission(
                registration,
                preparedTaskAuthority(registration, threadId),
                current.startAdmission,
                current.admission.preparation,
                undefined,
                { card: 'retained' },
              );
              requireContract(
                same(verified.initial.ref, input.startAdmission),
                'task-start-origin-unknown',
              );
            }
          },
        );
        if (action === 'start')
          return { status: 'accepted', backend: 'temporal', workflowId } as const;
        const execution = {
          workflowId,
          runId: description.runId,
          executionStatus: description.status.name,
        };
        if (execution.executionStatus === 'RUNNING' || execution.executionStatus === 'PAUSED') {
          const state = await handle
            .query('localTaskStatus')
            .then(object, async (error: unknown) => {
              if ((await handle.describe()).status.name === 'CONTINUED_AS_NEW') return null;
              throw error;
            });
          if (state === null || (await handle.describe()).status.name === 'CONTINUED_AS_NEW')
            continue;
          requireContract(state.runId === execution.runId, 'task-start-origin-unknown');
          const phase = text(state.phase);
          const reason =
            [state.stopFailure, state.checkpointFailure, state.error, state.budgetFailure].find(
              (item): item is string => typeof item === 'string' && item.length > 0,
            ) ??
            (
              {
                'waiting-human-gates': 'task-human-decision-required',
                'waiting-human': 'task-execution-held',
                'human-paused': 'task-human-paused',
              } as Record<string, string>
            )[phase] ??
            null;
          return {
            ...execution,
            ...heldTaskEvidence(action, phase, state.held),
            status: action === 'result' ? 'pending' : 'running',
            phase,
            reason,
          } as const;
        }
        return {
          ...execution,
          ...(await finishedTask(
            client,
            workflowId,
            execution.runId,
            execution.executionStatus,
            action === 'result'
              ? { root: registration.artifactRoot, initial: initial! }
              : undefined,
          )),
        };
      }
      return unknown;
    });
  } catch {
    return unknown;
  } finally {
    try {
      await connection.close();
    } catch {
      // Connection cleanup cannot replace the primary observation.
    }
  }
}

/** Submit an initial task with an already issued primary admission. */
export async function startPreparedLocalTask(
  workspace: string,
  value: unknown,
  config: unknown,
  options?: {
    onSubmit?: (workflowId: string) => void;
    previewDigest?: string;
    registrationPath?: string;
    templateApproval?: ArtifactRef;
    checkFiles?: () => void;
  },
) {
  parsePreparedTaskRegistration(config, workspace);
  const { input: base, templateResult } = preparedTaskInput(value);
  let input = base;
  if (templateResult !== undefined) {
    requireContract(options?.templateApproval !== undefined, 'task-template-approval-required');
    requireContract(options.previewDigest !== undefined, 'task-chat-temporal-preview-digest');
    input = {
      ...base,
      templateRoute: {
        schemaVersion: 1,
        prepared: templateResult,
        approval: controlRef(options.templateApproval),
        previewDigest: controlRef({ sha256: options.previewDigest, bytes: 0 }).sha256,
      },
    };
  } else {
    requireContract(
      options?.templateApproval === undefined,
      'task-template-prepared-input-required',
    );
  }
  if (options?.registrationPath !== undefined || templateResult !== undefined) {
    options?.checkFiles?.();
    const replay = await readDispatchedLocalTask(
      workspace,
      config,
      localTaskKey(input),
      'start',
      input,
    );
    if (replay !== undefined) return replay;
  }
  const prepared = preparedTaskStart(workspace, value, config, options?.registrationPath);
  requireContract(prepared.policy.bindings !== undefined, 'backend-registration-binding');
  const {
    route: { address, namespace, taskQueue, registration },
  } = prepared;
  checkSubstantialStartInputs(registration, input);
  const { authority, admission } = await initialTaskAdmission(prepared);
  const preparation = input.admission.preparation;
  const checkInputs = () => {
    options?.checkFiles?.();
    if (options?.previewDigest === undefined) {
      checkSubstantialStartInputs(registration, input);
      return;
    }
    requireContract(
      JSON.stringify(taskBackendPolicy(workspace)) === JSON.stringify(prepared.policy) &&
        checkedPreview(prepared, admission).previewDigest === options.previewDigest,
      'task-chat-temporal-preview-changed',
    );
  };
  if (options?.previewDigest !== undefined) checkInputs();
  if (input.templateRoute !== undefined) {
    verifyCurrentTaskTemplate(workspace, input, admission);
  } else {
    requireOrdinaryTaskCard(workspace, preparation.card);
  }
  requireContract(
    options?.registrationPath === undefined || registration.taskDispatch !== undefined,
    'task-dispatch-not-configured',
  );
  const connection = Connection.lazy({
    address,
    ...(registration.temporalReadTls === undefined
      ? {}
      : { tls: temporalClientTls(registration.temporalReadTls) }),
  });
  let workflowId: string;
  try {
    const client = bindTaskBackendClient(
      new Client({ connection, namespace }),
      registration,
      authority,
    );
    await reserveNewTaskBackend(client, preparation, input.startAdmission, {
      taskQueue,
      checkInputs,
      ...(input.templateRoute === undefined ? {} : { templateInput: input }),
    });
    const handle = await startLocalTask(client, input, taskQueue, checkInputs, options?.onSubmit);
    workflowId = handle.workflowId;
  } catch (error) {
    try {
      await connection.close();
    } catch {
      // Preserve the original refusal or uncertain start outcome.
    }
    throw error;
  }
  await connection.close();
  return { status: 'accepted', backend: 'temporal', workflowId };
}
