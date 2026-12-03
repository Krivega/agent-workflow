import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { object, requireContract, text } from '../contracts/project.js';

function command(binary: string, args: string[]) {
  return execFileSync(binary, args, {
    encoding: 'utf8',
    timeout: 8000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { LC_ALL: 'C' },
  });
}

type ReaderProcess = {
  pid: number;
  cwd?: string;
  argv: string[];
  mac?: { second: number; observedAt: number };
};

function* macReaders(): Generator<ReaderProcess> {
  const observedAt = Date.now();
  const directories = new Map<number, string>();
  let pid = 0;
  for (const line of command('/usr/sbin/lsof', ['-nP', '-d', 'cwd', '-Fpn']).split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    if (line.startsWith('n/')) directories.set(pid, line.slice(1));
  }
  for (const line of command('/bin/ps', [
    '-axww',
    '-o',
    'pid=',
    '-o',
    'lstart=',
    '-o',
    'command=',
  ]).split('\n')) {
    const process =
      /^\s*(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/u.exec(
        line,
      );
    if (process === null) continue;
    const pid = Number(process[1]);
    const cwd = directories.get(pid);
    yield {
      pid,
      ...(cwd === undefined ? {} : { cwd }),
      argv: [process[3]!],
      mac: { second: Date.parse(process[2]!), observedAt },
    };
  }
}

function readProcess<T>(read: () => T) {
  try {
    return read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return;
    if (code === 'EACCES' || code === 'EPERM')
      throw new Error('task-dispatch-policy-reader-observer', { cause: error });
    throw error;
  }
}

function* linuxReaders(): Generator<ReaderProcess> {
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/u.test(name)) continue;
    const root = '/proc/' + name;
    const cwd = readProcess(() => readlinkSync(root + '/cwd'));
    const args = readProcess(() => readFileSync(root + '/cmdline', 'utf8')) ?? '';
    yield {
      pid: Number(name),
      ...(cwd === undefined ? {} : { cwd }),
      argv: args.split('\0'),
    };
  }
}

function linuxStartedAt(pid: number) {
  const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
  const ticks = Number(
    stat
      .slice(stat.lastIndexOf(')') + 1)
      .trim()
      .split(/\s+/u)[19],
  );
  const boot = /^btime (\d+)$/mu.exec(readFileSync('/proc/stat', 'utf8'));
  const frequency = Number(command('/usr/bin/getconf', ['CLK_TCK']));
  requireContract(
    boot !== null && Number.isFinite(ticks) && Number.isFinite(frequency) && frequency > 0,
    'task-dispatch-policy-reader-observer',
  );
  return Number(boot[1]) * 1000 + (ticks * 1000) / frequency;
}

// Darwin sys/proc_info.h: PROC_PIDTBSDINFO (3), struct proc_bsdinfo.
// Validate the returned size and PID before using the final timeval fields.
const macStartQuery = `
import ctypes, struct, sys
pid = int(sys.argv[1])
layout = struct.Struct("=12I48s6IQQ")
info = ctypes.create_string_buffer(layout.size)
query = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pidinfo
query.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
if query(pid, 3, 0, info, layout.size) != layout.size:
    sys.exit(1)
fields = layout.unpack(info.raw)
seconds, micros = fields[-2:]
if fields[3] != pid or micros >= 1000000:
    sys.exit(1)
print(seconds * 1000000 + micros)
`;

function registrationPredatesStart(reader: ReaderProcess, changed: bigint) {
  if (reader.mac === undefined) {
    const start = linuxStartedAt(reader.pid);
    return Number.isFinite(start) && changed <= BigInt(Math.floor(start * 1000)) * 1000n;
  }
  const { second, observedAt } = reader.mac;
  if (!Number.isFinite(second)) return false;
  const lower = BigInt(second) * 1_000_000n;
  if (changed <= lower) return true;
  const upper = lower + 1_000_000_000n;
  if (changed >= upper) return false;
  try {
    const value = command('/usr/bin/python3', [
      '-I',
      '-S',
      '-c',
      macStartQuery,
      String(reader.pid),
    ]).trim();
    const start = BigInt(value) * 1000n;
    // A replacement PID created during the inventory cannot establish the original start.
    return changed <= start && start < upper && start < BigInt(observedAt) * 1_000_000n;
  } catch {
    return false;
  }
}

function workerRegistrationPaths(process: ReaderProcess, inScope: (path: string) => boolean) {
  const command = process.argv.join(' ');
  const worker =
    /(?:^|\s)(?:[^\n]*\/)?examples\/temporal-host\/worker\.mjs\s+--run\s+(.+?)\s*$/u.exec(command);
  if (worker === null) return false;
  const root = text(worker[1]).replace(/^(['"])(.*)\1$/u, '$2');
  requireContract(isAbsolute(root), 'task-dispatch-policy-reader-observer');
  let changed = 0n;
  function readConfig(path: string) {
    const before = lstatSync(path, { bigint: true });
    requireContract(before.isFile(), 'task-dispatch-policy-reader-observer');
    const content = object(JSON.parse(readFileSync(path, 'utf8')) as unknown);
    const after = lstatSync(path, { bigint: true });
    requireContract(
      before.ino === after.ino &&
        before.dev === after.dev &&
        before.ctimeNs === after.ctimeNs &&
        before.mtimeNs === after.mtimeNs,
      'task-dispatch-policy-reader-observer',
    );
    if (after.ctimeNs > changed) changed = after.ctimeNs;
    if (after.mtimeNs > changed) changed = after.mtimeNs;
    return content;
  }
  const settings = readConfig(join(root, 'worker.json'));
  requireContract(Array.isArray(settings.projects), 'task-dispatch-policy-reader-observer');
  const paths = (settings.projects as unknown[]).map((raw) => {
    const path = text(object(raw).file);
    requireContract(isAbsolute(path), 'task-dispatch-policy-reader-observer');
    const config = readConfig(path);
    return text(object(config.registration).workspaceRoot);
  });
  if (paths.some(inScope)) return true;
  requireContract(
    registrationPredatesStart(process, changed),
    'task-dispatch-policy-reader-observer',
  );
  return false;
}

/** Reconcile the operator's inventory against readers visible to the publication account. */
export function assertNoUnretiredDispatchReader(roots: readonly string[], activeSuccessor: number) {
  requireContract(
    process.platform === 'darwin' || process.platform === 'linux',
    'task-dispatch-policy-reader-observer',
  );
  const observed = process.platform === 'darwin' ? macReaders() : linuxReaders();
  const inScope = (path: string) =>
    roots.some((root) => path === root || path.includes(root + sep) || path.includes(root + ' '));
  for (const reader of observed) {
    const { pid, cwd, argv } = reader;
    if (pid === process.pid || pid === activeSuccessor) continue;
    const readsHere =
      [cwd ?? '', ...argv].some(inScope) || workerRegistrationPaths(reader, inScope);
    requireContract(!readsHere, 'task-dispatch-policy-live-reader');
  }
}
