import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmdirSync,
} from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { dirname, join, sep } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { ArtifactRef } from '../../contracts/preparation.js';
import {
  isPreparedWithdrawal,
  type PreparedWithdrawal,
} from '../../contracts/preparedWithdrawal.js';
import type { ProcessIdentity } from '../../contracts/writerProcesses.js';
import { requireContract } from '../../contracts/project.js';
import { artifactStore, publishFile, syncDirectory } from '../artifacts/files.js';
import { NativeWriterProcesses } from '../codex/writerProcesses.js';
import { taskPermissionBytes, taskPermissionDirectoryIdentity } from './taskPermissionLock.js';
import { checkProcessGroup, stopCheckProcessGroup, type taskChecks } from './taskChecks.js';

type Command = Parameters<ReturnType<typeof taskChecks>['run']>[1];
type Settings = {
  artifactRoot: string;
  directory: string;
  id: string;
  cwd: string;
  command: Command;
};
type Executor = { id: string; binding: ArtifactRef };
type Scope = { artifactRoot: string; executor: Executor; receipt: string; runId: string };
type Request = Scope & { withdrawal: PreparedWithdrawal; started: boolean };
type Target = Settings & {
  kind: 'prepared-check/1';
  generation: string;
  directoryIdentity: string;
  cwdIdentity: string;
  artifactIdentity: string;
};
const unknown = 'prepared-executor-stop-unknown';
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
function directoryIdentity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  requireContract(stat.isDirectory() && realpathSync(path) === path, unknown);
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}
function durableBytes(path: string) {
  const { bytes, identity } = taskPermissionBytes(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    requireContract(
      [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, stat.nlink].join(':') === identity,
      unknown,
    );
    fsyncSync(fd);
    syncDirectory(dirname(path));
    const current = taskPermissionBytes(path);
    requireContract(current.identity === identity && current.bytes.equals(bytes), unknown);
  } finally {
    closeSync(fd);
  }
  return bytes;
}
const read = (path: string) => JSON.parse(durableBytes(path).toString()) as unknown;

function record(path: string, value: unknown) {
  try {
    publishFile(path, encode(value));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    syncDirectory(dirname(path));
  }
  requireContract(same(read(path), value), unknown);
}

function boundedCommand(settings: Settings): Command {
  const { directory, cwd, command } = settings;
  requireContract(
    realpathSync(cwd) === cwd &&
      directory !== cwd &&
      !directory.startsWith(cwd + sep) &&
      settings.artifactRoot !== cwd &&
      !settings.artifactRoot.startsWith(cwd + sep) &&
      command.executable === process.execPath &&
      command.args.length === 2 &&
      command.args[0] === '-e' &&
      typeof command.args[1] === 'string' &&
      Number.isSafeInteger(command.timeoutMs) &&
      command.timeoutMs > 0,
    unknown,
  );
  return { ...command, args: ['--permission', '--allow-fs-read=' + cwd, ...command.args] };
}

export function createPreparedCheckExecutor(settings: Settings): Executor {
  const { directory } = settings;
  boundedCommand(settings);
  const store = artifactStore(settings.artifactRoot);
  mkdirSync(directory, { mode: 0o700 });
  const target: Target = {
    ...settings,
    kind: 'prepared-check/1',
    generation: randomUUID(),
    directoryIdentity: taskPermissionDirectoryIdentity(directory),
    cwdIdentity: directoryIdentity(settings.cwd),
    artifactIdentity: directoryIdentity(settings.artifactRoot),
  };
  const binding = store.publish(encode(target));
  record(join(directory, 'binding'), binding);
  syncDirectory(dirname(directory));
  syncDirectory(dirname(settings.artifactRoot));
  return { id: settings.id, binding };
}

function source(scope: Scope) {
  const { artifactRoot, executor, receipt, runId } = scope;
  const store = artifactStore(artifactRoot, { existingOnly: true });
  const readArtifact = (ref: ArtifactRef) => {
    const bytes = durableBytes(store.path(ref));
    requireContract(bytes.equals(store.read(ref)), unknown);
    return bytes;
  };
  const target = JSON.parse(readArtifact(executor.binding).toString()) as Target;
  function check() {
    requireContract(
      target.kind === 'prepared-check/1' &&
        target.id === executor.id &&
        target.artifactRoot === artifactRoot &&
        directoryIdentity(artifactRoot) === target.artifactIdentity &&
        taskPermissionDirectoryIdentity(target.directory) === target.directoryIdentity &&
        same(read(join(target.directory, 'binding')), executor.binding),
      unknown,
    );
  }
  check();
  syncDirectory(dirname(target.directory));
  syncDirectory(dirname(artifactRoot));
  const link = { executor, receipt, runId };
  return {
    target,
    store,
    readArtifact,
    check,
    link,
    path: (name: string) => join(target.directory, name),
  };
}
type Source = ReturnType<typeof source>;

function identify(pid: number): ProcessIdentity {
  const started = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    timeout: 2000,
  })
    .trimStart()
    .replace(/\r?\n$/u, '');
  requireContract(started.length > 0, unknown);
  return { pid, parent: process.pid, started };
}

function runCheck(s: Source, command: Command) {
  publishFile(s.path('decision'), encode({ ...s.link, decision: 'launch' }));
  mkdirSync(s.path('logs'), { mode: 0o700 });
  const file = s.path('logs/output.log');
  const fd = openSync(file, 'wx', 0o600);
  try {
    // spawn() performs the OS launch synchronously before returning to the admission lock.
    // No supervisor or asynchronous IPC can start work after the lock is released.
    requireContract(directoryIdentity(s.target.cwd) === s.target.cwdIdentity, unknown);
    const child = spawn(command.executable, command.args, {
      cwd: s.target.cwd,
      detached: true,
      stdio: ['ignore', fd, fd],
      env: {},
      timeout: command.timeoutMs,
      killSignal: 'SIGKILL',
    });
    const closed = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      error: unknown;
    }>((resolve) => {
      child.once('error', (error) => resolve({ code: null, signal: null, error }));
      child.once('close', (code, signal) => resolve({ code, signal, error: null }));
    });
    requireContract(child.pid !== undefined && child.pid > 1, unknown);
    try {
      const processIdentity = identify(child.pid);
      record(s.path('started'), { ...s.link, processIdentity });
      return closed.then(async (outcome) => {
        requireContract(outcome.error === null, unknown);
        await confirmEnd(s, processIdentity);
        requireContract(outcome.signal === null, 'task-check-interrupted');
        return { code: outcome.code, log: readFileSync(file, 'utf8') };
      });
    } catch (error) {
      // The unreaped ChildProcess is still ours even if observation/publication failed.
      child.kill('SIGKILL');
      throw error;
    }
  } finally {
    closeSync(fd);
  }
}

async function confirmEnd(s: Source, processIdentity: ProcessIdentity) {
  requireContract(
    (await new NativeWriterProcesses().alive([processIdentity])).length === 0 &&
      (await checkProcessGroup(processIdentity.pid)).length === 0,
    unknown,
  );
  s.check();
  record(s.path('ended'), { ...s.link, processIdentity });
}

export async function runPreparedCheckExecutor(
  scope: Scope,
  begin: (
    effect: (
      executor: Executor,
      first: { receipt: string; runId: string; executors?: Executor[] },
    ) => void,
  ) => Promise<unknown>,
) {
  const s = source(scope);
  const command = boundedCommand(s.target);
  let result: ReturnType<typeof runCheck> | undefined;
  await begin((executor, first) => {
    requireContract(
      same(executor, scope.executor) &&
        first.runId === scope.runId &&
        first.receipt === scope.receipt &&
        first.executors?.some((item) => same(item, executor)),
      unknown,
    );
    s.check();
    requireContract(!present(s.path('withdrawal')), unknown);
    result = runCheck(s, command);
    // The host may lose its reply after dispatch; preserve the primary outcome in either case.
    void result.catch(() => {});
  });
  requireContract(result !== undefined, unknown);
  return result;
}

function decision(s: Source, request: Request) {
  requireContract(
    isPreparedWithdrawal(request.withdrawal) &&
      request.withdrawal.runId === request.runId &&
      same(read(s.path('withdrawal')), { ...s.link, withdrawal: request.withdrawal }),
    unknown,
  );
  const value = read(s.path('decision'));
  if (same(value, { ...s.link, decision: 'excluded' })) {
    requireContract(
      !request.started && !present(s.path('started')) && !present(s.path('ended')),
      unknown,
    );
    return null;
  }
  requireContract(same(value, { ...s.link, decision: 'launch' }), unknown);
  const started = read(s.path('started')) as { processIdentity: ProcessIdentity };
  const { processIdentity } = started;
  requireContract(
    request.started &&
      same(started, { ...s.link, processIdentity }) &&
      Number.isSafeInteger(processIdentity.pid) &&
      processIdentity.pid > 1 &&
      typeof processIdentity.started === 'string' &&
      processIdentity.started.length > 0,
    unknown,
  );
  return processIdentity;
}

async function evidence(s: Source, request: Request) {
  const processIdentity = decision(s, request);
  if (processIdentity) {
    requireContract(
      same(read(s.path('ended')), { ...s.link, processIdentity }) &&
        (await new NativeWriterProcesses().alive([processIdentity])).length === 0 &&
        (await checkProcessGroup(processIdentity.pid)).length === 0,
      unknown,
    );
  }
  s.check();
  requireContract(
    same(decision(s, request), processIdentity) &&
      (processIdentity === null || same(read(s.path('ended')), { ...s.link, processIdentity })),
    unknown,
  );
  return encode({
    ...s.link,
    withdrawal: request.withdrawal,
    started: request.started,
    processIdentity,
  });
}

export async function inspectPreparedCheckStop(request: Request): Promise<ArtifactRef | null> {
  try {
    const s = source(request);
    const observed = await evidence(s, request);
    const ref = read(s.path('ack')) as ArtifactRef;
    requireContract(s.readArtifact(ref).equals(observed), unknown);
    return ref;
  } catch {
    return null;
  }
}

export async function stopPreparedCheckExecutor(request: Request): Promise<ArtifactRef | null> {
  try {
    const s = source(request);
    requireContract(
      isPreparedWithdrawal(request.withdrawal) && request.withdrawal.runId === request.runId,
      unknown,
    );
    if (!present(s.path('decision')))
      record(s.path('decision'), { ...s.link, decision: 'excluded' });
    const owner = read(s.path('decision')) as { decision: unknown };
    requireContract(same(owner, { ...s.link, decision: owner.decision }), unknown);
    record(s.path('withdrawal'), { ...s.link, withdrawal: request.withdrawal });
    const processIdentity = decision(s, request);
    if (processIdentity && !present(s.path('ended'))) {
      const lock = s.path('observing');
      mkdirSync(lock, { mode: 0o700 });
      try {
        await stopCheckProcessGroup(new NativeWriterProcesses(), processIdentity.pid, [
          processIdentity,
        ]);
        await confirmEnd(s, processIdentity);
      } finally {
        s.check();
        rmdirSync(lock);
      }
    }
    const proof = s.store.publish(await evidence(s, request));
    record(s.path('ack'), proof);
    return await inspectPreparedCheckStop(request);
  } catch {
    return null;
  }
}
