import { execFileSync } from 'node:child_process';
import * as child from 'node:child_process';
import * as fs from 'node:fs';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerHostTask } from '../../src/worker/hostTaskRegistration.js';
import { declareBackendFixture } from '../backendPolicyFixture.js';
import * as files from '../../src/adapters/artifacts/files.js';
import {
  scopedTaskPolicy,
  checkTaskPolicyExtension,
  listTemporalTaskIds,
  prepareBackendInventory,
  privateBackendFileOwner,
  requireLegacyCardBackend,
  requireTaskBackend,
  requireTaskBackendBinding,
  reserveTaskBackendOnHost as reserveTaskBackend,
  reserveTaskBackend as reserveByPolicy,
  refuseUnroutedBackendConsumer,
  taskBackendHome,
  taskBackendGuard,
  taskBackendPolicy,
  type TaskBackendAssignment,
  type TaskBackendAssignmentV2,
} from '../../src/adapters/project/taskBackend.js';
import type { TaskStartAdmissionContext } from '../../src/contracts/taskStartAdmission.js';
import { reserveThroughTaskDispatch } from '../../src/adapters/project/taskDispatchTransport.js';

vi.mock('node:fs', { spy: true });
vi.mock('node:child_process', { spy: true });
const realFs = await vi.importActual<typeof fs>('node:fs');
const realChild = await vi.importActual<typeof child>('node:child_process');
const roots: string[] = [];
it('accepts a group-read policy only below root-owned non-writable parents', () => {
  expect(privateBackendFileOwner('/sealed-policy.json', { uid: 0, mode: 0o440 })).toBe(true);
  expect(privateBackendFileOwner('/usr/share/sealed-policy.json', { uid: 0, mode: 0o440 })).toBe(
    true,
  );
  expect(privateBackendFileOwner('/sealed-policy.json', { uid: 0, mode: 0o460 })).toBe(false);
  const writable = realpathSync(mkdtempSync(join(tmpdir(), 'aw-policy-parent-')));
  roots.push(writable);
  chmodSync(writable, 0o770);
  expect(
    privateBackendFileOwner(join(writable, 'sealed-policy.json'), { uid: 0, mode: 0o440 }),
  ).toBe(false);
});
it('creates an inventory with group-read access under a protected shared home', () => {
  const { root } = fixture();
  const home = join(root, 'shared');
  const parent = join(home, 'backend-starts');
  const project = join(parent, 'project');
  const templateInventory = join(home, 'template-versions');
  mkdirSync(parent, { recursive: true, mode: 0o750 });
  chmodSync(home, 0o3770);
  const realStat = realFs.lstatSync;
  const protectedPaths = new Set([home, parent, project, templateInventory]);
  const stat = vi.spyOn(fs, 'lstatSync').mockImplementation(((
    path: fs.PathLike,
    ...args: unknown[]
  ) => {
    const observed = Reflect.apply(realStat, fs, [path, ...args]) as fs.Stats | undefined;
    if (observed && protectedPaths.has(String(path))) observed.uid = 0;
    return observed;
  }) as typeof fs.lstatSync);
  try {
    expect(prepareBackendInventory(home, templateInventory)).toBe(0o640);
    expect(prepareBackendInventory(home, project)).toBe(0o640);
    expect(prepareBackendInventory(home, project)).toBe(0o640);
    expect(realStat(project).mode & 0o777).toBe(0o750);
    chmodSync(parent, 0o770);
    expect(() => prepareBackendInventory(home, project)).toThrow('backend-inventory-protection');
  } finally {
    stat.mockRestore();
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aw-backend-')));
  roots.push(root);
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const home = taskBackendHome(root);
  function policy(newTasks = 'temporal') {
    declareBackendFixture(root);
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'backend-policy.json'),
      JSON.stringify({ schemaVersion: 1, newTasks }),
    );
  }
  const card = 'tasks/one.md';
  const alternate = 'tasks/two.md';
  mkdirSync(join(root, 'tasks'));
  writeFileSync(join(root, card), 'Initial card');
  writeFileSync(join(root, alternate), 'Alternate card');
  writeFileSync(join(root, 'tasks/renamed.md'), 'Initial card');
  const row: TaskBackendAssignment = {
    schemaVersion: 1,
    projectId: 'project',
    taskId: 'task',
    backend: 'legacy',
    cardName: 'one.md',
    origin: files.digest('Initial card'),
  };
  function registration(projectId: string) {
    return {
      registration: {
        workspaceRoot: root,
        project: {
          schemaVersion: 1,
          projectId,
          workspaceId: 'main',
          rules: ['rules.md'],
          cardRoot: 'tasks',
          roles: [{ id: 'reviewer', profile: 'reviewer.md' }],
          checks: ['validate'],
        },
      },
    };
  }
  function qualify(
    targets = [{ projectId: row.projectId, taskId: row.taskId, card }],
    endpoint?: object,
  ) {
    policy();
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'aw-backend-pin-')));
    roots.push(directory);
    const bindings = targets.map((target) => {
      const current = registration(target.projectId);
      const contents = Buffer.from(
        JSON.stringify({
          ...current,
          registration: {
            ...current.registration,
            ...(endpoint === undefined ? {} : { taskDispatch: endpoint }),
          },
        }),
      );
      const path = join(directory, target.projectId + '.json');
      writeFileSync(path, contents, { mode: 0o600 });
      return {
        ...target,
        workspaceId: 'main',
        workspaceRoot: root,
        registration: { path, sha256: files.digest(contents), bytes: contents.length },
      };
    });
    const declaration = join(home, 'backend-policy.json');
    writeFileSync(
      declaration,
      JSON.stringify({
        schemaVersion: 3,
        newTasks: 'temporal',
        bindings,
      }),
    );
    chmodSync(declaration, 0o600);
  }
  return {
    root,
    home,
    row,
    policy,
    qualify,
    registration,
    card,
    alternate,
    path: join(home, 'backend-assignments/project/task.json'),
  };
}
it('uses the pinned synchronous reservation bridge and retains original v1 bytes', () => {
  const f = fixture();
  const endpoint = {
    url: 'https://localhost:7443/',
    ca: '/private/fixture/ca',
    cert: '/private/fixture/cert',
    key: '/private/fixture/key',
    serverFingerprint: 'a'.repeat(64),
  };
  const value = { ...f.row, backend: 'temporal' as const };
  f.qualify(undefined, endpoint);
  const realExec = realChild.execFileSync;
  const exec = vi.spyOn(child, 'execFileSync').mockImplementation(((
    binary: string,
    ...args: unknown[]
  ) => {
    if (binary !== process.execPath)
      return Reflect.apply(realExec, child, [binary, ...args]) as Buffer;
    return JSON.stringify({ receipt: value });
  }) as typeof child.execFileSync);
  try {
    expect(reserveByPolicy(f.root, value, { card: f.card })).toEqual(value);
    expect(exec).toHaveBeenCalledWith(
      process.execPath,
      expect.arrayContaining(['--eval']),
      expect.objectContaining({
        input: JSON.stringify({ endpoint, value: { card: f.card, assignment: value } }),
      }),
    );
    expect(existsSync(f.path)).toBe(false);
    reserveTaskBackend(f.root, value, { card: f.card });
    expect(reserveByPolicy(f.root, value)).toEqual(value);
    expect(() => reserveByPolicy(f.root, { ...value, origin: '0'.repeat(64) })).toThrow(
      'backend-assignment-conflict',
    );
    exec.mockReturnValueOnce(JSON.stringify({ error: 'task-dispatch-not-authorized' }));
    expect(() => reserveThroughTaskDispatch(endpoint, {})).toThrow('task-dispatch-not-authorized');
    exec.mockImplementationOnce(() => {
      throw new Error('bridge interrupted');
    });
    expect(() => reserveThroughTaskDispatch(endpoint, {})).toThrow(
      'task-dispatch-reservation-unknown',
    );
  } finally {
    exec.mockRestore();
  }
});

it('refuses a first bound reservation when its trusted registration has no sender', () => {
  const f = fixture();
  f.qualify();
  const v1 = { ...f.row, backend: 'temporal' as const };
  const v2: TaskBackendAssignmentV2 = {
    ...v1,
    schemaVersion: 2,
    startAdmission: { sha256: 'a'.repeat(64), bytes: 1 },
  };
  expect(() => reserveByPolicy(f.root, v1, { card: f.card })).toThrow(
    'task-dispatch-not-configured',
  );
  const preparation = { card: f.card } as TaskStartAdmissionContext['preparation'];
  const context = {
    preparation,
    registration: { workspaceRoot: f.root },
  } as TaskStartAdmissionContext;
  expect(() => reserveByPolicy(f.root, v2, context)).toThrow('task-dispatch-not-configured');
  mkdirSync(dirname(f.path), { recursive: true });
  writeFileSync(f.path, JSON.stringify(v2));
  expect(() => reserveByPolicy(f.root, v2, context)).toThrow('task-start-policy-required');
});
describe('immutable task backend assignment', () => {
  it('lists canonical Temporal assignments only for the registered project and route', () => {
    const f = fixture();
    f.qualify();
    const route = { address: 'localhost:7233', namespace: 'default', taskQueue: 'tasks' };
    const list = () => listTemporalTaskIds(f.root, 'project', route);
    expect(list()).toEqual([]);
    reserveTaskBackend(f.root, f.row, { card: f.card });
    expect(list()).toEqual([]);
    const row = {
      schemaVersion: 2,
      projectId: 'project',
      taskId: 'task',
      backend: 'temporal',
      cardName: 'one.md',
      origin: f.row.origin,
      startAdmission: { sha256: 'b'.repeat(64), bytes: 1 },
    };
    writeFileSync(f.path, JSON.stringify(row));
    expect(list()).toEqual([]);
    for (const changed of [
      { address: 'other' },
      { namespace: 'other' },
      { taskQueue: 'other' },
      {},
    ]) {
      writeFileSync(f.path, JSON.stringify({ ...row, route: { ...route, ...changed } }));
      expect(list()).toEqual(Object.keys(changed).length ? [] : ['task']);
    }
    renameSync(f.path, join(dirname(f.path), 'wrong.json'));
    expect(list).toThrow('backend-assignment-location');
  });
  it.each([
    'backend-registrations',
    '../agent-workflow-preparations',
    'backend-assignments',
    'backend-preparations',
  ])('requires policy even if only %s survives as a broken link', (name) => {
    const f = fixture();
    mkdirSync(f.home);
    const path = join(f.home, name);
    symlinkSync('missing', path);
    const guard = taskBackendGuard(f.root);
    expect(() => taskBackendPolicy(f.root)).toThrow('backend-policy-required');
    expect(() => requireLegacyCardBackend(f.root, 'project', f.card)).toThrow(
      'backend-policy-required',
    );
    expect(() => refuseUnroutedBackendConsumer(f.root)).toThrow('backend-policy-required');
    expect(() => guard.assert()).toThrow('backend-policy-required');
    unlinkSync(path);
    expect(() => guard.assert()).toThrow('backend-policy-required');
  });
  it('requires an activation declaration and retains either declaration after losing the ledger', () => {
    const f = fixture();
    mkdirSync(f.home);
    writeFileSync(
      join(f.home, 'backend-policy.json'),
      JSON.stringify({ schemaVersion: 1, newTasks: 'temporal' }),
    );
    expect(() => taskBackendPolicy(f.root)).toThrow('backend-activation-required');
    f.policy();
    unlinkSync(join(f.root, '.agent-workflow-backend.json'));
    expect(taskBackendPolicy(f.root)).toMatchObject({ newTasks: 'temporal' });
    rmSync(f.home, { recursive: true });
    expect(() => taskBackendPolicy(f.root)).toThrow('backend-policy-required');
    unlinkSync(join(dirname(f.home), 'agent-workflow-backend.json'));
    writeFileSync(
      join(f.root, '.agent-workflow-backend.json'),
      JSON.stringify({ schemaVersion: 1, required: true }),
    );
    renameSync(join(f.root, '.git'), join(f.root, '.git-lost'));
    expect(() => taskBackendPolicy(f.root)).toThrow('backend-policy-required');
  });
  it('never falls back after observing activation, including a required restart after losing both declarations', () => {
    const f = fixture();
    f.qualify();
    reserveTaskBackend(f.root, f.row, { card: f.card });
    const guard = taskBackendGuard(f.root);
    expect(guard.require('project', 'task', 'legacy', 'legacy')).toEqual(f.row);
    rmSync(f.home, { recursive: true });
    unlinkSync(join(f.root, '.agent-workflow-backend.json'));
    unlinkSync(join(dirname(f.home), 'agent-workflow-backend.json'));
    expect(() => guard.require('project', 'task', 'legacy', 'legacy')).toThrow(
      'backend-policy-required',
    );
    expect(() =>
      taskBackendGuard(f.root, true).require('project', 'task', 'legacy', 'legacy'),
    ).toThrow('backend-policy-required');
  });
  it('rechecks the original workspace alias and rejects a Git root acquired after binding', () => {
    const f = fixture(),
      other = fixture();
    const alias = join(f.root, 'alias');
    symlinkSync(f.root, alias);
    const guard = taskBackendGuard(alias);
    unlinkSync(alias);
    symlinkSync(other.root, alias);
    expect(() => guard.assert()).toThrow('backend-workspace-changed');
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'aw-unbound-git-')));
    roots.push(plain);
    const unconfigured = taskBackendGuard(plain);
    execFileSync('git', ['init', '--quiet'], { cwd: plain });
    expect(() => unconfigured.assert()).toThrow('backend-git-root-changed');
  });
  it.each([
    { schemaVersion: 2, required: true },
    { schemaVersion: 1, required: false },
    { schemaVersion: 1, required: true, extra: true },
  ])('rejects an invalid declaration %j', (value) => {
    const f = fixture();
    f.policy();
    writeFileSync(join(f.root, '.agent-workflow-backend.json'), JSON.stringify(value));
    expect(() => taskBackendPolicy(f.root)).toThrow();
  });
  it('rejects linked declarations instead of treating them as missing', () => {
    const f = fixture();
    f.policy();
    const marker = join(f.root, '.agent-workflow-backend.json');
    linkSync(marker, join(f.root, 'linked-declaration'));
    expect(() => taskBackendPolicy(f.root)).toThrow('backend-declaration-linked');
  });
  it('keeps an unconfigured project unchanged, including non-Git qualification roots', () => {
    const f = fixture();
    expect(taskBackendPolicy(f.root)).toBeNull();
    expect(requireTaskBackend(f.root, 'project', 'task', 'temporal', 'sdk')).toBeNull();
    expect(() => requireLegacyCardBackend(f.root, 'project', 'one.md')).not.toThrow();
    expect(() => refuseUnroutedBackendConsumer(f.root)).not.toThrow();
    expect(existsSync(f.home)).toBe(false);
    const plain = join(f.root, 'plain');
    mkdirSync(plain);
    expect(taskBackendPolicy(plain)).toBeNull();
  });
  it('never reclassifies an inventoried old task after changing the new-task default', () => {
    const f = fixture();
    f.qualify();
    reserveTaskBackend(f.root, f.row, { card: f.card });
    const bytes = readFileSync(f.path);
    expect(
      requireTaskBackend(f.root, 'project', 'task', 'legacy', 'legacy', 'verifying/one.md'),
    ).toEqual(f.row);
    expect(() => requireTaskBackend(f.root, 'project', 'task', 'temporal', 'sdk')).toThrow(
      'backend-route-conflict',
    );
    f.policy('blocked');
    expect(requireTaskBackend(f.root, 'project', 'task', 'legacy', 'legacy')).toEqual(f.row);
    expect(readFileSync(f.path).equals(bytes)).toBe(true);
    expect(reserveTaskBackend(f.root, f.row)).toEqual(f.row);
    expect(() => reserveTaskBackend(f.root, { ...f.row, backend: 'temporal' })).toThrow(
      'backend-assignment-conflict',
    );
  });
  it('refuses missing assignments and unknown consumers before creating state', () => {
    const f = fixture();
    f.policy();
    expect(() => requireTaskBackend(f.root, 'project', 'task', 'legacy', 'legacy')).toThrow(
      'backend-assignment-required',
    );
    expect(() => requireLegacyCardBackend(f.root, 'project', 'one.md')).toThrow(
      'backend-assignment-required',
    );
    expect(() =>
      requireTaskBackend(f.root, 'project', 'task', 'legacy', 'foreign' as never),
    ).toThrow('backend-consumer-unknown');
    expect(() => refuseUnroutedBackendConsumer(f.root)).toThrow('backend-consumer-not-qualified');
    expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  });
  it('does not interpret a lost policy as permission to switch an assigned task', () => {
    const f = fixture();
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, JSON.stringify(f.row));
    expect(() => taskBackendPolicy(f.root)).toThrow('backend-policy-required');
  });
  it.each([
    { schemaVersion: 2, newTasks: 'temporal' },
    { schemaVersion: 1, newTasks: 'legacy' },
    { schemaVersion: 1, newTasks: 'temporal', extra: true },
  ])('fails closed on unknown policy %j', (policy) => {
    const f = fixture();
    f.policy();
    writeFileSync(join(f.home, 'backend-policy.json'), JSON.stringify(policy));
    expect(() => taskBackendPolicy(f.root)).toThrow();
  });
  it('rejects linked and dangling policy files', () => {
    const f = fixture();
    f.policy();
    const path = join(f.home, 'backend-policy.json');
    linkSync(path, join(f.home, 'other'));
    expect(() => taskBackendPolicy(f.root)).toThrow('backend-policy-linked');
    unlinkSync(path);
    symlinkSync(join(f.home, 'missing'), path);
    expect(() => taskBackendPolicy(f.root)).toThrow();
  });
  it('rejects the same card or original source copied under another task ID', () => {
    const f = fixture();
    f.qualify([
      { projectId: 'project', taskId: 'task', card: f.card },
      { projectId: 'project', taskId: 'clone', card: f.card },
    ]);
    reserveTaskBackend(f.root, f.row, { card: f.card });
    expect(() =>
      reserveTaskBackend(f.root, { ...f.row, taskId: 'clone' }, { card: f.card }),
    ).toThrow('backend-task-alias');
    f.qualify([
      { projectId: 'project', taskId: 'task', card: f.card },
      { projectId: 'project', taskId: 'clone', card: 'tasks/renamed.md' },
    ]);
    expect(() =>
      reserveTaskBackend(
        f.root,
        { ...f.row, taskId: 'clone', cardName: 'renamed.md' },
        { card: 'tasks/renamed.md' },
      ),
    ).toThrow('backend-task-alias');
    expect(existsSync(join(f.home, 'backend-assignments/project/assignment-lock'))).toBe(false);
    expect(() =>
      requireTaskBackend(f.root, 'project', 'task', 'legacy', 'legacy', 'other.md'),
    ).toThrow('backend-card-conflict');
  });
  it('allows distinct new tasks and preserves project isolation', () => {
    const f = fixture();
    f.qualify([
      { projectId: 'project', taskId: 'task', card: f.card },
      { projectId: 'project', taskId: 'two', card: f.alternate },
      { projectId: 'other', taskId: 'task', card: f.card },
    ]);
    reserveTaskBackend(f.root, f.row, { card: f.card });
    const other = {
      ...f.row,
      taskId: 'two',
      backend: 'temporal' as const,
      cardName: 'two.md',
      origin: files.digest('Alternate card'),
    };
    reserveTaskBackend(f.root, other, { card: f.alternate });
    reserveTaskBackend(f.root, { ...f.row, projectId: 'other' }, { card: f.card });
    expect(requireTaskBackend(f.root, 'project', 'two', 'temporal', 'worker')).toEqual(other);
    expect(() => requireLegacyCardBackend(f.root, 'project', 'one.md')).not.toThrow();
    expect(() => requireLegacyCardBackend(f.root, 'project', 'missing.md')).toThrow(
      'backend-assignment-required',
    );
    expect(() => requireLegacyCardBackend(f.root, 'project', 'two.md')).toThrow(
      'backend-route-conflict',
    );
  });
  it('retains unknown publication locks and rejects malformed assignments', () => {
    const f = fixture();
    f.qualify();
    const directory = join(f.home, 'backend-assignments/project');
    mkdirSync(directory, { recursive: true });
    const lock = join(directory, 'assignment-lock');
    mkdirSync(lock);
    expect(() => reserveTaskBackend(f.root, f.row, { card: f.card })).toThrow('EEXIST');
    expect(existsSync(lock)).toBe(true);
    rmSync(lock, { recursive: true });
    expect(() => reserveTaskBackend(f.root, { ...f.row, origin: 'unknown' })).toThrow(
      'backend-origin-invalid',
    );
    expect(() => reserveTaskBackend(f.root, { ...f.row, backend: 'foreign' as never })).toThrow(
      'backend-assignment-invalid',
    );
    expect(() => reserveTaskBackend(f.root, { ...f.row, cardName: 'dir/one.md' })).toThrow(
      'backend-card-invalid',
    );
  });
  it('refuses corrupt, linked and misplaced records', () => {
    const f = fixture();
    f.qualify([
      { projectId: 'project', taskId: 'task', card: f.card },
      { projectId: 'project', taskId: 'two', card: f.alternate },
      { projectId: 'other', taskId: 'task', card: f.card },
    ]);
    reserveTaskBackend(f.root, f.row, { card: f.card });
    writeFileSync(f.path, JSON.stringify(f.row, null, 2));
    expect(() => requireTaskBackend(f.root, 'project', 'task', 'legacy', 'legacy')).toThrow(
      'backend-assignment-noncanonical',
    );
    writeFileSync(f.path, JSON.stringify(f.row));
    linkSync(f.path, join(f.home, 'linked'));
    expect(() => requireTaskBackend(f.root, 'project', 'task', 'legacy', 'legacy')).toThrow(
      'backend-assignment-linked',
    );
    unlinkSync(join(f.home, 'linked'));
    writeFileSync(f.path, JSON.stringify({ ...f.row, projectId: 'foreign' }));
    expect(() =>
      reserveTaskBackend(
        f.root,
        {
          ...f.row,
          taskId: 'two',
          cardName: 'two.md',
          origin: files.digest('Alternate card'),
        },
        { card: f.alternate },
      ),
    ).toThrow('backend-assignment-location');
    expect(() => requireTaskBackend(f.root, 'project', 'task', 'legacy', 'legacy')).toThrow(
      'backend-route-conflict',
    );
  });
  it('does not publish success after storage failure and releases only its own lock', () => {
    const f = fixture();
    f.qualify();
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementation((path, bytes) => {
      if (path === f.path) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      publish(path, bytes);
    });
    expect(() => reserveTaskBackend(f.root, f.row, { card: f.card })).toThrow('full');
    expect(existsSync(f.path)).toBe(false);
    expect(existsSync(join(f.home, 'backend-assignments/project/assignment-lock'))).toBe(false);
  });
  it('reconciles an exact publication whose completion was lost', () => {
    const f = fixture();
    f.qualify();
    const publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementation((path, bytes) => {
      publish(path, bytes);
      throw Object.assign(new Error('already published'), { code: 'EEXIST' });
    });
    expect(reserveTaskBackend(f.root, f.row, { card: f.card })).toEqual(f.row);
  });
  it('bounds Git discovery by the remaining monotonic deadline and refuses an expired budget', () => {
    const f = fixture();
    expect(taskBackendHome(f.root, performance.now() + 5000)).toBe(f.home);
    const options = vi.mocked(child.execFileSync).mock.calls.at(-1)?.[2];
    expect(options?.killSignal).toBe('SIGKILL');
    expect(options?.timeout).toBeGreaterThan(0);
    expect(options?.timeout).toBeLessThanOrEqual(5000);
    const calls = vi.mocked(child.execFileSync).mock.calls.length;
    expect(() => taskBackendHome(f.root, performance.now())).toThrow('backend-git-deadline');
    expect(child.execFileSync).toHaveBeenCalledTimes(calls);
  });
  it('rejects inherited Git redirection and does not hide discovery failures', () => {
    const f = fixture(),
      other = fixture();
    vi.stubEnv('GIT_DIR', join(other.root, '.git'));
    try {
      expect(taskBackendHome(f.root)).toBe(f.home);
    } finally {
      vi.unstubAllEnvs();
    }
    vi.stubEnv('PATH', '/no-git-here');
    try {
      expect(() => taskBackendPolicy(f.root)).toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'aw-no-git-')));
    roots.push(plain);
    expect(taskBackendPolicy(plain)).toBeNull();
    expect(() => taskBackendGuard(plain).assert()).not.toThrow();
  });
  it('retains the registered Git identity if its metadata disappears or is replaced', () => {
    const f = fixture();
    const guard = taskBackendGuard(f.root);
    expect(guard.require('project', 'task', 'legacy', 'legacy')).toBeNull();
    renameSync(join(f.root, '.git'), join(f.root, '.git-old'));
    expect(() => guard.assert()).toThrow('backend-git-root-changed');
    execFileSync('git', ['init', '--quiet'], { cwd: f.root });
    expect(() => guard.assert()).toThrow('backend-git-root-changed');
  });
  it('refuses a linked assignment directory before creating any descendant', () => {
    const f = fixture();
    const outside = join(f.root, 'outside');
    mkdirSync(outside);
    mkdirSync(f.home);
    symlinkSync(outside, join(f.home, 'backend-assignments'));
    expect(() => reserveTaskBackend(f.root, f.row)).toThrow('backend-parent-unsafe');
    expect(existsSync(join(outside, 'project'))).toBe(false);
  });
  it('does not confirm publication or remove a foreign lock after directory replacement', () => {
    const f = fixture();
    f.qualify();
    const publish = files.publishFile;
    const directory = join(f.home, 'backend-assignments/project');
    vi.spyOn(files, 'publishFile').mockImplementation((path, bytes) => {
      publish(path, bytes);
      if (path !== f.path) return;
      renameSync(directory, directory + '-old');
      mkdirSync(directory);
      writeFileSync(path, bytes);
      mkdirSync(join(directory, 'assignment-lock'));
    });
    expect(() => reserveTaskBackend(f.root, f.row, { card: f.card })).toThrow(
      'backend-root-changed',
    );
    expect(existsSync(join(directory, 'assignment-lock'))).toBe(true);
  });
});

describe('card-backed v1 reservations', () => {
  it('requires a real card for a new record and returns historical bytes without a new context', () => {
    const f = fixture();
    expect(() => reserveTaskBackend(f.root, f.row, { card: f.card })).toThrow(
      'backend-policy-required',
    );
    f.policy();
    expect(() => reserveTaskBackend(f.root, f.row, { card: f.card })).toThrow(
      'backend-registration-binding',
    );
    f.qualify([
      { projectId: 'project', taskId: 'task', card: f.card },
      { projectId: 'project', taskId: 'new-task', card: f.card },
    ]);
    expect(() => reserveTaskBackend(f.root, f.row)).toThrow('backend-card-context-required');
    expect(() =>
      reserveTaskBackend(f.root, { ...f.row, origin: files.digest('wrong') }, { card: f.card }),
    ).toThrow('backend-card-conflict');
    expect(existsSync(f.path)).toBe(false);
    const created = reserveTaskBackend(f.root, f.row, { card: f.card });
    const bytes = readFileSync(f.path);
    unlinkSync(join(f.root, f.card));
    expect(() =>
      reserveTaskBackend(f.root, { ...f.row, taskId: 'new-task' }, { card: f.card }),
    ).toThrow(/ENOENT/u);
    f.policy('blocked');
    expect(reserveTaskBackend(f.root, f.row)).toEqual(created);
    expect(readFileSync(f.path)).toEqual(bytes);
  });

  it('checks the full binding rather than the basename and preserves the assignment under policy change', () => {
    const f = fixture();
    f.policy();
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'aw-backend-pin-')));
    roots.push(directory);
    const config = f.registration(f.row.projectId);
    const bytes = Buffer.from(JSON.stringify(config));
    const registration = join(directory, 'registration.json');
    writeFileSync(registration, bytes, { mode: 0o600 });
    const binding = {
      workspaceRoot: f.root,
      workspaceId: 'main',
      projectId: f.row.projectId,
      taskId: f.row.taskId,
      card: f.card,
      registration: { path: registration, sha256: files.digest(bytes), bytes: bytes.length },
    };
    const policy = join(f.home, 'backend-policy.json');
    const writePolicy = (bindings = [binding]) => {
      writeFileSync(policy, JSON.stringify({ schemaVersion: 3, newTasks: 'temporal', bindings }));
      chmodSync(policy, 0o600);
    };
    writePolicy([binding, binding]);
    expect(() => taskBackendPolicy(f.root)).toThrow('backend-binding-duplicate');
    writePolicy();
    mkdirSync(join(f.root, 'other'));
    const substituted = 'other/one.md';
    writeFileSync(join(f.root, substituted), readFileSync(join(f.root, f.card)));
    expect(() => reserveTaskBackend(f.root, f.row, { card: substituted })).toThrow(
      'backend-registration-binding',
    );
    expect(existsSync(f.path)).toBe(false);
    writePolicy([{ ...binding, card: substituted }]);
    expect(() => reserveTaskBackend(f.root, f.row, { card: substituted })).toThrow(
      'card-outside-root',
    );
    expect(existsSync(f.path)).toBe(false);
    writePolicy();
    const publish = files.publishFile;
    const hook = vi.spyOn(files, 'publishFile');
    hook.mockImplementationOnce(() => {
      throw new Error('binding storage unavailable');
    });
    expect(() => reserveTaskBackend(f.root, f.row, { card: f.card })).toThrow(
      'binding storage unavailable',
    );
    expect(existsSync(f.path)).toBe(false);
    hook.mockImplementationOnce((file, bytes) => {
      publish(file, bytes);
      throw Object.assign(new Error('binding already published'), { code: 'EEXIST' });
    });
    expect(reserveTaskBackend(f.root, f.row, { card: f.card })).toEqual(f.row);
    expect(requireTaskBackendBinding(taskBackendPolicy(f.root)!, f.root, binding, f.row)).toEqual(
      config,
    );
    const original = readFileSync(f.path);
    expect(() =>
      requireTaskBackendBinding(taskBackendPolicy(f.root)!, f.root, binding, {
        ...f.row,
        origin: files.digest('different'),
      }),
    ).toThrow('backend-assignment-binding-conflict');
    writePolicy([{ ...binding, card: substituted }]);
    expect(() =>
      requireTaskBackendBinding(
        taskBackendPolicy(f.root)!,
        f.root,
        { ...binding, card: substituted },
        f.row,
      ),
    ).toThrow('backend-assignment-binding-conflict');
    f.policy('blocked');
    expect(reserveTaskBackend(f.root, f.row)).toEqual(f.row);
    expect(readFileSync(f.path)).toEqual(original);
  });
});

describe('host preparation policy', () => {
  function setup() {
    const f = fixture();
    f.qualify();
    const path = join(f.home, 'backend-policy.json');
    const policy = JSON.parse(readFileSync(path, 'utf8')) as {
      bindings: ReturnType<typeof scopedTaskPolicy>['policy']['bindings'];
    };
    const a = policy.bindings[0]!;
    const b = { ...a, taskId: 'two', card: f.alternate };
    const set = (bindings: typeof policy.bindings) =>
      writeFileSync(
        path,
        JSON.stringify({ ...policy, startAdmission: 'task-start-admission/1', bindings }),
      );
    const read = () => scopedTaskPolicy(f.root, 'project', 'task');
    set([a]);
    return { f, a, b, set, read };
  }

  it.each([
    ['task', 'task.run'],
    ['task.run', 'task'],
    ['task', 'TASK'],
    ['Task.Run', 'TASK'],
  ])(
    'rejects future archive aliases %s and %s in both bindings and historical assignments',
    (left, right) => {
      const { f, a, b, set } = setup();
      const current = { ...a, taskId: left };
      const other = { ...b, taskId: right };
      const read = () => scopedTaskPolicy(f.root, a.projectId, left);
      set([current, other]);
      expect.soft(read).toThrow('backend-task-alias');
      set([current]);
      mkdirSync(dirname(f.path), { recursive: true });
      writeFileSync(
        join(dirname(f.path), right + '.json'),
        JSON.stringify({
          ...f.row,
          taskId: right,
          cardName: 'two.md',
          origin: files.digest('Alternate card'),
        }),
      );
      expect.soft(read).toThrow('backend-task-alias');
      expect(existsSync(join(f.home, 'backend-starts'))).toBe(false);
    },
  );

  it('rejects project aliases in policy and retained inventory, including on case-sensitive hosts', () => {
    const { f, a, b, set, read } = setup();
    set([a, { ...b, projectId: 'Project' }]);
    expect.soft(read).toThrow('backend-task-alias');
    set([a]);
    for (const parent of ['backend-assignments', 'backend-bindings', 'backend-starts']) {
      const directory = join(f.home, parent, 'Project');
      mkdirSync(directory, { recursive: true });
      expect.soft(read).toThrow('backend-task-alias');
      rmSync(directory, { recursive: true });
    }
    set([a, { ...b, taskId: 'task.runner' }]);
    expect(read().scope.binding).toEqual(a);
  });

  it('checks surviving archive spelling and card aliases without changing old readers', () => {
    const { f, a, b, set, read } = setup();
    const directory = join(f.home, 'backend-starts', a.projectId);
    mkdirSync(directory, { recursive: true });
    const file = join(directory, 'TASK.RUN.JSON');
    writeFileSync(file, 'unresolved');
    expect(read).toThrow('backend-task-alias');
    unlinkSync(file);
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(join(dirname(f.path), '.pending-unpublished'), 'temporary');
    const mixed = join(dirname(f.path), 'other.JSON');
    writeFileSync(mixed, 'unresolved');
    expect(read).toThrow('backend-task-alias');
    unlinkSync(mixed);
    const folder = join(f.root, 'tasks', 'other');
    mkdirSync(folder);
    writeFileSync(join(folder, 'ONE.md'), 'Different contents');
    set([a, { ...b, card: 'tasks/other/ONE.md' }]);
    expect(read).toThrow('backend-task-alias');
    set([a]);
    const prior = {
      ...f.row,
      taskId: b.taskId,
      cardName: 'two.md',
      origin: files.digest('Alternate card'),
    };
    writeFileSync(join(dirname(f.path), 'two.json'), JSON.stringify(prior));
    writeFileSync(join(directory, 'two.run.json'), 'historical');
    writeFileSync(join(directory, '.origin-unrelated'), 'retained');
    const orphan = join(directory, 'task.json');
    writeFileSync(orphan, 'unresolved');
    expect(read).toThrow('backend-task-alias');
    unlinkSync(orphan);
    expect(read().scope.binding).toEqual(a);
  });

  it('retains real assignments and verifies the same registration after a second project', () => {
    const { f, a, b } = setup();
    function seed(projectId: string) {
      const config = {
        schemaVersion: 1,
        address: 'localhost:7233',
        namespace: 'local',
        taskQueue: 'tasks',
        registration: {
          ...f.registration(projectId).registration,
          hostId: 'host',
          owner: 'owner',
          generation: 1,
          artifactRoot: f.home,
          commands: {},
          taskBackend: 'required',
        },
      };
      const path = join(dirname(a.registration.path), projectId + '.json');
      const bytes = Buffer.from(JSON.stringify(config));
      writeFileSync(path, bytes, { mode: 0o600 });
      const binding = {
        ...a,
        projectId,
        registration: { path, sha256: files.digest(bytes), bytes: bytes.length },
      };
      const current = () => ({
        actor: 'policy-owner',
        policyOwner: 'policy-owner',
        registrars: [],
        config,
      });
      const host = { workspace: f.root, directory: join(f.home, 'dispatch'), current };
      mkdirSync(host.directory, { recursive: true, mode: 0o700 });
      const request = {
        projectId,
        workspaceId: a.workspaceId,
        workspaceRoot: f.root,
        owner: 'owner',
        generation: 1,
        hostId: 'host',
        taskId: b.taskId,
        card: b.card,
        sha256: files.digest('Alternate card'),
      };
      return { binding, register: () => registerHostTask(host, request), host, request };
    }
    const first = seed('project'),
      other = seed('other');
    const policy = {
      schemaVersion: 3,
      newTasks: 'temporal',
      bindings: [first.binding, other.binding],
    };
    const path = join(f.home, 'backend-policy.json');
    writeFileSync(path, JSON.stringify(policy));
    reserveTaskBackend(f.root, f.row, { card: f.card });
    const original = readFileSync(f.path);
    writeFileSync(path, JSON.stringify({ ...policy, startAdmission: 'task-start-admission/1' }));
    expect(() =>
      registerHostTask(first.host, {
        ...first.request,
        card: 'tasks/renamed.md',
        sha256: f.row.origin,
      }),
    ).toThrow('backend-task-alias');
    const receipt = first.register();
    other.register();
    expect(first.register()).toEqual(receipt);
    expect(readFileSync(f.path)).toEqual(original);
    expect(requireTaskBackend(f.root, a.projectId, a.taskId, 'legacy', 'sdk', a.card)).toEqual(
      f.row,
    );
    unlinkSync(f.path);
    unlinkSync(join(f.home, 'backend-bindings/project/task.json'));
    expect(first.register).toThrow('backend-registration-conflict');
  });

  it('checks project, copy and card root before reading any added card', () => {
    const { f, a, b, set, read } = setup();
    writeFileSync(join(f.root, 'README.md'), 'outside the card root');
    const spy = vi.spyOn(files, 'readProjectFile');
    for (const change of [
      { card: 'README.md' },
      { workspaceRoot: dirname(f.root) },
      { workspaceId: 'foreign' },
    ]) {
      const row = { ...b, ...change };
      set([a, row]);
      spy.mockClear();
      expect(read).toThrow();
      expect(spy).not.toHaveBeenCalledWith(row.workspaceRoot, row.card);
    }
  });
  it.each(['task', 'two'] as const)(
    'rejects a lone real backend binding left by an interrupted assignment for %s',
    (taskId) => {
      const { f, a, b, set, read } = setup();
      const target = taskId === 'task' ? a : b;
      f.qualify([{ projectId: 'project', taskId, card: target.card }]);
      const row = {
        ...f.row,
        taskId,
        cardName: target.card.split('/').at(-1)!,
        origin: files.digest(readFileSync(join(f.root, target.card))),
      };
      const publish = files.publishFile;
      vi.spyOn(files, 'publishFile').mockImplementation((path, bytes, mode) => {
        if (path.includes('/backend-assignments/')) throw new Error('interrupted assignment');
        publish(path, bytes, mode);
      });
      expect(() => reserveTaskBackend(f.root, row, { card: target.card })).toThrow(
        'interrupted assignment',
      );
      set([a, b]);
      expect(existsSync(join(f.home, 'backend-bindings/project', taskId + '.json'))).toBe(true);
      expect(read).toThrow('backend-assignment-binding-conflict');
    },
  );
  it('checks the pinned pair for a bound prior task and preserves unrelated historical reads', () => {
    const { f, a, b, set, read } = setup();
    f.qualify([{ projectId: 'project', taskId: b.taskId, card: b.card }]);
    const row = {
      ...f.row,
      taskId: b.taskId,
      cardName: 'two.md',
      origin: files.digest('Alternate card'),
    };
    reserveTaskBackend(f.root, row, { card: b.card });
    const path = join(f.home, 'backend-bindings/project/two.json');
    const bytes = readFileSync(path);
    set([a, b]);
    expect(read().scope.binding.taskId).toBe('task');
    set([a]);
    expect(read().scope.binding.taskId).toBe('task');
    set([a, b]);
    unlinkSync(path);
    expect(read).toThrow('backend-assignment-binding-required');
    writeFileSync(path, bytes.toString().replace('tasks/two.md', 'other/two.md'));
    expect(read).toThrow('backend-assignment-binding-conflict');
    writeFileSync(path, bytes);
    writeFileSync(
      join(dirname(f.path), 'two.json'),
      JSON.stringify({ ...row, backend: 'temporal' }),
    );
    expect(read).toThrow('backend-assignment-binding-conflict');
  });
  it('permits only independent insertions preserving all prior bindings', () => {
    const { a, b, set, read } = setup();
    const first = read();
    set([b, a]);
    const both = read();
    checkTaskPolicyExtension(first, both);
    set([a, b]);
    expect(() => checkTaskPolicyExtension(both, read())).toThrow('backend-policy-changed');
    for (const change of [
      { projectId: 'other' },
      { workspaceId: 'other' },
      { registration: { ...b.registration, path: b.registration.path + '.other' } },
    ]) {
      set([a, { ...b, ...change }]);
      expect(() => checkTaskPolicyExtension(first, read())).toThrow('backend-policy-changed');
    }
    set([a, { ...b, card: 'tasks/renamed.md' }]);
    expect(read).toThrow('backend-task-alias');
    set([b]);
    expect(read).toThrow('backend-registration-binding');
  });
  it('refuses an existing assignment for A or another task with its origin', () => {
    const { f, a, b, set, read } = setup();
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, JSON.stringify(f.row));
    expect(read).toThrow('backend-assignment-conflict');
    unlinkSync(f.path);
    const other = join(dirname(f.path), 'other.json');
    writeFileSync(other, JSON.stringify({ ...f.row, taskId: 'other', cardName: 'renamed.md' }));
    expect(read).toThrow('backend-task-alias');
    writeFileSync(
      other,
      JSON.stringify({
        ...f.row,
        taskId: 'other',
        cardName: 'other.md',
        origin: files.digest('different'),
      }),
    );
    expect(read().scope.binding.taskId).toBe('task');
    set([a, { ...b, taskId: 'other' }]);
    expect(read).toThrow('backend-task-alias');
    writeFileSync(
      other,
      JSON.stringify({
        ...f.row,
        taskId: 'other',
        cardName: 'two.md',
        origin: files.digest('Alternate card'),
      }),
    );
    expect(read).toThrow('backend-assignment-binding-required');
  });
});
