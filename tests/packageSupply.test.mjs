import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  openSync,
  lstatSync,
  renameSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkPackageClosure } from './temporal/packageClosure.mjs';

const repository = fileURLToPath(new URL('../', import.meta.url));

function withQueues(settings, roleQueues) {
  return {
    ...settings,
    registration: {
      ...settings.registration,
      taskDispatch: {
        url: 'https://localhost/',
        ca: '/unused',
        cert: '/unused',
        key: '/unused',
        serverFingerprint: 'a'.repeat(64),
        roleQueues,
      },
    },
  };
}

async function checkNewRunBudget(root, temporary, worker, settings, config, save) {
  const { captureTaskBudget, extendTaskBudget } = await import(
    join(root, 'dist/worker/taskBudget.js')
  );
  const { artifactStore } = await import(join(root, 'dist/adapters/artifacts/files.js'));
  const { readerBudget } = await import(join(root, 'dist/adapters/codex/readerBudget.js'));
  const host = join(temporary, 'offline');
  const state = join(host, 'state');
  const ledger = join(state, 'turn-credits');
  const artifactRoot = join(host, 'artifacts');
  const file = join(host, 'registration.json');
  const request = join(host, 'new-run-budget.json');
  const workerFile = join(host, 'worker.json');
  const { registration, address, namespace, taskQueue } = settings;
  const {
    hostId,
    owner,
    generation,
    project: { projectId },
  } = registration;
  mkdirSync(host, { mode: 0o700 });
  execFileSync('git', ['init', '-q', host]);
  save(file, { ...settings, registration: { ...registration, artifactRoot, workspaceRoot: host } });
  const absent = { sha256: 'a'.repeat(64), bytes: 1 };
  const project = {
    file,
    threadId: 'issuer',
    resumeGrant: absent,
    retainedStartApproval: {
      workflowId: 'aw/task/' + projectId + '/task',
      runId: '00000000-0000-0000-0000-000000000001',
      workspace: host,
      principal: {
        owner,
        threadId: 'issuer',
        turnId: 'turn',
        proof: absent,
        source: { locator: 'missing', hash: absent.sha256 },
      },
    },
  };
  const configured = { ...config, maxTurnStarts: 1, projects: [project], temporalTls: {} };
  save(workerFile, configured);
  function snapshot() {
    return readdirSync(host, { recursive: true })
      .sort()
      .map((name) => {
        const path = join(host, name);
        const stat = lstatSync(path, { bigint: true });
        return [name, stat.ino, stat.ctimeNs, stat.isFile() ? readFileSync(path) : null];
      });
  }
  function blockedOutput() {
    const before = snapshot();
    const readOnly = openSync(request, 'r');
    try {
      const result = spawnSync(process.execPath, [worker, '--check-new-run-budget', host], {
        encoding: 'utf8',
        stdio: ['ignore', readOnly, 'pipe'],
      });
      assert.ifError(result.error);
      assert.deepEqual(snapshot(), before);
      return [result.status, result.stderr.trim()];
    } finally {
      closeSync(readOnly);
    }
  }
  function check(status = 1, expected) {
    const before = snapshot();
    const result = spawnSync(process.execPath, [worker, '--check-new-run-budget', host], {
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    if (expected) assert.deepEqual(JSON.parse(result.stdout), expected);
    else {
      assert.equal(result.stdout, '');
      assert.equal(result.stderr.trim(), 'new-run-budget-unverified');
    }
    assert.deepEqual(snapshot(), before);
  }
  save(request, { projectId, budget: { limit: 1, used: 0, manifest: absent } });
  check();
  const spend = readerBudget(ledger, 1);
  check();
  const store = artifactStore(artifactRoot);
  check();
  const budget = captureTaskBudget(ledger, store, null);
  const input = { projectId, budget };
  save(request, input);
  const output = { address, namespace, taskQueue, projectId, hostId, owner, generation, ...budget };
  check(0, { ...output, newRunBudget: 'compatible', remaining: 1 });
  const blockedCompatible = blockedOutput();
  const other = join(host, 'other.json');
  save(other, {
    ...settings,
    registration: {
      ...registration,
      workspaceRoot: host,
      artifactRoot: join(host, 'missing'),
      project: { ...registration.project, projectId: 'other' },
    },
  });
  save(workerFile, { ...configured, projects: [{ file: other, threadId: 'other' }, project] });
  check(0, { ...output, newRunBudget: 'compatible', remaining: 1 });
  const second = JSON.parse(readFileSync(other, 'utf8'));
  save(other, withQueues(second, { ReviewWorkflow: 'reviews' }));
  check(0, { ...output, newRunBudget: 'compatible', remaining: 1 });
  save(other, withQueues(second, { ReviewWorkflow: taskQueue + '.control' }));
  check();
  save(other, withQueues(second, { FinalizationWorkflow: 'archive' }));
  check();
  save(workerFile, configured);
  // Change an already parsed input while the real verifier opens its manifest.
  const hook = join(temporary, 'replace-input.cjs');
  writeFileSync(
    hook,
    `
    const fs = require('node:fs');
    const open = fs.openSync;
    fs.openSync = function(path, ...args) {
      if (path === ${JSON.stringify(join(artifactRoot, budget.manifest.sha256))})
        fs.writeFileSync(${JSON.stringify(workerFile)}, '{}');
      return open.call(this, path, ...args);
    };
    require('node:module').syncBuiltinESMExports();
  `,
  );
  const changed = spawnSync(
    process.execPath,
    ['--require', hook, worker, '--check-new-run-budget', host],
    { encoding: 'utf8' },
  );
  assert.equal(changed.status, 1);
  assert.equal(changed.stdout, '');
  assert.equal(readFileSync(workerFile, 'utf8'), '{}');
  assert.equal(changed.stderr.trim(), 'new-run-budget-unverified');
  save(workerFile, configured);
  writeFileSync(request, JSON.stringify(input).replace('"used":0', '"used":1,"used":0'));
  check();
  writeFileSync(request, JSON.stringify(input).replace('"limit":1', '"limit":1.00000000000000001'));
  check();
  for (const invalid of [
    { ...input, projectId: 'missing' },
    { ...input, directory: ledger },
    { projectId, budget: { ...budget, used: 1 } },
    { projectId, budget: { ...budget, manifest: { ...budget.manifest, bytes: 0 } } },
  ]) {
    save(request, invalid);
    check();
  }
  save(request, input);
  writeFileSync(request, '{private-secret');
  check();
  save(request, input);
  chmodSync(request, 0o644);
  check();
  chmodSync(request, 0o600);
  for (const change of [
    { projects: [project, project] },
    { maxTurnStarts: 2 },
    { resumeWritten: {} },
  ]) {
    save(workerFile, { ...configured, ...change });
    check();
  }
  save(workerFile, configured);
  for (const marker of [
    'host-owner',
    'host-recovery-lock',
    'host-successor-interrupted',
    'turn-credits/lock',
  ]) {
    const path = join(state, marker);
    symlinkSync('missing', path);
    check();
    rmSync(path);
  }
  renameSync(ledger, ledger + '-original');
  cpSync(ledger + '-original', ledger, { recursive: true });
  check();
  rmSync(ledger, { recursive: true });
  renameSync(ledger + '-original', ledger);
  spend('b'.repeat(64), 'c'.repeat(64));
  check();
  const full = captureTaskBudget(ledger, store, budget.manifest);
  save(request, { projectId, budget: full });
  check(2, { ...output, ...full, newRunBudget: 'exhausted', remaining: 0 });
  assert.deepEqual(
    [blockedCompatible, blockedOutput()],
    [
      [1, 'new-run-budget-unverified'],
      [1, 'new-run-budget-unverified'],
    ],
  );
  extendTaskBudget(ledger, store, full, 2, 'run');
  const { limit, used, manifest } = captureTaskBudget(ledger, store, full.manifest);
  save(workerFile, { ...configured, maxTurnStarts: 2 });
  save(request, { projectId, budget: { limit, used, manifest } });
  check();
}

function checkUpdateObservation(root, temporary, configuration, owner, identity, temporalTls) {
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const artifact = Buffer.from('completed');
  const result = { status: 'done', result: { sha256: sha(artifact), bytes: artifact.length } };
  const receipt = join(temporary, 'update-receipt.json');
  writeFileSync(join(temporary, result.result.sha256), artifact);
  writeFileSync(
    receipt,
    JSON.stringify({
      workflowId: 'task',
      runId: 'run',
      result,
      artifactSHA256: sha(artifact),
      responseSHA256: sha(JSON.stringify(result)),
    }),
  );
  const hook = join(root, 'observe-update.cjs');
  writeFileSync(
    hook,
    `
    const assert = require('node:assert/strict');
    const configuration = ${JSON.stringify(configuration)};
    const identity = ${JSON.stringify(identity)};
    const pairs = [...configuration.pollers];
    const mode = process.env.OBSERVE_CASE;
    const Connection = { connect(options) {
      console.error('connect-attempt');
      const expected = {address:configuration.address,connectTimeout:5000};
      if (mode.startsWith('tls')) {
        expected.tls = {serverRootCACertificate:Buffer.from('secret-ca'),
          clientCertPair:{crt:Buffer.from('secret-cert'),key:Buffer.from('secret-key')}};
      }
      assert.deepEqual(options, expected);
      if (mode === 'tls-error') throw Error('secret-key');
      return {
        withDeadline: (_, fn) => fn(),
        healthService: { check: () => ({status:1}) },
        workflowService: {
          getSystemInfo: () => ({}),
          describeNamespace: ({namespace}) => ({namespaceInfo:{name:namespace}}),
          describeTaskQueue(request) {
            const {taskQueue:name,type} = pairs.shift();
            assert.deepEqual(request,{namespace:configuration.namespace,taskQueue:{name,kind:1},taskQueueType:type==='Workflow'?1:2});
            return {pollers:[{identity:identity+'-old'}, ...(!pairs.length && mode==='partial'?[]:[{identity}])]};
          },
        },
        close() { if(mode==='close') throw Error('close refused'); },
      };
    }};
    class Client {
      constructor({namespace}) {
        assert.equal(namespace,configuration.namespace);
        this.workflow = {
          list: () => [],
          getHandle(workflowId,runId) {
            assert.deepEqual([workflowId,runId],['task','run']);
            assert.equal(pairs.length,0);
            return {
              describe:()=>({runId,status:{name:'COMPLETED'}}),
              result:()=>mode==='history'?{}:${JSON.stringify(result)},
            };
          },
        };
      }
    }
    require.cache[require.resolve('@temporalio/client')] = {loaded:true,exports:{Client,Connection}};
  `,
  );
  const settings = join(temporary, 'update-worker.json');
  for (const mode of [
    'ok',
    'partial',
    'history',
    'close',
    'tls',
    'tls-error',
    'tls-public',
    'tls-old',
    'tls-changed',
  ]) {
    const config = JSON.stringify(mode.startsWith('tls') ? { temporalTls } : {});
    writeFileSync(settings, mode === 'tls-changed' ? '{}' : config, { mode: 0o600 });
    chmodSync(temporalTls.key, mode === 'tls-public' ? 0o644 : 0o600);
    const host = join(root, 'examples/temporal-host');
    if (mode === 'tls-old') {
      renameSync(host, host + '.saved');
      mkdirSync(host);
      writeFileSync(join(host, 'worker.mjs'), '// temporalClientTls(config.temporalTls)');
    }
    const checked = spawnSync(
      process.execPath,
      [
        '--require',
        hook,
        join(repository, 'scripts/worker-update/verify-temporal.mjs'),
        root,
        JSON.stringify(configuration),
        receipt,
        temporary,
        settings,
        sha(config),
        JSON.stringify(owner),
        root,
      ],
      { encoding: 'utf8', env: { ...process.env, OBSERVE_CASE: mode } },
    );
    if (mode === 'tls-old') {
      rmSync(host, { recursive: true });
      renameSync(host + '.saved', host);
    }
    assert.ifError(checked.error);
    const blocked = ['tls-old', 'tls-public', 'tls-changed'].includes(mode);
    assert.equal(checked.stderr.match(/connect-attempt/gu)?.length ?? 0, blocked ? 0 : 1);
    assert.doesNotMatch(checked.stdout + checked.stderr, /secret-/u);
    if (mode === 'ok' || mode === 'tls') {
      assert.equal(checked.status, 0, checked.stderr);
      assert.deepEqual(JSON.parse(checked.stdout.trim().split('\n').at(-1)), {
        identity,
        others: configuration.pollers.map((pair) => ({ ...pair, identities: [identity + '-old'] })),
      });
    } else {
      assert.equal(checked.status, 1);
      assert.match(
        checked.stderr,
        {
          partial: /missing-poller/u,
          history: /AssertionError/u,
          close: /close refused/u,
          'tls-changed': /Worker settings changed/u,
        }[mode] ?? /Temporal TLS/u,
      );
      assert.doesNotMatch(checked.stdout, /"others"/u);
    }
  }
}

function checkDispatchInstance(root, host, worker, configuration, save) {
  const owner = { pid: 123, id: '12345678-1234-4234-8234-123456789abc' };
  const identity = '123@aw-' + owner.id + '-' + configuration.configurationSha256;
  const row = {
    kind: 'worker-update-observation',
    schemaVersion: 1,
    archiveSha256: 'a'.repeat(64),
    lockfileSha256: 'b'.repeat(64),
    configuration,
    owner,
    identity,
    others: [{ ...configuration.pollers[0], identities: ['прежний-偵探'] }],
  };
  const path = join(host, 'dispatch-instance.json');
  const closed = join(host, 'closed');
  const hook = join(root, 'check-instance.mjs');
  const tls = Object.fromEntries(
    ['ca', 'cert', 'key'].map((name) => {
      const file = join(host, 'dispatch-' + name);
      writeFileSync(file, name, { mode: 0o600 });
      return [name, file];
    }),
  );
  save(join(host, 'dispatch.json'), { temporalTls: tls });
  writeFileSync(
    hook,
    `
    import assert from 'node:assert/strict';
    import { appendFileSync, cpSync, renameSync, writeFileSync } from 'node:fs';
    import { Connection } from '@temporalio/client';
    const timer = globalThis.setTimeout;
    function stallGit() {
      // Leave one second on the command's original monotonic clock.
      const now=performance.now.bind(performance);
      Object.defineProperty(performance,'now',{value:()=>now()+119000});
      process.env.PATH=process.env.STALL_BIN+':'+process.env.PATH;
    }
    globalThis.setTimeout = (fn,ms,...args) => {
      if(ms===120000 && process.env.STALL_AT==='initial') stallGit();
      return timer(fn,ms===2000?0:ms===120000 && process.env.FAIL==='hang'?250:ms,...args);
    };
    Connection.lazy = ({address,tls}) => {
      writeFileSync(${JSON.stringify(closed)},'opened');
      assert.equal(address,process.env.EXPECTED_ADDRESS ?? '127.0.0.1:7233');
      assert.deepEqual(tls,{serverRootCACertificate:Buffer.from('ca'),clientCertPair:{crt:Buffer.from('cert'),key:Buffer.from('key')}});
      let i=0;
      return {
        withDeadline: (deadline,fn) => {assert(deadline instanceof Date); return fn()},
        workflowService:{describeTaskQueue: async () => {
          if(process.env.FAIL==='rpc') throw Error('private-rpc');
          return {pollers:[{identity:process.env.OBSERVED_IDENTITY ?? ${JSON.stringify(identity)},lastAccessTime:{seconds:'1796000000',nanos:Math.floor(i++/${configuration.pollers.length})}}]};
        }},
        close: async () => {
          writeFileSync(${JSON.stringify(closed)},'closed');
          if(process.env.STALL_AT==='recheck') stallGit();
          if(process.env.CHANGE) appendFileSync(process.env.CHANGE,' ');
          if(process.env.REPLACE_DIRECTORY) {
            const path=process.env.REPLACE_DIRECTORY;
            renameSync(path,path+'.saved');
            cpSync(path+'.saved',path,{recursive:true});
          }
          if(process.env.REDIRECT_GIT) writeFileSync(process.env.REDIRECT_GIT,process.env.NEW_GIT);
          if(process.env.FAIL==='close') throw Error('private-close');
          if(process.env.FAIL==='hang') await new Promise(()=>{});
        }
      };
    };
  `,
  );
  const line = JSON.stringify(row) + '\n';
  const invoke = (
    input = line,
    env = {},
    fd = 'pipe',
    expected = createHash('sha256').update(input).digest('hex'),
  ) => {
    rmSync(closed, { force: true });
    writeFileSync(path, input, { mode: 0o600 });
    return spawnSync(
      process.execPath,
      ['--import', hook, worker, '--check-dispatch-instance', host, expected],
      {
        encoding: 'utf8',
        env: { ...process.env, ...env },
        stdio: ['ignore', fd, 'pipe'],
        timeout: 10000,
      },
    );
  };
  const ok = invoke();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(readFileSync(closed, 'utf8'), 'closed');
  assert.deepEqual(JSON.parse(ok.stdout), {
    observationSha256: createHash('sha256').update(line).digest('hex'),
    historicalOtherPairs: 1,
    firstNs: configuration.pollers.map(() => '1796000000000000000'),
    lastNs: configuration.pollers.map(() => '1796000000000000001'),
  });
  function failed(result) {
    assert.deepEqual(
      [result.status, result.stdout ?? '', result.stderr.trim()],
      [1, '', 'dispatch-instance-unverified'],
    );
  }
  failed(invoke(line, {}, 'pipe', '0'.repeat(64)));
  for (const input of [
    line.trim(),
    line.replace('"pid":123', '"pid":123,"pid":123'),
    ...[
      { identity: identity + 'x' },
      { owner: { ...owner, extra: true } },
      { archiveSha256: 'bad' },
      { others: [{ ...row.others[0], identities: [identity] }] },
      ...[
        { namespace: 'other' },
        { registrationsSha256: 'c'.repeat(64) },
        { pollers: configuration.pollers.slice(1) },
      ].map((change) => ({ configuration: { ...configuration, ...change } })),
    ].map((change) => JSON.stringify({ ...row, ...change }) + '\n'),
  ]) {
    failed(invoke(input));
    assert.throws(() => readFileSync(closed), { code: 'ENOENT' });
  }
  for (const FAIL of ['rpc', 'close', 'hang']) {
    failed(invoke(line, { FAIL }));
    assert.equal(readFileSync(closed, 'utf8'), 'closed');
  }
  for (const CHANGE of [
    path,
    join(host, 'worker.json'),
    join(host, 'worker-registration.json'),
    join(host, 'dispatch.json'),
    tls.key,
  ]) {
    const before = readFileSync(CHANGE);
    failed(invoke(line, { CHANGE }));
    assert.equal(readFileSync(closed, 'utf8'), 'closed');
    writeFileSync(CHANGE, before);
  }
  const settings = join(host, 'worker.json');
  const original = readFileSync(settings, 'utf8');
  for (const changed of [
    original.replace('issuer', 'other'),
    original.replace('"issuer"', '"issuer","threadId":"issuer"'),
  ]) {
    writeFileSync(settings, changed);
    failed(invoke());
    assert.throws(() => readFileSync(closed), { code: 'ENOENT' });
  }
  writeFileSync(settings, original);
  chmodSync(path, 0o644);
  failed(invoke());
  chmodSync(path, 0o600);
  const fd = openSync(path, 'r');
  try {
    failed(invoke(line, {}, fd));
  } finally {
    closeSync(fd);
  }
  // Use the producer's real hashes even when both hosts share incompatible settings.
  const parsed = JSON.parse(original);
  const project = parsed.projects[0];
  const initial = readFileSync(project.file);
  const registered = JSON.parse(initial);
  const proof = { sha256: 'a'.repeat(64), bytes: 1 };
  const pollerArgs = [worker, '--check-pollers', host];
  const describe = () => JSON.parse(execFileSync(process.execPath, pollerArgs));
  function current(env = {}, configuration = describe()) {
    const identity = owner.pid + '@aw-' + owner.id + '-' + configuration.configurationSha256;
    return invoke(JSON.stringify({ ...row, configuration, identity }) + '\n', {
      ...env,
      OBSERVED_IDENTITY: identity,
    });
  }
  const protectedAddress = '127.0.0.1:17243';
  save(project.file, { ...registered, address: protectedAddress });
  function rejectPollers() {
    const result = spawnSync(process.execPath, pollerArgs, { encoding: 'utf8' });
    assert.deepEqual(
      [result.status, result.stdout, result.stderr.trim()],
      [1, '', 'pollers-unverified'],
    );
  }
  rejectPollers();
  save(settings, { ...parsed, temporalTls: tls });
  const protectedConfig = describe();
  assert.equal(protectedConfig.address, protectedAddress);
  writeFileSync(settings, original);
  failed(invoke());
  assert.throws(() => readFileSync(closed), { code: 'ENOENT' });
  assert.equal(current({ EXPECTED_ADDRESS: protectedAddress }, protectedConfig).status, 0);
  save(join(host, 'dispatch.json'), {});
  failed(current({ EXPECTED_ADDRESS: protectedAddress }, protectedConfig));
  assert.throws(() => readFileSync(closed), { code: 'ENOENT' });
  save(join(host, 'dispatch.json'), { temporalTls: tls });
  save(settings, { ...parsed, temporalTls: tls });
  for (const address of ['0.0.0.0:17243', 'other:17243', '127.0.0.1:17244']) {
    save(project.file, { ...registered, address });
    rejectPollers();
    failed(current({ EXPECTED_ADDRESS: address }, { ...protectedConfig, address }));
    assert.throws(() => readFileSync(closed), { code: 'ENOENT' });
  }
  writeFileSync(project.file, initial);
  writeFileSync(settings, original);
  const approval = {
    socket: '/socket',
    threadId: 'different',
    observerKey: 'a'.repeat(59) + '=',
    publisherKey: 'b'.repeat(59) + '=',
    journal: {
      sessionsRoot: '/sessions',
      path: '/sessions/log',
      uid: 1,
      device: 1,
      inode: 1,
      prefix: proof,
    },
  };
  const taskTemplates = { path: 'templates', commit: 'a'.repeat(40), approval };
  const saveCatalog = () =>
    save(project.file, {
      ...registered,
      registration: { ...registered.registration, taskTemplates },
    });
  saveCatalog();
  failed(current());
  assert.throws(() => readFileSync(closed), { code: 'ENOENT' });
  approval.threadId = project.threadId;
  saveCatalog();
  assert.equal(current().status, 0);

  const primary = join(host, 'primary');
  const retained = join(host, 'retained');
  const foreign = join(host, 'foreign');
  for (const repo of [primary, foreign]) execFileSync('git', ['init', '-q', repo]);
  mkdirSync(retained);
  const gitFile = join(retained, '.git');
  const gitLink = (dir) => 'gitdir: ' + join(dir, '.git') + '\n';
  writeFileSync(gitFile, gitLink(primary));
  registered.registration.workspaceRoot = primary;
  save(project.file, registered);
  project.retainedStartApproval = {
    workflowId: 'aw/task/' + registered.registration.project.projectId + '/task',
    runId: '00000000-0000-0000-0000-000000000001',
    workspace: retained,
    principal: {
      owner: registered.registration.owner,
      threadId: project.threadId,
      turnId: 'turn',
      proof,
      source: { locator: 'source', hash: proof.sha256 },
    },
  };
  save(settings, parsed);
  assert.equal(current().status, 0);
  const bin = join(host, 'stall-bin');
  mkdirSync(bin);
  const marker = join(bin, 'state');
  writeFileSync(
    join(bin, 'git'),
    `#!${process.execPath}
    const fs=require('node:fs');
    process.on('SIGTERM',()=>{});
    fs.writeFileSync(${JSON.stringify(marker)},String(process.pid));
    setTimeout(()=>{
      fs.writeFileSync(${JSON.stringify(marker)},'survived');
      console.error('private-git-error');
      process.exit(1);
    },2000);
  `,
    { mode: 0o700 },
  );
  const stalled = ['initial', 'recheck'].map((STALL_AT) => {
    rmSync(marker, { force: true });
    failed(current({ STALL_AT, STALL_BIN: bin }));
    if (STALL_AT === 'initial') assert.throws(() => readFileSync(closed), { code: 'ENOENT' });
    else assert.equal(readFileSync(closed, 'utf8'), 'closed');
    return readFileSync(marker, 'utf8');
  });
  for (const pid of stalled) {
    assert.match(pid, /^[1-9][0-9]*$/u);
    assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' });
  }
  for (const directory of [retained, primary, join(primary, '.git')]) {
    failed(current({ REPLACE_DIRECTORY: directory }));
    assert.equal(readFileSync(closed, 'utf8'), 'closed');
    rmSync(directory, { recursive: true });
    renameSync(directory + '.saved', directory);
  }
  failed(current({ REDIRECT_GIT: gitFile, NEW_GIT: gitLink(foreign) }));
  assert.equal(readFileSync(gitFile, 'utf8'), gitLink(foreign));
  writeFileSync(project.file, initial);
  writeFileSync(settings, original);
  rmSync(join(host, 'dispatch.json'));
}

async function checkPackagedWorker(root, temporary, run) {
  const worker = join(root, 'examples/temporal-host/worker.mjs');
  const route = { address: '127.0.0.1:7233', namespace: 'host-test', taskQueue: 'tasks' };
  const registration = {
    schemaVersion: 1,
    ...route,
    registration: {
      project: JSON.parse(readFileSync(join(root, 'examples/neutral/project.json'), 'utf8')),
      hostId: 'host',
      owner: 'owner',
      generation: 1,
      workspaceRoot: temporary,
      artifactRoot: join(temporary, 'artifacts'),
      commands: {},
      taskBackend: 'required',
    },
  };
  const file = join(temporary, 'worker-registration.json');
  const save = (path, value) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  save(file, registration);
  const config = {
    codexBinary: join(temporary, 'codex'),
    codexHome: temporary,
    disabledServers: [],
    profile: { model: 'test', effort: 'medium', clientVersion: '0.171.0-alpha.13' },
    maxTurnStarts: 0,
    projects: [{ file, threadId: 'issuer' }],
  };
  save(join(temporary, 'worker.json'), config);
  assert.deepEqual(JSON.parse(run(process.execPath, [worker, '--check', temporary])), {
    ...route,
    queues: ['tasks', 'tasks.control'],
    projects: 1,
  });
  save(
    file,
    withQueues(registration, {
      FinalizationWorkflow: 'archive',
      ReviewWorkflow: 'archive.control',
      AuditWorkflow: 'archive.control',
    }),
  );
  assert.deepEqual(JSON.parse(run(process.execPath, [worker, '--check', temporary])), {
    ...route,
    queues: ['tasks', 'tasks.control', 'archive', 'archive.control', 'archive.control.control'],
    projects: 1,
  });
  const args = [worker, '--check-pollers', temporary];
  const describe = () => JSON.parse(run(process.execPath, args));
  const receipt = describe();
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const workerFile = join(temporary, 'worker.json');
  const { parsePreparedTaskRegistration } = await import(
    join(root, 'dist/client/preparedTaskRegistration.js')
  );
  const parsed = parsePreparedTaskRegistration(JSON.parse(readFileSync(file, 'utf8')), temporary);
  const registrationsSha256 = sha(
    JSON.stringify([{ registration: parsed.registration, threadId: 'issuer' }]),
  );
  assert.deepEqual(receipt, {
    schemaVersion: 1,
    ...route,
    pollers: [
      ['tasks', 'Workflow'],
      ['tasks', 'Activity'],
      ['tasks.control', 'Activity'],
      ['archive', 'Workflow'],
      ['archive', 'Activity'],
      ['archive.control', 'Workflow'],
      ['archive.control', 'Activity'],
      ['archive.control.control', 'Activity'],
    ].map(([taskQueue, type]) => ({ taskQueue, type })),
    registrationsSha256,
    configurationSha256: sha(
      JSON.stringify([registrationsSha256, sha(readFileSync(workerFile)), sha(readFileSync(file))]),
    ),
  });
  save(workerFile, { ...config, maxTurnStarts: 1 });
  checkDispatchInstance(root, temporary, worker, receipt, save);
  const changed = describe();
  assert.equal(changed.registrationsSha256, registrationsSha256);
  assert.notEqual(changed.configurationSha256, receipt.configurationSha256);
  save(workerFile, { ...config, projects: [{ file, threadId: 'other' }] });
  const rebound = describe();
  assert.notEqual(rebound.registrationsSha256, registrationsSha256);
  assert.notEqual(rebound.configurationSha256, receipt.configurationSha256);
  save(workerFile, config);
  assert.deepEqual(describe(), receipt);
  const original = JSON.parse(readFileSync(file, 'utf8'));
  save(file, { ...original, registration: { ...original.registration, generation: 2 } });
  const renewed = describe();
  assert.deepEqual(renewed.pollers, receipt.pollers);
  assert.notEqual(renewed.registrationsSha256, registrationsSha256);
  assert.notEqual(renewed.configurationSha256, receipt.configurationSha256);
  const readOnly = openSync(file, 'r');
  try {
    const failure = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      stdio: ['ignore', readOnly, 'pipe'],
    });
    assert.equal(failure.status, 1);
    assert.equal(failure.stderr.trim(), 'pollers-unverified');
  } finally {
    closeSync(readOnly);
  }
  writeFileSync(file, 'private-invalid-input');
  const invalid = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.deepEqual(
    [invalid.status, invalid.stdout, invalid.stderr.trim()],
    [1, '', 'pollers-unverified'],
  );
  save(
    file,
    withQueues(registration, {
      FinalizationWorkflow: 'reviews.control',
      ReviewWorkflow: 'reviews',
    }),
  );
  for (const action of ['--check', '--run', '--check-pollers']) {
    const rejected = spawnSync(process.execPath, [worker, action, temporary], { encoding: 'utf8' });
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, '');
    assert.match(
      rejected.stderr,
      action === '--check-pollers' ? /pollers-unverified/u : /task-dispatch-role-queue/u,
    );
  }
  // Dispatch must still reach its own configuration so existing runs can be controlled.
  const dispatch = spawnSync(process.execPath, [worker, '--dispatch', temporary], {
    encoding: 'utf8',
  });
  assert.equal(dispatch.status, 1);
  assert.match(dispatch.stderr, /ENOENT.*dispatch\.json/u);
  save(file, registration);
  await checkNewRunBudget(root, temporary, worker, registration, config, save);
  const writerAccount = join(temporary, 'writer-account.json');
  const inventory = join(temporary, 'writer-inventory.json');
  writeFileSync(
    config.codexBinary,
    `#!${process.execPath}
if (process.argv[2] === '--version') {
  console.log('codex-cli 0.171.0-alpha.13.2');
} else {
  const fs = require('node:fs');
  const path = require('node:path');
  const assert = require('node:assert/strict');
  const reader = process.cwd() === ${JSON.stringify(temporary)};
  if (!reader) assert.equal(path.dirname(process.cwd()), ${JSON.stringify(join(temporary, 'artifacts', 'copies'))});
  assert.equal(process.env.CODEX_HOME, ${JSON.stringify(config.codexHome)});
  assert.deepEqual(process.argv.slice(-2), ['app-server', '--stdio']);
  const lines = require('node:readline').createInterface({ input: process.stdin });
  lines.on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialized') return;
    let result;
    if (method === 'initialize') result = {};
    else if (method === 'account/read') {
      assert.equal(reader, false);
      assert.deepEqual(params, { refreshToken: false });
      result = JSON.parse(fs.readFileSync(${JSON.stringify(writerAccount)}));
    } else if (method === 'mcpServerStatus/list') {
      assert.deepEqual(params, { limit: 100, detail: 'toolsAndAuthOnly' });
      result = JSON.parse(fs.readFileSync(${JSON.stringify(inventory)}));
    } else throw Error('unexpected RPC ' + method);
    console.log(JSON.stringify({ id, result }));
  });
}
`,
    { mode: 0o700 },
  );
  save(writerAccount, { requiresOpenaiAuth: true, account: null });
  for (const action of ['--check-writer', '--run']) {
    const denied = spawnSync(process.execPath, [worker, action, temporary], {
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /Writer login unavailable/u);
  }
  save(writerAccount, { requiresOpenaiAuth: true, account: { type: 'chatgpt' } });
  save(inventory, { data: [], nextCursor: 'more' });
  const partial = spawnSync(process.execPath, [worker, '--check-writer', temporary], {
    encoding: 'utf8',
  });
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /task-tools-inventory-unknown/u);
  save(inventory, { data: [], nextCursor: null });
  assert.deepEqual(JSON.parse(run(process.execPath, [worker, '--check-writer', temporary])), {
    writerPreflight: 'passed',
    projects: 1,
  });
  assert.deepEqual(readdirSync(join(temporary, 'artifacts', 'copies')), []);
  // Intercept the installed SDK boundary. No server or model is involved.
  const hook = join(root, 'observe-worker.mjs');
  writeFileSync(
    hook,
    `
    import { existsSync, readFileSync } from 'node:fs';
    import { Worker, Runtime, NativeConnection } from '@temporalio/worker';
    const fail = process.env.FAIL_FINALIZER === 'yes';
    let joined = 0;
    Runtime.install = () => {};
    NativeConnection.connect = async (options) => {
      const {deepStrictEqual} = await import('node:assert');
      const expected = {address:'127.0.0.1:7233'};
      if (JSON.parse(readFileSync('worker.json')).temporalTls) {
        expected.tls = {serverRootCACertificate:Buffer.from('secret-ca'),
          clientCertPair:{crt:Buffer.from('secret-cert'),key:Buffer.from('secret-key')}};
      }
      deepStrictEqual(options, expected);
      return {close() {
        deepStrictEqual(joined, workers.length);
        deepStrictEqual(existsSync('state/host-owner'), fail);
        if (fail) throw Error('close-after-join');
      }};
    };
    const workers = [];
    Worker.create = async ({identity, taskQueue, workflowsPath, activities}) => {
      workers.push({identity, taskQueue, workflows: !!workflowsPath, activities: !!activities});
      const {promise, resolve, reject} = Promise.withResolvers();
      let state = 'INITIALIZED';
      return {
        getState: () => state,
        run() {
          state = 'RUNNING';
          if (taskQueue === 'archive') {
            const owner = JSON.parse(readFileSync('state/host-owner'));
            console.log(JSON.stringify({owner, workers}));
            if (fail) {
              state = 'FAILED';
              reject(Error('finalizer-failed'));
            } else process.emit('SIGTERM');
          }
          return promise.finally(() => { joined++; });
        },
        shutdown() {
          if (state !== 'RUNNING') throw Error('already stopped');
          state = 'STOPPING';
          setImmediate(() => {
            if (!existsSync('state/host-owner')) return reject(Error('early release'));
            state = 'STOPPED';
            resolve();
          });
        }
      };
    };
  `,
  );
  const finalizationDirectory = join(temporary, 'archive');
  mkdirSync(finalizationDirectory, { mode: 0o700 });
  mkdirSync(join(temporary, 'sessions'), { mode: 0o700 });
  const temporalTls = Object.fromEntries(
    ['ca', 'cert', 'key'].map((name) => {
      const path = join(temporary, 'update-' + name);
      writeFileSync(path, 'secret-' + name, { mode: 0o600 });
      return [name, path];
    }),
  );
  save(workerFile, { ...config, finalizationDirectory });
  save(
    file,
    withQueues(registration, { FinalizationWorkflow: 'archive', ReviewWorkflow: 'review.control' }),
  );
  run(process.execPath, ['--import', hook, worker, '--run', temporary]);
  save(workerFile, { ...config, finalizationDirectory, temporalTls });
  const expected = describe();
  const observed = JSON.parse(
    run(process.execPath, ['--import', hook, worker, '--run', temporary]),
  );
  const identity =
    observed.owner.pid + '@aw-' + observed.owner.id + '-' + expected.configurationSha256;
  checkUpdateObservation(root, temporary, expected, observed.owner, identity, temporalTls);
  const actual = [];
  for (const options of observed.workers) {
    assert.equal(options.identity, identity);
    if (options.workflows) actual.push({ taskQueue: options.taskQueue, type: 'Workflow' });
    if (options.activities) actual.push({ taskQueue: options.taskQueue, type: 'Activity' });
  }
  assert.equal(actual.length, expected.pollers.length);
  assert.deepEqual(new Set(actual), new Set(expected.pollers));
  const failed = spawnSync(process.execPath, ['--import', hook, worker, '--run', temporary], {
    cwd: temporary,
    env: { ...process.env, FAIL_FINALIZER: 'yes' },
    encoding: 'utf8',
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Error: finalizer-failed/u);
  assert.match(failed.stderr, /Error: close-after-join/u);
  save(file, registration);
  for (const clientVersion of ['0.169.1', '0.171.0-alpha.13.1']) {
    save(join(temporary, 'worker.json'), {
      ...config,
      profile: { ...config.profile, clientVersion },
    });
    const incompatible = spawnSync(process.execPath, [worker, '--check-writer', temporary], {
      encoding: 'utf8',
    });
    assert.equal(incompatible.status, 1);
    assert.ok(
      incompatible.stderr.includes(
        `Expected Codex CLI ${clientVersion}, got codex-cli 0.171.0-alpha.13.2`,
      ),
    );
  }
  save(join(temporary, 'worker.json'), config);
  if (process.platform === 'darwin') {
    const plist = run(process.execPath, [worker, '--plist', temporary]);
    const parsed = JSON.parse(
      execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', '-'], {
        input: plist,
      }),
    );
    assert.deepEqual(parsed.ProgramArguments, [process.execPath, worker, '--run', temporary]);
    assert.equal(parsed.WorkingDirectory, temporary);
  }
  const second = join(temporary, 'second.json');
  save(second, { ...registration, namespace: 'other' });
  config.projects.push({ file: second, threadId: 'issuer' });
  save(join(temporary, 'worker.json'), config);
  const mismatch = spawnSync(process.execPath, [worker, '--check', temporary], {
    encoding: 'utf8',
  });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /Project routes must match/u);
}

test('actual package keeps CLI, SDK and versioned instructions without development payloads', async () => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'aw-package-supply-')));
  const run = (file, args, cwd = temporary) =>
    execFileSync(file, args, {
      cwd,
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 8 * 1024 * 1024,
    });
  try {
    const original = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8'));
    for (const hook of ['prepack', 'postpack', 'prepare'])
      assert.equal(original.scripts[hook], undefined);
    const [packed] = JSON.parse(
      run(
        'npm',
        ['pack', '--json', '--offline', '--ignore-scripts', '--pack-destination', temporary],
        repository,
      ),
    );
    const archive = join(temporary, packed.filename);
    const entries = run('/usr/bin/tar', ['-tzf', archive]).trim().split('\n');
    for (const entry of entries) {
      assert.doesNotMatch(
        entry,
        /\.(?:test|integration\.test)\.ts$|\.map$|__pycache__|\.DS_Store/u,
      );
      assert.doesNotMatch(
        entry,
        /^package\/(?:comparison|examples\/temporal-consumers|src\/(?:client|workflows|worker))\//u,
      );
      assert.doesNotMatch(entry, /^package\/harness2\/(?!README\.md$)/u);
    }
    for (const testOnly of [
      'cli/storageWorker.ts',
      'adapters/storage/processEvidenceStore.ts',
      'cli/legacyTaskChatCommand.ts',
      'cli/main.ts',
      'cli/harness2-entry.mjs',
      'tests/fixtures/qualification/suite.json',
    ])
      assert.ok(
        !entries.includes('package/' + testOnly),
        'unexpected storage process: ' + testOnly,
      );
    const bytes = readFileSync(archive);
    const closure = checkPackageClosure({
      schemaVersion: 1,
      npmIntegrity: packed.integrity,
      archive: {
        path: archive,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        bytes: bytes.length,
      },
      additionalRoots: [],
      trustedAssets: [],
    });
    assert.deepEqual(closure.errors, []);
    for (const entry of entries.filter((name) =>
      /^package\/(?:src|application|adapters\/storage)\/.*\.ts$/u.test(name),
    ))
      assert.ok(closure.reachable.includes(entry), 'unreachable runtime source: ' + entry);
    run('/usr/bin/tar', ['-xzf', archive, '-C', temporary]);
    const root = join(temporary, 'package');
    const guide = 'docs/temporal-operation.md';
    const section = 'Подготовленный старт из чата';
    const anchor = section.toLowerCase().replaceAll(' ', '-');
    assert.ok(
      readFileSync(join(root, 'CURRENT-CHAT.md'), 'utf8').includes(`](${guide}#${anchor})`),
    );
    assert.ok(
      readFileSync(join(root, guide), 'utf8')
        .split('\n')
        .includes('### ' + section),
    );
    // Check file contents as well as names: a public guide can acquire a machine-local path.
    for (const entry of entries) {
      const path = join(temporary, entry);
      if (entry.endsWith('/')) continue;
      assert.doesNotMatch(
        readFileSync(path, 'utf8'),
        /(?:^|[^a-z0-9])(?:\/(?:Users|home)\/[^/\s]+\/|\/(?:private\/)?var\/folders\/|[A-Z]:[\\/]+Users[\\/])/iu,
        entry,
      );
    }
    for (const directory of ['.agents/skills', 'procedures', 'roles']) {
      for (const file of readdirSync(join(repository, directory), { recursive: true })) {
        if (!/\.(?:md|yaml)$/u.test(file)) continue;
        assert.deepEqual(
          readFileSync(join(root, directory, file)),
          readFileSync(join(repository, directory, file)),
        );
      }
    }
    const metadata = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.deepEqual(metadata.exports, original.exports);
    assert.deepEqual(metadata.bin, original.bin);
    assert.deepEqual(metadata.dependencies, original.dependencies);
    const descriptor = JSON.parse(readFileSync(join(root, 'project/workflow.json'), 'utf8'));
    for (const procedure of descriptor.procedures) {
      const content = readFileSync(join(root, procedure.locator));
      assert.equal(createHash('sha256').update(content).digest('hex'), procedure.hash);
    }
    // Reuse declared local dependencies; this checks extracted files without an installation or server.
    symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'), 'dir');
    const cli = join(root, metadata.bin['agent-workflow']);
    assert.match(run(process.execPath, [cli, '--help'], root), /Использование: agent-workflow/u);

    await checkPackagedWorker(root, temporary, run);

    const setup = join(temporary, 'setup');
    mkdirSync(join(setup, 'node_modules/@krivega'), { recursive: true });
    symlinkSync(root, join(setup, 'node_modules/@krivega/agent-workflow'), 'dir');
    writeFileSync(
      join(setup, 'package.json'),
      JSON.stringify({ name: '@example/neutral', scripts: { validate: 'node checks.mjs' } }),
    );
    const missing = () =>
      spawnSync(process.execPath, [cli, 'doctor'], { cwd: setup, encoding: 'utf8' });
    assert.equal(missing().status, 1);
    assert.deepEqual(readdirSync(setup).sort(), ['node_modules', 'package.json']);
    const created = JSON.parse(run(process.execPath, [cli, 'init'], setup));
    assert.equal(created.projectId, 'neutral');
    assert.equal(created.version, metadata.version);
    const skillPath = join(setup, created.skill);
    const currentSkill = readFileSync(skillPath, 'utf8');
    assert.ok(currentSkill.includes('@krivega/agent-workflow'));
    const previousSkill = currentSkill.replaceAll(
      '@krivega/agent-workflow',
      '@agent-workflow/runtime',
    );
    writeFileSync(skillPath, previousSkill);
    const stale = missing();
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /Обновите ссылку на пакет/u);
    assert.equal(readFileSync(skillPath, 'utf8'), previousSkill);
    writeFileSync(skillPath, currentSkill);
    const configuration = join(setup, created.descriptor);
    const customized = JSON.parse(readFileSync(configuration, 'utf8'));
    customized.workspaceId = 'custom-workspace';
    const exact = JSON.stringify(customized);
    writeFileSync(configuration, exact);
    writeFileSync(join(setup, 'AGENTS.md'), 'Project rules');
    assert.deepEqual(JSON.parse(run(process.execPath, [cli, 'init'], setup)), created);
    assert.deepEqual(JSON.parse(run(process.execPath, [cli, 'doctor'], setup)), created);
    assert.equal(readFileSync(configuration, 'utf8'), exact);
    assert.equal(readFileSync(join(setup, 'AGENTS.md'), 'utf8'), 'Project rules');
    rmSync(join(setup, customized.roles[0].profile));
    assert.equal(missing().status, 1);

    const consumer = join(temporary, 'consumer');
    mkdirSync(consumer);
    run('git', ['init', '-q'], consumer);
    const backend = join(consumer, '.git', 'agent-workflow');
    mkdirSync(backend);
    const input = join(consumer, 'input.json'),
      registration = join(temporary, 'registration.json');
    const files = new Map([
      [join(consumer, '.agent-workflow-backend.json'), { schemaVersion: 1, required: true }],
      [
        join(backend, 'backend-policy.json'),
        {
          schemaVersion: 2,
          newTasks: 'temporal',
          startAdmission: 'task-start-admission/1',
        },
      ],
      [input, {}],
      [
        registration,
        {
          schemaVersion: 2,
          address: '127.0.0.1:1',
          namespace: 'default',
          taskQueue: 'task',
          registration: {},
        },
      ],
    ]);
    for (const [path, value] of files) writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    const refused = spawnSync(
      process.execPath,
      [
        cli,
        'task-chat',
        'start',
        '--temporal-input',
        input,
        '--temporal-registration',
        registration,
      ],
      { cwd: consumer, encoding: 'utf8', timeout: 30000 },
    );
    assert.ifError(refused.error);
    assert.equal(refused.status, 1);
    assert.equal(refused.stderr.trim(), 'task-chat-temporal-registration-version');
    const externalRequest = join(temporary, 'freeze-request.json');
    writeFileSync(externalRequest, JSON.stringify({ schema_version: 1, root: consumer }), {
      mode: 0o600,
    });
    const external = spawnSync(process.execPath, [cli, 'freeze-checks', externalRequest], {
      cwd: temporary,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.ifError(external.error);
    assert.equal(external.status, 1);
    assert.equal(external.stderr.trim(), 'backend-consumer-not-qualified');
    assert.deepEqual(readdirSync(consumer).sort(), [
      '.agent-workflow-backend.json',
      '.git',
      'input.json',
    ]);
    assert.deepEqual(readdirSync(backend), ['backend-policy.json']);
    for (const [path, value] of files)
      assert.equal(readFileSync(path, 'utf8'), JSON.stringify(value));

    for (const [entry, name] of [
      ['./task-execution', 'artifactStore'],
      ['./task-backend', 'checkTaskStartAdmission'],
    ]) {
      const declaration = metadata.exports[entry].replace(/\.js$/u, '.d.ts');
      assert.match(
        readFileSync(join(root, declaration), 'utf8'),
        new RegExp(`\\bexport\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`, 'u'),
      );
    }
    const loaded = run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import assert from 'node:assert/strict';
      import { createHash } from 'node:crypto';
      import { readFileSync } from 'node:fs';
      import { pathToFileURL } from 'node:url';
      import { resolve } from 'node:path';
      import { artifactStore } from '@krivega/agent-workflow/task-execution';
      import { checkTaskStartAdmission } from '@krivega/agent-workflow/task-backend';
      const metadata = JSON.parse(readFileSync('package.json', 'utf8'));
      for (const path of Object.values(metadata.exports)) await import(pathToFileURL(resolve(path)).href);
      assert.equal(typeof checkTaskStartAdmission, 'function');
      const directory = process.argv[1];
      const content = Buffer.from('packed SDK artifact');
      const ref = artifactStore(directory).publish(content);
      assert.deepEqual(ref, { sha256: createHash('sha256').update(content).digest('hex'), bytes: content.length });
      assert.deepEqual(artifactStore(directory, { existingOnly: true }).read(ref), content);
      process.stdout.write(String(Object.keys(metadata.exports).length));
    `,
        join(temporary, 'sdk-artifacts'),
      ],
      root,
    );
    assert.equal(Number(loaded), Object.keys(original.exports).length);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
