import type { ArtifactRef } from './preparation.js';
import type { ManagedTaskInput, AnyManagedTaskInput } from './localTask.js';
import type { ReviewInput } from './review.js';
import type { PayloadReaderCommand, ReaderCommandAck } from './readerControl.js';
import type { SubstantialAdmissionInput } from './substantialTask.js';

export interface TaskExecutionProgress {
  phase: string;
  snapshot: ArtifactRef | null;
  planning: ReviewInput | null;
  records: ArtifactRef[];
}
export interface TaskExecutionResume {
  schemaVersion: 1;
  kind: 'task-execution-resume';
  held: ArtifactRef;
  admission: SubstantialAdmissionInput;
}
export interface TaskExecutionOutcome {
  status: 'done';
  result: ArtifactRef;
  projection: ArtifactRef;
}
export interface TaskExecutionBudget {
  extendedFrom?: ArtifactRef & { runId: string };
  limit: number;
  used: number;
  manifest: ArtifactRef;
}
export interface TaskResumeGrantScope {
  runId: string;
  card: string;
  planPath: string;
  paths: readonly string[];
  budget: TaskExecutionBudget;
}
export interface TaskResumeGrantAuthority {
  matches(source: ArtifactRef): boolean | Promise<boolean>;
  verify(command: PayloadReaderCommand, scope: TaskResumeGrantScope): Promise<ArtifactRef>;
}
export interface TaskExecutionDiagnostic {
  phase: string;
  error: string;
}
export interface TaskExecutionCheckpoint {
  initial: ManagedTaskInput;
  input: ManagedTaskInput;
  revision: number;
  held: ArtifactRef;
  history: ArtifactRef[];
  commands: ArtifactRef[];
  previous: ArtifactRef | null;
  budget: TaskExecutionBudget;
  beganAt: number;
  diagnostics: TaskExecutionDiagnostic[];
}
export interface TaskExecutionSummary {
  history: ArtifactRef[];
  commands: ArtifactRef[];
  checkpoint: ArtifactRef | null;
  budget: TaskExecutionBudget | null;
  budgetFailure: string;
  elapsedMs: number;
  diagnostics: TaskExecutionDiagnostic[];
}
export type TaskExecutionCompletion = (
  | TaskExecutionOutcome
  | {
      status: 'cancelled';
      stop: ArtifactRef;
      held: ArtifactRef | null;
      error: string;
      stopFailure: string;
    }
) &
  TaskExecutionSummary;
export interface TaskExecutionControls {
  captureTaskExecutionBudget(
    input: AnyManagedTaskInput,
    previous: ArtifactRef | null,
  ): Promise<TaskExecutionBudget>;
  saveTaskExecutionCheckpoint(checkpoint: TaskExecutionCheckpoint): Promise<ArtifactRef>;
  loadTaskExecutionCheckpoint(
    initial: ManagedTaskInput,
    checkpoint: ArtifactRef,
  ): Promise<TaskExecutionCheckpoint & { stop: ArtifactRef }>;
  prepareTaskExecution(input: AnyManagedTaskInput): Promise<ArtifactRef>;
  findTaskExecutionCommand(
    input: AnyManagedTaskInput,
    command: PayloadReaderCommand,
  ): Promise<ReaderCommandAck | null>;
  interruptTaskExecution(
    input: AnyManagedTaskInput,
    command: PayloadReaderCommand,
    revision: number,
  ): Promise<ReaderCommandAck>;
  holdTaskExecution(
    input: AnyManagedTaskInput,
    progress: TaskExecutionProgress,
    stop: ArtifactRef,
    reason: string,
    command: ReaderCommandAck | null,
  ): Promise<{ status: 'held'; held: ArtifactRef } | TaskExecutionOutcome>;
  resumeTaskExecution(
    input: AnyManagedTaskInput,
    held: ArtifactRef,
    command: PayloadReaderCommand,
    revision: number,
  ): Promise<{ input: AnyManagedTaskInput; ack: ReaderCommandAck }>;
}

// An intent covers the operation kind and every exact parameter, including canonical paths.
export interface TaskAction {
  operationId: string;
  intentHash: string;
}

interface TaskActionImpact {
  scope: 'local' | 'external' | null;
  reversible: boolean | null;
  verifiable: boolean | null;
  materialChanges:
    | readonly (
        | 'goal'
        | 'acceptance'
        | 'compatibility'
        | 'data'
        | 'authority'
        | 'commitments'
        | 'cost'
        | 'risk'
      )[]
    | null;
}

interface TaskActionGrant {
  id: string;
  bindingHash: string;
  revision: number;
  // Half-open validity interval in the same trusted clock units as now.
  from: number;
  until: number;
  uses: 'once' | 'repeated';
  scope: { exact: string } | { fixedHash: string; directory: string };
}

export interface TaskActionTarget extends TaskAction {
  bindingHash: string;
  revision: number;
}

export interface TaskActionAttempt extends TaskActionTarget {
  grantId: string;
  uses: TaskActionGrant['uses'];
  outcome: 'admitted' | 'PASS' | 'FAIL' | 'UNKNOWN';
}

// Internal facts from the authority for this exact intent, never a model payload.
// The owner authenticates the original grant, resolves actual effects and verifies
// binding (owner, task, source/workspace, destination, registration and common rules).
export interface TaskActionFacts extends TaskAction {
  planned: readonly string[];
  impact: TaskActionImpact;
  cumulative: TaskActionImpact;
  criticalChecks: 'verified' | 'pending';
  bindingHash: string | null;
  revision: number;
  // Current requires proven ordering with stop/revision changes at the owner.
  control: 'current' | 'paused' | 'cancelled' | 'revoked' | 'unknown';
  boundary: 'within' | 'forbidden' | 'owner-only' | 'unknown';
  paths: readonly string[];
  allowedPaths: readonly ({ file: string } | { directory: string })[];
  // Hash of kind and all non-path parameters. Null unless only paths may vary.
  fixedHash: string | null;
  // Cost and available units after all applicable limits and reserves, supplied by the owner.
  remaining: number | null;
  cost: number;
  now: number;
  grant: TaskActionGrant | null;
  // Complete lookup across copies by original grant and operation, plus any
  // potentially related unresolved effects. Null if completeness is unproven.
  attempts: readonly TaskActionAttempt[] | null;
  // The owner verifies dependencies for this pair at the current decision.
  // Missing or conflicting evidence cannot release an unresolved effect.
  relations: readonly {
    previous: TaskActionTarget;
    current: TaskActionTarget;
    relation: 'independent' | 'dependent' | 'unknown';
  }[];
}

export interface TaskActionDecision {
  plan: 'planned' | 'deviation';
  critical: boolean;
  permission:
    'applicable' | 'missing' | 'boundary' | 'inactive' | 'mismatch' | 'spent' | 'reconcile';
  // Proposed pre-dispatch record only. The owner must recheck and atomically
  // persist it with consumption and stop ordering before a single sender acts.
  attempt: (TaskActionAttempt & { outcome: 'admitted' }) | null;
}
