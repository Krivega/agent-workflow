"""Update the existing macOS TNAS LaunchAgent in a drained maintenance window."""
import argparse
import ctypes
import fcntl
import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path
from typing import NamedTuple

TOOLS = Path(__file__).resolve().parent
REPO = TOOLS.parent.parent
LABEL = 'com.krivega.agent-workflow.worker'
DOMAIN = f'gui/{os.getuid()}'


def require(ok, message):
    if not ok:
        raise ValueError(message)


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def job_pid(label, waiting=False):
    info = output('launchctl', 'print', f'{DOMAIN}/{label}')
    matches = re.findall(r'^\s*pid = (\d+)$', info, re.MULTILINE)
    if waiting and not matches:
        return None
    require(len(matches) == 1 and int(matches[0]) > 0, 'Ambiguous LaunchAgent PID')
    return int(matches[0])


def process_command(pid):
    # Darwin proc_pidpath identifies the executable independently of argv[0].
    # KERN_PROCARGS2 returns argc, a padded executable name, argv and environment.
    # Never print this buffer, which can contain secrets.
    system = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
    system.proc_pidpath.argtypes = (ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32)
    system.sysctl.argtypes = (ctypes.POINTER(ctypes.c_int), ctypes.c_uint, ctypes.c_void_p,
                              ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t)
    executable = ctypes.create_string_buffer(4096)  # PROC_PIDPATHINFO_MAXSIZE
    if system.proc_pidpath(pid, executable, len(executable)) <= 0:
        raise OSError(ctypes.get_errno(), 'Cannot inspect LaunchAgent executable')
    mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
    data = ctypes.create_string_buffer(os.sysconf('SC_ARG_MAX'))
    size = ctypes.c_size_t(len(data))
    if system.sysctl(mib, len(mib), data, ctypes.byref(size), None, 0) != 0:
        raise OSError(ctypes.get_errno(), 'Cannot inspect LaunchAgent arguments')
    argv, keys = process_arguments(data.raw[:size.value])
    return os.fsdecode(executable.value), argv, keys


def process_arguments(data):
    width = ctypes.sizeof(ctypes.c_int)
    count = int.from_bytes(data[:width], sys.byteorder, signed=True)
    name, separator, rest = data[width:].partition(b'\0')
    require(count > 0 and name and separator and rest.endswith(b'\0'), 'Invalid LaunchAgent process data')
    fields = rest.lstrip(b'\0').split(b'\0')[:-1]
    require(len(fields) >= count, 'Incomplete LaunchAgent arguments')
    argv = [os.fsdecode(value) for value in fields[:count]]
    keys = [os.fsdecode(value.partition(b'=')[0]) for value in fields[count:] if b'=' in value]
    return argv, keys


def check_environment(keys):
    for key in keys:
        require(key not in ('NODE_OPTIONS', 'NODE_PATH', 'NODE_COMPILE_CACHE')
                and not key.startswith(('DYLD_', 'LD_', '__XPC_DYLD_')),
                'Unexpected LaunchAgent code loading environment')


def check_command(pid, expected):
    executable, argv, keys = process_command(pid)
    require(executable == expected[0] and argv == expected, 'Unexpected LaunchAgent process command')
    check_environment(keys)


def prepare(archive, expected, stage, package, lockfile):
    # Hash and extract the same private snapshot, including when the input is replaced.
    snapshot = stage.parent / 'archive.tgz'
    shutil.copyfile(archive, snapshot)
    require(hashlib.sha256(snapshot.read_bytes()).hexdigest() == expected, 'Archive SHA-256 mismatch')
    with tarfile.open(snapshot) as tar:
        for member in tar:
            path = Path(member.name)
            require(path.parts[:1] == ('package',) and '..' not in path.parts
                    and (member.isfile() or member.isdir()), f'Unsafe archive member: {path}')
            require(path.parts[1:2] not in [('node_modules',), ('yarn.lock',)], f'Reserved path: {path}')
            tar.extract(member, stage.parent, filter='data')
    current = json.loads((package / 'package.json').read_bytes())
    candidate = json.loads((stage / 'package.json').read_bytes())
    require(current['name'] == candidate['name'] == '@krivega/agent-workflow', 'Unexpected package')
    for key in ('dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies'):
        require(current.get(key) == candidate.get(key), f'Changed {key}: perform a fresh dependency install')
    require((package / 'yarn.lock').read_bytes() == lockfile.read_bytes(), 'Dependency lock differs')
    require((package / 'node_modules').is_dir(), 'Missing installed dependencies')
    (stage / 'node_modules').symlink_to((package / 'node_modules').resolve())


class Payload(NamedTuple):
    files: dict
    revisions: dict
    dependencies: tuple


def payload(root):
    result = {}
    revisions = {}

    def unreadable(error):
        raise error

    for parent, dirs, files in os.walk(root, onerror=unreadable):
        if Path(parent) == root:
            dirs[:] = [name for name in dirs if name != 'node_modules']
            files = [name for name in files if name not in ('yarn.lock', 'node_modules')]
        for name in dirs + files:
            path = Path(parent) / name
            require(not path.is_symlink(), f'Unexpected payload symlink: {path}')
        for name in files:
            if name != '.DS_Store':
                path = Path(parent) / name
                require(path.is_file(), f'Unexpected payload entry: {path}')
                relative = path.relative_to(root)
                revisions[relative] = snapshot(path)
                result[relative] = (revisions[relative][-1], bool(path.stat().st_mode & 0o100))
    dependencies = (root / 'node_modules').stat()
    return Payload(result, revisions, (dependencies.st_dev, dependencies.st_ino))


def parse(raw):
    def unique(items):
        require(len(dict(items)) == len(items), 'Duplicate JSON key')
        return dict(items)
    return json.loads(raw, object_pairs_hook=unique)


def snapshot(path):
    info = path.stat()
    require(path.is_file() and not path.is_symlink(), f'Expected regular file: {path}')
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    after = path.stat()
    require(os.path.samestat(info, after) and info.st_ctime_ns == after.st_ctime_ns,
            f'Input changed while reading: {path}')
    return (info.st_dev, info.st_ino, info.st_ctime_ns, digest)


def tls_files(configuration):
    if 'temporalTls' not in configuration:
        return []
    files = configuration['temporalTls']
    require(isinstance(files, dict) and set(files) == {'ca', 'cert', 'key'}
            and all(isinstance(path, str) and Path(path).is_absolute() for path in files.values()),
            'Invalid Temporal TLS paths')
    return [Path(path) for path in files.values()]


def inputs(host, plist, package, args):
    settings = host / 'worker.json'
    paths = [plist, args.lockfile, package / 'yarn.lock', settings, args.receipt]
    fixed = {path: snapshot(path) for path in paths}
    configuration = parse(settings.read_bytes())
    for path in tls_files(configuration):
        fixed[path] = snapshot(path)
    for project in configuration['projects']:
        file = Path(project['file'])
        fixed[file] = snapshot(file)
    return fixed


def instance(owner):
    stamp = snapshot(owner)
    record = parse(owner.read_bytes())
    pid = job_pid(LABEL)
    require(type(record['pid']) is int and record['pid'] == pid and pid > 0, 'Worker owner mismatch')
    require(snapshot(owner) == stamp, 'Worker owner changed')
    return stamp, dict(pid=pid, id=record.get('id'))


def settings(node, root, script, host):
    entry = root / script
    route = parse(output(node, entry, '--check', host))
    modules = root / 'dist/worker'
    if not ((modules / 'hostIdentity.js').exists() or (modules / 'observePollers.js').exists()
            or b'--check-pollers' in entry.read_bytes()):
        return route, False
    require((modules / 'hostIdentity.js').is_file(), 'Missing host identity module')
    expected = parse(output(node, entry, '--check-pollers', host))
    keys = ('address', 'namespace', 'taskQueue')
    require(set(expected) == {*keys, 'schemaVersion', 'pollers', 'registrationsSha256', 'configurationSha256'}
            and type(expected['schemaVersion']) is int and expected['schemaVersion'] == 1
            and all(re.fullmatch('[a-f0-9]{64}', expected[k]) for k in
                    ('registrationsSha256', 'configurationSha256'))
            and all(isinstance(expected[k], str) and expected[k] and expected[k] == route[k] for k in keys),
            'Invalid poller configuration')
    settings_file = host / 'worker.json'
    files = [settings_file, *(Path(p['file']) for p in parse(settings_file.read_bytes())['projects'])]
    hashes = [expected['registrationsSha256'], *(snapshot(path)[-1] for path in files)]
    digest = hashlib.sha256(json.dumps(hashes, separators=(',', ':')).encode()).hexdigest()
    require(digest == expected['configurationSha256'], 'Invalid poller input digest')
    pairs = expected['pollers']
    require(isinstance(pairs, list)
            and all(set(p) == {'taskQueue', 'type'} and p['type'] in ('Workflow', 'Activity')
                    for p in pairs)
            and len({(p['taskQueue'], p['type']) for p in pairs}) == len(pairs)
            and list(dict.fromkeys(p['taskQueue'] for p in pairs)) == route['queues']
            and [(p['taskQueue'], p['type']) for p in pairs[:3]] == [
                (route['taskQueue'], 'Workflow'), (route['taskQueue'], 'Activity'),
                (route['taskQueue'] + '.control', 'Activity')], 'Invalid poller pairs')
    return expected, True


def update(args, scratch):
    host = args.host.resolve(strict=True)
    plist = Path.home() / 'Library/LaunchAgents' / (LABEL + '.plist')
    initial_plist = snapshot(plist)
    config = plistlib.loads(plist.read_bytes())
    command = config['ProgramArguments']
    require(isinstance(command, list) and len(command) == 4 and all(isinstance(a, str) for a in command),
            'Unexpected LaunchAgent arguments')
    node, entry, action, root = command
    require(Path(node).is_absolute() and Path(node).resolve(strict=True) == Path(node)
            and os.access(node, os.X_OK) and config.get('Program', node) == node
            and 'BundleProgram' not in config and 'RootDirectory' not in config
            and not config.get('EnableGlobbing'), 'Unexpected LaunchAgent executable')
    environment = config.get('EnvironmentVariables', {})
    require(isinstance(environment, dict), 'Unexpected LaunchAgent environment')
    check_environment(environment)
    check_environment(os.environ)
    script = Path(entry)
    package = script.parents[2]
    require(config['Label'] == LABEL and action == '--run' and Path(root) == host
            and package.name == 'package' and package.is_relative_to(host)
            and script.resolve(strict=True) == script
            and script == package / 'examples/temporal-host/worker.mjs', 'Unexpected LaunchAgent installation')
    relative = script.relative_to(package)
    stage = scratch / 'package'
    owner = host / 'state/host-owner'
    if args.apply:
        fixed = inputs(host, plist, package, args)
        previous = instance(owner)
    original = payload(package)
    installed = original.files
    prepare(args.archive, args.sha256, stage, package, args.lockfile)
    staged = payload(stage)
    candidate = staged.files
    target = settings(node, stage, relative, host)
    differences = sorted(p for p in candidate.keys() | installed.keys() if candidate.get(p) != installed.get(p))
    if differences:
        print('Changed payload paths:', *(str(p) for p in differences), sep='\n', flush=True)
    if not args.apply:
        print('Preview complete. Use --apply during a drained maintenance window.' if differences
              else 'Installed package already matches the archive; no restart required.')
        return

    def stable(expected, current):
        require(snapshot(plist) == initial_plist and inputs(host, plist, package, args) == fixed,
                'LaunchAgent, configuration, evidence or lockfile changed')
        require(payload(stage) == staged and payload(package) == expected, 'Worker package changed')
        if current is None:
            require(not os.path.lexists(owner), 'Unexpected Worker owner')
        else:
            require(instance(owner) == current, 'Worker owner changed')
            check_command(current[1]['pid'], command)

    stable(original, previous)
    source = settings(node, package, relative, host)
    observer = Path('dist/worker/observePollers.js')
    require(not target[1] or observer in candidate, 'Missing candidate poller observer')
    # A pre-observer installation may already implement --check-pollers.
    source_observer = package if observer in installed else stage
    require(not source[1] or (source_observer / observer).is_file(), 'Missing poller observer')

    def temporal(root, configuration, current=None, observer_root=None, retry=False):
        route, exact = configuration
        settings_file = host / 'worker.json'
        command = [node, TOOLS / 'verify-temporal.mjs', root, json.dumps(route), args.receipt,
                   args.artifacts, settings_file, fixed[settings_file][-1]]
        if current is not None:
            command.append(json.dumps(current[1]))
            if exact:
                command.append(observer_root)
        if exact:
            require(parse(output(node, root / relative, '--check-pollers', host)) == route,
                    'Expected pollers changed before observation')
        result = subprocess.run(command, stdout=subprocess.PIPE, text=True, encoding='utf-8')
        if exact:
            require(parse(output(node, root / relative, '--check-pollers', host)) == route,
                    'Expected pollers changed during observation')
        print(result.stdout, end='', flush=True)
        if result.returncode:
            if retry:
                return False
            result.check_returncode()
        if current is not None and exact:
            record = parse(result.stdout.rstrip('\n').split('\n')[-1])
            require(isinstance(record['identity'], str) and record['identity']
                    and isinstance(record['others'], list), 'Missing poller observation')
            return record
        return True

    if not differences:
        require(source == target, 'Installed configuration differs')
        stable(original, previous)
        temporal(package, source, previous, source_observer)
        stable(original, previous)
        print('Installed package already matches the archive; no restart required.')
        return

    def state():
        return parse(output(sys.executable, '-I', TOOLS / 'verify-local.py', 'state', host, '-'))

    subprocess.run([node, stage / relative, '--check-writer', host], check=True)
    protected = [host / 'state', host / 'worker.json', args.receipt, args.artifacts]
    configuration = parse((host / 'worker.json').read_bytes())
    tls = tls_files(configuration)
    # macOS may resolve differently cased names to the same package directory.
    require(not any(parent.samefile(package) for path in tls for parent in path.resolve().parents),
            'Protected Temporal TLS data inside installation')
    protected.extend(Path(configuration[key]) for key in ('codexHome', 'codexBinary'))
    for project in configuration['projects']:
        file = Path(project['file'])
        reg = parse(file.read_bytes())['registration']
        protected.extend([file, Path(reg['workspaceRoot']), Path(reg['artifactRoot'])])
    require(all(not p.resolve().is_relative_to(package) for p in protected),
            'Protected host or project data inside installation')
    old = previous[1]['pid']
    stable(original, previous)
    temporal(package, source, previous, source_observer)
    stable(original, previous)
    if tls or any(source[0][k] != target[0][k] for k in ('address', 'namespace')):
        temporal(stage, target)
    tunnel = job_pid('com.krivega.agent-workflow.tnas-tunnel')
    subprocess.run([sys.executable, '-I', TOOLS / 'verify-local.py', 'processes', host, str(old), str(tunnel)], check=True)
    before = state()
    stable(original, previous)
    subprocess.run(['launchctl', 'bootout', DOMAIN, plist], check=True)
    for _ in range(30):
        try:
            os.kill(old, 0)
        except ProcessLookupError:
            if not owner.exists():
                break
        time.sleep(1)
    else:
        raise ValueError('Previous Worker stop is unconfirmed')
    require(state() == before, 'Host state changed during stop')
    stable(original, None)
    temporal(stage, target)
    stable(original, None)
    subprocess.run(['rsync', '-ric', '--delete', '--exclude=/node_modules', '--exclude=/yarn.lock',
                    '--exclude=.DS_Store', str(stage) + '/', str(package) + '/'], check=True)
    for path in differences:
        if path in candidate:
            (package / path).chmod(0o700 if candidate[path][1] else 0o600)
    replaced = payload(package)
    require(replaced.files == candidate and replaced.dependencies == original.dependencies, 'Installed package differs after rsync')
    stable(replaced, None)
    require(settings(node, package, relative, host) == target, 'Installed configuration differs')
    stable(replaced, None)
    subprocess.run(['launchctl', 'bootstrap', DOMAIN, plist], check=True)
    current = None
    first_pid = None
    for _ in range(30):
        launched = job_pid(LABEL, waiting=True)
        if first_pid is None:
            first_pid = launched
        require(launched == first_pid, 'LaunchAgent PID changed during startup')
        if current is not None or owner.is_file():
            if current is None:
                current = instance(owner)
                require(first_pid is None or current[1]['pid'] == first_pid, 'LaunchAgent PID changed')
                first_pid = current[1]['pid']
                require(current[1]['pid'] != old, 'Previous Worker PID reused')
                require(not target[1] or current[1]['id'] != previous[1]['id'], 'Previous Worker owner reused')
            stable(replaced, current)
            try:
                observation = temporal(package, target, current, package, retry=True)
            finally:
                stable(replaced, current)
            if observation:
                break
        time.sleep(1)
    else:
        raise ValueError('Updated Worker readiness unconfirmed')
    after = state()
    require(after['registrations'] == before['registrations'] and
            all(after['state'].get(k) == v for k, v in before['state'].items()), 'Retained state changed')
    stable(replaced, current)
    print(f"Updated Worker PID {old} -> {current[1]['pid']}.", flush=True)
    if target[1]:
        return dict(kind='worker-update-observation', schemaVersion=1, archiveSha256=args.sha256,
                    lockfileSha256=fixed[args.lockfile][-1], configuration=target[0], owner=current[1],
                    identity=observation['identity'], others=observation['others'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    parser.add_argument('sha256')
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--host', type=Path, default=Path.home() / 'Library/Application Support/agent-workflow/tnas')
    parser.add_argument('--lockfile', type=Path, default=REPO / 'yarn.lock')
    parser.add_argument('--receipt', type=Path, help='Receipt for a completed run on the target host')
    parser.add_argument('--artifacts', type=Path, help='Artifact directory for that run')
    args = parser.parse_args()
    if args.apply and (args.receipt is None or args.artifacts is None):
        parser.error('--apply requires --receipt and --artifacts')
    require(sys.platform == 'darwin', 'Requires macOS launchd')
    os.umask(0o077)
    # Lock the host directory inode; never create or remove a runtime ownership record.
    lock = os.open(args.host, os.O_RDONLY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with tempfile.TemporaryDirectory(prefix='aw-worker-update-') as tmp:
            observation = update(args, Path(tmp))
        if observation is not None:
            emit(observation)
    finally:
        os.close(lock)


def emit(observation):
    line = (json.dumps(observation, ensure_ascii=False, separators=(',', ':')) + '\n').encode()
    require(sys.stdout.buffer.write(line) == len(line), 'Incomplete observation output')
    sys.stdout.buffer.flush()


if __name__ == '__main__':
    main()
