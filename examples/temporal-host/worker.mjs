// Run from the installed package, with a stable private host directory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { Context } from '@temporalio/activity';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Runtime } from '@temporalio/worker';
import { register } from 'tsx/esm/api';
import { createReaderHost } from '../../dist/worker/readerHost.js';
import { createFinalizationWorker } from '../../dist/worker/finalizationHost.js';
import { parsePreparedTaskRegistration } from '../../dist/client/localTask.js';
import { artifactStore, privateDirectory } from '../../dist/adapters/artifacts/files.js';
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
assert(
  [
    '--check',
    '--check-writer',
    '--plist',
    '--run',
    '--dispatch',
    '--quiesce-dispatch',
    '--upgrade-dispatch-policy',
    '--restore-dispatch-policy',
    '--reopen-dispatch',
  ].includes(action) && !extra.length,
  'Use --check|--check-writer|--plist|--run|--dispatch|--quiesce-dispatch|--upgrade-dispatch-policy|--restore-dispatch-policy|--reopen-dispatch HOST_DIRECTORY',
);
privatePath(root, true);
const config = json(join(root, 'worker.json'));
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
    const settings = json(file);
    const { registration, ...route } = parsePreparedTaskRegistration(
      settings,
      realpathSync(settings.registration.workspaceRoot),
    );
    assert(typeof threadId === 'string' && threadId.length);
    assert.equal(route.address, '127.0.0.1:7233');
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
      assert.equal(taskBackendHome(workspace), taskBackendHome(registration.workspaceRoot));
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
      if (action !== '--run') openTaskResumeAuthorities(grantOptions);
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
if (action === '--plist') {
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
} else if (action === '--check') {
  const queues = new Set([route.taskQueue, route.taskQueue + '.control']);
  for (const { registration } of entries) {
    for (const [role, queue] of Object.entries(registration.taskDispatch?.roleQueues ?? {})) {
      queues.add(queue);
      if (role !== 'FinalizationWorkflow') queues.add(queue + '.control');
    }
  }
  console.log(
    JSON.stringify({
      ...route,
      queues: [...queues],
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
  const upstream = readDispatchTls(gateway.temporalTls);
  const connection = await Connection.connect({
    address: route.address,
    tls: {
      serverRootCACertificate: upstream.ca,
      clientCertPair: { crt: upstream.cert, key: upstream.key },
    },
  });
  function startAuthority(registration, threadId) {
    const approval = registration.taskTemplates?.approval;
    if (approval !== undefined) {
      assert.equal(threadId, approval.threadId);
      return templateStartPrincipalAuthority(approval);
    }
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
    const connection = await NativeConnection.connect({
      address: route.address,
      ...(config.temporalTls === undefined ? {} : { tls: temporalClientTls(config.temporalTls) }),
    });
    const readers = [];
    const grantReaders = [];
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
      );
      const finalizers = [];
      for (const { registration, authority } of projects) {
        const queue = registration.taskDispatch?.roleQueues?.FinalizationWorkflow;
        if (queue === undefined) continue;
        assert.equal(projects.length, 1, 'Finalization requires its own project Worker');
        assert.notEqual(queue, route.taskQueue);
        assert.notEqual(queue, route.taskQueue + '.control');
        const roleQueues = registration.taskDispatch.roleQueues;
        assert(
          Object.entries(roleQueues).every(
            ([role, own]) =>
              role === 'FinalizationWorkflow' || (queue !== own && queue !== own + '.control'),
          ),
          'Finalization queue must be exclusive',
        );
        finalizers.push(
          await createFinalizationWorker(
            connection,
            queue,
            fileURLToPath(new URL('../../dist/workflows/finalization.js', import.meta.url)),
            registration,
            authority,
            privatePath(config.finalizationDirectory, true),
            route.namespace,
          ),
        );
      }
      await host.runUntil(async () => {
        const [finalizer] = finalizers;
        if (finalizer === undefined) await stopped;
        else await finalizer.runUntil(() => stopped);
      });
    } finally {
      for (const rpc of readers) rpc.close();
      await Promise.all(grantReaders.map((reader) => reader.close()));
      await connection.close();
    }
  }
}
