import type { ProjectDescriptor } from './project.js';

export interface ArtifactRef {
  sha256: string;
  bytes: number;
}

export interface PreparationInput {
  schemaVersion: 1;
  taskId: string;
  project: ProjectDescriptor;
  hostId: string;
  owner: string;
  generation: number;
  revision: number;
  card: string;
}

export interface PreparationResult {
  status: 'prepared';
  manifest: ArtifactRef;
}

export interface PreparationActivities {
  prepareProject(input: PreparationInput): Promise<PreparationResult>;
}

export type TemplateApprovalAuthority = {
  socket: string;
  threadId: string;
  observerKey: string;
  publisherKey: string;
  journal: {
    sessionsRoot: string;
    path: string;
    uid: number;
    device: number;
    inode: number;
    prefix: ArtifactRef;
  };
};
export type TemplateCatalog = {
  path: string;
  commit: string;
  approval?: TemplateApprovalAuthority;
};

export type PrivateTlsFiles = {
  ca: string;
  cert: string;
  key: string;
};
export type TaskDispatchEndpoint = PrivateTlsFiles & {
  url: string;
  serverFingerprint: string;
  roleQueues?: Partial<Record<TaskDispatchRole, string>>;
};
export const taskDispatchRoles = [
  'ControlledReaderWorkflow',
  'ReviewWorkflow',
  'AuditWorkflow',
  'LocalAdmissionWorkflow',
  'FinalizationWorkflow',
] as const;
export type TaskDispatchRole = (typeof taskDispatchRoles)[number];

export function taskTemplateBlockStart(lines: readonly string[]): number {
  return lines.findIndex((line) => /^ {0,3}`{3}task-template(?:\s|$)/u.test(line));
}

export interface LocalProjectRegistration {
  preparedWorkflowVersion?: 2;
  taskBackend?: 'required';
  taskTemplates?: TemplateCatalog;
  taskDispatch?: TaskDispatchEndpoint;
  temporalReadTls?: PrivateTlsFiles;
  project: unknown;
  hostId: string;
  owner: string;
  generation: number;
  workspaceRoot: string;
  artifactRoot: string;
  commands: Record<
    string,
    {
      executable: string;
      args: readonly string[];
      timeoutMs?: number;
      definitionFiles?: readonly string[];
    }
  >;
}
