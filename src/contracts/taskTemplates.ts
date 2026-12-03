import type { HumanManagedTaskInput } from './localTask.js';
import type { ArtifactRef, TemplateCatalog } from './preparation.js';
import type { ReviewInput } from './review.js';

export type TemplateVersion = { name: string; version: number };

export type TemplateAssignment = { role: string; task: string };
export type TemplateCriterion = { id: string; text: string };
export type TemplateStepChoice = { id: string; enabled: boolean; reason: string };

export type TemplateSelection = {
  template: TemplateVersion;
  route?: TemplateVersion;
  assignments: TemplateAssignment[];
  checks: string[];
  criteria: TemplateCriterion[];
  steps: TemplateStepChoice[];
};

export type TemplateDefinition = TemplateVersion & {
  schemaVersion: 1;
  projectId: string;
  routes: { default: TemplateVersion; alternatives: TemplateVersion[] };
  assignments: (TemplateAssignment & { allowedTasks: string[] })[];
  checks: string[];
  criteria: TemplateCriterion[];
};

export type RouteOutput = { name: string; kind: string; version: number };
export type RouteInput = RouteOutput & { step: string };
export type RouteStep = {
  id: string;
  role: string;
  phase: 'planning' | 'acceptance';
  task: string;
  optional: boolean;
  outputs: RouteOutput[];
  inputs: RouteInput[];
};

export type RouteDefinition = TemplateVersion & {
  schemaVersion: 1;
  projectId: string;
  steps: RouteStep[];
};

export type FieldProvenance<T> = {
  source: 'template' | 'card';
  initial: T | null;
  effective: T;
};

export interface ResolvedTaskTemplate {
  template: TemplateVersion;
  route: TemplateVersion;
  routeSelection: FieldProvenance<TemplateVersion>;
  assignments: FieldProvenance<TemplateAssignment>[];
  checks: FieldProvenance<string>[];
  criteria: FieldProvenance<TemplateCriterion>[];
  steps: (RouteStep & { profile: string; source: 'route' })[];
  choices: (TemplateStepChoice & {
    source: 'card' | 'route';
    initial: true;
    affectedSteps: string[];
  })[];
}

export interface PreparedTaskTemplate extends ResolvedTaskTemplate {
  schemaVersion: 1;
  kind: 'prepared-task-template';
  target: {
    projectId: string;
    workspaceId: string;
    hostId: string;
    owner: string;
    generation: number;
    taskId: string;
    revision: number;
    card: string;
    content: ArtifactRef;
  };
  catalog: TemplateCatalog;
  definitions: { template: ArtifactRef; route: ArtifactRef };
}

export interface TaskTemplateRouteBinding {
  schemaVersion: 1;
  prepared: ArtifactRef;
  approval: ArtifactRef;
  previewDigest: string;
}

export interface TaskRouteRun {
  workflowId: string;
  runId: string;
  projectId: string;
  workspaceId: string;
  taskId: string;
  generation: number;
  revision: number;
  attempt: number;
  prepared: ArtifactRef;
}

export interface TaskRouteProducedOutput {
  output: RouteOutput;
  content: ArtifactRef;
}

export interface TaskRouteStoredOutput extends TaskRouteProducedOutput {
  schemaVersion: 1;
  kind: 'task-route-output';
  run: TaskRouteRun;
  step: string;
  manifest: ArtifactRef;
}

export interface TaskTemplateRouteActivities {
  loadTaskTemplateRoute(input: HumanManagedTaskInput, run: TaskRouteRun): Promise<RouteStep[]>;
  readTaskTemplatePlanning(
    input: HumanManagedTaskInput,
    run: TaskRouteRun,
  ): Promise<TaskRouteStoredOutput[]>;
  prepareTaskTemplateStep(
    input: HumanManagedTaskInput,
    run: TaskRouteRun,
    step: string,
    base: ReviewInput,
    outputs: readonly TaskRouteStoredOutput[],
  ): Promise<ReviewInput>;
  verifyTaskTemplateStepOutput(
    input: HumanManagedTaskInput,
    run: TaskRouteRun,
    step: string,
    output: TaskRouteStoredOutput,
  ): Promise<void>;
  recoverTaskTemplateStep(
    input: HumanManagedTaskInput,
    run: TaskRouteRun,
    step: string,
  ): Promise<TaskRouteStoredOutput[] | null>;
  finishTaskTemplateStep(
    input: HumanManagedTaskInput,
    run: TaskRouteRun,
    step: string,
    review: ReviewInput,
    manifest: ArtifactRef,
  ): Promise<TaskRouteStoredOutput[]>;
}

export interface TemplatedTaskStart {
  schemaVersion: 1;
  kind: 'templated-task-start';
  input: HumanManagedTaskInput;
  result: ArtifactRef;
}
