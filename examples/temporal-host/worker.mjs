// Run from the installed package, with a stable private host directory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { Context } from '@temporalio/activity';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Runtime } from '@temporalio/worker';
import { register } from 'tsx/esm/api';
import { verifyTaskBudgetForNewRun } from '../../dist/worker/taskBudget.js';
import { exactFields, identifier, object } from '../../dist/contracts/project.js';
import { registrationsSha256 } from '../../dist/worker/hostIdentity.js';
import { hostQueues } from '../../dist/worker/hostQueues.js';
import { createReaderHost } from '../../dist/worker/readerHost.js';
import { createFinalizationWorker } from '../../dist/worker/finalizationHost.js';
import { parsePreparedTaskRegistration } from '../../dist/client/localTask.js';
import { artifactStore, digest, privateDirectory } from '../../dist/adapters/artifacts/files.js';
import { nativeReaderAuthority } from '../../dist/adapters/codex/readerAuthority.js';
import { nativeTaskSource } from '../../dist/adapters/codex/nativeTaskSource.js';
import { nativeTaskHumanAuthority } from '../../dist/adapters/codex/taskHumanAuthority.js';
import { taskBackendHome } from '../../dist/adapters/project/taskBackend.js';
import { checkTaskStartAdmission } from '../../dist/adapters/project/taskStartAdmission.js';
import {
  publishTaskTemplateCatalog,
  templateStartPrincipalAuthority,
} from '../../dist/adapters/project/taskTemplates.js';
import { controlRef } from '../../dist/policy/readerControl.js';
import { parseTaskStartPrincipal } from '../../dist/policy/taskStartAdmission.js';
import { openTaskResumeAuthorities, taskResumeReader } from './task-resume-reader.mjs';
import { checkWriterInventory } from '../../dist/adapters/codex/taskWriter.js';
import { workerConnectionOptions } from './temporal-connection.mjs';
import { dispatchInstanceInputs } from './dispatch-instance.mjs';
import { readDispatchTls, temporalClientTls } from '../../dist/client/taskDispatch.js';
import {
  createTaskDispatchService,
  changeTaskDispatchPolicy,
  parseDispatchRights,
  quiesceTaskDispatch,
  reopenTaskDispatch,
} from '../../dist/worker/taskDispatch.js';
import {
  isCodexAlpha13,
  readerExecution,
  supportedTaskClient,
} from '../../dist/policy/readerExecution.js';

function privatePath(path, directory) {
  assert(isAbsolute(path) && realpathSync(path) === path, 'Expected canonical absolute path');
  const stat = lstatSync(path);
  assert(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1);
  assert(stat.uid === process.getuid() && (stat.mode & 0o077) === 0, 'Expected private host path');
  return path;
}
function json(path) {
  return JSON.parse(readFileSync(privatePath(path, false), 'utf8'));
}

const [action, root, ...extra] = process.argv.slice(2);
const instance =
  action === '--check-dispatch-instance'
    ? dispatchInstanceInputs(root, privatePath, extra[0])
    : undefined;
const checkingPollers = action === '--check-pollers';
if (checkingPollers) {
  process.once('uncaughtException', () => {
    process.exitCode = 1;
    console.error('pollers-unverified');
  });
}
assert(
  [
    '--check',
    '--check-pollers',
    '--check-dispatch-instance',
    '--check-new-run-budget',
    '--check-writer',
    '--plist',
    '--run',
    '--dispatch',
    '--quiesce-dispatch',
    '--upgrade-dispatch-policy',
    '--restore-dispatch-policy',
    '--reopen-dispatch',
  ].includes(action) && extra.length === (instance ? 1 : 0),
  'Use --check|--check-pollers|--check-new-run-budget|--check-writer|--plist|--run|--dispatch|--quiesce-dispatch|--upgrade-dispatch-policy|--restore-dispatch-policy|--reopen-dispatch HOST_DIRECTORY or --check-dispatch-instance HOST_DIRECTORY EXPECTED_SHA256',
);
// The operator fences all writers. Recheck identities and bytes to reject observable changes.
function stoppedBudgetInputs(root) {
  const files = new Map();
  const state = join(root, 'state');
  const ledger = join(state, 'turn-credits');
  function identity(path, directory) {
    const stat = lstatSync(privatePath(path, directory), { bigint: true });
    return [stat.dev, stat.ino, stat.ctimeNs];
  }
  function stopped() {
    const directories = [root, state, ledger].map((path) => identity(path, true));
    assert(
      !readdirSync(state).some((name) =>
        /^(?:host-owner$|host-recovery-lock$|host-successor-|\.pending-)/iu.test(name),
      ),
      'Host ownership or recovery unresolved',
    );
    return {
      directories,
      files: readdirSync(ledger)
        .sort()
        .map((name) => [name, identity(join(ledger, name), false)]),
    };
  }
  const initial = stopped();
  function snapshot(path) {
    return { identity: identity(path, false), bytes: readFileSync(path) };
  }
  return {
    json(path) {
      assert(!files.has(path), 'Repeated host input path');
      const input = snapshot(path);
      files.set(path, input);
      const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input.bytes);
      // JSON.parse collapses duplicate names. Count member separators outside strings.
      let members = 0;
      const value = JSON.parse(source, (key, item, context) => {
        // Do not accept a fractional receipt rounded to the expected integer by JSON.parse.
        if (
          typeof item === 'number' &&
          ['limit', 'used', 'bytes', 'maxTurnStarts', 'generation'].includes(key)
        )
          assert(
            Number.isSafeInteger(item) && context.source === String(item),
            'Expected exact decimal integer',
          );
        if (item && typeof item === 'object' && !Array.isArray(item))
          members += Object.keys(item).length;
        return item;
      });
      assert.equal(
        source.replace(/"(?:[^"\\]|\\.)*"/gu, '').split(':').length - 1,
        members,
        'Duplicate host input field',
      );
      return value;
    },
    verify(registration, budget, maxTurnStarts) {
      const store = artifactStore(privatePath(registration.artifactRoot, true), {
        existingOnly: true,
      });
      const manifest = join(registration.artifactRoot, budget.manifest.sha256);
      const original = identity(manifest, false);
      const balance = verifyTaskBudgetForNewRun(ledger, store, budget, maxTurnStarts);
      assert.deepEqual(identity(manifest, false), original, 'Budget manifest changed');
      for (const [path, input] of files)
        assert(isDeepStrictEqual(snapshot(path), input), 'Host input changed');
      assert.deepEqual(stopped(), initial, 'Stopped host changed');
      return balance;
    },
  };
}

const checkingBudget = action === '--check-new-run-budget';
if (checkingBudget) {
  // This single-action process must never print private JSON fragments or assertion operands.
  process.once('uncaughtException', () => {
    process.exitCode = 1;
    console.error('new-run-budget-unverified');
  });
}
privatePath(root, true);
const offline = checkingBudget ? stoppedBudgetInputs(root) : undefined;
// Hash the exact bytes parsed by this invocation, without reopening mutable paths.
const inputs = [];
function fingerprintedJson(path) {
  const bytes = readFileSync(privatePath(path, false));
  inputs.push(digest(bytes));
  return JSON.parse(bytes.toString('utf8'));
}
const fingerprint = checkingPollers || action === '--run';
const settingsJson = fingerprint ? fingerprintedJson : (instance?.json ?? offline?.json ?? json);
const config = settingsJson(join(root, 'worker.json'));
const { maxTurnStarts, codexBinary, codexHome, disabledServers } = config;
const configuredProfile = readerExecution(config.profile).profile;
assert(supportedTaskClient(configuredProfile.clientVersion));
assert(Number.isSafeInteger(maxTurnStarts) && maxTurnStarts >= 0);
assert(isAbsolute(codexBinary) && isAbsolute(codexHome));
const sessionsRoot = join(codexHome, 'sessions');
assert(
  Array.isArray(disabledServers) &&
    disabledServers.every((name) => typeof name === 'string' && /^[A-Za-z0-9_-]+$/u.test(name)),
);
assert(config.projects.length > 0);
const entries = config.projects.map(
  ({ file, threadId, retainedStartApproval, resumeGrant, resumeGrantHistory }) => {
    const settings = settingsJson(file);
    const { registration, ...route } = parsePreparedTaskRegistration(
      settings,
      realpathSync(settings.registration.workspaceRoot),
    );
    assert(typeof threadId === 'string' && threadId.length);
    if (route.address === '127.0.0.1:17243' && (checkingPollers || instance)) {
      // The sender reads its own dispatch TLS inputs in instance.check().
      if (checkingPollers) assert(workerConnectionOptions(route.address, config.temporalTls).tls);
    } else assert.equal(route.address, '127.0.0.1:7233');
    if (retainedStartApproval !== undefined) {
      const { workflowId, runId, workspace, principal } = retainedStartApproval;
      assert.deepEqual(Object.keys(retainedStartApproval).sort(), [
        'principal',
        'runId',
        'workflowId',
        'workspace',
      ]);
      assert.equal(registration.taskTemplates?.approval, undefined);
      const prefix = 'aw/task/' + registration.project.projectId + '/';
      assert(typeof workflowId === 'string' && workflowId.startsWith(prefix));
      assert(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(workflowId.slice(prefix.length)));
      assert(
        typeof runId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(runId),
      );
      assert(
        typeof workspace === 'string' &&
          isAbsolute(workspace) &&
          realpathSync(workspace) === workspace,
      );
      const backendHome = instance?.backendHome ?? taskBackendHome;
      assert.equal(backendHome(workspace), backendHome(registration.workspaceRoot));
      const binding = parseTaskStartPrincipal(principal);
      assert.equal(binding.threadId, threadId);
      assert.equal(binding.owner, registration.owner);
      retainedStartApproval = { workflowId, runId, workspace, principal: binding };
    }
    let grantOptions;
    if (resumeGrant !== undefined || resumeGrantHistory !== undefined) {
      assert(retainedStartApproval !== undefined, 'A resume grant requires retainedStartApproval');
      assert(Array.isArray(resumeGrantHistory ?? []), 'Expected an ordered list of resume grants');
      grantOptions = {
        registration,
        issuer: {
          sessionsRoot,
          chatWorkspace: registration.workspaceRoot,
          threadId,
          owner: registration.owner,
        },
        grants: {
          startApproval: retainedStartApproval,
          active: controlRef(resumeGrant),
          history: (resumeGrantHistory ?? []).map(controlRef),
          maxTurnStarts,
        },
      };
    }
    return { route, threadId, registration, retainedStartApproval, grantOptions };
  },
);
const { route } = entries[0];
const projectIds = new Set();
for (const { route: projectRoute, registration } of entries) {
  assert.deepEqual(projectRoute, route, 'Project routes must match');
  assert.equal(registration.owner, entries[0].registration.owner, 'Project owners must match');
  assert.equal(registration.hostId, entries[0].registration.hostId, 'Host IDs must match');
  assert(!projectIds.has(registration.project.projectId), 'Duplicate project ID');
  projectIds.add(registration.project.projectId);
}
// Keep dispatch controls and journal recovery available when the Worker cannot start.
const checksWorker =
  instance !== undefined ||
  [
    '--check',
    '--check-pollers',
    '--check-new-run-budget',
    '--run',
    '--check-writer',
    '--plist',
  ].includes(action);
const queues = checksWorker ? hostQueues(route.taskQueue, entries) : undefined;
const finalizationQueue = queues?.finalization[0];
if (finalizationQueue !== undefined)
  assert.equal(entries.length, 1, 'Finalization requires its own project Worker');
const registrations = fingerprint ? registrationsSha256(entries) : undefined;
const configurationSha256 = fingerprint
  ? digest(JSON.stringify([registrations, ...inputs]))
  : undefined;
if (!instance && !offline && action !== '--run')
  for (const { grantOptions } of entries)
    if (grantOptions !== undefined) openTaskResumeAuthorities(grantOptions);
function dispatchApproval(registration, threadId) {
  const approval = registration.taskTemplates?.approval;
  if (approval !== undefined) assert.equal(threadId, approval.threadId);
  return approval;
}
if (instance) {
  for (const { registration, threadId } of entries) dispatchApproval(registration, threadId);
  await instance.check(
    {
      schemaVersion: 1,
      ...route,
      pollers: queues.pollers,
      registrationsSha256: registrationsSha256(entries),
    },
    entries,
  );
} else if (offline) {
  assert(config.resumeWritten === undefined, 'Resolve written task recovery first');
  const request = object(offline.json(join(root, 'new-run-budget.json')));
  exactFields(request, ['projectId', 'budget']);
  const projectId = identifier(request.projectId);
  const entry = entries.find(({ registration }) => registration.project.projectId === projectId);
  assert(entry, 'Unknown budget project');
  const { hostId, owner, generation } = entry.registration;
  const manifest = controlRef(object(request.budget).manifest);
  const balance = offline.verify(entry.registration, request.budget, maxTurnStarts);
  const exhausted = balance.remaining === 0;
  const receipt = JSON.stringify({
    newRunBudget: exhausted ? 'exhausted' : 'compatible',
    ...route,
    projectId,
    hostId,
    owner,
    generation,
    manifest,
    ...balance,
  });
  // A budget status requires a complete write. Console methods can swallow output errors.
  writeFileSync(1, Buffer.from(receipt + '\n'));
  process.exitCode = exhausted ? 2 : 0;
} else if (action === '--plist') {
  const plist = {
    Label: 'com.krivega.agent-workflow.worker',
    ProgramArguments: [process.execPath, fileURLToPath(import.meta.url), '--run', root],
    WorkingDirectory: root,
    EnvironmentVariables: {
      PATH: [
        dirname(process.execPath),
        dirname(codexBinary),
        '/usr/bin',
        '/bin',
        '/usr/sbin',
        '/sbin',
      ].join(':'),
    },
    RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false },
    ThrottleInterval: 30,
    ExitTimeOut: 90,
    Umask: 0o077,
    StandardOutPath: join(root, 'worker.stdout.log'),
    StandardErrorPath: join(root, 'worker.stderr.log'),
  };
  process.stdout.write(
    execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], {
      input: JSON.stringify(plist),
    }),
  );
} else if (checkingPollers) {
  const receipt = {
    schemaVersion: 1,
    ...route,
    pollers: queues.pollers,
    registrationsSha256: registrations,
    configurationSha256,
  };
  writeFileSync(1, Buffer.from(JSON.stringify(receipt) + '\n'));
} else if (action === '--check') {
  console.log(
    JSON.stringify({
      ...route,
      queues: queues.names,
      projects: entries.length,
    }),
  );
} else if (action === '--quiesce-dispatch') {
  const outcome = quiesceTaskDispatch(join(root, 'dispatch-journal'));
  console.log(JSON.stringify(outcome));
  process.exitCode = outcome.status === 'quiesced' ? 0 : 1;
} else if (action === '--reopen-dispatch') {
  assert.equal(entries.length, 1, 'Reopening requires an exact project');
  const { policy } = json(join(root, 'dispatch-reopen.json'));
  console.log(
    JSON.stringify(
      reopenTaskDispatch(
        join(root, 'dispatch-journal'),
        entries[0].registration.workspaceRoot,
        policy,
      ),
    ),
  );
} else if (action === '--upgrade-dispatch-policy' || action === '--restore-dispatch-policy') {
  const { workflowId, runId, successorId, workerDirectory, upgrade, readerInventory } = json(
    join(root, 'dispatch-transition.json'),
  );
  assert.equal(entries.length, 1, 'Transition requires an exact project');
  const { workspaceRoot, artifactRoot } = entries[0].registration;
  const receipt = changeTaskDispatchPolicy({
    dispatchDirectory: join(root, 'dispatch-journal'),
    workerDirectory: realpathSync(workerDirectory),
    workspace: workspaceRoot,
    artifactRoot,
    workflowId,
    runId,
    successorId,
    readerInventory: controlRef(readerInventory),
    ...(action === '--upgrade-dispatch-policy'
      ? { upgrade: readFileSync(privatePath(upgrade, false)) }
      : {}),
  });
  console.log(JSON.stringify(receipt));
} else if (action === '--dispatch') {
  process.umask(0o077);
  const gateway = json(join(root, 'dispatch.json'));
  for (const { registration } of entries)
    if (registration.taskTemplates !== undefined)
      publishTaskTemplateCatalog(registration, registration.taskTemplates);
  const connection = await Connection.connect({
    address: route.address,
    tls: temporalClientTls(gateway.temporalTls),
  });
  function startAuthority(registration, threadId) {
    const approval = dispatchApproval(registration, threadId);
    if (approval !== undefined) return templateStartPrincipalAuthority(approval);
    const historical = nativeTaskSource(artifactStore(registration.artifactRoot), {
      sessionsRoot,
      chatWorkspace: registration.workspaceRoot,
      threadId,
      owner: registration.owner,
    });
    return {
      verify(principal, consent) {
        if (consent !== undefined) throw new Error('task-start-protected-observer-required');
        return historical.verify(principal);
      },
    };
  }
  const server = createTaskDispatchService({
    tls: readDispatchTls(gateway.serverTls),
    client: new Client({ connection, namespace: route.namespace }),
    taskQueue: route.taskQueue,
    localTaskQueues: 'readerHost',
    root: join(root, 'dispatch-journal'),
    rights: () => parseDispatchRights(json(join(root, 'dispatch.json')).rights),
    projects: entries.map(({ registration, threadId }) => ({
      registration,
      authority: startAuthority(registration, threadId),
      archiveAuthority: nativeReaderAuthority(artifactStore(registration.artifactRoot), {
        sessionsRoot,
        workspaceRoot: registration.workspaceRoot,
        threadId,
        owner: registration.owner,
      }),
    })),
  });
  const stop = () => server.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    server.listen(gateway.port, gateway.host);
    await once(server, 'close');
  } finally {
    await connection.close();
  }
} else {
  process.umask(0o077);
  process.env.CODEX_HOME = codexHome;
  register();
  const { StdioAppServer } = await import('../../adapters/codex/appServerTransport.ts');
  const output = execFileSync(codexBinary, ['--version'], { encoding: 'utf8' }).trim();
  const clientVersion = /^codex-cli (\S+)$/u.exec(output)?.[1];
  assert(
    clientVersion === configuredProfile.clientVersion ||
      (configuredProfile.clientVersion === '0.171.0-alpha.13' && isCodexAlpha13(clientVersion)),
    `Expected Codex CLI ${configuredProfile.clientVersion}, got ${output}`,
  );
  const profile = { ...configuredProfile, clientVersion };
  const logs = privateDirectory(join(root, 'rpc'));
  const args = [
    '-c',
    'features.apps=false',
    '-c',
    'features.plugins=false',
    '-c',
    'features.multi_agent=false',
    ...disabledServers.flatMap((name) => ['-c', 'mcp_servers.' + name + '.enabled=false']),
    'app-server',
    '--stdio',
  ];
  function transport(workspace) {
    return new StdioAppServer(codexBinary, args, workspace, join(logs, randomUUID() + '.jsonl'));
  }
  class WriterTransport extends StdioAppServer {
    async initialize() {
      await super.initialize();
      const status = await this.request('account/read', { refreshToken: false });
      assert(
        status?.requiresOpenaiAuth === false ||
          (status?.requiresOpenaiAuth === true &&
            typeof status.account?.type === 'string' &&
            status.account.type.length > 0),
        'Writer login unavailable: check Codex login in the CODEX_HOME selected by the Writer launcher',
      );
    }
  }
  function writerTransport(workspace) {
    return new WriterTransport(codexBinary, args, workspace, join(logs, randomUUID() + '.jsonl'));
  }
  for (const { registration } of entries) {
    const copies = privateDirectory(join(registration.artifactRoot, 'copies'));
    const workspace = mkdtempSync(join(copies, 'preflight-'));
    try {
      const writer = writerTransport(workspace);
      try {
        await writer.initialize();
        checkWriterInventory(
          await writer.request('mcpServerStatus/list', {
            limit: 100,
            detail: 'toolsAndAuthOnly',
          }),
          disabledServers,
        );
      } finally {
        writer.close();
      }
    } finally {
      rmdirSync(workspace);
    }
  }
  if (action === '--check-writer') {
    console.log(JSON.stringify({ writerPreflight: 'passed', projects: entries.length }));
  } else {
    Runtime.install({ shutdownSignals: [] });
    const { promise: stopped, resolve: stop } = Promise.withResolvers();
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    const connection = await NativeConnection.connect(
      workerConnectionOptions(route.address, config.temporalTls),
    );
    const readers = [];
    const grantReaders = [];
    const failures = [];
    try {
      const projects = [];
      for (const { registration, threadId, retainedStartApproval, grantOptions } of entries) {
        const { workspaceRoot, artifactRoot, owner } = registration;
        const store = artifactStore(artifactRoot);
        const issuer = { sessionsRoot, workspaceRoot, threadId, owner };
        const authority = nativeReaderAuthority(store, issuer);
        const observer = nativeTaskSource(store, { ...issuer, chatWorkspace: workspaceRoot });
        const grantReader =
          grantOptions === undefined ? undefined : await taskResumeReader(grantOptions);
        if (grantReader !== undefined) grantReaders.push(grantReader);
        const execution = () => Context.current().info.workflowExecution;
        const nativeStartAuthority =
          grantReader !== undefined
            ? {
                verify: (binding, consent) =>
                  grantReader.verifyStart(binding, execution(), consent),
              }
            : retainedStartApproval === undefined
              ? observer
              : observer.forRetainedStart(retainedStartApproval, execution);
        const humanAuthority = nativeTaskHumanAuthority(store, observer, (input) =>
          checkTaskStartAdmission(
            registration,
            nativeStartAuthority,
            input.startAdmission,
            input.admission.preparation,
            undefined,
            { card: 'retained' },
          ),
        );
        const rpc = transport(workspaceRoot);
        readers.push(rpc);
        await rpc.initialize();
        projects.push({
          registration,
          authority,
          rpc,
          localTasks: {
            profile,
            disabledServers,
            createRuntime: writerTransport,
            startAdmissionAuthority:
              registration.taskTemplates?.approval === undefined
                ? nativeStartAuthority
                : templateStartPrincipalAuthority(registration.taskTemplates.approval),
            humanAuthority,
            ...(grantReader === undefined ? {} : { resumeGrant: grantReader.resumeGrant }),
          },
        });
      }
      const workflowsPath = fileURLToPath(
        new URL('../../dist/workflows/localTask.js', import.meta.url),
      );
      const resumeWritten = config.resumeWritten;
      if (resumeWritten !== undefined) {
        assert.deepEqual(Object.keys(resumeWritten).sort(), [
          'compatibilityPolicy',
          'runId',
          'workflowId',
        ]);
        assert.match(resumeWritten.workflowId, /^aw\/task\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u);
        assert.match(resumeWritten.runId, /^[a-f0-9-]{36}$/u);
        controlRef(resumeWritten.compatibilityPolicy);
      }
      const host = await createReaderHost(
        connection,
        route.taskQueue,
        workflowsPath,
        projects,
        profile,
        join(root, 'state'),
        maxTurnStarts,
        resumeWritten,
        route.namespace,
        configurationSha256,
      );
      const finalizer =
        finalizationQueue === undefined
          ? undefined
          : await createFinalizationWorker(
              connection,
              finalizationQueue,
              fileURLToPath(new URL('../../dist/workflows/finalization.js', import.meta.url)),
              projects[0].registration,
              projects[0].authority,
              privatePath(config.finalizationDirectory, true),
              route.namespace,
              host.identity,
            );
      await host.runUntil(() => stopped, finalizer);
    } catch (failure) {
      failures.push(failure);
    } finally {
      for (const resource of [...readers, ...grantReaders, connection]) {
        try {
          await resource.close();
        } catch (failure) {
          failures.push(failure);
        }
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, 'Worker host and cleanup failed', { cause: failures[0] });
  }
}
