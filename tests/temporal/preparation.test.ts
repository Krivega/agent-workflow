import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@temporalio/client';
import type { NativeConnection } from '@temporalio/worker';
import type { PreparationInput } from '../../src/contracts/preparation.js';
import { preparationActivities } from '../../src/activities/preparation.js';
import { artifactStore } from '../../src/adapters/artifacts/files.js';
import { startPreparation } from '../../src/client/preparation.js';
import { bindTaskBackendClient } from '../../src/client/taskBackend.js';
import { createPreparationWorker } from '../../src/worker/host.js';
import { PreparationWorkflow } from '../../src/workflows/preparation.js';
import {
  captureRegistration,
  resolveRegisteredCommands,
  implicitNodeDefinition,
} from '../../src/adapters/project/preparation.js';

const sdk = vi.hoisted(() => ({
  prepareProject: vi.fn(),
  setHandler: vi.fn(),
  createWorker: vi.fn(),
}));
vi.mock('@temporalio/workflow', () => ({
  defineQuery: (name: string) => name,
  proxyActivities: () => ({ prepareProject: sdk.prepareProject }),
  setHandler: sdk.setHandler,
}));
vi.mock('@temporalio/worker', () => ({ Worker: { create: sdk.createWorker } }));

const roots: string[] = [];
const project = {
  schemaVersion: 1 as const,
  projectId: 'neutral',
  workspaceId: 'main',
  rules: ['RULES.md'],
  cardRoot: 'tasks',
  roles: [{ id: 'reviewer', profile: 'reviewer.md' }],
  checks: ['syntax'],
};
const input: PreparationInput = {
  schemaVersion: 1,
  taskId: 'one',
  project,
  hostId: 'mac',
  owner: 'user',
  generation: 1,
  revision: 1,
  card: 'tasks/one.md',
};
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aw-prepare-')));
  roots.push(root);
  mkdirSync(join(root, 'tasks'));
  writeFileSync(join(root, 'tasks/one.md'), 'Task');
  writeFileSync(join(root, 'RULES.md'), 'Rules');
  writeFileSync(join(root, 'reviewer.md'), 'Profile');
  return {
    project,
    hostId: 'mac',
    owner: 'user',
    generation: 1,
    workspaceRoot: root,
    artifactRoot: join(root, 'artifacts'),
    commands: { syntax: { executable: 'node', args: ['--check', 'main.js'] } },
  };
}
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('project preparation Activity', () => {
  it('captures project, command objects and argument arrays without changing scalar paths', async () => {
    const registration = { ...fixture(), project: structuredClone(project) };
    const captured = captureRegistration(registration);
    const activities = preparationActivities(registration);
    registration.commands.syntax.executable = '';
    registration.commands.syntax.args.push('changed');
    registration.project.rules.push('not-registered');
    expect(captured.workspaceRoot).toBe(registration.workspaceRoot);
    expect(captured.commands.syntax!.args).toEqual(['--check', 'main.js']);
    expect((await activities.prepareProject(input)).status).toBe('prepared');
    expect(() => captureRegistration({ ...registration, taskBackend: 'other' as never })).toThrow(
      'backend-registration-invalid',
    );
  });
  it('binds exact bytes without starting checks or any model', async () => {
    const registration = fixture();
    const activities = preparationActivities(registration);
    const result = await activities.prepareProject(input);
    expect(await activities.prepareProject(input)).toEqual(result);
    expect(result.status).toBe('prepared');
    const manifest = JSON.parse(
      artifactStore(registration.artifactRoot).read(result.manifest).toString(),
    ) as { input: PreparationInput; inputs: { path: string; sha256: string }[] };
    expect(manifest.input).toEqual(input);
    expect(manifest.inputs.map((ref) => ref.path)).toEqual([
      'RULES.md',
      'reviewer.md',
      'tasks/one.md',
    ]);
    writeFileSync(join(registration.workspaceRoot, 'RULES.md'), 'Changed');
    const changed = await activities.prepareProject(input);
    expect(changed.manifest).not.toEqual(result.manifest);
    expect(artifactStore(registration.artifactRoot).read(result.manifest).toString()).toContain(
      'preparation',
    );
  });
  it('fails before publishing when any required input is absent', async () => {
    const registration = fixture();
    rmSync(join(registration.workspaceRoot, 'reviewer.md'));
    await expect(preparationActivities(registration).prepareProject(input)).rejects.toThrow(
      'ENOENT',
    );
    expect(readdirSync(registration.artifactRoot)).toEqual([]);
  });
  it('rejects commands outside the trusted local registry', async () => {
    const registration = fixture();
    await expect(
      preparationActivities({ ...registration, commands: {} }).prepareProject(input),
    ).rejects.toThrow('unregistered-check');
    for (const command of [
      { executable: '', args: [] },
      { executable: 'node', args: null },
    ]) {
      await expect(
        preparationActivities({
          ...registration,
          commands: { syntax: command },
        } as unknown as typeof registration).prepareProject(input),
      ).rejects.toThrow('invalid-registered-command');
    }
  });
  it('prepares the real game descriptor through the same contract', () => {
    const descriptor = JSON.parse(
      readFileSync(new URL('../../project/temporal.json', import.meta.url), 'utf8'),
    ) as unknown;
    const registration = fixture();
    expect(() => preparationActivities({ ...registration, project: descriptor })).not.toThrow();
  });
});

describe('Temporal preparation boundary', () => {
  it('delegates only external preparation and exposes the accepted input', async () => {
    const result = { status: 'prepared', manifest: { sha256: 'a'.repeat(64), bytes: 1 } };
    sdk.prepareProject.mockResolvedValue(result);
    expect(await PreparationWorkflow(input)).toEqual(result);
    const handler = sdk.setHandler.mock.calls[0]![1] as () => PreparationInput;
    expect(handler()).toEqual(input);
    expect(sdk.prepareProject).toHaveBeenCalledWith(input);
  });
  it('starts with explicit ID policies and checks reuse against the accepted input', async () => {
    const query = vi.fn().mockResolvedValue(input);
    const handle = { query };
    const start = vi.fn().mockResolvedValue(handle);
    const client = { workflow: { start } } as unknown as Client;
    bindTaskBackendClient(client, fixture());
    expect(await startPreparation(client, input, 'local')).toBe(handle);
    expect(start.mock.calls[0]![1]).toMatchObject({
      workflowId: 'aw/preparation/neutral/one',
      taskQueue: 'local',
    });
    query.mockResolvedValue({ ...input, revision: 2 });
    await expect(startPreparation(client, input, 'local')).rejects.toThrow(
      'preparation-start-conflict',
    );
  });
  it('registers only the local project with a bounded preparation Worker', async () => {
    const registration = fixture();
    sdk.createWorker.mockResolvedValue('worker');
    expect(
      await createPreparationWorker(
        {} as NativeConnection,
        'local',
        '/build/workflows.js',
        registration,
      ),
    ).toBe('worker');
    expect(sdk.createWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        taskQueue: 'local',
        workflowsPath: '/build/workflows.js',
        maxConcurrentActivityTaskExecutions: 1,
      }),
    );
  });
});

describe('registered check definitions', () => {
  it('recognizes direct Node scripts without treating options or arbitrary programs as file names', () => {
    expect(implicitNodeDefinition(process.execPath, ['./scripts/check.mjs', 'extra'])).toEqual([
      'scripts/check.mjs',
    ]);
    expect(implicitNodeDefinition('/usr/bin/env', ['node', 'check.js'])).toEqual(['check.js']);
    expect(implicitNodeDefinition('/usr/bin/env', [process.execPath, 'check.cjs'])).toEqual([
      'check.cjs',
    ]);
    expect(implicitNodeDefinition('env', [])).toEqual([]);
    expect(implicitNodeDefinition('other', ['check.js'])).toEqual([]);
    expect(implicitNodeDefinition('node', [])).toEqual([]);
    expect(implicitNodeDefinition('node', ['--require=check.js'])).toEqual([]);
    expect(implicitNodeDefinition('node', ['file.txt'])).toEqual([]);
    for (const path of ['../check.js', '/check.js', './dir/../../check.js', '.git/hooks/check.js'])
      expect(() => implicitNodeDefinition('node', [path])).toThrow();
  });
  it('retains declared paths for direct commands and rejects ambiguous declarations', () => {
    const f = fixture();
    const resolve = (definitionFiles: unknown) =>
      resolveRegisteredCommands(
        {
          ...f,
          commands: {
            syntax: { ...f.commands.syntax, definitionFiles: definitionFiles as string[] },
          },
        },
        ['syntax'],
      ).syntax!;
    expect(resolveRegisteredCommands(f, ['syntax']).syntax).not.toHaveProperty('definitionFiles');
    expect(resolve(['checks/rules.js']).definitionFiles).toEqual(['checks/rules.js']);
    for (const files of [
      null,
      [],
      'rules.js',
      ['a', 'a'],
      ['../rules.js'],
      ['/rules.js'],
      ['.git/config'],
    ])
      expect(() => resolve(files)).toThrow();
  });

  it('pins Yarn itself, the root manifest and declared delegates for direct and env launches', () => {
    const f = fixture();
    const yarn = join(f.workspaceRoot, 'yarn.js');
    writeFileSync(yarn, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    const alias = join(f.workspaceRoot, 'tool');
    symlinkSync(yarn, alias);
    const resolve = (executable: string, args: string[], definitionFiles?: string[]) =>
      resolveRegisteredCommands(
        {
          ...f,
          commands: {
            syntax: { executable, args, ...(definitionFiles ? { definitionFiles } : {}) },
          },
        },
        ['syntax'],
      ).syntax!;
    expect(resolve(alias, ['validate'])).toMatchObject({
      executable: yarn,
      args: ['validate'],
      definitionFiles: ['package.json'],
      packageScript: 'validate',
    });
    const explicit = resolve(
      '/usr/bin/env',
      [yarn, 'run', 'verify:all'],
      ['scripts/check.mjs', 'package.json'],
    );
    expect(explicit).toMatchObject({
      executable: yarn,
      args: ['run', 'verify:all'],
      definitionFiles: ['package.json', 'scripts/check.mjs'],
      packageScript: 'verify:all',
    });
    expect(explicit).toEqual(resolve(yarn, ['run', 'verify:all'], ['scripts/check.mjs']));
    symlinkSync(yarn, join(f.workspaceRoot, 'yarn'));
    vi.stubEnv('PATH', f.workspaceRoot + delimiter + process.env.PATH);
    const installed = resolve('yarn', ['validate']);
    expect(installed.executable).toBe(yarn);
    expect(resolve('/usr/bin/env', ['yarn', 'validate'])).toEqual(installed);
    expect(resolve('/usr/bin/env', ['./local-helper']).args).toEqual(['./local-helper']);
    expect(() => resolve('/usr/bin/env', ['./yarn', 'validate'])).toThrow(
      'task-yarn-command-unsupported',
    );
    const wrapper = join(f.workspaceRoot, 'env');
    writeFileSync(wrapper, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    expect(() => resolve(wrapper, [yarn, 'validate'])).toThrow('task-yarn-command-unsupported');
    const named = join(f.workspaceRoot, 'yarnpkg');
    symlinkSync(process.execPath, named);
    expect(resolve(named, ['validate']).packageScript).toBe('validate');
    for (const args of [
      [],
      ['run'],
      ['install'],
      ['run', '--cwd'],
      ['validate', '--cwd', 'elsewhere'],
      ['--cwd', 'elsewhere', 'run', 'validate'],
    ])
      expect(() => resolve(yarn, args)).toThrow('task-yarn-command-unsupported');
    for (const [bin, args] of [
      ['/usr/bin/env', ['FLAG=true', yarn, 'validate']],
      ['/usr/bin/env', ['-S', 'yarn validate']],
      [process.execPath, [yarn, 'validate']],
    ] as const)
      expect(() => resolve(bin, [...args])).toThrow('task-yarn-command-unsupported');
  });
});
