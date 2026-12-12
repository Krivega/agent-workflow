import type { LocalProjectRegistration } from '../contracts/preparation.js';
import {
  exactFields,
  identifier,
  object,
  parseProject,
  requireContract,
  text,
} from '../contracts/project.js';
import { parseTaskTemplateCatalog } from '../policy/taskTemplates.js';
import { parsePrivateTlsFiles, parseTaskDispatchEndpoint } from './taskDispatch.js';
import { parseDefinitionFiles } from '../adapters/project/preparation.js';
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
    ...(Object.hasOwn(row, 'preparedWorkflowVersion') ? ['preparedWorkflowVersion'] : []),
    ...(Object.hasOwn(row, 'taskTemplates') ? ['taskTemplates'] : []),
    ...(Object.hasOwn(row, 'taskDispatch') ? ['taskDispatch'] : []),
    ...(Object.hasOwn(row, 'temporalReadTls') ? ['temporalReadTls'] : []),
  ]);
  const generation = row.generation;
  const version = row.preparedWorkflowVersion;
  requireContract(
    !Object.hasOwn(row, 'preparedWorkflowVersion') || version === 2,
    'task-chat-temporal-registration-version',
  );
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
    ...(version === 2 && { preparedWorkflowVersion: version }),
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
