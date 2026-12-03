import { parseLocalTask } from '../policy/localTask.js';
import { controlRef } from '../policy/readerControl.js';
import { requireOrdinaryTaskCard } from '../adapters/project/taskBackend.js';
import {
  resolveRegisteredTaskTemplate,
  taskTemplateArtifacts,
} from '../adapters/project/taskTemplates.js';
import { lstatSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';
import type { HumanManagedTaskInput, TaskSnapshot } from '../contracts/localTask.js';
import type { ArtifactRef, LocalProjectRegistration } from '../contracts/preparation.js';
import type { SubstantialCriterionCheck } from '../contracts/substantialTask.js';
import type { VerifiedStartAdmission } from '../contracts/taskStartAdmission.js';
import type { PreparedTaskTemplate } from '../contracts/taskTemplates.js';
import { checkSubstantialStartInputs } from '../activities/substantialTask.js';
import { digest } from '../adapters/artifacts/files.js';
import { exactFields, object, requireContract } from '../contracts/project.js';

type Inspected = ReturnType<typeof checkSubstantialStartInputs>;
type Criterion = VerifiedStartAdmission['admission']['criteria'][number];
type Check = {
  stage: SubstantialCriterionCheck['stage'] | 'human';
  participant: string;
  evidence: string | null;
  success: string | null;
} & ({ subject: string } | { commandId: string; command: TaskSnapshot['commands'][string] });

function criterionId(criterion: Criterion) {
  return /^([a-zA-Z0-9_-]+): /u.exec(criterion.text)?.[1] ?? criterion.id;
}

function criterionAssignments(
  criteria: Criterion[],
  { plan, commands }: Pick<Inspected, 'plan' | 'commands'>,
) {
  const declared = plan.criterion_checks ?? [];
  const rows = criteria.map((criterion) => {
    const id = criterionId(criterion);
    const checks: Check[] = declared
      .filter((check) => check.criterion === id || check.criterion === criterion.text)
      .map(({ evidence, success, ...check }) => ({
        stage: check.stage,
        ...('roleId' in check
          ? { participant: check.roleId, subject: check.subject }
          : { participant: 'Хост', commandId: check.command, command: commands[check.command]! }),
        evidence: evidence ?? null,
        success: success ?? null,
      }));
    if (criterion.kind === 'human' && criterion.applicable)
      checks.push({
        stage: 'human',
        participant: 'Владелец задачи',
        subject: criterion.text,
        evidence: 'Зафиксированное решение человека по критерию текущей редакции',
        success: 'Человек подтвердил выполнение критерия',
      });
    return {
      id,
      text: criterion.text,
      applicable: criterion.applicable,
      reason: criterion.applicable ? null : criterion.reason,
      checks,
    };
  });
  for (const check of declared)
    requireContract(
      rows.filter((row) => check.criterion === row.id || check.criterion === row.text).length === 1,
      'substantial-criterion-check-target',
    );
  return rows;
}

function criterionGaps(criteria: ReturnType<typeof criterionAssignments>) {
  const withoutReviewer = criteria
    .filter((row) => row.applicable && row.checks.length === 0)
    .map(({ id, text }) => ({ id, text, reason: 'Проверяющий не назначен' }));
  const incompleteChecks = criteria
    .filter((row) => row.applicable)
    .flatMap(({ id, text, checks }) =>
      checks
        .filter((check) => check.evidence === null || check.success === null)
        .map(({ stage, participant, evidence, success }) => ({
          id,
          text,
          stage,
          participant,
          missing: [
            ...(evidence === null ? ['Доказательство не указано'] : []),
            ...(success === null ? ['Условие успеха не задано'] : []),
          ],
        })),
    );
  return { withoutReviewerCount: withoutReviewer.length, withoutReviewer, incompleteChecks };
}

export function buildPreparedTaskPreview(
  registration: LocalProjectRegistration,
  input: HumanManagedTaskInput,
  admitted: VerifiedStartAdmission,
  loadTemplate?: () => PreparedTaskTemplate,
) {
  const { plan, commands, request, acceptance, tree } = checkSubstantialStartInputs(
    registration,
    input,
  );
  const { card, project } = input.admission.preparation;
  const retainedCard = admitted.admission.card;
  requireContract(
    same(admitted.ref, input.startAdmission) &&
      same(tree.files.find((file) => file.path === card)?.version.content, {
        sha256: retainedCard.sha256,
        bytes: retainedCard.bytes,
      }),
    'task-start-card-changed',
  );
  const criteria = criterionAssignments(admitted.admission.criteria, { plan, commands });
  const taskTemplate = loadTemplate?.();
  if (taskTemplate !== undefined) {
    requireContract(
      taskTemplate.criteria.every(({ effective }) =>
        criteria.some(
          ({ applicable, text }) =>
            applicable &&
            (text === effective.text || text === effective.id + ': ' + effective.text),
        ),
      ),
      'task-template-execution-scope-mismatch',
    );
    const present = new Set(tree.files.map(({ path }) => path));
    for (const step of taskTemplate.steps) {
      const review = step.phase === 'planning' ? request : acceptance;
      const selection = review.roles.find(({ roleId }) => roleId === step.role)!;
      requireContract(
        [...review.sharedPaths, ...selection.paths].every(
          (path) => present.has(path) || (step.phase === 'acceptance' && plan.paths.includes(path)),
        ),
        'task-template-route-review-file',
      );
    }
  }
  const assigned = (stage: Check['stage']) =>
    criteria.filter((row) => row.checks.some((check) => check.stage === stage)).map(({ id }) => id);
  const profiles = new Map(project.roles.map(({ id, profile }) => [id, profile]));
  const reviewers = (review: Inspected['request']) =>
    review.roles
      .filter((role) => role.applies === true)
      .map(({ roleId }) => ({ roleId, profile: profiles.get(roleId)! }));
  const command = (id: string) => ({ id, ...commands[id]! });
  const roots = [registration.workspaceRoot, registration.artifactRoot].map((path) => {
    const { dev, ino } = lstatSync(path, { bigint: true });
    return { path, dev: String(dev), ino: String(ino) };
  });
  return {
    ...(taskTemplate === undefined ? {} : { taskTemplate }),
    fingerprint: digest(
      Buffer.from(JSON.stringify({ roots, tree, commands, admission: admitted.manifest.ref })),
    ),
    summary: {
      gaps: criterionGaps(criteria),
      card,
      projectId: project.projectId,
      workspaceId: project.workspaceId,
      workspaceRoot: registration.workspaceRoot,
      plan: { id: plan.plan_id, path: input.admission.plan.path, reason: plan.reason },
      criteria,
      stages: {
        planning: { task: 'Проверить и согласовать план', roles: reviewers(request) },
        baseline: {
          participant: 'Хост',
          commands: [command(input.baseline)],
          criteria: assigned('baseline'),
        },
        writing: {
          task: 'Реализовать согласованный план в копии',
          profile: input.executor.path,
          paths: plan.paths,
          criterion: plan.criterion,
          criteria: criteria
            .filter(({ id, text }) => plan.criterion === id || plan.criterion === text)
            .map(({ id }) => id),
        },
        candidate: {
          participant: 'Хост',
          commands: plan.checks.map(command),
          criteria: assigned('candidate'),
        },
        integrated: {
          participant: 'Хост',
          commands: plan.checks.map(command),
          criteria: assigned('integrated'),
        },
        acceptance: {
          task: 'Проверить результат и материалы',
          roles: reviewers(acceptance),
          criteria: assigned('acceptance'),
        },
        human: { participant: 'Владелец задачи', criteria: assigned('human') },
      },
      effects: {
        preview:
          'Читает и проверяет локальные файлы и выданный допуск, не резервируя назначение и не обращаясь к Temporal или моделям.',
        start:
          'Сверяет закреплённый вход и допуск, резервирует назначение и запрашивает запуск в Temporal.',
        worker: [
          'После допуска проверяет план с применимыми ролями. Модель вызывается, если для роли нужен новый ответ.',
          'После приёмки плана выполняет исходную проверку. При её успехе запускает модель исполнителя с записью в копию только в указанной области.',
          'Проверяет кандидат и после успешных проверок и сверки исходного дерева переносит изменения в рабочую копию.',
          'Проверяет рабочую копию после переноса. При успехе готовит материалы для применимых ролей приёмки и вызывает модель, если нужен новый ответ.',
          'Завершает задачу после технической приёмки и применимых решений человека.',
        ],
      },
    },
  };
}

export function preparedTaskInput(value: unknown) {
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

type Prepared = ReturnType<typeof preparedTaskInput> & {
  route: { registration: LocalProjectRegistration };
  policy: { home: string };
};

export function registeredTemplate(prepared: Prepared) {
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

export function checkedTaskSummary(prepared: Prepared, admission: VerifiedStartAdmission) {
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
    return { summary, fingerprint, templated: false as const };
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
  return { summary: templated, fingerprint, templated: true as const };
}
