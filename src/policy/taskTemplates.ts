import { taskTemplateBlockStart, type TemplateCatalog } from '../contracts/preparation.js';
import type { ProjectDescriptor } from '../contracts/project.js';
import {
  exactFields,
  identifier,
  object,
  relativePath,
  requireContract,
  text,
} from '../contracts/project.js';
import { controlRef } from './readerControl.js';
import { taskHumanCanonical } from './taskHuman.js';
import type {
  FieldProvenance,
  ResolvedTaskTemplate,
  RouteDefinition,
  RouteOutput,
  RouteStep,
  TaskRouteRun,
  TaskRouteStoredOutput,
  TemplateAssignment,
  TemplateDefinition,
  TemplateSelection,
  TemplateVersion,
} from '../contracts/taskTemplates.js';

function version(value: unknown): number {
  requireContract(
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
    'task-template-version',
  );
  return value;
}

function pair(value: Record<string, unknown>): TemplateVersion {
  return { name: identifier(value.name), version: version(value.version) };
}

function reference(value: unknown): TemplateVersion {
  const row = object(value);
  exactFields(row, ['name', 'version']);
  return pair(row);
}

function keyed<T>(value: unknown, parse: (item: unknown) => T, key: (item: T) => string): T[] {
  requireContract(Array.isArray(value) && value.length <= 256, 'task-template-list');
  const rows = value.map(parse);
  requireContract(new Set(rows.map(key)).size === rows.length, 'task-template-duplicate');
  return rows;
}

const referenceKey = ({ name, version }: TemplateVersion) => name + '/' + version;

function roleTask(value: unknown): string {
  const task = text(value);
  requireContract(task.trim().length > 0, 'task-template-task-required');
  return task;
}

function assignment(row: Record<string, unknown>): TemplateAssignment {
  return { role: identifier(row.role), task: roleTask(row.task) };
}

function criterion(value: unknown) {
  const row = object(value);
  exactFields(row, ['id', 'text']);
  return { id: identifier(row.id), text: text(row.text) };
}

function output(row: Record<string, unknown>): RouteOutput {
  return { name: identifier(row.name), kind: identifier(row.kind), version: version(row.version) };
}

export function parseTaskTemplateCatalog(value: unknown): TemplateCatalog {
  const row = object(value);
  exactFields(row, ['path', 'commit', ...(Object.hasOwn(row, 'approval') ? ['approval'] : [])]);
  const commit = text(row.commit);
  requireContract(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit), 'task-template-git-commit');
  const catalog = { path: relativePath(row.path), commit };
  if (row.approval === undefined) return catalog;
  const authority = object(row.approval);
  exactFields(authority, ['socket', 'threadId', 'observerKey', 'publisherKey', 'journal']);
  const socket = text(authority.socket);
  const observerKey = text(authority.observerKey);
  const publisherKey = text(authority.publisherKey);
  requireContract(
    socket.startsWith('/') &&
      relativePath(socket.slice(1)) === socket.slice(1) &&
      /^[A-Za-z0-9+/]{59}=$/u.test(observerKey) &&
      /^[A-Za-z0-9+/]{59}=$/u.test(publisherKey) &&
      observerKey !== publisherKey,
    'task-template-approval-authority',
  );
  const journal = object(authority.journal);
  exactFields(journal, ['sessionsRoot', 'path', 'uid', 'device', 'inode', 'prefix']);
  const sessionsRoot = text(journal.sessionsRoot);
  const path = text(journal.path);
  const { uid, device, inode } = journal;
  requireContract(
    sessionsRoot.startsWith('/') &&
      relativePath(sessionsRoot.slice(1)) === sessionsRoot.slice(1) &&
      path.startsWith(sessionsRoot + '/') &&
      relativePath(path.slice(1)) === path.slice(1) &&
      typeof uid === 'number' &&
      Number.isSafeInteger(uid) &&
      uid >= 0 &&
      typeof device === 'number' &&
      Number.isSafeInteger(device) &&
      device >= 0 &&
      typeof inode === 'number' &&
      Number.isSafeInteger(inode) &&
      inode > 0,
    'task-template-approval-journal',
  );
  return {
    ...catalog,
    approval: {
      socket,
      threadId: identifier(authority.threadId),
      observerKey,
      publisherKey,
      journal: { sessionsRoot, path, uid, device, inode, prefix: controlRef(journal.prefix) },
    },
  };
}

export function taskTemplateSelection(card: string): TemplateSelection | null {
  const lines = card.split(/\r?\n/u);
  const start = taskTemplateBlockStart(lines);
  if (start < 0) return null;
  const stop = lines.findIndex((line, index) => index > start && /^ {0,3}`{3}\s*$/u.test(line));
  requireContract(
    /^ {0,3}`{3}task-template\s*$/u.test(lines[start]!) &&
      stop > start &&
      taskTemplateBlockStart(lines.slice(start + 1)) < 0,
    'task-template-card-block',
  );
  return parseTemplateSelection(JSON.parse(lines.slice(start + 1, stop).join('\n')) as unknown);
}

function parseTemplateSelection(value: unknown): TemplateSelection {
  const row = object(value);
  const optional = ['route', 'assignments', 'checks', 'criteria', 'steps'];
  exactFields(row, ['template', ...optional.filter((key) => Object.hasOwn(row, key))]);
  return {
    template: reference(row.template),
    ...(row.route === undefined ? {} : { route: reference(row.route) }),
    assignments: keyed(
      row.assignments === undefined ? [] : row.assignments,
      (entry) => {
        const fields = object(entry);
        exactFields(fields, ['role', 'task']);
        return assignment(fields);
      },
      (entry) => entry.role,
    ),
    checks: keyed(row.checks === undefined ? [] : row.checks, identifier, String),
    criteria: keyed(row.criteria === undefined ? [] : row.criteria, criterion, (entry) => entry.id),
    steps: keyed(
      row.steps === undefined ? [] : row.steps,
      (entry) => {
        const fields = object(entry);
        exactFields(fields, ['id', 'enabled', 'reason']);
        requireContract(typeof fields.enabled === 'boolean', 'task-template-step-choice');
        return { id: identifier(fields.id), enabled: fields.enabled, reason: text(fields.reason) };
      },
      (entry) => entry.id,
    ),
  };
}

export function parseTemplateDefinition(value: unknown): TemplateDefinition {
  const row = object(value);
  exactFields(row, [
    'schemaVersion',
    'projectId',
    'name',
    'version',
    'routes',
    'assignments',
    'checks',
    'criteria',
  ]);
  requireContract(row.schemaVersion === 1, 'task-template-schema');
  const routes = object(row.routes);
  exactFields(routes, ['default', 'alternatives']);
  return {
    schemaVersion: 1,
    projectId: identifier(row.projectId),
    ...pair(row),
    routes: {
      default: reference(routes.default),
      alternatives: keyed(routes.alternatives, reference, referenceKey),
    },
    assignments: keyed(
      row.assignments,
      (entry) => {
        const fields = object(entry);
        exactFields(fields, ['role', 'task', 'allowedTasks']);
        return {
          ...assignment(fields),
          allowedTasks: keyed(fields.allowedTasks, roleTask, String),
        };
      },
      (entry) => entry.role,
    ),
    checks: keyed(row.checks, identifier, String),
    criteria: keyed(row.criteria, criterion, (entry) => entry.id),
  };
}

export function parseRouteDefinition(value: unknown): RouteDefinition {
  const row = object(value);
  exactFields(row, ['schemaVersion', 'projectId', 'name', 'version', 'steps']);
  requireContract(row.schemaVersion === 1, 'task-template-route-schema');
  const steps = keyed(
    row.steps,
    (entry): RouteStep => {
      const fields = object(entry);
      exactFields(fields, ['id', 'role', 'phase', 'task', 'optional', 'outputs', 'inputs']);
      const { phase, optional } = fields;
      requireContract(phase === 'planning' || phase === 'acceptance', 'task-template-phase');
      requireContract(typeof optional === 'boolean', 'task-template-step-optional');
      return {
        id: identifier(fields.id),
        role: identifier(fields.role),
        phase,
        task: roleTask(fields.task),
        optional,
        outputs: keyed(
          fields.outputs,
          (entry) => {
            const item = object(entry);
            exactFields(item, ['name', 'kind', 'version']);
            return output(item);
          },
          (item) => item.name,
        ),
        inputs: keyed(
          fields.inputs,
          (entry) => {
            const item = object(entry);
            exactFields(item, ['step', 'name', 'kind', 'version']);
            return { step: identifier(item.step), ...output(item) };
          },
          (item) => item.step + '/' + item.name,
        ),
      };
    },
    (entry) => entry.id,
  );
  requireContract(steps.length > 0, 'task-template-empty-route');
  return { schemaVersion: 1, projectId: identifier(row.projectId), ...pair(row), steps };
}

export function selectTaskTemplateRoute(selection: TemplateSelection, raw: unknown) {
  const template = parseTemplateDefinition(raw);
  requireContract(
    referenceKey(template) === referenceKey(selection.template),
    'task-template-version',
  );
  const selected = selection.route ?? template.routes.default;
  requireContract(
    [template.routes.default, ...template.routes.alternatives].some(
      (candidate) => referenceKey(candidate) === referenceKey(selected),
    ),
    'task-template-route-not-allowed',
  );
  return { selected, template };
}

function provenance<T>(initial: T[], added: T[]): FieldProvenance<T>[] {
  return [
    ...initial.map((value) => ({ source: 'template' as const, initial: value, effective: value })),
    ...added.map((value) => ({ source: 'card' as const, initial: null, effective: value })),
  ];
}

export function checkedTaskRouteOutputs(
  run: TaskRouteRun,
  step: RouteStep,
  stored: readonly TaskRouteStoredOutput[],
): TaskRouteStoredOutput[] {
  requireContract(stored.length === step.outputs.length, 'task-template-route-output-count');
  const scope = taskHumanCanonical(run);
  const byName = new Map(stored.map((entry) => [entry.output.name, entry]));
  return step.outputs.map((output) => {
    const value = byName.get(output.name);
    requireContract(
      value !== undefined &&
        value.schemaVersion === 1 &&
        value.kind === 'task-route-output' &&
        value.step === step.id &&
        taskHumanCanonical(value.run) === scope &&
        sameRouteOutput(output, value.output),
      'task-template-route-output-binding',
    );
    controlRef(value.manifest);
    controlRef(value.content);
    return value;
  });
}

export function sameRouteOutput(a: RouteOutput, b: RouteOutput) {
  return a.name === b.name && a.kind === b.kind && a.version === b.version;
}

export function validateTaskTemplateGraph(steps: readonly RouteStep[]) {
  const available = new Map(steps.map((step) => [step.id, step]));
  requireContract(available.size === steps.length, 'task-template-route-duplicate-step');
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(step: RouteStep) {
    if (visited.has(step.id)) return;
    requireContract(!visiting.has(step.id), 'task-template-cycle');
    visiting.add(step.id);
    for (const input of step.inputs) {
      const from = available.get(input.step);
      requireContract(from !== undefined, 'task-template-input-producer');
      requireContract(
        from.phase === 'planning' || step.phase === 'acceptance',
        'task-template-phase-order',
      );
      requireContract(
        from.outputs.some(
          (out) =>
            out.name === input.name && out.kind === input.kind && out.version === input.version,
        ),
        'task-template-input-output',
      );
      visit(from);
    }
    visiting.delete(step.id);
    visited.add(step.id);
  }
  for (const step of steps) visit(step);
}

function dependentSteps(steps: readonly RouteStep[], id: string): string[] {
  const affected = new Set([id]);
  for (let previous = 0; previous !== affected.size;) {
    previous = affected.size;
    for (const step of steps)
      if (step.inputs.some((input) => affected.has(input.step))) affected.add(step.id);
  }
  affected.delete(id);
  return steps.filter((step) => affected.has(step.id)).map((step) => step.id);
}

export function resolveTaskTemplate(input: {
  project: ProjectDescriptor;
  availableChecks: readonly string[];
  selection: unknown;
  template: unknown;
  route: unknown;
}): ResolvedTaskTemplate {
  const selection = parseTemplateSelection(input.selection);
  const { selected, template } = selectTaskTemplateRoute(selection, input.template);
  const route = parseRouteDefinition(input.route);
  requireContract(
    template.projectId === input.project.projectId && route.projectId === input.project.projectId,
    'task-template-project',
  );
  requireContract(referenceKey(route) === referenceKey(selected), 'task-template-route-version');
  const profiles = new Map(input.project.roles.map(({ id, profile }) => [id, profile]));
  requireContract(
    [...route.steps, ...template.assignments].every(({ role }) => profiles.has(role)),
    'task-template-unknown-role',
  );
  const changed = new Map(selection.assignments.map((row) => [row.role, row.task]));
  requireContract(
    selection.assignments.every(({ role, task }) =>
      template.assignments.some(
        (row) => row.role === role && (row.task === task || row.allowedTasks.includes(task)),
      ),
    ),
    'task-template-assignment-not-allowed',
  );
  const assignments = template.assignments.map(
    ({ role, task }): FieldProvenance<TemplateAssignment> => {
      const refined = changed.get(role);
      const initial = { role, task };
      return refined === undefined
        ? { source: 'template', initial, effective: initial }
        : { source: 'card', initial, effective: { role, task: refined } };
    },
  );
  requireContract(
    selection.checks.every((id) => !template.checks.includes(id)),
    'task-template-check-conflict',
  );
  const checks = provenance(template.checks, selection.checks);
  requireContract(
    checks.every(
      ({ effective }) =>
        input.project.checks.includes(effective) && input.availableChecks.includes(effective),
    ),
    'task-template-check-not-allowed',
  );
  requireContract(
    selection.criteria.every(({ id }) => template.criteria.every((row) => row.id !== id)),
    'task-template-criterion-conflict',
  );
  const choices = new Map(selection.steps.map((row) => [row.id, row]));
  requireContract(
    selection.steps.every(({ id }) => route.steps.some((row) => row.id === id && row.optional)),
    'task-template-required-step',
  );
  validateTaskTemplateGraph(route.steps);
  const enabled = route.steps.filter(({ id }) => choices.get(id)?.enabled !== false);
  validateTaskTemplateGraph(enabled);
  requireContract(
    template.assignments.every(({ role }) => enabled.some((step) => step.role === role)),
    'task-template-assignment-step-required',
  );
  return {
    template: selection.template,
    route: selected,
    routeSelection: {
      source: selection.route === undefined ? 'template' : 'card',
      initial: template.routes.default,
      effective: selected,
    },
    assignments,
    checks,
    criteria: provenance(template.criteria, selection.criteria),
    steps: enabled.map((step) => ({ ...step, profile: profiles.get(step.role)!, source: 'route' })),
    choices: route.steps
      .filter((step) => step.optional)
      .map(({ id }) => {
        const choice = choices.get(id);
        return {
          id,
          source: choice === undefined ? 'route' : 'card',
          initial: true,
          enabled: choice?.enabled ?? true,
          reason: choice?.reason ?? 'Шаг включён маршрутом по умолчанию',
          affectedSteps: dependentSteps(route.steps, id),
        };
      }),
  };
}
