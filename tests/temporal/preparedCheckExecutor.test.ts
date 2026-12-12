import * as childProcess from 'node:child_process';
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof childProcess>()),
}));
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  createPreparedCheckExecutor,
  inspectPreparedCheckStop,
  runPreparedCheckExecutor,
  stopPreparedCheckExecutor,
} from '../../src/adapters/project/preparedCheckExecutor.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(script = "console.log('started');setTimeout(()=>{},10000);") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'prepared-executor-')));
  roots.push(root);
  const artifactRoot = join(root, 'artifacts');
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const executor = createPreparedCheckExecutor({
    artifactRoot,
    directory: join(root, 'executor'),
    id: 'check',
    cwd,
    command: {
      executable: process.execPath,
      args: ['-e', script],
      timeoutMs: 10000,
    },
  });
  const sha = 'a'.repeat(64);
  return {
    root,
    cwd,
    scope: { artifactRoot, executor, receipt: '3-' + sha, runId: 'run' },
    withdrawal: {
      version: 1 as const,
      runId: 'run',
      workflowId: 'workflow',
      reservation: '2-' + sha,
      startNonce: sha,
      withdrawalSha256: sha,
    },
  };
}
const begin =
  (scope: ReturnType<typeof fixture>['scope']): Parameters<typeof runPreparedCheckExecutor>[1] =>
  async (send) =>
    send(scope.executor, { ...scope, executors: [scope.executor] });
function active(root: string) {
  const dir = join(root, 'executor', 'logs');
  return (
    existsSync(dir) &&
    readdirSync(dir).some((name) => readFileSync(join(dir, name), 'utf8').includes('started'))
  );
}
it('rechecks the terminated supervised process independently after a lost response', async () => {
  const { scope, withdrawal, root } = fixture();
  const outcome = expect(runPreparedCheckExecutor(scope, begin(scope))).rejects.toThrow();
  for (let i = 0; i < 200 && !active(root); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(active(root)).toBe(true);
  const request = { ...scope, withdrawal, started: true };
  expect(await inspectPreparedCheckStop(request)).toBeNull();
  const receipt = await stopPreparedCheckExecutor(request);
  expect(receipt).toBeTruthy();
  expect(await inspectPreparedCheckStop(request)).toEqual(receipt);
  expect(await stopPreparedCheckExecutor(request)).toEqual(receipt);
  expect(await inspectPreparedCheckStop({ ...request, receipt: 'wrong' })).toBeNull();
  await outcome;
});
it('persists exclusion before the first effect and rejects a conflicting journal start', async () => {
  const { scope, withdrawal, root } = fixture();
  const request = { ...scope, withdrawal, started: false };
  const receipt = await stopPreparedCheckExecutor(request);
  expect(receipt).toBeTruthy();
  expect(await inspectPreparedCheckStop({ ...request, started: true })).toBeNull();
  await expect(runPreparedCheckExecutor(scope, begin(scope))).rejects.toThrow();
  expect(active(root)).toBe(false);
});

it('limits a bound check to the observed process and protects the primary evidence', async () => {
  const { scope, root, cwd } = fixture(`
    const {appendFileSync}=require('node:fs');
    const attempts=[
      ()=>require('node:child_process').spawnSync(process.execPath,['-e',''],{detached:true}),
      ()=>appendFileSync('receipt-link','changed'),
      ()=>new (require('node:worker_threads').Worker)('',{eval:true}),
    ];
    console.log(JSON.stringify(attempts.map(run=>{try {run(); return 'allowed';}catch(e){return e.code;}})));
  `);
  const binding = join(root, 'executor', 'binding');
  const bytes = readFileSync(binding);
  symlinkSync(binding, join(cwd, 'receipt-link'));
  const result = await runPreparedCheckExecutor(scope, begin(scope));
  expect(result.code).toBe(0);
  expect(JSON.parse(result.log)).toEqual(Array(3).fill('ERR_ACCESS_DENIED'));
  expect(readFileSync(binding)).toEqual(bytes);
});
it('fails closed on missing endpoint, failed publication or mismatched host handoff', async () => {
  const { scope, root, withdrawal } = fixture();
  const request = { ...scope, withdrawal, started: false };
  const directory = join(root, 'executor');
  renameSync(directory, directory + '-offline');
  expect(await stopPreparedCheckExecutor(request)).toBeNull();
  renameSync(directory + '-offline', directory);
  await expect(
    runPreparedCheckExecutor(scope, async (send) =>
      send(scope.executor, { ...scope, runId: 'other' }),
    ),
  ).rejects.toThrow();
  expect(active(root)).toBe(false);
  writeFileSync(join(directory, 'withdrawal'), 'foreign');
  expect(await stopPreparedCheckExecutor(request)).toBeNull();
});
it('preserves uncertainty if the executor cannot publish a receipt or supervise its command', async () => {
  const { scope, root, cwd, withdrawal } = fixture();
  const request = { ...scope, withdrawal, started: false };
  const real = await import('../../src/adapters/artifacts/files.js');
  const failure = vi.spyOn(real, 'publishFile').mockImplementationOnce(() => {
    throw new Error('device-full');
  });
  try {
    expect(await stopPreparedCheckExecutor(request)).toBeNull();
  } finally {
    failure.mockRestore();
  }
  const launch = async (send: Parameters<Parameters<typeof runPreparedCheckExecutor>[1]>[0]) => {
    renameSync(cwd, cwd + '-offline');
    send(scope.executor, { ...scope, executors: [scope.executor] });
  };
  await expect(runPreparedCheckExecutor(scope, launch)).rejects.toThrow();
  expect(existsSync(join(root, 'executor', 'ack'))).toBe(false);
});

it('blocks a delayed gate before spawning and obtains the actual OS identity before a granted gate returns', async () => {
  const { scope, root, withdrawal } = fixture();
  const request = { ...scope, withdrawal, started: false };
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = runPreparedCheckExecutor(scope, async (send) => {
    await barrier;
    send(scope.executor, { ...scope, executors: [scope.executor] });
  });
  const result = expect(pending).rejects.toThrow();
  expect(await stopPreparedCheckExecutor(request)).toBeTruthy();
  release();
  await result;
  expect(existsSync(join(root, 'executor', 'logs'))).toBe(false);
  const second = fixture("console.log('done')");
  let pid = 0;
  await runPreparedCheckExecutor(second.scope, async (send) => {
    send(second.scope.executor, { ...second.scope, executors: [second.scope.executor] });
    pid = (
      JSON.parse(readFileSync(join(second.root, 'executor', 'started'), 'utf8')) as {
        processIdentity: { pid: number };
      }
    ).processIdentity.pid;
    process.kill(pid, 0);
  });
  expect(pid).toBeGreaterThan(1);
});
it('stops its own newly spawned child if its durable identity cannot be recorded', async () => {
  const { scope, withdrawal } = fixture();
  const files = await import('../../src/adapters/artifacts/files.js');
  const publish = files.publishFile;
  let pid = 0;
  const broken = vi.spyOn(files, 'publishFile').mockImplementation((path, bytes, ...rest) => {
    if (path.endsWith('/started')) {
      pid = (JSON.parse(Buffer.from(bytes).toString()) as { processIdentity: { pid: number } })
        .processIdentity.pid;
      throw new Error('device-full');
    }
    publish(path, bytes, ...rest);
  });
  try {
    await expect(runPreparedCheckExecutor(scope, begin(scope))).rejects.toThrow('device-full');
    expect(pid).toBeGreaterThan(1);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    expect(await stopPreparedCheckExecutor({ ...scope, withdrawal, started: true })).toBeNull();
  } finally {
    broken.mockRestore();
  }
});
it('rejects a replaced real directory at the same path under the final admission lock', async () => {
  const { scope, root, cwd } = fixture();
  await expect(
    runPreparedCheckExecutor(scope, async (send) => {
      renameSync(cwd, cwd + '-old');
      mkdirSync(cwd);
      send(scope.executor, { ...scope, executors: [scope.executor] });
    }),
  ).rejects.toThrow();
  expect(existsSync(join(root, 'executor', 'started'))).toBe(false);
  expect(active(root)).toBe(false);
});
it('requires durable acknowledgement and artifact names on every independent read', async () => {
  const { scope, root, withdrawal } = fixture();
  const request = { ...scope, withdrawal, started: false };
  const files = await import('../../src/adapters/artifacts/files.js');
  const sync = files.syncDirectory;
  const publish = files.publishFile;
  const ack = join(root, 'executor', 'ack');
  let published = false;
  const publication = vi.spyOn(files, 'publishFile').mockImplementation((path, bytes, ...rest) => {
    publish(path, bytes, ...rest);
    if (path === ack) {
      published = true;
      throw new Error('fsync-after-link');
    }
  });
  const dir = vi.spyOn(files, 'syncDirectory').mockImplementation((path) => {
    if (published && path === join(root, 'executor')) throw new Error('fsync-after-link');
    sync(path);
  });
  try {
    expect(await stopPreparedCheckExecutor(request)).toBeNull();
    expect(existsSync(ack)).toBe(true);
    expect(await inspectPreparedCheckStop(request)).toBeNull();
  } finally {
    publication.mockRestore();
    dir.mockRestore();
  }
  expect(await inspectPreparedCheckStop(request)).toBeTruthy();
  const unavailable = vi.spyOn(files, 'syncDirectory').mockImplementation((path) => {
    if (path === scope.artifactRoot) throw new Error('artifact-fsync-failed');
    sync(path);
  });
  try {
    expect(await inspectPreparedCheckStop(request)).toBeNull();
  } finally {
    unavailable.mockRestore();
  }
});

it('refuses an OS spawn failure without signalling a missing PID', async () => {
  const { scope, root } = fixture();
  const spawn = childProcess.spawn;
  const missing = vi
    .spyOn(childProcess, 'spawn')
    .mockImplementationOnce(() => spawn(join(root, 'missing')));
  try {
    await expect(runPreparedCheckExecutor(scope, begin(scope))).rejects.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(existsSync(join(root, 'executor', 'started'))).toBe(false);
  } finally {
    missing.mockRestore();
  }
});
