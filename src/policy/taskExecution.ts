import type { AnyManagedTaskInput, ManagedTaskInput } from '../contracts/localTask.js';
import type { HumanManagedTaskInput } from '../contracts/localTask.js';
import type { TaskHumanWaitResume, TaskHumanExecutionResume } from '../contracts/taskHuman.js';
import type {
  TaskExecutionResume,
  TaskExecutionDiagnostic,
  TaskAction,
  TaskActionFacts,
  TaskActionAttempt,
  TaskActionTarget,
  TaskActionDecision,
} from '../contracts/taskExecution.js';
import {
  exactFields,
  identifier,
  object,
  relativePath,
  requireContract,
  text,
} from '../contracts/project.js';
import { controlRef, parsePayloadReaderCommand } from './readerControl.js';
import { parseSubstantialAdmission } from './substantialTask.js';
import {
  taskControlTarget,
  checkTaskContinuation,
  checkTaskContinuationAdmission,
} from './taskContinuation.js';

export function taskExecutionCommand(input: AnyManagedTaskInput, value: unknown, revision: number) {
  const command = parsePayloadReaderCommand(value);
  requireContract(
    JSON.stringify(command.target) === JSON.stringify(taskControlTarget(input)) &&
      command.author === input.admission.preparation.owner,
    'task-command-target-mismatch',
  );
  requireContract(
    command.expectedRevision === revision &&
      revision < Number.MAX_SAFE_INTEGER &&
      (command.attempt === input.continuation.attempt + (command.action === 'resume' ? 1 : 0) ||
        (input.schemaVersion === 12 &&
          command.action === 'resume' &&
          command.attempt === input.continuation.attempt)),
    'task-command-stale',
  );
  return command;
}
export function taskHumanExecutionCommand(
  input: HumanManagedTaskInput,
  value: unknown,
  revision: number,
) {
  const command = parsePayloadReaderCommand(value);
  requireContract(
    JSON.stringify(command.target) === JSON.stringify(taskControlTarget(input)) &&
      command.author === input.admission.preparation.owner,
    'task-command-target-mismatch',
  );
  requireContract(
    command.expectedRevision === revision &&
      revision < Number.MAX_SAFE_INTEGER &&
      (command.attempt === input.continuation.attempt ||
        (command.action === 'resume' && command.attempt === input.continuation.attempt + 1)),
    'task-command-stale',
  );
  return command;
}
export function parseTaskExecutionResume(value: unknown): TaskExecutionResume {
  const v = object(value);
  exactFields(v, ['schemaVersion', 'kind', 'held', 'admission']);
  requireContract(
    v.schemaVersion === 1 && v.kind === 'task-execution-resume',
    'task-execution-payload',
  );
  const payload: TaskExecutionResume = {
    schemaVersion: 1,
    kind: 'task-execution-resume',
    held: controlRef(v.held),
    admission: parseSubstantialAdmission(v.admission),
  };
  return payload;
}
export function checkTaskExecutionResume(input: ManagedTaskInput, payload: TaskExecutionResume) {
  checkTaskContinuation(input, { ...payload, kind: 'task-planning-resume' });
}
export function parseTaskHumanExecutionResume(value: unknown): TaskHumanExecutionResume {
  const v = object(value);
  exactFields(v, ['schemaVersion', 'kind', 'held', 'admission', 'startAdmission']);
  requireContract(
    v.schemaVersion === 2 && v.kind === 'task-execution-resume',
    'human-execution-resume-payload',
  );
  return {
    schemaVersion: 2,
    kind: 'task-execution-resume',
    held: controlRef(v.held),
    admission: parseSubstantialAdmission(v.admission),
    startAdmission: controlRef(v.startAdmission),
  };
}
export function checkTaskHumanExecutionResume(
  input: HumanManagedTaskInput,
  payload: TaskHumanExecutionResume,
) {
  requireContract(payload.schemaVersion === 2, 'human-resume-admission-required');
  checkTaskContinuationAdmission(input, payload.admission);
  const same =
    payload.startAdmission.sha256 === input.startAdmission.sha256 &&
    payload.startAdmission.bytes === input.startAdmission.bytes;
  requireContract(
    same === (payload.admission.preparation.revision === input.admission.preparation.revision),
    'human-resume-declaration-revision',
  );
  requireContract(input.templateRoute === undefined || same, 'task-template-new-preview-required');
}
export function parseTaskHumanWaitResume(value: unknown): TaskHumanWaitResume {
  const v = object(value);
  exactFields(v, ['schemaVersion', 'kind', 'admission', 'startAdmission']);
  requireContract(
    v.schemaVersion === 2 && v.kind === 'task-human-wait-resume',
    'human-wait-resume-payload',
  );
  return {
    schemaVersion: 2,
    kind: 'task-human-wait-resume',
    admission: parseSubstantialAdmission(v.admission),
    startAdmission: controlRef(v.startAdmission),
  };
}
export function checkTaskHumanWaitResume(
  input: HumanManagedTaskInput,
  payload: TaskHumanWaitResume,
): boolean {
  checkTaskContinuationAdmission(input, payload.admission);
  const replan = payload.admission.preparation.revision !== input.admission.preparation.revision,
    same =
      input.startAdmission.sha256 === payload.startAdmission.sha256 &&
      input.startAdmission.bytes === payload.startAdmission.bytes;
  requireContract(same !== replan, 'human-resume-declaration-revision');
  requireContract(
    input.templateRoute === undefined || !replan,
    'task-template-new-preview-required',
  );
  return replan;
}
export function taskInterruption(value: unknown) {
  const v = object(value);
  exactFields(v, ['schemaVersion', 'kind', 'reason']);
  requireContract(
    v.schemaVersion === 1 && v.kind === 'task-interruption',
    'task-interruption-payload',
  );
  return text(v.reason);
}
export function taskExecutionDiagnostics(value: unknown): TaskExecutionDiagnostic[] {
  requireContract(Array.isArray(value), 'task-checkpoint-invalid');
  return value.map((item) => {
    const v = object(item);
    exactFields(v, ['phase', 'error']);
    requireContract(
      typeof v.phase === 'string' && typeof v.error === 'string',
      'task-checkpoint-invalid',
    );
    return { phase: v.phase, error: v.error };
  });
}

function checkActionFacts(action: TaskAction, facts: TaskActionFacts) {
  identifier(action.operationId);
  const hashes = [action.intentHash, facts.intentHash, ...facts.planned],
    numbers = [facts.now, facts.revision, facts.cost],
    { grant } = facts;
  if (facts.bindingHash !== null) hashes.push(facts.bindingHash);
  if (facts.fixedHash !== null) hashes.push(facts.fixedHash);
  if (facts.remaining !== null) numbers.push(facts.remaining);
  if (grant !== null) {
    identifier(grant.id);
    hashes.push(grant.bindingHash);
    numbers.push(grant.from, grant.until, grant.revision);
    requireContract(grant.uses === 'once' || grant.uses === 'repeated', 'task-action-uses');
    if ('exact' in grant.scope) {
      exactFields(grant.scope, ['exact']);
      hashes.push(grant.scope.exact);
    } else {
      exactFields(grant.scope, ['fixedHash', 'directory']);
      hashes.push(grant.scope.fixedHash);
      relativePath(grant.scope.directory);
    }
  }
  for (const attempt of facts.attempts ?? []) {
    identifier(attempt.operationId);
    identifier(attempt.grantId);
    hashes.push(attempt.intentHash, attempt.bindingHash);
    numbers.push(attempt.revision);
  }
  for (const hash of hashes) controlRef({ sha256: hash, bytes: 0 });
  for (const n of numbers) requireContract(Number.isSafeInteger(n) && n >= 0, 'task-action-limit');
  for (const path of facts.paths) relativePath(path);
  for (const path of facts.allowedPaths) {
    exactFields(path, ['file' in path ? 'file' : 'directory']);
    relativePath('file' in path ? path.file : path.directory);
  }
}

function withinActionBounds(facts: TaskActionFacts) {
  return (
    facts.boundary === 'within' &&
    facts.remaining !== null &&
    facts.cost <= facts.remaining &&
    facts.paths.every((path) =>
      facts.allowedPaths.some((rule) =>
        'file' in rule ? rule.file === path : path.startsWith(rule.directory + '/'),
      ),
    )
  );
}

function sameActionTarget(target: TaskActionTarget, actual: TaskActionAttempt | TaskActionFacts) {
  return (
    target.operationId === actual.operationId &&
    target.intentHash === actual.intentHash &&
    target.bindingHash === actual.bindingHash &&
    target.revision === actual.revision
  );
}

function independentlyVerified(previous: TaskActionAttempt, facts: TaskActionFacts) {
  if (previous.intentHash === facts.intentHash) return false;
  const matches = facts.relations.filter(
    (entry) => sameActionTarget(entry.previous, previous) && sameActionTarget(entry.current, facts),
  );
  return matches.length === 1 && matches[0]?.relation === 'independent';
}

function actionPermission(
  action: TaskAction,
  facts: TaskActionFacts,
  within: boolean,
): TaskActionDecision['permission'] {
  const { attempts, grant } = facts;
  if (action.operationId !== facts.operationId || action.intentHash !== facts.intentHash)
    return 'mismatch';
  if (attempts === null) return 'reconcile';
  for (const previous of attempts) {
    if (previous.operationId === action.operationId) {
      if (previous.intentHash !== action.intentHash) return 'mismatch';
      return 'reconcile';
    }
    if (
      previous.outcome !== 'PASS' &&
      previous.outcome !== 'FAIL' &&
      !independentlyVerified(previous, facts)
    )
      return 'reconcile';
  }
  if (!within) return 'boundary';
  if (grant === null) return 'missing';
  if (facts.control !== 'current' || facts.now < grant.from || facts.now >= grant.until)
    return 'inactive';
  if (facts.bindingHash !== grant.bindingHash || facts.revision !== grant.revision)
    return 'mismatch';
  const { scope } = grant;
  if ('exact' in scope) {
    if (scope.exact !== action.intentHash) return 'mismatch';
  } else if (
    scope.fixedHash !== facts.fixedHash ||
    facts.paths.length === 0 ||
    !facts.paths.every((path) => path.startsWith(scope.directory + '/'))
  )
    return 'mismatch';
  if (
    attempts.some(
      (previous) =>
        previous.grantId === grant.id && (grant.uses === 'once' || previous.uses !== 'repeated'),
    )
  )
    return 'spent';
  return 'applicable';
}

function impactLevel(impact: TaskActionFacts['impact']) {
  if (
    (impact.scope !== 'local' && impact.scope !== 'external') ||
    typeof impact.reversible !== 'boolean' ||
    impact.verifiable !== true ||
    !Array.isArray(impact.materialChanges)
  )
    return 'unresolved';
  return impact.scope === 'local' && impact.reversible && impact.materialChanges.length === 0
    ? 'local'
    : 'critical';
}

export function assessTaskAction(action: TaskAction, facts: TaskActionFacts): TaskActionDecision {
  checkActionFacts(action, facts);
  const within = withinActionBounds(facts),
    impacts = [impactLevel(facts.impact), impactLevel(facts.cumulative)],
    resolved = action.intentHash === facts.intentHash && !impacts.includes('unresolved'),
    critical = !within || !resolved || impacts.includes('critical'),
    permission = actionPermission(action, facts, within),
    { grant } = facts;
  let attempt: TaskActionDecision['attempt'] = null;
  if (
    grant !== null &&
    permission === 'applicable' &&
    resolved &&
    (!critical || facts.criticalChecks === 'verified')
  ) {
    attempt = {
      operationId: action.operationId,
      intentHash: action.intentHash,
      grantId: grant.id,
      uses: grant.uses,
      bindingHash: grant.bindingHash,
      revision: grant.revision,
      outcome: 'admitted',
    };
  }
  return {
    plan: facts.planned.includes(action.intentHash) ? 'planned' : 'deviation',
    critical,
    permission,
    attempt,
  };
}
