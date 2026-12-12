import { execFile, execFileSync, fork, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import {
  connect as connectHttp2,
  createSecureServer,
  type ServerHttp2Session,
  type ServerHttp2Stream,
  type IncomingHttpHeaders,
} from 'node:http2';
import { TLSSocket } from 'node:tls';
import { randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileProjectManifestReader } from '../adapters/project/fileProjectManifestReader.js';
import { runTemporalTaskChat } from '../cli/temporalStart.js';
import { declareBackendFixture } from './backendPolicyFixture.js';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { activityInfo, cancellationSignal, heartbeat } from '@temporalio/activity';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker, bundleWorkflowCode } from '@temporalio/worker';
import { vi } from 'vitest';
import {
  Client,
  Connection,
  WorkflowUpdateFailedError,
  type WorkflowHandle,
} from '@temporalio/client';
import { defaultPayloadConverter } from '@temporalio/common';
import type { HumanManagedTaskInput } from '../src/contracts/localTask.js';
import type { ArtifactRef } from '../src/contracts/preparation.js';
import type {
  TaskHumanCommand,
  TaskHumanCommandContext,
  TaskHumanExecutionCheckpoint,
} from '../src/contracts/taskHuman.js';
import type { TaskExecutionCompletion } from '../src/contracts/taskExecution.js';
import { digest } from '../src/adapters/artifacts/files.js';
import type {
  RouteStep,
  TaskRouteRun,
  TaskRouteStoredOutput,
  TaskTemplateRouteActivities,
} from '../src/contracts/taskTemplates.js';
import {
  readRetainedTaskTemplate,
  taskTemplateRouteOutputs,
  templateStartPrincipalAuthority,
} from '../src/adapters/project/taskTemplates.js';
import * as artifacts from '../src/adapters/artifacts/files.js';
import { taskHumanCommandText } from '../src/policy/taskHuman.js';
import { makeTaskExecutionCommand } from '../src/client/taskExecution.js';
import { authenticatedTaskDispatch } from '../src/adapters/project/taskDispatchTransport.js';
import { preparedTaskCliFixture } from './temporal/preparedTaskCliFixture.js';
import { temporalTemplateStartFixture } from './temporal/temporalTemplateStartFixture.js';
import { tokenEvidence } from './temporal/taskTokenEvidenceFixture.js';
import {
  approveTemplatedLocalTask,
  prepareTemplatedLocalTask,
  previewPreparedLocalTask,
  readDispatchedLocalTask,
  startPreparedLocalTask,
  startLocalTask,
} from '../src/client/localTask.js';
import {
  bindTaskBackendClient,
  reserveNewTaskBackend,
  withTaskBackendHandle,
} from '../src/client/taskBackend.js';
import { startPreparation } from '../src/client/preparation.js';
import { startReview } from '../src/client/review.js';
import { startAudit } from '../src/client/audit.js';
import { controlReader, makeReaderCommand, startControlledReader } from '../src/client/reader.js';
import { controlRef, readerTarget } from '../src/policy/readerControl.js';
import { startLocalAdmission } from '../src/client/localAdmission.js';
import { makeArchiveCommand, startFinalization } from '../src/client/finalization.js';
import { finalizationTarget } from '../src/policy/finalization.js';
import { connectTaskDispatch, temporalClientTls } from '../src/client/taskDispatch.js';
import {
  createTaskDispatchService,
  changeTaskDispatchPolicy,
  parseDispatchRights,
  quiesceTaskDispatch,
  reopenTaskDispatch,
} from '../src/worker/taskDispatch.js';
import { localTaskFixture } from './temporal/localTaskFixture.js';
import { localTaskKey } from '../src/policy/localTask.js';
import { reviewKey } from '../src/policy/review.js';
import { workflowKey } from '../src/contracts/project.js';
import { taskBackendHome } from '../src/adapters/project/taskBackend.js';
import * as backendInventory from '../src/adapters/project/taskBackend.js';
import { taskAdmissionIdentity, taskAdmissionsRelativePath } from '../src/policy/taskRecovery.js';
import {
  claimWrittenTask,
  recordWrittenActivity,
  writtenActivityReceipt,
} from '../src/worker/writtenTaskRecovery.js';

const directories: string[] = [];
const manifest = { engines: { node: '>=26.0.0' }, scripts: { validate: 'must never execute' } };
async function project(content: string) {
  const root = await mkdtemp(resolve(tmpdir(), 'agent-workflow-aw1-'));
  directories.push(root);
  await writeFile(resolve(root, 'package.json'), content);
  return root;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

it('reads the actual file without modifying it and propagates parse/read errors', async () => {
  const content = JSON.stringify(manifest);
  const root = await project(content);
  expect(await fileProjectManifestReader.read(root)).toEqual(manifest);
  expect(await readFile(resolve(root, 'package.json'), 'utf8')).toBe(content);
  await writeFile(resolve(root, 'package.json'), '{broken');
  await expect(fileProjectManifestReader.read(root)).rejects.toThrow(SyntaxError);
  await rm(resolve(root, 'package.json'));
  await expect(fileProjectManifestReader.read(root)).rejects.toThrow('ENOENT');
});

it('runs the real CLI in a separate process from another working directory', async () => {
  const root = await project(JSON.stringify(manifest));
  const cli = resolve('cli/main.ts');
  const tsx = import.meta.resolve('tsx');
  const output = execFileSync(process.execPath, ['--import', tsx, cli, 'inspect-project'], {
    cwd: root,
    encoding: 'utf8',
  });
  expect(JSON.parse(output)).toEqual({
    scope: 'configuration-only',
    nodeRange: manifest.engines.node,
    validation: { command: 'yarn validate', script: manifest.scripts.validate },
  });
  expect(() =>
    execFileSync(process.execPath, ['--import', tsx, cli, 'start'], {
      cwd: root,
      stdio: 'pipe',
    }),
  ).toThrow(expect.objectContaining({ status: 2 }));
  await writeFile(resolve(root, 'package.json'), '{}');
  expect(() =>
    execFileSync(process.execPath, ['--import', tsx, cli, 'inspect-project'], {
      cwd: root,
      stdio: 'pipe',
    }),
  ).toThrow(expect.objectContaining({ status: 1 }));
});

it('discovers task chat through both entry points without a project registration', async () => {
  const root = await project('{}');
  for (const entry of [
    ['cli/entry.mjs'],
    ['--import', import.meta.resolve('tsx'), resolve('cli/main.ts')],
  ]) {
    const prefix = entry.map((arg) => (arg === 'cli/entry.mjs' ? resolve(arg) : arg));
    const run = (...args: string[]) =>
      execFileSync(process.execPath, [...prefix, ...args], { cwd: root, encoding: 'utf8' });
    expect(run('--help')).toContain('task-chat --help');
    const help = run('task-chat', '--help');
    expect(help).toContain(
      'task-chat start --temporal-input <input12.json> --temporal-registration <registration.json>',
    );
    expect(help).toContain('task-chat preview');
    for (const action of ['status', 'result'])
      expect(help).toContain(
        `task-chat ${action} --workflow-id <workflowId> --temporal-registration <registration.json> [--start-receipt <receipt>]`,
      );
    expect(help).toContain('с --state');
  }
});

it.each([
  [
    'temporal',
    ['--temporal-registration', '../registration.json'],
    'task-chat-temporal-input-required',
  ],
  ['temporal', ['--temporal-input', 'input.json'], 'task-chat-temporal-input-required'],
  ['temporal', ['--temporal-input'], 'task-chat-temporal-input-required'],
  [
    'temporal',
    ['--state', '../run', '--card', 'task.md', '--plan', 'proposal.md'],
    'task-chat-temporal-input-required',
  ],
  [
    'blocked',
    ['--temporal-input', 'input.json', '--temporal-registration', '../registration.json'],
    'backend-new-tasks-blocked',
  ],
  [
    'temporal',
    ['--temporal-input', 'input.json', '--temporal-registration', 'input.json'],
    'task-chat-temporal-registration-private',
  ],
] as const)(
  'refuses Temporal starts through the package bin without effects: %s %j',
  async (newTasks, args, reason) => {
    const outside = await mkdtemp(resolve(tmpdir(), 'agent-workflow-task-chat-bin-'));
    directories.push(outside);
    const root = resolve(outside, 'project');
    await mkdir(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    declareBackendFixture(root);
    const backend = resolve(root, '.git/agent-workflow');
    await mkdir(backend);
    const policy = resolve(backend, 'backend-policy.json');
    const policyBytes = JSON.stringify({
      schemaVersion: 2,
      newTasks,
      startAdmission: 'task-start-admission/1',
    });
    await writeFile(policy, policyBytes);
    await writeFile(resolve(root, 'input.json'), '{}');
    await writeFile(resolve(outside, 'registration.json'), '{}', { mode: 0o600 });
    await writeFile(resolve(outside, 'codex'), '#!/bin/sh\nprintf "called\\n" > "$0.called"\n', {
      mode: 0o700,
    });
    const socketLog = resolve(outside, 'connection.called');
    const preload =
      'data:text/javascript,' +
      encodeURIComponent(`
    import { appendFileSync } from 'node:fs';
    import { Socket } from 'node:net';
    import { tmpdir, userInfo } from 'node:os';
    import { join } from 'node:path';
    const loaderSocket = join(tmpdir(), 'tsx-' + (process.geteuid?.() ?? userInfo().username), process.ppid + '.pipe');
    const { registerHooks } = await import('node:module');
    registerHooks({load(url, context, next) {
      if (['/cli/legacyTaskChatCommand.', '/application/', '/adapters/storage/'].some(part => url.includes(part)))
        throw new Error('Temporal start loaded a Legacy module: ' + url);
      return next(url, context);
    }});
    const connect = Socket.prototype.connect;
    Socket.prototype.connect = function (...args) {
      const options = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (options === loaderSocket || options?.path === loaderSocket) return connect.apply(this, args);
      appendFileSync(${JSON.stringify(socketLog)}, 'called\\n');
      throw new Error('unexpected connection');
    };
  `);
    const result = spawnSync(
      process.execPath,
      ['--import', preload, resolve('cli/entry.mjs'), 'task-chat', 'start', ...args],
      {
        cwd: root,
        env: { ...process.env, PATH: outside + delimiter + process.env.PATH },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(reason);
    const diagnostic = JSON.parse(result.stdout) as { next_action: string };
    expect(diagnostic).toMatchObject({ status: 'refused', reason });
    expect(diagnostic.next_action).toContain(
      '--temporal-input <input12.json> --temporal-registration <registration.json>',
    );
    expect((await readdir(outside)).sort()).toEqual(['codex', 'project', 'registration.json']);
    expect((await readdir(root)).sort()).toEqual([
      '.agent-workflow-backend.json',
      '.git',
      'input.json',
    ]);
    expect(await readdir(backend)).toEqual(['backend-policy.json']);
    expect(await readFile(policy, 'utf8')).toBe(policyBytes);
    expect(await readFile(resolve(root, 'input.json'), 'utf8')).toBe('{}');
    expect(await readFile(resolve(outside, 'registration.json'), 'utf8')).toBe('{}');
  },
);

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../cli/entry.mjs', import.meta.url));
const workflowsPath = fileURLToPath(new URL('../dist/workflows/localTask.js', import.meta.url));
const executable = fileURLToPath(
  new URL('../tmp/temporal-downloads/temporal-v1.9.1', import.meta.url),
);
const queue = 'prepared-task-cli';
const human = 'Владелец подтверждает результат';
const card = [
  '# Задача',
  '',
  '## Критерии приёмки',
  '',
  '- [ ] K1: Проверить вычисление',
  '- [ ] ' + human,
  '',
].join('\n');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function cli(
  f: Awaited<ReturnType<typeof preparedTaskCliFixture>>,
  args: string[],
  code = 0,
) {
  const { stdout, status } = await exec(process.execPath, [entry, 'task-chat', ...args], {
    cwd: f.workspace,
    timeout: 10000,
    env: { ...process.env, CODEX_HOME: f.root, CODEX_THREAD_ID: f.threadId },
  }).then(
    ({ stdout }) => ({ stdout, status: 0 }),
    ({ stdout, code }: { stdout: string; code: unknown }) => ({ stdout, status: code }),
  );
  expect(status, stdout).toBe(code);
  return JSON.parse(stdout) as Record<string, unknown>;
}

it('previews from the package bin and refuses a changed registration before reserving', async () => {
  const f = await preparedTaskCliFixture(card, human);
  const registration = join(f.root, 'private registration.json');
  const input = join(f.root, 'input12.json');
  writeFileSync(input, JSON.stringify(f.input), { mode: 0o600 });
  writeFileSync(registration, JSON.stringify(f.config), { mode: 0o600 });
  const flags = ['--temporal-input', input, '--temporal-registration', registration];
  const before = readdirSync(f.config.registration.artifactRoot).sort();
  const preview = await cli(f, ['preview', ...flags]);
  expect(preview).toMatchObject({ status: 'preview', summary: { workspaceRoot: f.workspace } });
  expect(await cli(f, ['preview', ...flags])).toEqual(preview);
  writeFileSync(registration, JSON.stringify({ ...f.config, taskQueue: 'changed-queue' }));
  const start = await cli(
    f,
    ['start', ...flags, '--preview-digest', String(preview.previewDigest)],
    1,
  );
  expect(start).toMatchObject({ status: 'refused', reason: 'backend-registration-changed' });
  expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);
  expect(readdirSync(f.config.registration.artifactRoot).sort()).toEqual(before);
});

async function phase(handle: WorkflowHandle, expected: string, formerRun?: string) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const value = await handle.query<{ phase: string; runId: string }>('localTaskStatus');
    if (value.phase === expected && value.runId !== formerRun) return value.runId;
    await delay(100);
  }
  throw Error('Expected Workflow phase ' + expected);
}

function dispatchCertificates(directory: string) {
  const config = join(directory, 'dispatch-openssl.conf');
  writeFileSync(
    config,
    '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n',
  );
  const ca = join(directory, 'dispatch-ca.pem');
  const caKey = join(directory, 'dispatch-ca.key');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=Isolated dispatch CA',
      '-keyout',
      caKey,
      '-out',
      ca,
    ],
    { stdio: 'pipe' },
  );
  function certificate(name: string) {
    const cert = join(directory, name + '.pem');
    const key = join(directory, name + '.key');
    const csr = join(directory, name + '.csr');
    execFileSync(
      'openssl',
      [
        'req',
        '-new',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-subj',
        '/CN=' + name,
        '-keyout',
        key,
        '-out',
        csr,
      ],
      { stdio: 'pipe' },
    );
    execFileSync(
      'openssl',
      [
        'x509',
        '-req',
        '-in',
        csr,
        '-CA',
        ca,
        '-CAkey',
        caKey,
        '-CAcreateserial',
        '-days',
        '1',
        '-extfile',
        config,
        '-extensions',
        'ext',
        '-out',
        cert,
      ],
      { stdio: 'pipe' },
    );
    const bytes = readFileSync(cert);
    return {
      cert,
      key,
      bytes,
      fingerprint: new X509Certificate(bytes).fingerprint256.replaceAll(':', '').toLowerCase(),
    };
  }
  const server = certificate('dispatch-server');
  const writer = certificate('dispatch-writer');
  const reader = certificate('dispatch-reader');
  const caller = certificate('dispatch-caller');
  return { server, writer, reader, caller, ca };
}

async function temporalDispatchBoundary(
  address: string,
  credentials: ReturnType<typeof dispatchCertificates>,
) {
  const upstream = connectHttp2('http://' + address);
  const sessions = new Set<ServerHttp2Session>();
  const calls: { fingerprint: string; method: string; allowed: boolean }[] = [];
  const server = createSecureServer({
    ca: readFileSync(credentials.ca),
    cert: credentials.server.bytes,
    key: readFileSync(credentials.server.key),
    requestCert: true,
    rejectUnauthorized: true,
  });
  const readerMethods = new Set([
    'GetSystemInfo',
    'DescribeWorkflowExecution',
    'GetWorkflowExecutionHistory',
    'QueryWorkflow',
    'PollWorkflowExecutionUpdate',
  ]);
  server.on('session', (session) => {
    sessions.add(session);
    session.once('close', () => sessions.delete(session));
  });
  server.on('stream', (incoming, headers) => {
    const stream = incoming as ServerHttp2Stream;
    const socket = stream.session?.socket;
    const fingerprint =
      socket instanceof TLSSocket
        ? socket.getPeerCertificate().fingerprint256.replaceAll(':', '').toLowerCase()
        : '';
    const method = String(headers[':path']).split('/').at(-1)!;
    const allowed =
      fingerprint === credentials.writer.fingerprint ||
      (fingerprint === credentials.caller.fingerprint && method === 'GetSystemInfo') ||
      (fingerprint === credentials.reader.fingerprint && readerMethods.has(method));
    calls.push({ fingerprint, method, allowed });
    if (!allowed) {
      stream.respond(
        { ':status': 200, 'content-type': 'application/grpc' },
        { waitForTrailers: true },
      );
      stream.once('wantTrailers', () =>
        stream.sendTrailers({ 'grpc-status': '7', 'grpc-message': 'permission denied' }),
      );
      stream.end();
      return;
    }
    const destination = upstream.request({
      ':path': headers[':path'],
      ':method': headers[':method'],
      'content-type': headers['content-type'],
      'grpc-timeout': headers['grpc-timeout'],
      te: 'trailers',
    });
    let trailers: IncomingHttpHeaders = {};
    destination.on('response', (response) => stream.respond(response, { waitForTrailers: true }));
    destination.on('trailers', (metadata) => {
      trailers = metadata;
    });
    stream.on('wantTrailers', () => stream.sendTrailers(trailers));
    destination.on('error', (error) => stream.destroy(error));
    stream.on('close', () => destination.close());
    stream.pipe(destination);
    destination.pipe(stream);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    address: '127.0.0.1:' + (server.address() as { port: number }).port,
    calls,
    async close() {
      upstream.destroy();
      for (const session of sessions) session.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}

it('previews, starts and reads registered Input12 against a local Temporal service', async () => {
  const success = await preparedTaskCliFixture(card, human, 'success');
  const cancelled = await preparedTaskCliFixture(card, human, 'cancelled');
  const terminated = await preparedTaskCliFixture(card, human, 'terminated');
  const v1 = await preparedTaskCliFixture(card, human, 'historical-v1');
  const cases = new Map([
    ['success', success],
    ['cancelled', cancelled],
    ['terminated', terminated],
  ]);
  const task = (input: HumanManagedTaskInput) => cases.get(input.admission.preparation.taskId)!;
  const environment = await TestWorkflowEnvironment.createLocal({
    server: {
      ip: '127.0.0.1',
      ui: false,
      executable: { type: 'existing-path', path: executable },
      dbFilename: join(success.root, 'temporal-cli.sqlite'),
      extraArgs: ['--dynamic-config-value', 'limit.historyCount.suggestContinueAsNew=40'],
    },
  });
  const credentials = dispatchCertificates(success.root);
  const boundary = await temporalDispatchBoundary(environment.address, credentials);
  const readTls = {
    cert: credentials.reader.cert,
    key: credentials.reader.key,
    ca: credentials.ca,
  };
  const privileged = Connection.lazy({
    address: boundary.address,
    tls: temporalClientTls({
      cert: credentials.writer.cert,
      key: credentials.writer.key,
      ca: credentials.ca,
    }),
  });
  const readConnection = Connection.lazy({
    address: boundary.address,
    tls: temporalClientTls(readTls),
  });
  await Promise.all(
    [privileged, readConnection].map((socket) =>
      socket.withDeadline(Date.now() + 3000, () => socket.workflowService.getSystemInfo({})),
    ),
  );
  const dispatchServers: ReturnType<typeof createTaskDispatchService>[] = [];
  const roleQueue = queue + '.external-roles';
  const roleQueues = {
    ReviewWorkflow: roleQueue,
    AuditWorkflow: roleQueue,
    ControlledReaderWorkflow: roleQueue,
    LocalAdmissionWorkflow: roleQueue,
    FinalizationWorkflow: roleQueue,
  };
  const paths = async (f: typeof success) => {
    const registration = join(f.root, 'private registration.json');
    const input = join(f.root, 'input12.json');
    writeFileSync(input, JSON.stringify(f.input), { mode: 0o600 });
    const privilegedClient = new Client({
      connection: privileged,
      namespace: environment.client.options.namespace,
    });
    let terminateAllowed = true;
    let commandsAllowed = true;
    let beforeVerifyArchive = async () => {};
    const taskDispatch = {
      url: 'https://127.0.0.1:1/',
      cert: credentials.caller.cert,
      key: credentials.caller.key,
      ca: credentials.ca,
      serverFingerprint: credentials.server.fingerprint,
      roleQueues,
    };
    const sender = createTaskDispatchService({
      tls: {
        ca: readFileSync(credentials.ca),
        cert: credentials.server.bytes,
        key: readFileSync(credentials.server.key),
      },
      client: privilegedClient,
      taskQueue: queue,
      root: join(f.root, 'dispatch-journal'),
      rights: () =>
        parseDispatchRights([
          {
            fingerprint: credentials.caller.fingerprint,
            projectId: 'neutral',
            start: true,
            terminate: terminateAllowed,
            controls: commandsAllowed
              ? {
                  cancel: true,
                  signals: ['dispatchIncrement'],
                  updates: ['dispatchAdd', 'readerControl', 'taskHuman', 'taskExecutionControl'],
                }
              : { cancel: false, signals: [], updates: [] },
          },
          {
            fingerprint: credentials.reader.fingerprint,
            projectId: 'neutral',
            start: false,
            terminate: false,
          },
        ]),
      projects: [
        {
          registration: { ...f.config.registration, taskDispatch },
          authority: { verify: f.verify },
          archiveAuthority: {
            async verify(command) {
              await beforeVerifyArchive();
              return {
                author: command.author,
                hash: command.hash,
                origin: 'human',
                proof: f.proof,
              };
            },
          },
        },
      ],
    });
    const requests: string[] = [];
    sender.on('request', (request) => requests.push(request.url ?? ''));
    sender.listen(0, '127.0.0.1');
    dispatchServers.push(sender);
    await once(sender, 'listening');
    const { port } = sender.address() as { port: number };
    taskDispatch.url = 'https://127.0.0.1:' + port + '/';
    const settings = {
      ...f.config,
      address: boundary.address,
      namespace: environment.client.options.namespace,
      taskQueue: queue,
      registration: { ...f.config.registration, taskDispatch, temporalReadTls: readTls },
    };
    f.pin(settings);
    return {
      registration,
      settings,
      requests,
      privilegedClient,
      allowCommands(value: boolean) {
        commandsAllowed = value;
      },
      allowTerminate(value: boolean) {
        terminateAllowed = value;
      },
      observeArchive(verify: () => Promise<void>) {
        beforeVerifyArchive = verify;
      },
      flags: ['--temporal-input', input, '--temporal-registration', registration],
    };
  };
  const successful = await paths(success);
  const cancelledTask = await paths(cancelled);
  const versionOne = await paths(v1);
  const terminationTask = await paths(terminated);
  let foreignConnections = 0;
  const foreignServer = createServer((socket) => {
    foreignConnections++;
    socket.destroy();
  });
  foreignServer.listen(0, '127.0.0.1');
  await once(foreignServer, 'listening');
  const foreignAddress = foreignServer.address() as { port: number };
  const active = (f: typeof success, id: string) => (action: 'status' | 'result') =>
    cli(f, [
      action,
      '--workflow-id',
      id,
      '--temporal-registration',
      join(f.root, 'private registration.json'),
    ]);
  async function verifyV1Reservation() {
    const policy = join(v1.home, 'backend-policy.json');
    const active = JSON.parse(readFileSync(policy, 'utf8')) as Record<string, unknown>;
    delete active.startAdmission;
    writeFileSync(policy, JSON.stringify(active));
    const preparation = v1.input.admission.preparation;
    const row = {
      schemaVersion: 1,
      projectId: preparation.project.projectId,
      taskId: preparation.taskId,
      cardName: basename(preparation.card),
      backend: 'temporal',
      origin: digest(readFileSync(join(v1.workspace, preparation.card))),
    };
    const path = join(v1.home, 'backend-assignments/neutral', row.taskId + '.json');
    const moduleUrl = new URL('../dist/client/taskBackend.js', import.meta.url).href;
    const script = `
      import { reserveTaskBackend } from ${JSON.stringify(moduleUrl)};
      const [workspace, row, card] = process.argv.slice(1);
      const receipt = reserveTaskBackend(workspace, JSON.parse(row), { card });
      if (receipt instanceof Promise) throw Error('expected synchronous reservation');
      process.stdout.write(JSON.stringify(receipt));
    `;
    async function reserve() {
      const { stdout } = await exec(process.execPath, [
        '--input-type=module',
        '--eval',
        script,
        v1.workspace,
        JSON.stringify(row),
        preparation.card,
      ]);
      return JSON.parse(stdout) as unknown;
    }
    expect(existsSync(path)).toBe(false);
    expect(await reserve()).toEqual(row);
    expect(versionOne.requests).toEqual(['/reserve']);
    const bytes = readFileSync(path);
    writeFileSync(
      policy,
      JSON.stringify({
        schemaVersion: 2,
        newTasks: 'blocked',
        startAdmission: 'task-start-admission/1',
      }),
    );
    expect(await reserve()).toEqual(row);
    expect(readFileSync(path)).toEqual(bytes);
    expect(versionOne.requests).toEqual(['/reserve']);
  }
  const ref = (input: HumanManagedTaskInput) => task(input).proof;
  // The test Activities retain a stopped attempt and a successful retry. The only
  // link back to the first attempt is the continuation in the final result.
  const first = tokenEvidence(success.input, success.save);
  const held = success.save({
    kind: 'task-execution-held',
    input: success.input,
    progress: { phase: 'candidate-checks', records: first.records.slice(0, 3) },
  });
  const previous = success.save({
    kind: 'task-execution-continuation',
    admission: success.input.admission,
    startAdmission: success.input.startAdmission,
    input: success.input,
    held,
  });
  const retainedResult = tokenEvidence(
    {
      ...success.input,
      continuation: { attempt: 1, previous },
    },
    success.save,
  ).result();
  let passBaseline = false;
  const controls = {
    prepareTaskExecution: ref,
    prepareTaskHuman: (input: HumanManagedTaskInput) => task(input).admitted.manifest,
    captureTaskExecutionBudget: (input: HumanManagedTaskInput) => ({
      limit: 15,
      used: 0,
      manifest: ref(input),
    }),
    stopLocalTask: ref,
    holdTaskExecution: (input: HumanManagedTaskInput) => ({ status: 'held', held: ref(input) }),
    finishTaskHuman: ({ input }: TaskHumanCommandContext) => ({
      status: 'done',
      result: retainedResult,
      projection: ref(input),
    }),
    verifyTaskHumanCommand: ({ input }: TaskHumanCommandContext, command: TaskHumanCommand) => ({
      kind: 'verified-task-human-command',
      action: command.action,
      command,
      ...(command.action === 'DECIDE' ? { accepted: command.accepted } : {}),
      proof: ref(input),
    }),
    saveTaskHumanCheckpoint: (checkpoint: TaskHumanExecutionCheckpoint) =>
      task(checkpoint.input).save(checkpoint),
    loadTaskHumanCheckpoint: (input: HumanManagedTaskInput, checkpoint: ArtifactRef) =>
      JSON.parse(task(input).store.read(checkpoint).toString()) as TaskHumanExecutionCheckpoint,
  };
  const instructions = (input: HumanManagedTaskInput, reviewId: string) => ({
    schemaVersion: 1,
    preparation: input.admission.preparation,
    request: ref(input),
    reviewId,
  });

  const closed: { f: typeof success; workflowId: string; status: string; evidence: object }[] = [];
  try {
    await verifyV1Reservation();
    const control = await Worker.create({
      connection: environment.nativeConnection,
      taskQueue: queue + '.control',
      activities: controls,
    });
    await control.runUntil(async () => {
      const main = await Worker.create({
        connection: environment.nativeConnection,
        taskQueue: queue,
        workflowBundle: await bundleWorkflowCode({ workflowsPath }),
        activities: {
          prepareProject: () => ({ status: 'prepared', manifest: terminated.proof }),
          prepareSubstantialPlanning: (input: HumanManagedTaskInput) =>
            instructions(input, 'planning'),
          prepareReviewPlan: ({ request }: { request: ArtifactRef }) => ({
            manifest: request,
            decisions: [],
          }),
          finishReview: ({ plan }: { plan: ArtifactRef }) => ({ complete: true, manifest: plan }),
          prepareLocalTask: ref,
          async checkLocalTask(
            input: HumanManagedTaskInput,
            _snapshot: ArtifactRef,
            stage: string,
          ) {
            while (stage === 'baseline' && !passBaseline) {
              heartbeat();
              await delay(50, undefined, { signal: cancellationSignal() });
            }
            return { status: 'PASS', manifest: ref(input) };
          },
          writeLocalTask: (input: HumanManagedTaskInput) => ({
            session: 'fixture',
            answer: ref(input),
            stop: ref(input),
            tree: ref(input),
          }),
          planLocalIntegration: ref,
          integrateLocalTask: ref,
          prepareLocalAcceptance: (input: HumanManagedTaskInput) =>
            instructions(input, 'acceptance'),
        },
      });
      await main.runUntil(async () => {
        for (const [f, files, status] of [
          [success, successful, 'done'],
          [cancelled, cancelledTask, 'cancelled'],
        ] as const) {
          passBaseline = false;
          const before = readdirSync(f.config.registration.artifactRoot).sort();
          const preview = await cli(f, ['preview', ...files.flags]);
          expect(preview).toMatchObject({
            status: 'preview',
            summary: { workspaceRoot: f.workspace, gaps: { withoutReviewerCount: 1 } },
          });
          expect(await cli(f, ['preview', ...files.flags])).toEqual(preview);
          expect(readdirSync(f.config.registration.artifactRoot).sort()).toEqual(before);
          expect(existsSync(join(f.home, 'backend-assignments'))).toBe(false);

          const start = [
            'start',
            ...files.flags,
            '--preview-digest',
            String(preview.previewDigest),
          ];
          const workflowId = `aw/task/neutral/${f.input.admission.preparation.taskId}`;
          if (f === cancelled) {
            const workspace = vi.spyOn(process, 'cwd').mockReturnValue(f.workspace);
            vi.stubEnv('CODEX_HOME', f.root);
            vi.stubEnv('CODEX_THREAD_ID', f.threadId);
            const settings = JSON.parse(readFileSync(files.registration, 'utf8')) as unknown;
            try {
              await expect(
                startPreparedLocalTask(f.workspace, f.input, settings, {
                  registrationPath: files.registration,
                  previewDigest: String(preview.previewDigest),
                }),
              ).resolves.toMatchObject({ status: 'accepted', workflowId });
            } finally {
              workspace.mockRestore();
            }
          }
          const accepted = await cli(f, start);
          expect(accepted).toMatchObject({
            status: 'accepted',
            workflowId,
          });
          expect(accepted.next_action).toContain(workflowId);
          const handle = environment.client.workflow.getHandle(workflowId);
          const firstRun = await phase(handle, 'baseline');
          const read = active(f, workflowId);
          expect(await read('status')).toMatchObject({
            status: 'running',
            phase: 'baseline',
            runId: firstRun,
          });
          passBaseline = true;
          const runId = await phase(handle, 'waiting-human-gates', firstRun);
          const archive = join(
            f.home,
            'backend-starts/neutral',
            f.input.admission.preparation.taskId,
          );
          const originalArchive = readFileSync(archive + '.json');
          const originalReceipt = readFileSync(archive + '.run.json');
          f.pin({
            ...f.config,
            address: '127.0.0.1:' + foreignAddress.port,
            taskQueue: 'other-queue',
          });
          const replay = await cli(f, start);
          expect(replay).toEqual(accepted);
          expect(readFileSync(archive + '.json')).toEqual(originalArchive);
          expect(readFileSync(archive + '.run.json')).toEqual(originalReceipt);
          expect(await read('status')).toMatchObject({
            status: 'running',
            phase: 'waiting-human-gates',
            runId,
          });
          const pending = await read('result');
          expect(pending).not.toHaveProperty('tokenUsage');
          expect(pending).toMatchObject({
            status: 'pending',
            reason: 'task-human-decision-required',
            runId,
          });
          vi.stubEnv('CODEX_HOME', f.root);
          const settings = JSON.parse(readFileSync(files.registration, 'utf8')) as unknown;
          expect(
            await readDispatchedLocalTask(f.workspace, settings, workflowId, 'result'),
          ).toEqual(
            Object.fromEntries(
              Object.entries(pending).filter(([field]) => field !== 'next_action'),
            ),
          );
          if (f === success) {
            const written: string[] = [];
            const output = (line: string) => {
              written.push(line);
            };
            const unexpected = (failure: string) => {
              throw new Error(failure);
            };
            const statusArgs = [
              'status',
              '--workflow-id',
              workflowId,
              '--temporal-registration',
              files.registration,
            ];
            expect(await runTemporalTaskChat(statusArgs, f.workspace, output, unexpected)).toBe(0);
            expect(JSON.parse(written.pop()!) as unknown).toMatchObject({
              status: 'running',
              runId,
            });
            const receiptPath = archive + '.run.json';
            try {
              rmSync(receiptPath);
              expect(
                await readDispatchedLocalTask(f.workspace, settings, workflowId, 'result'),
              ).toMatchObject({ runId, status: 'pending' });
              writeFileSync(receiptPath, JSON.stringify({ runId: randomUUID() }), { mode: 0o600 });
              expect(await runTemporalTaskChat(statusArgs, f.workspace, output, unexpected)).toBe(
                1,
              );
              expect(JSON.parse(written.pop()!) as unknown).toMatchObject({
                status: 'unknown',
                next_action: null,
                workflowId,
              });
              expect(await runTemporalTaskChat(start, f.workspace, output, unexpected)).toBe(1);
              expect(JSON.parse(written.pop()!) as unknown).toMatchObject({
                status: 'unknown',
                next_action: null,
                workflowId,
              });
            } finally {
              writeFileSync(receiptPath, originalReceipt, { mode: 0o600 });
            }
          }
          const assignment = join(
            f.home,
            'backend-assignments/neutral',
            f.input.admission.preparation.taskId + '.json',
          );
          const prior = readFileSync(assignment);
          expect(await read('result')).toEqual(pending);
          expect(readFileSync(assignment)).toEqual(prior);
          if (status === 'cancelled') {
            const replacement = bindTaskBackendClient(
              new Client({
                connection: readConnection,
                namespace: environment.client.options.namespace,
              }),
              f.config.registration,
              { verify: f.verify },
            );
            await expect(
              readConnection.withDeadline(Date.now() + 2000, () =>
                new Client({ connection: readConnection }).workflow
                  .getHandle(workflowId, runId)
                  .cancel(),
              ),
            ).rejects.toMatchObject({ cause: { code: 7 } });
            const p = f.input.admission.preparation;
            await withTaskBackendHandle(
              replacement,
              {
                workflowId,
                projectId: p.project.projectId,
                workspaceId: p.project.workspaceId,
                taskId: p.taskId,
                hostId: p.hostId,
                generation: p.generation,
                owner: p.owner,
              },
              (selected) => selected.cancel(),
              runId,
            );
          } else {
            for (const action of ['ASK', 'DECIDE'] as const) {
              const { state } = await handle.query<TaskHumanCommandContext>('taskHumanState');
              const command: TaskHumanCommand = {
                action,
                ...(action === 'DECIDE' ? { accepted: true } : {}),
                schemaVersion: 1,
                commandId: action.toLowerCase(),
                hash: '0'.repeat(64),
                target: state.current.manifest.target,
                manifest: state.current.ref,
                expectedRevision: state.revision,
                author: f.config.registration.owner,
                source: f.proof,
                questionId: 'question',
                criterionId: human,
              } as TaskHumanCommand;
              command.hash = digest(taskHumanCommandText(command));
              const { project, taskId, hostId, owner, generation } = f.input.admission.preparation;
              const authenticated = bindTaskBackendClient(
                new Client({
                  connection: readConnection,
                  namespace: environment.client.options.namespace,
                }),
                f.config.registration,
              );
              await withTaskBackendHandle(
                authenticated,
                {
                  workflowId,
                  projectId: project.projectId,
                  workspaceId: project.workspaceId,
                  taskId,
                  hostId,
                  owner,
                  generation,
                },
                async (exact) => {
                  if (action === 'ASK') {
                    const forged = makeTaskExecutionCommand({
                      schemaVersion: 2,
                      commandId: 'wrong-target',
                      author: owner,
                      target: { ...command.target, generation: generation + 1 },
                      expectedRevision: 0,
                      attempt: 0,
                      action: 'pause',
                      source: f.proof,
                      payload: f.proof,
                    });
                    await expect(
                      exact.executeUpdate('taskExecutionControl', { args: [forged] }),
                    ).rejects.toThrow('task-dispatch-origin-conflict');
                  }
                  await exact.executeUpdate('taskHuman', { args: [command] });
                },
                runId,
              );
            }
          }
          expect(((await handle.result()) as TaskExecutionCompletion).status).toBe(status);
          closed.push({
            f,
            workflowId,
            status,
            evidence:
              status === 'done'
                ? { result: retainedResult, projection: f.proof }
                : { stop: f.proof },
          });
        }
        const client = bindTaskBackendClient(
          new Client({
            connection: readConnection,
            namespace: environment.client.options.namespace,
          }),
          terminated.config.registration,
          { verify: terminated.verify },
        );
        await reserveNewTaskBackend(
          client,
          terminated.input.admission.preparation,
          terminated.input.startAdmission,
        );
        const preparedInput = terminated.input.admission.preparation;
        const preparedWorkflow = workflowKey(preparedInput.project.projectId, preparedInput.taskId);
        const filename = digest(preparedWorkflow);
        const journalRoot = join(terminated.root, 'dispatch-journal');
        const intentFileBeforeStart = join(journalRoot, filename + '.intent.json');
        const roleArchive = backendInventory.taskDispatchControlPath(
          terminated.workspace,
          preparedInput.project.projectId,
          preparedWorkflow,
        );
        const replayPreparation = () => startPreparation(client, preparedInput, queue);
        const preparedStarts = () =>
          boundary.calls.filter(
            ({ method, allowed }) => method === 'StartWorkflowExecution' && allowed,
          ).length;
        const beforeRoleArchive = preparedStarts();
        const publish = artifacts.publishFile;
        const interruptRoleArchive = vi
          .spyOn(artifacts, 'publishFile')
          .mockImplementation((path, bytes, mode) => {
            if (path === roleArchive) throw new Error('test archive publication interrupted');
            return publish(path, bytes, mode);
          });
        try {
          await expect(replayPreparation()).rejects.toThrow('task-start-origin-unknown');
        } finally {
          interruptRoleArchive.mockRestore();
        }
        expect(existsSync(roleArchive)).toBe(false);
        expect(preparedStarts()).toBe(beforeRoleArchive);
        const roleIntent = JSON.parse(readFileSync(intentFileBeforeStart, 'utf8')) as Record<
          string,
          unknown
        >;
        expect(roleIntent.marker).toBe(roleArchive);
        // The previous format remains replayable when its separate marker was never written.
        const oldMarker = join(journalRoot, filename + '.sending');
        writeFileSync(intentFileBeforeStart, JSON.stringify({ ...roleIntent, marker: oldMarker }));
        const preparation = await replayPreparation();
        expect(existsSync(oldMarker)).toBe(true);
        expect(await preparation.result()).toEqual({
          status: 'prepared',
          manifest: terminated.proof,
        });
        expect((await replayPreparation()).firstExecutionRunId).toBe(
          preparation.firstExecutionRunId,
        );
        const interruptedReceipt = vi
          .spyOn(artifacts, 'publishFile')
          .mockImplementation((path, bytes, mode) => {
            if (path.endsWith('.run.json'))
              throw Object.assign(new Error('fixture write denied'), { code: 'EACCES' });
            return publish(path, bytes, mode);
          });
        try {
          const failure: unknown = await replayPreparation().catch((error: unknown) => error);
          expect(failure).toBeInstanceOf(Error);
          expect((failure as Error).message).toBe('task-start-origin-unknown');
          expect((failure as Error).cause).toEqual(new Error('task-dispatch-refused'));
        } finally {
          interruptedReceipt.mockRestore();
        }
        const roleWorker = await Worker.create({
          connection: environment.nativeConnection,
          namespace: environment.client.options.namespace,
          taskQueue: roleQueue,
          workflowsPath: fileURLToPath(
            new URL('./temporal/task-dispatch-role-workflows.mjs', import.meta.url),
          ),
        });
        await roleWorker.runUntil(async () => {
          const p = terminated.input.admission.preparation;
          const ref = terminated.proof;
          const review = { schemaVersion: 1, preparation: p, reviewId: 'isolated', request: ref };
          const audit = {
            schemaVersion: 1,
            preparation: p,
            auditId: 'isolated',
            card: ref,
            preflight: ref,
          };
          const reader = { preparation: p, roleId: p.project.roles[0]!.id };
          const admission = {
            schemaVersion: 1,
            preparation: p,
            plan: { path: p.card, sha256: ref.sha256 },
            acceptance: ref,
          };
          const command = makeArchiveCommand({
            schemaVersion: 3,
            action: 'archive',
            author: p.owner,
            commandId: 'isolated',
            expectedRevision: 0,
            attempt: 0,
            source: ref,
            payload: ref,
            target: finalizationTarget({
              preparation: p,
              result: ref,
              command: { commandId: 'isolated' },
            }),
          });
          const archive = {
            schemaVersion: 1,
            operation: 'archive',
            preparation: p,
            result: ref,
            command,
          };
          const progress = () =>
            boundary.calls.filter(
              ({ method, allowed }) => method === 'StartWorkflowExecution' && allowed,
            ).length;
          const before = progress();
          await expect(startReview(client, review, queue)).rejects.toThrow(
            'task-start-route-conflict',
          );
          expect(progress()).toBe(before);
          let startArchive!: () => void;
          let unlockArchive!: () => void;
          const archiveEntered = new Promise<void>((ready) => {
            startArchive = ready;
          });
          const archiveHeld = new Promise<void>((release) => {
            unlockArchive = release;
          });
          let firstArchive = true;
          terminationTask.observeArchive(async () => {
            if (!firstArchive) return;
            firstArchive = false;
            startArchive();
            await archiveHeld;
          });
          const contested = startFinalization(client, archive, roleQueue);
          void contested.catch(() => {});
          try {
            await Promise.race([archiveEntered, contested]);
            const starts = await Promise.all([
              startReview(client, review, roleQueue),
              startAudit(client, audit, roleQueue),
              startControlledReader(client, reader, roleQueue),
              startLocalAdmission(client, admission, roleQueue),
              startFinalization(client, archive, roleQueue),
            ]);
            unlockArchive();
            expect((await contested).firstExecutionRunId).toBe(starts[4].firstExecutionRunId);
            expect(progress()).toBe(before + starts.length);
            const roleHandle = starts[2];
            const dispatcher = terminationTask.privilegedClient.workflow;
            const openHandle = dispatcher.getHandle.bind(dispatcher);
            const refusal = vi
              .spyOn(dispatcher, 'getHandle')
              .mockImplementation((id, run, options) => {
                const exact = openHandle(id, run, options);
                if (run === roleHandle.firstExecutionRunId)
                  exact.startUpdate = async () => {
                    throw new WorkflowUpdateFailedError('isolated update refused', undefined);
                  };
                return exact;
              });
            try {
              await expect(
                roleHandle.executeUpdate('dispatchAdd', { args: ['bad input'] }),
              ).rejects.toBeInstanceOf(WorkflowUpdateFailedError);
            } finally {
              refusal.mockRestore();
            }
            await roleHandle.signal('dispatchIncrement', 3);
            expect(await roleHandle.executeUpdate('dispatchAdd', { args: [4] })).toBe(7);
            const update = await roleHandle.startUpdate('dispatchAdd', {
              args: [5],
              updateId: 'distinct-command',
              waitForStage: 'ACCEPTED',
            });
            expect(update.workflowRunId).toBe(roleHandle.firstExecutionRunId);
            expect(await update.result()).toBe(12);
            expect(await roleHandle.getUpdateHandle('distinct-command').result()).toBe(12);
            expect(() => roleHandle.client.getHandle(roleHandle.workflowId, randomUUID())).toThrow(
              'task-dispatch-origin-conflict',
            );
            expect(() => roleHandle.client.getHandle('unrelated')).toThrow(
              'task-dispatch-origin-conflict',
            );
            expect(() => roleHandle.client.start).toThrow('task-dispatch-client-operation');
            const commands = () =>
              boundary.calls.filter(
                ({ method, allowed }) =>
                  allowed &&
                  [
                    'SignalWorkflowExecution',
                    'UpdateWorkflowExecution',
                    'RequestCancelWorkflowExecution',
                  ].includes(method),
              ).length;
            const priorCommands = commands();
            terminationTask.allowCommands(false);
            await expect(roleHandle.signal('dispatchIncrement', 8)).rejects.toThrow(
              'task-dispatch-not-authorized',
            );
            await expect(roleHandle.executeUpdate('dispatchAdd', { args: [8] })).rejects.toThrow(
              'task-dispatch-not-authorized',
            );
            await expect(roleHandle.cancel()).rejects.toThrow('task-dispatch-not-authorized');
            expect(commands()).toBe(priorCommands);
            terminationTask.allowCommands(true);
            const alternate = Connection.lazy({ address: '127.0.0.1:' + foreignAddress.port });
            const replacement = bindTaskBackendClient(
              new Client({ connection: alternate, namespace: 'foreign' }),
              terminated.config.registration,
            );
            terminated.pin({
              ...terminationTask.settings,
              address: '127.0.0.1:' + foreignAddress.port,
            });
            try {
              const policyPath = join(terminated.home, 'backend-policy.json');
              const changedPolicy = readFileSync(policyPath);
              const policy = JSON.parse(changedPolicy.toString()) as Record<string, unknown>;
              writeFileSync(policyPath, JSON.stringify({ ...policy, newTasks: 'blocked' }));
              const previous = progress();
              try {
                const exact = await startFinalization(replacement, archive, 'replacement-queue');
                try {
                  expect(exact.firstExecutionRunId).toBe(starts[4].firstExecutionRunId);
                  expect((await exact.describe()).taskQueue).toBe(roleQueue);
                  await environment.client.workflow
                    .getHandle(exact.workflowId, exact.firstExecutionRunId)
                    .signal('dispatchIncrement', 1);
                  expect(await exact.result()).toMatchObject({
                    operation: 'archive',
                    command: { commandId: archive.command.commandId },
                  });
                } finally {
                  await exact.client.connection.close();
                }
                await expect(
                  startFinalization(
                    replacement,
                    {
                      ...archive,
                      command: makeArchiveCommand({
                        ...archive.command,
                        source: terminated.admitted.ref,
                      }),
                    },
                    'replacement-queue',
                  ),
                ).rejects.toThrow('task-dispatch-origin-conflict');
                expect(progress()).toBe(previous);
              } finally {
                writeFileSync(policyPath, changedPolicy);
              }
              const target = readerTarget(reader, roleHandle.workflowId);
              const command = makeReaderCommand({
                schemaVersion: 1,
                commandId: 'isolated-reader-command',
                author: p.owner,
                target,
                expectedRevision: 0,
                attempt: 0,
                action: 'pause',
                source: ref,
              });
              await expect(
                controlReader(replacement, roleHandle.workflowId, command),
              ).resolves.toMatchObject({
                commandId: command.commandId,
                hash: command.hash,
                revision: 1,
              });
              const mismatch = makeReaderCommand({
                ...command,
                target: { ...target, generation: target.generation + 1 },
              });
              await expect(
                controlReader(replacement, roleHandle.workflowId, mismatch),
              ).rejects.toThrow('task-dispatch-origin-conflict');
              const origin = replacement.workflow.getHandle(
                roleHandle.workflowId,
                roleHandle.firstExecutionRunId,
              );
              await origin.signal('dispatchIncrement', 1);
              await expect(origin.query('dispatchValue')).resolves.toBe(13);
              const later = await origin.startUpdate('dispatchAdd', {
                args: [2],
                waitForStage: 'ACCEPTED',
              });
              await expect(later.result()).resolves.toBe(15);
              await expect(origin.executeUpdate('dispatchAdd', { args: [3] })).resolves.toBe(18);
              expect((await origin.describe()).runId).toBe(roleHandle.firstExecutionRunId);
              await origin.cancel();
              expect(commands()).toBe(priorCommands + 5);
            } finally {
              await alternate.close();
              terminated.pin(terminationTask.settings);
            }
            for (const handle of starts) {
              expect((await handle.describe()).taskQueue).toBe(roleQueue);
              if (handle !== roleHandle && handle !== starts[4]) await handle.cancel();
            }
          } finally {
            unlockArchive();
            terminationTask.observeArchive(async () => {});
          }
        });
        // The termination grant addresses the original Run. Keep this task at
        // baseline while checking permissions, even if the previous case advanced.
        passBaseline = false;
        const gateway = dispatchServers.at(-1)!;
        let markIssued!: () => void;
        const issued = new Promise<void>((resolve) => {
          markIssued = resolve;
        });
        gateway.once('request', (request, response) => {
          expect(request.url).toBe('/issue-start');
          response.once('finish', markIssued);
        });
        const priorStarts = boundary.calls.filter(
          ({ method, allowed }) => method === 'StartWorkflowExecution' && allowed,
        ).length;
        const early = new Error('external interceptor rejected before publisher response');
        let late: Promise<unknown> | undefined;
        const interrupted = bindTaskBackendClient(
          new Client({
            connection: readConnection,
            namespace: environment.client.options.namespace,
            interceptors: {
              workflow: [
                {
                  async startWithDetails(input, next) {
                    late = next(input).catch((error: unknown) => error);
                    await issued;
                    throw early;
                  },
                },
              ],
            },
          }),
          terminated.config.registration,
          { verify: terminated.verify },
        );
        await expect(startLocalTask(interrupted, terminated.input, queue)).rejects.toBe(early);
        expect(await late).toMatchObject({ message: 'task-start-context-closed' });
        expect(
          boundary.calls.filter(
            ({ method, allowed }) => method === 'StartWorkflowExecution' && allowed,
          ),
        ).toHaveLength(priorStarts);
        const journal = join(terminated.root, 'dispatch-journal');
        const localTaskIntent = digest(localTaskKey(terminated.input)) + '.intent.json';
        expect(existsSync(join(journal, localTaskIntent))).toBe(false);
        vi.spyOn(backendInventory, 'prepareBackendInventory').mockImplementationOnce(() => {
          throw new Error('task-dispatch-test-archive-interrupted');
        });
        await expect(startLocalTask(client, terminated.input, queue)).rejects.toMatchObject({
          status: 'unknown',
          workflowId: localTaskKey(terminated.input),
        });
        const originalIntent = readFileSync(join(journal, localTaskIntent));
        expect(
          boundary.calls.filter(
            ({ method, allowed }) => method === 'StartWorkflowExecution' && allowed,
          ),
        ).toHaveLength(priorStarts);
        const writerClient = terminationTask.privilegedClient.workflow;
        const received = new Promise<Record<string, unknown>>((resolve) => {
          gateway.prependOnceListener('request', (request) => {
            expect(request.url).toBe('/issue-start');
            gateway.prependOnceListener('request', (request) => {
              expect(request.url).toBe('/start');
              const chunks: Buffer[] = [];
              request.on('data', (chunk: Buffer) => chunks.push(chunk));
              request.once('end', () =>
                resolve(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>),
              );
            });
          });
        });
        const send = writerClient.start.bind(writerClient);
        vi.spyOn(writerClient, 'start').mockImplementationOnce(async (workflow, options) => {
          await send(workflow, options);
          throw Error('simulated loss of the successful RPC reply');
        });
        await expect(startLocalTask(client, terminated.input, queue)).rejects.toThrow(
          'task-dispatch-origin-unknown',
        );
        expect(readFileSync(join(journal, localTaskIntent))).toEqual(originalIntent);
        expect(quiesceTaskDispatch(journal)).toEqual({
          status: 'unknown',
          pending: [expect.stringMatching(/\.intent\.json$/u)],
        });
        const { request, input } = await received;
        const call = authenticatedTaskDispatch(terminationTask.settings.registration.taskDispatch);
        const expired = await call('issue-start', { request, input });
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000);
        try {
          await expect(call('start', { request, input, grant: expired })).rejects.toThrow(
            'task-dispatch-grant-invalid',
          );
          await call('issue-start', { request, input });
          await expect(call('start', { request, input, grant: expired })).rejects.toThrow(
            'task-dispatch-grant-invalid',
          );
        } finally {
          clock.mockRestore();
        }
        const retry = async () =>
          call('start', { request, input, grant: await call('issue-start', { request, input }) });
        const ordinaryGet = writerClient.getHandle.bind(writerClient);
        vi.spyOn(writerClient, 'getHandle').mockImplementationOnce(() => {
          const handle = ordinaryGet(localTaskKey(terminated.input));
          handle.fetchHistory = async () => {
            throw new Error('inaccessible primary history');
          };
          return handle;
        });
        await expect(retry()).rejects.toThrow('task-dispatch-origin-unknown');
        vi.spyOn(writerClient, 'getHandle').mockImplementation((workflowId, runId, options) => {
          const handle = ordinaryGet(workflowId, runId, options);
          if (runId !== undefined) handle.fetchHistory = async () => ({ events: [] });
          return handle;
        });
        try {
          await expect(retry()).rejects.toThrow('task-dispatch-origin-unknown');
        } finally {
          vi.mocked(writerClient.getHandle).mockRestore();
        }
        const intentFile = join(journal, localTaskIntent);
        const retained = JSON.parse(originalIntent.toString()) as Record<string, unknown>;
        writeFileSync(intentFile, JSON.stringify({ ...retained, schemaVersion: 2 }));
        try {
          await expect(retry()).resolves.toMatchObject({ request });
        } finally {
          writeFileSync(intentFile, originalIntent);
        }
        const dispatched = await startLocalTask(client, terminated.input, queue);
        expect(quiesceTaskDispatch(journal)).toEqual({ status: 'quiesced', pending: [] });
        expect(
          boundary.calls.filter(
            ({ method, allowed }) => method === 'StartWorkflowExecution' && allowed,
          ),
        ).toHaveLength(priorStarts + 1);
        const firstRun = dispatched.firstExecutionRunId;
        expect(
          await phase(environment.client.workflow.getHandle(dispatched.workflowId), 'baseline'),
        ).toBe(firstRun);
        const archivePath = join(
          terminated.root,
          'dispatch-journal',
          digest(dispatched.workflowId) + '.run.json',
        );
        const receipt = readFileSync(archivePath);
        const { origin } = JSON.parse(receipt.toString('utf8')) as {
          origin: Parameters<
            NonNullable<ReturnType<typeof connectTaskDispatch>['termination']>['issue']
          >[0];
        };
        const denied = connectTaskDispatch({
          ...terminationTask.settings.registration.taskDispatch,
          cert: credentials.reader.cert,
          key: credentials.reader.key,
        });
        const deniedInput = {
          workflowType: 'LocalTaskWorkflow',
          options: {
            workflowId: origin.request.workflowId,
            taskQueue: queue,
            args: [terminated.input],
          },
          headers: {},
        };
        await expect(denied.issue(origin.request, deniedInput)).rejects.toThrow(
          'task-dispatch-not-authorized',
        );
        await expect(denied.termination!.issue(origin, digest('null'))).rejects.toThrow(
          'task-dispatch-not-authorized',
        );
        await expect(
          readConnection.withDeadline(Date.now() + 2000, () =>
            client.workflow.start('LocalTaskWorkflow', {
              workflowId: 'unauthorized-start',
              taskQueue: queue,
              args: [terminated.input],
            }),
          ),
        ).rejects.toMatchObject({ cause: { code: 7 } });
        const dispatchOnly = Connection.lazy({
          address: boundary.address,
          tls: temporalClientTls({
            cert: credentials.caller.cert,
            key: credentials.caller.key,
            ca: credentials.ca,
          }),
        });
        try {
          const caller = new Client({
            connection: dispatchOnly,
            namespace: environment.client.options.namespace,
          });
          await expect(
            dispatchOnly.withDeadline(Date.now() + 2000, () =>
              caller.workflow.start('LocalTaskWorkflow', {
                workflowId: 'dispatch-cert-direct-start',
                taskQueue: queue,
                args: [terminated.input],
              }),
            ),
          ).rejects.toMatchObject({ cause: { code: 7 } });
        } finally {
          await dispatchOnly.close();
        }
        await expect(
          readConnection.withDeadline(Date.now() + 2000, () =>
            new Client({
              connection: readConnection,
              namespace: environment.client.options.namespace,
            }).workflow
              .getHandle(dispatched.workflowId, firstRun)
              .terminate(),
          ),
        ).rejects.toMatchObject({ cause: { code: 7 } });
        terminated.pin({
          ...terminationTask.settings,
          address: '127.0.0.1:' + foreignAddress.port,
        });
        const commander = connectTaskDispatch(terminationTask.settings.registration.taskDispatch);
        await expect(commander.reconcile!(origin)).resolves.toEqual(origin);
        const conflict = join(
          terminated.home,
          'backend-assignments',
          '.prepared-neutral',
          'archive-terminated',
        );
        const restorePreparation = () => mkdirSync(conflict, { recursive: true, mode: 0o700 });
        const grant = await commander.termination!.issue(origin, digest('null'));
        // Restore evidence while the sender is checking the old Run. No repair may publish.
        const localReceipt = join(
          terminated.home,
          'backend-starts',
          'neutral',
          'terminated.run.json',
        );
        renameSync(localReceipt, localReceipt + '.saved');
        vi.spyOn(writerClient, 'getHandle').mockImplementationOnce((workflowId, runId, options) => {
          const handle = ordinaryGet(workflowId, runId, options);
          const history = handle.fetchHistory.bind(handle);
          handle.fetchHistory = async () => {
            const result = await history();
            restorePreparation();
            return result;
          };
          return handle;
        });
        try {
          await expect(commander.reconcile!(origin)).rejects.toThrow(
            'task-dispatch-origin-conflict',
          );
          expect(existsSync(localReceipt)).toBe(false);
          await expect(commander.reconcile!(origin)).rejects.toThrow(
            'task-dispatch-origin-conflict',
          );
          await expect(
            commander.command!(origin, firstRun, { operation: 'cancel' }),
          ).rejects.toThrow();
          await expect(commander.termination!.issue(origin, digest('null'))).rejects.toThrow();
          await expect(commander.termination!.execute(grant)).rejects.toThrow();
          await expect(dispatched.query('localTaskInput')).rejects.toThrow();
          await expect(dispatched.cancel()).rejects.toThrow();
          await expect(dispatched.terminate()).rejects.toThrow();
        } finally {
          vi.mocked(writerClient.getHandle).mockRestore();
          rmSync(conflict, { recursive: true, force: true });
          renameSync(localReceipt + '.saved', localReceipt);
        }
        await expect(commander.reconcile!(origin)).resolves.toEqual(origin);
        const closedResponse = { destroyed: true, end: vi.fn() };
        const peer = Object.assign(Object.create(TLSSocket.prototype) as object, {
          authorized: true,
          getPeerCertificate: () => ({ fingerprint256: credentials.caller.fingerprint }),
        });
        gateway.emit(
          'request',
          {
            method: 'POST',
            url: '/issue-terminate',
            socket: peer,
            async *[Symbol.asyncIterator]() {
              yield Buffer.from(JSON.stringify({ origin, reasonHash: digest('null') }));
            },
          },
          closedResponse,
        );
        await new Promise<void>((complete) => setImmediate(complete));
        expect(closedResponse.end).not.toHaveBeenCalled();
        await expect(
          commander.issue(
            {
              ...origin.request,
              workflowId: 'aw/task/neutral/first-start-after-quiesce',
              target: { ...origin.request.target, taskId: 'first-start-after-quiesce' },
            },
            deniedInput,
          ),
        ).rejects.toThrow('task-dispatch-quiesced');
        const revoked = await commander.termination!.issue(origin, digest('null'));
        terminationTask.allowTerminate(false);
        await expect(commander.termination!.execute(revoked)).rejects.toThrow(
          'task-dispatch-not-authorized',
        );
        expect(
          (await environment.client.workflow.getHandle(dispatched.workflowId, firstRun).describe())
            .status.name,
        ).toBe('RUNNING');
        terminationTask.allowTerminate(true);
        const wrongReason = await commander.termination!.issue(origin, digest('null'));
        await expect(
          commander.termination!.execute(wrongReason, 'different reason'),
        ).rejects.toThrow('task-dispatch-grant-invalid');
        const changed = Connection.lazy({ address: '127.0.0.1:' + foreignAddress.port });
        const nextClient = bindTaskBackendClient(
          new Client({ connection: changed, namespace: 'replacement' }),
          terminated.config.registration,
          { verify: terminated.verify },
        );
        const exact = await startLocalTask(nextClient, terminated.input, 'replacement-queue');
        try {
          expect(exact.firstExecutionRunId).toBe(firstRun);
          expect(await exact.query('localTaskInput')).toEqual(terminated.input);
          await exact.terminate();
        } finally {
          passBaseline = true;
          await changed.close();
          await exact.client.connection.close();
          await dispatched.client.connection.close();
        }
        expect(
          (await environment.client.workflow.getHandle(dispatched.workflowId, firstRun).describe())
            .status.name,
        ).toBe('TERMINATED');
        expect(readFileSync(archivePath)).toEqual(receipt);
      });
    });
    for (const { f, workflowId, status, evidence } of closed) {
      const read = active(f, workflowId);
      const result = await read('result');
      expect(result).toMatchObject({ status, workflowId, evidence });
      if (status === 'done') {
        expect(result.tokenUsage).toMatchObject({
          complete: true,
          gaps: [],
          total: { input: 78, cached: 12, output: 12, total: 90 },
          retries: { input: 53, cached: 7, output: 7, total: 60 },
          stages: { planning: { total: 20 }, execution: { total: 40 }, acceptance: { total: 30 } },
          attempts: [
            { attempt: 0, total: { total: 30 } },
            { attempt: 1, total: { total: 60 } },
          ],
        });
        expect(await read('result')).toEqual(result);
        expect(await read('status')).not.toHaveProperty('tokenUsage');
        vi.stubEnv('CODEX_HOME', f.root);
        const sdk = await readDispatchedLocalTask(
          f.workspace,
          JSON.parse(readFileSync(successful.registration, 'utf8')) as unknown,
          workflowId,
          'result',
        );
        expect(result).toEqual({ ...sdk, next_action: null });
      } else {
        expect(result.tokenUsage).toMatchObject({ complete: false, total: null });
      }
    }
    expect(foreignConnections).toBe(0);
    expect(
      boundary.calls.filter(
        ({ fingerprint, allowed, method }) =>
          fingerprint === credentials.reader.fingerprint &&
          allowed &&
          method === 'StartWorkflowExecution',
      ),
    ).toEqual([]);
    expect(boundary.calls).toContainEqual({
      fingerprint: credentials.reader.fingerprint,
      allowed: false,
      method: 'StartWorkflowExecution',
    });
    expect(boundary.calls).toContainEqual({
      fingerprint: credentials.caller.fingerprint,
      allowed: false,
      method: 'StartWorkflowExecution',
    });
    expect(boundary.calls).toContainEqual({
      fingerprint: credentials.reader.fingerprint,
      allowed: false,
      method: 'RequestCancelWorkflowExecution',
    });
    expect(boundary.calls).toContainEqual({
      fingerprint: credentials.writer.fingerprint,
      allowed: true,
      method: 'RequestCancelWorkflowExecution',
    });
    expect(boundary.calls).toContainEqual({
      fingerprint: credentials.reader.fingerprint,
      allowed: false,
      method: 'TerminateWorkflowExecution',
    });
    expect(boundary.calls).toContainEqual({
      fingerprint: credentials.writer.fingerprint,
      allowed: true,
      method: 'TerminateWorkflowExecution',
    });
    success.pin({
      ...success.config,
      address: environment.address,
      namespace: environment.client.options.namespace,
      taskQueue: queue,
    });
    expect(
      await cli(
        success,
        [
          'status',
          '--workflow-id',
          'aw/task/neutral/missing',
          '--temporal-registration',
          successful.registration,
        ],
        1,
      ),
    ).toMatchObject({ status: 'not-found' });
  } finally {
    passBaseline = true;
    foreignServer.close();
    await once(foreignServer, 'close');
    await Promise.all(
      dispatchServers.map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
          }),
      ),
    );
    await readConnection.close();
    await privileged.close();
    await boundary.close();
    await environment.teardown();
  }
  expect(
    await cli(
      success,
      [
        'status',
        '--workflow-id',
        'aw/task/neutral/missing',
        '--temporal-registration',
        successful.registration,
      ],
      1,
    ),
  ).toMatchObject({ status: 'unavailable' });
}, 60_000);

it('hands off the same isolated Temporal Run under a quiesced v2 policy before publishing v3', async () => {
  const f = localTaskFixture();
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Stand',
      '-c',
      'user.email=stand@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'Policy reader inventory',
    ],
    { cwd: f.workspace },
  );
  const linked = join(f.root, 'linked-reader');
  execFileSync('git', ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD'], {
    cwd: f.workspace,
  });
  const a = f.service.activities;
  const snapshot = await a.prepareLocalTask(f.input);
  const baseline = await a.checkLocalTask(f.input, snapshot, 'baseline', null, null);
  const writer = await a.writeLocalTask(f.input, snapshot);
  const workflowId = localTaskKey(f.input);
  const home = taskBackendHome(f.workspace);
  const policy = join(home, 'backend-policy.json');
  const dir = join(home, 'tasks', digest(workflowId));
  const reservation = join(home, 'source-reservation');
  const oldGrant = readFileSync(join(dir, 'grant.json'));
  const oldReservation = readFileSync(reservation);
  const { instance } = JSON.parse(oldGrant.toString()) as { instance: string };
  const root = join(f.root, 'policy-handoff');
  const admissions = join(root, taskAdmissionsRelativePath(instance, 3));
  const projectDir = join(root, digest(f.registration.project.projectId), 'permissions');
  for (const path of [admissions, projectDir, join(root, 'admissions')])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  declareBackendFixture(f.workspace);
  const compatible = {
    schemaVersion: 2,
    newTasks: 'temporal',
    startAdmission: 'task-start-admission/1',
  };
  const quiesced = Buffer.from(JSON.stringify({ ...compatible, newTasks: 'blocked' }));
  const preparation = f.input.admission.preparation;
  const registration = join(root, 'v3-registration.json');
  const registrationBytes = Buffer.from(
    JSON.stringify({ schemaVersion: 1, registration: f.registration }),
  );
  writeFileSync(registration, registrationBytes, { mode: 0o600 });
  const binding = {
    projectId: preparation.project.projectId,
    workspaceId: preparation.project.workspaceId,
    taskId: preparation.taskId,
    card: preparation.card,
    workspaceRoot: f.workspace,
    registration: {
      path: registration,
      sha256: digest(registrationBytes),
      bytes: registrationBytes.length,
    },
  };
  const upgraded = Buffer.from(
    JSON.stringify({ ...compatible, schemaVersion: 3, bindings: [binding] }),
  );
  writeFileSync(policy, JSON.stringify(compatible), { mode: 0o600 });
  function replacePolicy(bytes: Buffer) {
    const next = policy + '.next';
    writeFileSync(next, bytes, { mode: 0o600, flag: 'wx' });
    renameSync(next, policy);
  }
  const environment = await TestWorkflowEnvironment.createLocal({
    server: {
      ip: '127.0.0.1',
      ui: false,
      executable: { type: 'existing-path', path: executable },
      dbFilename: join(root, 'temporal.sqlite'),
    },
  });
  const namespace = environment.client.options.namespace;
  const taskQueue = 'isolated-worker-policy-handoff';
  const bundle = await bundleWorkflowCode({
    workflowsPath: fileURLToPath(
      new URL('./temporal/task-policy-handoff-workflow.mjs', import.meta.url),
    ),
  });
  const bundlePath = join(root, 'workflow.js');
  writeFileSync(bundlePath, bundle.code);
  const settingsPath = join(root, 'old-worker.json');
  writeFileSync(
    settingsPath,
    JSON.stringify({
      address: environment.address,
      namespace,
      queue: taskQueue,
      policy,
      bundle: bundlePath,
      snapshot,
      baseline,
      writer,
    }),
    { mode: 0o600 },
  );
  const old = fork(
    fileURLToPath(new URL('./temporal/task-policy-handoff-worker.mjs', import.meta.url)),
    [settingsPath],
    { silent: true },
  );
  const exited = once(old, 'exit');
  const ownerPath = join(root, 'host-owner');
  try {
    const ready = (
      (await Promise.race([
        once(old, 'message'),
        exited.then(() => {
          throw new Error('legacy Worker exited before readiness');
        }),
      ])) as unknown[]
    )[0];
    expect(ready).toEqual({ pid: old.pid, policy: 2 });
    const owner = { pid: old.pid!, id: instance, tasks: true, taskBindings: 3 };
    writeFileSync(ownerPath, JSON.stringify(owner), { mode: 0o600 });
    const oldAdmissionPath = join(admissions, digest(taskAdmissionIdentity(f.input)));
    const oldAdmission = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        host: { pid: owner.pid, id: owner.id },
        input: f.input,
        gate: {
          directory: dir,
          grant: { sha256: digest(oldGrant), bytes: oldGrant.length },
          mode: 'owned',
        },
      }),
    );
    writeFileSync(oldAdmissionPath, oldAdmission, { mode: 0o600 });
    const handle = await environment.client.workflow.start('LocalTaskWorkflow', {
      args: [f.input],
      workflowId,
      taskQueue,
    });
    const runId = handle.firstExecutionRunId;
    let written = false;
    for (let i = 0; i < 60 && !written; i++) {
      written = await handle.query<boolean>('handoffWritten');
      if (!written) await delay(100);
    }
    expect(written).toBe(true);
    const history = await handle.fetchHistory();
    const activity = history.events?.find(
      (event) =>
        event.activityTaskScheduledEventAttributes?.activityType?.name === 'writeLocalTask',
    )?.activityTaskScheduledEventAttributes;
    expect(activity?.activityId).toBeTruthy();
    const execution = {
      workflowId,
      runId,
      compatibilityPolicy: { sha256: digest(quiesced), bytes: quiesced.length },
    };
    const dispatchDirectory = join(f.root, 'handoff-dispatch');
    type ReaderEntry = { workspace: string; retiredReaders: number[] };
    function inventory(worktrees: ReaderEntry[]) {
      mkdirSync(dispatchDirectory, { recursive: true, mode: 0o700 });
      const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, home, worktrees }));
      writeFileSync(join(dispatchDirectory, 'reader-inventory.json'), bytes, { mode: 0o600 });
      return { sha256: digest(bytes), bytes: bytes.length };
    }
    const retired = { workspace: f.workspace, retiredReaders: [owner.pid] };
    const transition = {
      dispatchDirectory,
      workerDirectory: root,
      workspace: f.workspace,
      artifactRoot: f.registration.artifactRoot,
      workflowId,
      runId,
      successorId: 'policy-successor',
      readerInventory: inventory([retired, { workspace: linked, retiredReaders: [] }]),
    };
    const snapshotPath = join(dispatchDirectory, 'policy-' + execution.compatibilityPolicy.sha256);
    const pin = { sha256: digest(upgraded), bytes: upgraded.length };
    const reopen = () => reopenTaskDispatch(dispatchDirectory, linked, pin);
    function withReadOnlyCommon<T>(action: () => T) {
      const common = dirname(home);
      const mode = lstatSync(common).mode;
      chmodSync(common, 0o555);
      try {
        return action();
      } finally {
        chmodSync(common, mode);
      }
    }
    function refuseWithTrace(action: () => unknown, current: Buffer) {
      const assignments = join(home, 'backend-assignments');
      mkdirSync(assignments, { recursive: true, mode: 0o700 });
      mkdirSync(join(assignments, 'ordinary'), { recursive: true, mode: 0o700 });
      function refuse() {
        expect(action).toThrow('task-dispatch-policy-transition-unknown');
        expect(readFileSync(policy)).toEqual(current);
        expect(existsSync(join(dispatchDirectory, 'quiesced'))).toBe(true);
      }
      const alias = join(home, 'BACKEND-ASSIGNMENTS');
      renameSync(assignments, alias);
      try {
        refuse();
        const trace = join(alias, '.prepared-lost');
        symlinkSync('lost', trace);
        try {
          refuse();
          if (!existsSync(assignments)) {
            mkdirSync(assignments, { mode: 0o700 });
            try {
              refuse();
            } finally {
              rmSync(assignments, { recursive: true });
            }
          }
        } finally {
          rmSync(trace);
        }
      } finally {
        renameSync(alias, assignments);
      }
      for (const trace of [
        join(dirname(home), 'AGENT-WORKFLOW-PREPARATIONS'),
        join(home, 'BACKEND-PREPARATIONS'),
        join(home, 'BACKEND-REGISTRATIONS'),
        join(dirname(registration), '.AGENT-WORKFLOW-PREPARATIONS'),
        join(dispatchDirectory, 'START-V2-' + digest('lost') + '.stop'),
        join(dispatchDirectory, 'REGISTRATION-lost'),
        join(dispatchDirectory, '.PENDING-lost'),
        join(dispatchDirectory, digest('lost') + '.INTENT.JSON'),
        join(home, '.REGISTRATION-lost'),
        join(home, '.BACKEND-POLICY-lost'),
        join(home, '.PENDING-lost'),
        join(dirname(home), 'agent-workflow-preparations'),
        join(assignments, '.PREPARED-other'),
        join(home, 'backend-preparations'),
        join(dirname(registration), '.agent-workflow-preparations'),
        join(home, 'backend-registrations'),
        join(home, '.registration-interrupted'),
        join(home, '.backend-policy-interrupted'),
        join(home, '.pending-interrupted'),
        join(dispatchDirectory, 'registration-' + digest(home) + '-lost'),
      ]) {
        if (trace.endsWith('.INTENT.JSON')) writeFileSync(trace, '{}', { mode: 0o600 });
        else symlinkSync('lost', trace);
        try {
          refuse();
        } finally {
          rmSync(trace);
        }
      }
    }
    expect(() => changeTaskDispatchPolicy({ ...transition, upgrade: upgraded })).toThrow(
      'task-dispatch-policy-transition-unknown',
    );
    expect(quiesceTaskDispatch(dispatchDirectory)).toEqual({ status: 'quiesced', pending: [] });
    recordWrittenActivity(
      writtenActivityReceipt(root, instance, execution, activity!.activityId!),
      writer,
    );
    replacePolicy(quiesced);
    const successor = Buffer.from(
      JSON.stringify({ ...owner, pid: process.pid, id: 'policy-successor' }),
    );
    const projects = [
      { registration: f.registration, localTasks: f.host, rpc: f.rpc, authority: f.authority },
    ];
    const claim = () =>
      claimWrittenTask(
        environment.nativeConnection,
        taskQueue,
        projects,
        f.profile,
        root,
        execution,
        successor,
        namespace,
      );
    await expect(claim()).rejects.toThrow('reader-host-still-alive');
    expect(readFileSync(reservation)).toEqual(oldReservation);
    old.send('stop');
    expect(await exited).toEqual([0, null]);
    expect(readFileSync(oldAdmissionPath)).toEqual(oldAdmission);
    expect(readFileSync(ownerPath)).toEqual(Buffer.from(JSON.stringify(owner)));
    expect(readFileSync(reservation)).toEqual(oldReservation);
    replacePolicy(Buffer.concat([quiesced, Buffer.from('\n')]));
    await expect(claim()).rejects.toThrow('written-task-policy-changed');
    expect(readFileSync(ownerPath)).toEqual(Buffer.from(JSON.stringify(owner)));
    expect(readFileSync(reservation)).toEqual(oldReservation);
    replacePolicy(quiesced);
    const childPath = fileURLToPath(
      new URL('./temporal/task-policy-handoff-worker.mjs', import.meta.url),
    );
    const reservationHash = digest(oldReservation);
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as object;
    async function resumeWorker(id: string, run: () => Promise<void>) {
      const nextSettings = join(root, id + '.json');
      writeFileSync(
        nextSettings,
        JSON.stringify({
          ...settings,
          handoff: {
            id,
            execution,
            root,
            reservation,
            reservationHash,
            registration: f.registration,
            profile: f.profile,
          },
        }),
        { mode: 0o600 },
      );
      const child = fork(childPath, [nextSettings], { silent: true });
      let diagnostics = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        diagnostics += chunk.toString();
      });
      const exit = once(child, 'exit');
      try {
        const ready = (
          (await Promise.race([
            once(child, 'message'),
            exit.then(() => {
              throw new Error('handoff Worker exited: ' + diagnostics);
            }),
          ])) as unknown[]
        )[0];
        expect(ready).toEqual({ pid: child.pid, policy: 2, owner: id, reservationHash });
        expect(JSON.parse(readFileSync(ownerPath, 'utf8')) as unknown).toEqual({
          ...owner,
          pid: child.pid,
          id,
        });
        expect(readFileSync(oldAdmissionPath)).toEqual(oldAdmission);
        expect(readFileSync(reservation)).toEqual(oldReservation);
        try {
          await run();
        } finally {
          child.send('stop');
          expect(await exit).toEqual([0, null]);
        }
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          await exit;
        }
      }
    }
    await resumeWorker('policy-successor', async () => {
      expect(await handle.query('handoffWritten')).toBe(true);
      expect(readFileSync(policy)).toEqual(quiesced);
      writeFileSync(snapshotPath, quiesced, { mode: 0o600, flag: 'wx' });
      const incomplete = inventory([retired]);
      expect(() =>
        changeTaskDispatchPolicy({
          ...transition,
          readerInventory: incomplete,
          upgrade: upgraded,
        }),
      ).toThrow('task-dispatch-policy-readers');
      const legacy = execFile(
        process.execPath,
        [
          '-e',
          "const p=require('node:fs').readFileSync(process.argv[1],'utf8'); if(JSON.parse(p).schemaVersion!==2)process.exit(1); console.log('ready'); setInterval(()=>{},1000);",
          policy,
        ],
        { cwd: linked },
      );
      const exited = once(legacy, 'exit');
      try {
        await Promise.race([
          once(legacy.stdout!, 'data'),
          exited.then(() => {
            throw new Error('linked legacy reader exited before readiness');
          }),
        ]);
        transition.readerInventory = inventory([
          retired,
          { workspace: linked, retiredReaders: [] },
        ]);
        expect(() => changeTaskDispatchPolicy({ ...transition, upgrade: upgraded })).toThrow(
          'task-dispatch-policy-live-reader',
        );
        transition.readerInventory = inventory([
          retired,
          { workspace: linked, retiredReaders: [legacy.pid!] },
        ]);
        expect(() => changeTaskDispatchPolicy({ ...transition, upgrade: upgraded })).toThrow(
          'task-dispatch-policy-readers',
        );
        expect(readFileSync(policy)).toEqual(quiesced);
      } finally {
        legacy.kill();
        await exited;
      }
      const external = join(f.root, 'outside-worktrees');
      const launcher = join(external, 'examples', 'temporal-host', 'worker.mjs');
      const registered = join(external, 'registration.json');
      mkdirSync(dirname(launcher), { recursive: true, mode: 0o700 });
      writeFileSync(registered, JSON.stringify({ registration: { workspaceRoot: linked } }), {
        mode: 0o600,
      });
      writeFileSync(
        join(external, 'worker.json'),
        JSON.stringify({ projects: [{ file: registered }] }),
        { mode: 0o600 },
      );
      writeFileSync(launcher, 'console.log("ready"); setInterval(() => {}, 1000);');
      const externalReader = execFile(process.execPath, [launcher, '--run', external], {
        cwd: external,
      });
      const externalExit = once(externalReader, 'exit');
      try {
        await Promise.race([
          once(externalReader.stdout!, 'data'),
          externalExit.then(() => {
            throw new Error('external reader exited before readiness');
          }),
        ]);
        transition.readerInventory = inventory([
          retired,
          { workspace: linked, retiredReaders: [] },
        ]);
        expect(() => changeTaskDispatchPolicy({ ...transition, upgrade: upgraded })).toThrow(
          'task-dispatch-policy-live-reader',
        );
        writeFileSync(registered, JSON.stringify({ registration: { workspaceRoot: external } }));
        expect(() => changeTaskDispatchPolicy({ ...transition, upgrade: upgraded })).toThrow(
          'task-dispatch-policy-reader-observer',
        );
        expect(readFileSync(policy)).toEqual(quiesced);
      } finally {
        externalReader.kill();
        await externalExit;
      }
      transition.readerInventory = inventory([
        retired,
        { workspace: linked, retiredReaders: [legacy.pid!, externalReader.pid!] },
      ]);
      const kill = process.kill;
      const inspect = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        if (pid === owner.pid && signal === 0) {
          expect(() => reopenTaskDispatch(join(f.root, 'other-sender'), linked, pin)).toThrow(
            /EEXIST/,
          );
          throw Object.assign(new Error('fixture process inspection denied'), { code: 'EPERM' });
        }
        return kill(pid, signal);
      });
      try {
        expect(() => changeTaskDispatchPolicy({ ...transition, upgrade: upgraded })).toThrow(
          'fixture process inspection denied',
        );
        expect(readFileSync(policy)).toEqual(quiesced);
      } finally {
        inspect.mockRestore();
      }
      refuseWithTrace(
        () => changeTaskDispatchPolicy({ ...transition, upgrade: upgraded }),
        quiesced,
      );
      expect(readFileSync(snapshotPath)).toEqual(quiesced);
      expect(existsSync(snapshotPath + '.transition')).toBe(false);
      expect(
        withReadOnlyCommon(() => changeTaskDispatchPolicy({ ...transition, upgrade: upgraded })),
      ).toEqual({
        sha256: digest(upgraded),
        bytes: upgraded.length,
      });
      refuseWithTrace(reopen, upgraded);
      writeFileSync(registration, '{}');
      expect(reopen).toThrow('backend-registration-changed');
      rmSync(registration);
      expect(reopen).toThrow();
      writeFileSync(registration, registrationBytes, { mode: 0o600 });
      const receipt = snapshotPath + '.transition';
      const recorded = readFileSync(receipt);
      for (const invalid of [
        { next: pin, mode: 0 },
        { next: {}, mode: 0o600 },
      ]) {
        writeFileSync(receipt, JSON.stringify(invalid));
        expect(reopen).toThrow('task-dispatch-policy-transition-unknown');
      }
      writeFileSync(receipt, recorded);
      renameSync(snapshotPath, snapshotPath + '.saved');
      expect(reopen).toThrow();
      writeFileSync(snapshotPath, upgraded, { mode: 0o600 });
      expect(reopen).toThrow('task-dispatch-policy-transition-unknown');
      const forged = join(dispatchDirectory, 'policy-' + digest(upgraded));
      renameSync(snapshotPath, forged);
      renameSync(receipt, forged + '.transition');
      expect(reopen).toThrow('task-dispatch-policy-transition-unknown');
      renameSync(forged + '.transition', receipt);
      renameSync(snapshotPath + '.saved', snapshotPath);
      expect(existsSync(join(dispatchDirectory, 'quiesced'))).toBe(true);
      expect(withReadOnlyCommon(reopen)).toEqual(pin);
      expect(quiesceTaskDispatch(dispatchDirectory)).toEqual({ status: 'quiesced', pending: [] });
      expect(() => changeTaskDispatchPolicy(transition)).toThrow('task-dispatch-policy-worker');
      const refused = fork(childPath, [settingsPath], { silent: true });
      expect(await once(refused, 'exit')).toEqual([1, null]);
      expect(await handle.query('handoffWritten')).toBe(true);
    });
    refuseWithTrace(() => changeTaskDispatchPolicy(transition), upgraded);
    expect(withReadOnlyCommon(() => changeTaskDispatchPolicy(transition))).toEqual(
      execution.compatibilityPolicy,
    );
    expect(readFileSync(policy)).toEqual(quiesced);
    await resumeWorker('policy-rollback-owner', async () => {
      await handle.signal('handoffResume');
      await handle.signal('handoffFinish');
      expect(await handle.result()).toEqual({ runId, reservationHash });
    });
    expect(readFileSync(oldAdmissionPath)).toEqual(oldAdmission);
    expect(readFileSync(reservation)).toEqual(oldReservation);
    expect((await handle.describe()).runId).toBe(runId);
  } finally {
    if (old.exitCode === null && old.signalCode === null) {
      old.kill('SIGTERM');
      await exited;
    }
    await environment.teardown();
  }
}, 60_000);

it.each([
  ['CLI', 'standard', 'inspect'],
  ['SDK', 'audit', 'compare'],
] as const)(
  'starts and completes a protected schema 12 template route through the %s',
  async (caller, route, planningStep) => {
    const fixture = await temporalTemplateStartFixture(human, route, directories);
    const { f } = fixture;
    const credentials = dispatchCertificates(f.root);
    const environment = await TestWorkflowEnvironment.createLocal({
      server: {
        ip: '127.0.0.1',
        ui: false,
        executable: { type: 'existing-path', path: executable },
        dbFilename: join(f.root, 'templated-task.sqlite'),
      },
    });
    let sender: ReturnType<typeof createTaskDispatchService> | undefined;
    try {
      const taskQueue = 'templated-task';
      const taskDispatch = {
        url: 'https://127.0.0.1:1/',
        cert: credentials.caller.cert,
        key: credentials.caller.key,
        ca: credentials.ca,
        serverFingerprint: credentials.server.fingerprint,
      };
      const registration = { ...fixture.registration, taskDispatch };
      const settings = {
        ...f.config,
        address: environment.address,
        namespace: environment.client.options.namespace!,
        taskQueue,
        registration,
      };
      sender = createTaskDispatchService({
        client: environment.client,
        taskQueue,
        root: join(f.root, 'dispatch-journal'),
        tls: {
          ca: readFileSync(credentials.ca),
          cert: credentials.server.bytes,
          key: readFileSync(credentials.server.key),
        },
        rights: () =>
          parseDispatchRights([
            {
              fingerprint: credentials.caller.fingerprint,
              projectId: registration.project.projectId,
              start: true,
              terminate: false,
            },
          ]),
        projects: [
          {
            registration,
            authority: templateStartPrincipalAuthority(registration.taskTemplates.approval),
          },
        ],
      });
      sender.listen(0, '127.0.0.1');
      await once(sender, 'listening');
      taskDispatch.url = 'https://127.0.0.1:' + (sender.address() as { port: number }).port + '/';
      f.pin(settings);
      const ref = f.proof;
      const p = f.input.admission.preparation;
      const ledger = taskTemplateRouteOutputs(registration.artifactRoot);
      const steps = fixture.routes.find(({ name }) => name === route)!.steps;
      const step = (id: string) => steps.find(({ id: candidate }) => candidate === id)!;
      const routeReview = (reviewId: string) => ({
        schemaVersion: 1 as const,
        preparation: p,
        request: ref,
        reviewId,
      });
      const producers = [planningStep, 'verify'];
      const exhaustRetries = caller === 'SDK';
      let ledgerAvailable = !exhaustRetries;
      const [first, second] =
        caller === 'CLI'
          ? ([planningStep, 'verify'] as const)
          : (['verify', planningStep] as const);
      const gates = new Map(
        producers.map((id) => {
          let release!: () => void;
          const ready = new Promise<void>((complete) => {
            release = complete;
          });
          return [id, { ready, release }] as const;
        }),
      );
      const attempts: { id: string; attempt: number; activityId: string; runId: string }[] = [];
      const published = new Map<string, TaskRouteStoredOutput[]>();
      let consumerInputs: readonly TaskRouteStoredOutput[] = [];
      const routes: Omit<TaskTemplateRouteActivities, 'readTaskTemplatePlanning'> = {
        async loadTaskTemplateRoute(input, run) {
          const { sha256, bytes } = f.admitted.admission.card;
          const retained = readRetainedTaskTemplate(registration, p, run.prepared, {
            sha256,
            bytes,
          });
          expect(input.templateRoute?.prepared).toEqual(run.prepared);
          expect(retained.route.name).toBe(route);
          return retained.steps;
        },
        async prepareTaskTemplateStep(_input, run, id, _base, inputs) {
          if (id === 'check') {
            consumerInputs = inputs;
            expect(inputs).toEqual(producers.flatMap((id) => ledger.read(run, step(id))!));
            expect(inputs.map(({ content }) => f.store.read(content).toString())).toEqual(
              producers.map((id) => 'planning evidence for ' + id),
            );
          } else {
            expect(producers).toContain(id);
            expect(inputs).toEqual([]);
          }
          return routeReview('route-' + id);
        },
        async verifyTaskTemplateStepOutput(_input, run, id, output) {
          if (!ledgerAvailable) throw new Error('injected loss of ledger access');
          ledger.verify(run, step(id), output);
        },
        async recoverTaskTemplateStep(_input, run, id) {
          expect(id).toBe(second);
          const retained = ledger.read(run, step(id));
          expect(retained).toEqual(published.get(id));
          return retained;
        },
        async finishTaskTemplateStep(_input, run, id, review, manifest) {
          expect(review).toEqual(routeReview('route-' + id));
          expect(manifest).toEqual(ref);
          const { attempt, activityId, workflowExecution } = activityInfo();
          attempts.push({ id, attempt, activityId, runId: workflowExecution!.runId });
          const selected = step(id);
          if (attempt > 1) {
            expect(id).toBe(second);
            const retained = ledger.read(run, selected);
            expect(retained).toEqual(published.get(id));
            if (exhaustRetries) throw new Error('injected loss of second completion');
            return retained!;
          }
          await gates.get(id)?.ready;
          const stored = ledger.publish(
            run,
            selected,
            selected.outputs.map((output) => ({
              output,
              content: f.store.publish(Buffer.from('planning evidence for ' + id)),
            })),
          );
          published.set(id, stored);
          if (id === second) throw new Error('injected loss after durable publication');
          return stored;
        },
      };
      const bounded = <T>(run: () => Promise<T>) =>
        environment.connection.withDeadline(Date.now() + 12000, run);
      const historyOf = async (handle: WorkflowHandle) =>
        (await bounded(() => handle.fetchHistory())).events!;
      type HistoryEvents = Awaited<ReturnType<typeof historyOf>>;
      const scheduled = (events: HistoryEvents, activity: string, id: string) =>
        events.filter(
          ({ activityTaskScheduledEventAttributes: event }) =>
            event?.activityType?.name === activity &&
            defaultPayloadConverter.fromPayload<string>(event.input!.payloads![2]!) === id,
        );
      const completed = (
        events: HistoryEvents,
        id: string,
        activity = 'finishTaskTemplateStep',
      ) => {
        const [event] = scheduled(events, activity, id);
        return events.findIndex(
          ({ activityTaskCompletedEventAttributes }) =>
            event !== undefined &&
            activityTaskCompletedEventAttributes?.scheduledEventId?.toString() ===
              event.eventId!.toString(),
        );
      };
      const until = async (ready: () => boolean | Promise<boolean>) => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          if (await ready()) return;
          await delay(50);
        }
        throw new Error('expected scheduled route steps');
      };
      const control = await Worker.create({
        connection: environment.nativeConnection,
        taskQueue: taskQueue + '.control',
        activities: {
          prepareTaskExecution: () => ref,
          prepareTaskHuman: () => f.admitted.manifest,
          captureTaskExecutionBudget: () => ({ limit: 15, used: 0, manifest: ref }),
          stopLocalTask: () => ref,
          verifyTaskHumanCommand: (
            _context: TaskHumanCommandContext,
            command: TaskHumanCommand,
          ) => ({
            kind: 'verified-task-human-command',
            action: command.action,
            command,
            ...(command.action === 'DECIDE' ? { accepted: command.accepted } : {}),
            proof: ref,
          }),
          finishTaskHuman: () => ({ status: 'done', result: ref, projection: ref }),
        },
      });
      const workflowBundle = await bundleWorkflowCode({ workflowsPath });
      const main = await Worker.create({
        connection: environment.nativeConnection,
        taskQueue,
        workflowBundle,
        maxCachedWorkflows: 0,
        activities: {
          ...routes,
          prepareSubstantialPlanning: () => routeReview('planning'),
          prepareReviewPlan: ({ request }: { request: ArtifactRef }) => ({
            manifest: request,
            decisions: [],
          }),
          finishReview: ({ plan }: { plan: ArtifactRef }) => ({ complete: true, manifest: plan }),
          prepareLocalTask: () => ref,
          checkLocalTask: () => ({ status: 'PASS', manifest: ref }),
          writeLocalTask: () => ({ session: 'fixture', answer: ref, stop: ref, tree: ref }),
          planLocalIntegration: () => ref,
          integrateLocalTask: () => ref,
          prepareLocalAcceptance: () => routeReview('acceptance'),
        },
      });
      await fixture.withApproval(() =>
        control.runUntil(() =>
          main.runUntil(async () => {
            const inputPath = join(f.root, 'input12.json');
            const preparedPath = join(f.root, 'prepared.json');
            const config = ['--temporal-registration', f.registrationPath];
            const flags = ['--temporal-input', preparedPath, ...config];
            writeFileSync(inputPath, JSON.stringify(f.input), { mode: 0o600 });
            const prepared =
              caller === 'CLI'
                ? await cli(f, ['prepare-template', '--temporal-input', inputPath, ...config])
                : await prepareTemplatedLocalTask(f.workspace, f.input, settings);
            writeFileSync(preparedPath, JSON.stringify(prepared), { mode: 0o600 });
            const preview =
              caller === 'CLI'
                ? await cli(f, ['preview', ...flags])
                : await previewPreparedLocalTask(f.workspace, prepared, settings);
            expect(preview).toMatchObject({
              status: 'preview',
              summary: {
                taskTemplate: {
                  template: { name: 'api', version: 1 },
                  routeSelection: {
                    source: caller === 'CLI' ? 'template' : 'card',
                    initial: { name: 'standard', version: 1 },
                    effective: { name: route, version: 1 },
                  },
                  assignments: [
                    {
                      source: 'card',
                      initial: { role: 'reviewer', task: 'Все клиенты' },
                      effective: {
                        role: 'reviewer',
                        task: caller === 'CLI' ? 'Мобильные клиенты' : 'Настольные клиенты',
                      },
                    },
                  ],
                  criteria: [
                    {
                      source: 'card',
                      initial: null,
                      effective: {
                        id: 'K1',
                        text:
                          caller === 'CLI'
                            ? 'Старая версия приложения совместима'
                            : 'Настольный клиент сохраняет совместимость',
                      },
                    },
                  ],
                  checks: [{ source: 'template', initial: 'validate', effective: 'validate' }],
                  steps: [
                    { id: planningStep, role: 'reviewer', inputs: [] },
                    { id: 'verify', role: caller === 'CLI' ? 'tester' : 'auditor', inputs: [] },
                    {
                      id: 'check',
                      role: 'architect',
                      profile: 'architect.md',
                      inputs: producers.map((step) => ({
                        step,
                        name: 'findings',
                        kind: 'review-findings',
                        version: 1,
                      })),
                    },
                  ],
                },
              },
            });
            const previewDigest = String(preview.previewDigest);
            const publication = fixture.confirm(
              String(preview.publicationText),
              String(preview.approvalText),
            );
            const approval = await approveTemplatedLocalTask(
              f.workspace,
              prepared,
              settings,
              publication,
            );
            const approvalPath = join(f.root, 'approval.json');
            writeFileSync(approvalPath, JSON.stringify(approval), { mode: 0o600 });
            const submit = () =>
              caller === 'CLI'
                ? cli(f, [
                    'start',
                    ...flags,
                    '--preview-digest',
                    previewDigest,
                    '--template-approval',
                    approvalPath,
                  ])
                : startPreparedLocalTask(f.workspace, prepared, settings, {
                    registrationPath: f.registrationPath,
                    previewDigest,
                    templateApproval: approval,
                  });
            const workflowId = localTaskKey(f.input);
            const handle = environment.client.workflow.getHandle(workflowId);
            try {
              const accepted = await submit();
              expect(accepted).toMatchObject({ status: 'accepted', workflowId });
              expect(await submit()).toEqual(accepted);
              await until(() => attempts.length === 2);
              expect(attempts.map(({ id }) => id).sort()).toEqual([...producers].sort());
              gates.get(first)!.release();
              await until(async () => completed(await historyOf(handle), first) >= 0);
              const partial = await historyOf(handle);
              expect(completed(partial, second)).toBe(-1);
              expect(scheduled(partial, 'prepareTaskTemplateStep', 'check')).toHaveLength(0);
            } finally {
              for (const gate of gates.values()) gate.release();
            }
            let pausedRunId: string | undefined;
            if (exhaustRetries) {
              pausedRunId = await bounded(() => phase(handle, 'template-output-unknown'));
              const held = await historyOf(handle);
              expect(scheduled(held, 'prepareTaskTemplateStep', 'check')).toHaveLength(0);
              expect(scheduled(held, 'verifyTaskTemplateStepOutput', planningStep)).toHaveLength(1);
              const updated = fixture.publishNextVersion();
              const { sha256, bytes } = f.admitted.admission.card;
              expect(
                readRetainedTaskTemplate(updated, p, controlRef(prepared.result), {
                  sha256,
                  bytes,
                }),
              ).toEqual((preview.summary as { taskTemplate: unknown }).taskTemplate);
              ledgerAvailable = true;
              await bounded(() => handle.signal('localTaskReconcile'));
            }
            const runId = await bounded(() => phase(handle, 'waiting-human-gates'));
            if (exhaustRetries) expect(runId).toBe(pausedRunId);
            for (const action of ['ASK', 'DECIDE'] as const) {
              const { state } = await bounded(() =>
                handle.query<TaskHumanCommandContext>('taskHumanState'),
              );
              const command = {
                action,
                ...(action === 'DECIDE' ? { accepted: true } : {}),
                schemaVersion: 1,
                commandId: action.toLowerCase(),
                hash: '0'.repeat(64),
                target: state.current.manifest.target,
                manifest: state.current.ref,
                expectedRevision: state.revision,
                author: registration.owner,
                source: ref,
                questionId: 'question',
                criterionId: human,
              } as TaskHumanCommand;
              command.hash = digest(taskHumanCommandText(command));
              await bounded(() => handle.executeUpdate('taskHuman', { args: [command] }));
            }
            const result = (await bounded(() => handle.result())) as TaskExecutionCompletion;
            expect(result).toMatchObject({ status: 'done', result: ref });
            const events = await historyOf(handle);
            const started = events[0]!.workflowExecutionStartedEventAttributes!;
            expect(started.workflowType?.name).toBe('LocalTaskWorkflow');
            const input = defaultPayloadConverter.fromPayload<HumanManagedTaskInput>(
              started.input!.payloads![0]!,
            );
            expect(input).toMatchObject({
              schemaVersion: 12,
              templateRoute: {
                schemaVersion: 1,
                prepared: prepared.result,
                approval,
                previewDigest,
              },
            });
            expect(consumerInputs.map(({ step }) => step)).toEqual(producers);
            for (const output of consumerInputs) {
              expect(output.run).toMatchObject({ workflowId, runId });
              ledger.verify(output.run, step(output.step), output);
            }
            const retry = attempts.filter(({ id }) => id === second);
            expect(retry).toHaveLength(2);
            expect(retry[0]).toMatchObject({ attempt: 1, runId });
            expect(retry[1]).toEqual({ ...retry[0], attempt: 2 });
            expect(attempts.filter(({ id }) => id !== second)).toMatchObject([
              { id: first, attempt: 1, runId },
              { id: 'check', attempt: 1, runId },
            ]);
            const children = events.filter(
              ({ childWorkflowExecutionCompletedEventAttributes }) =>
                childWorkflowExecutionCompletedEventAttributes?.workflowType?.name ===
                'ReviewWorkflow',
            );
            expect(children).toHaveLength(5);
            const recipient = reviewKey(routeReview('route-check'));
            expect(
              events.filter(
                ({ childWorkflowExecutionStartedEventAttributes }) =>
                  childWorkflowExecutionStartedEventAttributes?.workflowExecution?.workflowId ===
                  recipient,
              ),
            ).toHaveLength(1);
            const retrySchedule = scheduled(events, 'finishTaskTemplateStep', second);
            expect(retrySchedule).toHaveLength(1);
            const retried = retrySchedule[0]!;
            expect(retried.activityTaskScheduledEventAttributes?.activityId).toBe(
              retry[0]!.activityId,
            );
            expect(
              events.flatMap(({ activityTaskStartedEventAttributes: activity }) =>
                (activity?.attempt ?? 0) > 1 &&
                activity!.scheduledEventId!.toString() === retried.eventId!.toString()
                  ? [[activity!.scheduledEventId!.toString(), activity!.attempt]]
                  : [],
              ),
            ).toEqual([[retried.eventId!.toString(), 2]]);
            const consumerSchedule = scheduled(events, 'prepareTaskTemplateStep', 'check');
            expect(scheduled(events, 'verifyTaskTemplateStepOutput', planningStep)).toHaveLength(
              exhaustRetries ? 2 : 1,
            );
            expect(consumerSchedule).toHaveLength(1);
            const [consumer] = consumerSchedule;
            expect(completed(events, first)).toBeGreaterThan(-1);
            const confirmation = exhaustRetries
              ? 'recoverTaskTemplateStep'
              : 'finishTaskTemplateStep';
            expect(scheduled(events, 'recoverTaskTemplateStep', second)).toHaveLength(
              exhaustRetries ? 1 : 0,
            );
            if (exhaustRetries) expect(completed(events, second)).toBe(-1);
            const prior = completed(events, second, confirmation);
            expect(prior).toBeGreaterThan(completed(events, first));
            expect(events.indexOf(consumer!)).toBeGreaterThan(prior);
            await Worker.runReplayHistory(
              { workflowBundle },
              await handle.fetchHistory(),
              workflowId,
            );
            expect(events.at(-1)?.workflowExecutionCompletedEventAttributes).toBeDefined();
          }),
        ),
      );
    } finally {
      try {
        if (sender?.listening) {
          sender.close();
          await once(sender, 'close');
        }
      } finally {
        await environment.teardown();
      }
    }
  },
  45_000,
);

it.each(['analyst', 'tester'])(
  'recovers a template route on the same Run when %s finishes first',
  async (first) => {
    const root = realpathSync(await mkdtemp(join(tmpdir(), 'task-template-route-stand-')));
    directories.push(root);
    const store = artifacts.artifactStore(root, { existingOnly: true });
    const firstPhase = [
      {
        id: 'analyst',
        role: 'analyst',
        phase: 'planning',
        task: 'Clients',
        optional: false,
        outputs: [{ name: 'clients', kind: 'clients', version: 1 }],
        inputs: [],
      },
      {
        id: 'tester',
        role: 'tester',
        phase: 'planning',
        task: 'Coverage',
        optional: false,
        outputs: [{ name: 'coverage', kind: 'coverage', version: 1 }],
        inputs: [],
      },
    ] satisfies RouteStep[];
    const steps: RouteStep[] = [
      ...firstPhase,
      {
        id: 'architect',
        role: 'architect',
        phase: 'planning',
        task: 'Check both',
        optional: false,
        inputs: firstPhase.map(({ id, outputs }) => ({ step: id, ...outputs[0]! })),
        outputs: [],
      },
    ];
    const order = new Map(steps.map((step) => [step.id, step]));
    const other = firstPhase.find(({ id }) => id !== first)!.id;
    const releases = new Map(
      firstPhase.map(({ id }) => {
        let release!: () => void;
        const promise = new Promise<void>((complete) => {
          release = complete;
        });
        return [id, { promise, release }] as const;
      }),
    );
    const called: string[] = [],
      executed: string[] = [],
      recovered: string[] = [];
    let received: readonly TaskRouteStoredOutput[] = [];
    const environment = await TestWorkflowEnvironment.createLocal({
      server: {
        ip: '127.0.0.1',
        ui: false,
        dbFilename: join(root, 'temporal.sqlite'),
        executable: { type: 'existing-path', path: executable },
      },
    });
    const { client, nativeConnection, connection } = environment;
    const queue = 'route-' + first;
    const bounded = <T>(run: () => Promise<T>) => connection.withDeadline(Date.now() + 12000, run);
    const waitFor = async (test: () => boolean | Promise<boolean>) => {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        if (await test()) return;
        await delay(50);
      }
      throw new Error('task-template-route-expected-state');
    };
    let worker: Worker | undefined;
    let running: Promise<void> | undefined;
    async function stop() {
      if (worker?.getState() === 'RUNNING') worker.shutdown();
      await running;
      worker = undefined;
      running = undefined;
    }
    try {
      const workflowBundle = await bundleWorkflowCode({
        workflowsPath: fileURLToPath(
          new URL('./temporal/task-template-route-stand.mjs', import.meta.url),
        ),
      });
      const start = async () => {
        worker = await Worker.create({
          connection: nativeConnection,
          taskQueue: queue,
          workflowBundle,
          maxCachedWorkflows: 0,
          activities: {
            verifyStepOutput(
              run: TaskRouteRun,
              producer: RouteStep,
              output: TaskRouteStoredOutput,
            ) {
              taskTemplateRouteOutputs(root).verify(run, producer, output);
            },
            async executeStep(
              run: TaskRouteRun,
              step: RouteStep,
              inputs: readonly TaskRouteStoredOutput[],
            ) {
              const ledger = taskTemplateRouteOutputs(root);
              called.push(step.id);
              const retained = ledger.read(run, step);
              if (retained !== null) {
                recovered.push(step.id);
                return retained;
              }
              executed.push(step.id);
              if (step.id === 'architect') {
                received = inputs;
                for (const input of inputs) ledger.verify(run, order.get(input.step)!, input);
              } else await releases.get(step.id)!.promise;
              const outputs = ledger.publish(
                run,
                step,
                step.outputs.map((output) => ({
                  output,
                  content: store.publish(Buffer.from(JSON.stringify({ kind: output.kind }))),
                })),
              );
              if (step.id === other) throw new Error('response lost after publication');
              return outputs;
            },
          },
        });
        running = worker.run();
      };
      await start();
      const task = await bounded(() =>
        client.workflow.start('routeStand', {
          workflowId: queue,
          taskQueue: queue,
          args: [
            {
              steps,
              identity: {
                projectId: 'fixture',
                workspaceId: 'fixture',
                taskId: first,
                generation: 1,
                revision: 1,
                attempt: 0,
                prepared: store.publish(Buffer.from('pinned fixture route')),
              },
            },
          ],
        }),
      );
      await waitFor(() => called.length === 2);
      expect(called.slice().sort()).toEqual(['analyst', 'tester']);
      releases.get(first)!.release();
      await waitFor(
        async () =>
          (await bounded(() => task.fetchHistory())).events!.filter(
            (event) => event.activityTaskCompletedEventAttributes,
          ).length === 1,
      );
      expect(await bounded(() => task.query('receiverReady'))).toBe(false);
      releases.get(other)!.release();
      await waitFor(() => bounded(() => task.query<boolean>('receiverReady')));
      expect(executed).not.toContain('architect');
      expect(recovered).toEqual([other]);
      const before = (await bounded(() => task.fetchHistory())).events!;
      await stop();
      await start();
      await bounded(() => task.signal('releaseReceiver'));
      expect(await bounded(() => task.result())).toEqual(received);
      expect(received.map(({ step }) => step)).toEqual(['analyst', 'tester']);
      const after = await bounded(() => task.fetchHistory());
      expect(after.events!.slice(0, before.length)).toEqual(before);
      expect((await bounded(() => task.describe())).runId).toBe(task.firstExecutionRunId);
      expect(executed.slice().sort()).toEqual(['analyst', 'architect', 'tester']);
      await Worker.runReplayHistory({ workflowBundle }, after, queue);
    } finally {
      for (const gate of releases.values()) gate.release();
      await stop();
      await environment.teardown();
    }
  },
  45_000,
);
