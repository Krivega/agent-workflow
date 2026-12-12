import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { taskBackendHome } from '../src/adapters/project/taskBackend.js';
import { digest } from '../src/adapters/artifacts/files.js';
import type { PreparationInput } from '../src/contracts/preparation.js';

export function declareBackendFixture(workspace: string) {
  const bytes = JSON.stringify({ schemaVersion: 1, required: true });
  writeFileSync(join(workspace, '.agent-workflow-backend.json'), bytes);
  writeFileSync(join(dirname(taskBackendHome(workspace)), 'agent-workflow-backend.json'), bytes);
}

export function pinBackendFixture(
  workspace: string,
  path: string,
  config: object,
  input: PreparationInput,
  newTasks = 'temporal',
) {
  declareBackendFixture(workspace);
  const home = taskBackendHome(workspace);
  mkdirSync(home, { recursive: true });
  const bytes = Buffer.from(JSON.stringify(config));
  writeFileSync(path, bytes, { mode: 0o600 });
  const policy = join(home, 'backend-policy.json');
  writeFileSync(
    policy,
    JSON.stringify({
      schemaVersion: 3,
      newTasks,
      startAdmission: 'task-start-admission/1',
      bindings: [
        {
          projectId: input.project.projectId,
          workspaceId: input.project.workspaceId,
          workspaceRoot: workspace,
          taskId: input.taskId,
          card: input.card,
          registration: { path, sha256: digest(bytes), bytes: bytes.length },
        },
      ],
    }),
  );
  chmodSync(policy, 0o600);
}
