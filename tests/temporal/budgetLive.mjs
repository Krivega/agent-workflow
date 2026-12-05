// After yarn build, run yarn test:local-task --budget-live EXISTING_EVIDENCE_DIRECTORY.
// Requires permission for a temporary local Temporal server and Workers. No external model.
// BudgetProbe waits on signals. Its Reader LOADs use distinct fixture identities and B1's fake RPC.
// This exercises host compatibility, not managed task recovery or deployment across versions.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { historyToJSON, historyFromJSON } from '@temporalio/common/proto-utils';
import { Worker } from '@temporalio/worker';
import { withBudgetTls } from './budgetTls.mjs';
import { budgetPollers } from './budgetPollers.mjs';
import { hostQueues } from '../../dist/worker/hostQueues.js';
import { createFinalizationWorker } from '../../dist/worker/finalizationHost.js';
import { createReaderHost } from '../../dist/worker/readerHost.js';
import {
  captureTaskBudget,
  extendTaskBudget,
  verifyTaskBudget,
  verifyTaskBudgetForNewRun,
} from '../../dist/worker/taskBudget.js';
import { readerBudget } from '../../dist/adapters/codex/readerBudget.js';
import { taskFiles } from '../../dist/adapters/project/taskFiles.js';
import { taskGateBinding } from '../../dist/adapters/project/taskGate.js';
import { readerKey } from '../../dist/policy/readerControl.js';

const workflowsPath = fileURLToPath(new URL('./budgetLiveWorkflow.mjs', import.meta.url));
const mismatch = 'Error: task-budget-run-mismatch';
const wrongRoute = 'Error: task-execution-route-mismatch';
const exhausted = 'Error: reader-model-budget-exhausted';

export function exerciseBudget(options) {
  return withBudgetTls(options.environment.address, options.save, (connection, address) =>
    exerciseHosts(options, connection, address),
  );
}
async function exerciseHosts(
  { environment, evidence, save, store, profile, starts, project, input },
  connection,
  address,
) {
  const root = join(evidence, 'host'),
    directory = join(root, 'turn-credits'),
    taskQueue = 'budget-live',
    reviewQueue = 'budget-review';
  // The dispatch endpoint is unused. Observation has its own temporary TLS credentials.
  const routedProject = {
    ...project,
    registration: {
      ...project.registration,
      taskDispatch: {
        url: 'https://localhost/',
        ca: '/unused',
        cert: '/unused',
        key: '/unused',
        serverFingerprint: 'a'.repeat(64),
        roleQueues: { ReviewWorkflow: reviewQueue, FinalizationWorkflow: 'budget-finalize' },
      },
    },
  };
  const runs = {},
    inputs = new Map(),
    replayed = [],
    checksums = {};
  const read = (ref) => JSON.parse(store.read(ref).toString());
  const { workspaceRoot, artifactRoot } = project.registration;
  const source = taskFiles(artifactRoot).binding(workspaceRoot);
  const stops = {};
  function task(taskId) {
    return {
      ...input,
      admission: {
        ...input.admission,
        preparation: { ...input.admission.preparation, taskId },
      },
    };
  }
  function gateFor(managed) {
    return taskGateBinding(managed, source, profile, artifactRoot, 'unused').directory;
  }
  function stopped(managed) {
    const gate = gateFor(managed);
    const ref = JSON.parse(readFileSync(join(gate, 'stopped.json'), 'utf8'));
    const receipt = read(ref);
    assert.equal(receipt.kind, 'task-not-started');
    assert.equal(receipt.confirmed, true);
    assert.deepEqual(receipt.input, managed);
    return { gate, ref, kind: receipt.kind };
  }
  function round(taskId) {
    const reader = { preparation: { ...input.admission.preparation, taskId }, roleId: 'reviewer' };
    return { reader, key: readerKey(reader) };
  }
  const queues = hostQueues(taskQueue, [routedProject]);
  assert.equal(queues.pollers.length, 8);
  const observe = budgetPollers(
    connection,
    address,
    taskQueue,
    queues.pollers,
    routedProject.registration,
    root,
    save,
  );
  async function host(limit, run) {
    const { configuration, check } = observe(limit, profile);
    const worker = await createReaderHost(
      environment.nativeConnection,
      taskQueue,
      workflowsPath,
      [routedProject],
      profile,
      root,
      limit,
      undefined,
      configuration.namespace,
      configuration.configurationSha256,
    );
    await worker.runUntil(async () => {
      const finalizer = await createFinalizationWorker(
        environment.nativeConnection,
        queues.finalization[0],
        fileURLToPath(new URL('../../dist/workflows/finalization.js', import.meta.url)),
        routedProject.registration,
        routedProject.authority,
        join(root, 'finalization'),
        configuration.namespace,
        worker.identity,
      );
      await finalizer.runUntil(async () => {
        await check(worker.identity);
        await environment.client.connection.withDeadline(Date.now() + 60000, run);
      });
    });
    assert.equal(existsSync(join(root, 'host-owner')), false);
  }
  async function start(workflowId, rounds, managed = input, controlQueue) {
    const handle = await environment.client.workflow.start('BudgetProbe', {
      workflowId,
      taskQueue,
      args: controlQueue ? [managed, rounds, controlQueue] : [managed, rounds],
      workflowExecutionTimeout: '3 minutes',
    });
    inputs.set(workflowId, managed);
    runs[workflowId] = handle.firstExecutionRunId;
    save('runs.json', runs);
    return environment.client.workflow.getHandle(workflowId, runs[workflowId]);
  }
  async function history(handle, expected, refusedBudget) {
    const name = handle.workflowId + '-history.json';
    save(name, JSON.parse(historyToJSON(await handle.fetchHistory())));
    const bytes = readFileSync(join(evidence, name));
    checksums[name] = createHash('sha256').update(bytes).digest('hex');
    const history = historyFromJSON(JSON.parse(bytes.toString()));
    assert.equal(
      history.events[0].workflowExecutionStartedEventAttributes.originalExecutionRunId,
      runs[handle.workflowId],
    );
    assert.ok(
      history.events.at(-1)[
        refusedBudget
          ? 'workflowExecutionFailedEventAttributes'
          : 'workflowExecutionCompletedEventAttributes'
      ],
    );
    const scheduled = new Map(),
      outcomes = [];
    for (const event of history.events) {
      const task = event.activityTaskScheduledEventAttributes;
      if (task) {
        scheduled.set(String(event.eventId), task.activityType.name);
        if (task.activityType.name === 'prepareTaskExecution') {
          assert.equal(
            task.taskQueue.name,
            (handle.workflowId === 'role' ? reviewQueue : taskQueue) + '.control',
          );
          assert.deepEqual(
            JSON.parse(Buffer.from(task.input.payloads[0].data).toString()),
            inputs.get(handle.workflowId),
          );
        }
      }
      const result =
        event.activityTaskCompletedEventAttributes ?? event.activityTaskFailedEventAttributes;
      if (!result) continue;
      const id = String(result.scheduledEventId),
        name = scheduled.get(id);
      assert.ok(name);
      scheduled.delete(id);
      if (name === 'stopLocalTask' && !result.failure) {
        const stop = stopped(inputs.get(handle.workflowId));
        assert.equal(existsSync(join(stop.gate, 'execution-admission.json')), !refusedBudget);
        assert.deepEqual(
          JSON.parse(Buffer.from(result.result.payloads[0].data).toString()),
          stop.ref,
        );
        assert.ok(
          Object.values(stops).every(
            (other) => other.gate !== stop.gate && other.ref.sha256 !== stop.ref.sha256,
          ),
        );
        stops[handle.workflowId] = stop;
        save('stops.json', stops);
      }
      if (refusedBudget && !result.failure) {
        const value = JSON.parse(Buffer.from(result.result.payloads[0].data).toString());
        if (name === 'captureTaskExecutionBudget') assert.deepEqual(value, refusedBudget);
        outcomes.push(name);
      } else if (
        result.failure ||
        ['prepareTaskExecution', 'loadReader', 'stopLocalTask'].includes(name)
      )
        outcomes.push(result.failure ? [name, result.failure.message] : name);
    }
    assert.equal(scheduled.size, 0);
    assert.deepEqual(outcomes, expected);
    await Worker.runReplayHistory({ workflowsPath }, history, handle.workflowId);
    replayed.push({ workflowId: handle.workflowId, history });
    save('history-sha256.json', checksums);
  }
  function exact(snapshot, limit, used) {
    assert.equal(snapshot.limit, limit);
    assert.equal(snapshot.used, used);
    assert.equal(starts(), used);
    verifyTaskBudget(directory, store, snapshot);
  }
  const success = ['prepareTaskExecution', 'loadReader'];
  let retained, b;
  // A fresh Run can still use the exact remainder of an unextended stopped host.
  for (const [taskId, used] of [
    ['seed', 1],
    ['legacy', 2],
  ]) {
    await host(3, async () => {
      const managed = task(taskId);
      const admissionPath = join(gateFor(managed), 'execution-admission.json');
      if (retained) {
        // Leave STOP to the positive control so it can use this exact input and gate.
        exact(retained, 3, 1);
        assert.throws(() => readFileSync(admissionPath), { code: 'ENOENT' });
        const role = await start('role', null, managed, reviewQueue + '.control');
        try {
          await assert.rejects(
            role.result(),
            (error) => error.cause?.cause?.message === wrongRoute,
          );
        } finally {
          // Retain the primary events even if a regression changes the returned error.
          await history(role, [['prepareTaskExecution', wrongRoute]], retained);
        }
        assert.throws(() => readFileSync(admissionPath), { code: 'ENOENT' });
        const after = captureTaskBudget(directory, store, null);
        assert.deepEqual(after, retained);
        exact(after, 3, 1);
        save('role-refusal.json', {
          admissionPath,
          admission: null,
          before: retained,
          after,
          simulatedStarts: starts(),
        });
      }
      const old = await start(taskId, [round(taskId + '-load')], managed);
      const result = await old.result();
      if (retained) {
        assert.notEqual(runs.role, runs.legacy);
        assert.deepEqual(result.receipts[0].before, retained);
        const admission = JSON.parse(readFileSync(admissionPath, 'utf8'));
        assert.deepEqual(admission, result.receipts[0].admission);
        assert.equal(read(admission).kind, 'task-execution-admission');
        assert.deepEqual(read(admission).input, managed);
      }
      exact(result.final, 3, used);
      assert.equal(read(result.stop).confirmed, true);
      await history(old, [...success, 'stopLocalTask']);
      retained = result.final;
    });
    assert.deepEqual(verifyTaskBudgetForNewRun(directory, store, retained, 3), {
      limit: 3,
      used,
      remaining: 3 - used,
    });
  }
  const observed = [];
  async function held(count) {
    const deadline = Date.now() + 60000;
    for (;;) {
      assert.ok(Date.now() < deadline, 'Timed out waiting for B to retain budget ' + count);
      const receipts = await b.query('receipts');
      if (receipts.length >= count) {
        assert.equal(receipts.length, count);
        const state = await b.describe();
        assert.equal(state.runId, runs.B);
        assert.equal(state.status.name, 'RUNNING');
        save('held-' + count + '.json', { runId: state.runId, receipts });
        return receipts;
      }
      await delay(50);
    }
  }
  await host(3, async () => {
    b = await start('B', [
      round('first'),
      round('second'),
      { ...round('third'), extra: round('overflow') },
    ]);
    const [receipt] = await held(1);
    assert.deepEqual(receipt.before, retained);
    exact(receipt.after, 3, 3);
    observed.push(receipt);
  });
  // Host shutdown itself confirms STOP for B. Later STOP can return the retained receipt.
  const retainedStop = stopped(input);
  save('B-first-shutdown.json', retainedStop);
  for (const limit of [4, 5]) {
    const prior = observed.at(-1).after;
    exact(prior, limit - 1, limit - 1);
    extendTaskBudget(directory, store, prior, limit, runs.B);
    const extended = captureTaskBudget(directory, store, prior.manifest);
    assert.deepEqual(extended.extendedFrom, { ...prior.manifest, runId: runs.B });
    exact(extended, limit, limit - 1);
    assert.throws(
      () => verifyTaskBudgetForNewRun(directory, store, extended, limit),
      /task-budget-new-run-extension/,
    );
    assert.throws(
      () =>
        verifyTaskBudgetForNewRun(
          directory,
          store,
          { limit, used: extended.used, manifest: extended.manifest },
          limit,
        ),
      /task-budget-new-run-extension/,
    );
    assert.throws(
      () => verifyTaskBudgetForNewRun(directory, store, prior, limit),
      limit === 4 ? /task-budget-current-mismatch/ : /task-budget-new-run-extension/,
    );
    await host(limit, async () => {
      if (limit === 4) {
        const same = await start('same-input', null);
        assert.notEqual(runs['same-input'], runs.B);
        await assert.rejects(same.result(), (error) =>
          error.cause?.cause?.message.includes(mismatch),
        );
        await history(same, [['prepareTaskExecution', mismatch]], extended);
        exact(extended, limit, limit - 1);
      }
      const a = await start('A' + limit, [], task('foreign-' + limit));
      assert.notEqual(runs[a.workflowId], runs.B);
      await assert.rejects(a.result(), (error) => error.cause?.cause?.message.includes(mismatch));
      await history(
        a,
        [['prepareTaskExecution', mismatch], 'captureTaskExecutionBudget', 'stopLocalTask'],
        extended,
      );
      exact(extended, limit, limit - 1);
      assert.deepEqual(stopped(input), retainedStop);
      await b.signal('advance');
      const result = limit === 5 ? await b.result() : null;
      const receipts = result?.receipts ?? (await held(2));
      assert.deepEqual(receipts.slice(0, -1), observed);
      const receipt = receipts.at(-1);
      assert.deepEqual(receipt.admission, observed[0].admission);
      assert.deepEqual(receipt.before, extended);
      exact(receipt.after, limit, limit);
      observed.push(receipt);
      if (result) {
        assert.deepEqual(result.final, receipt.after);
        assert.equal(read(result.stop).confirmed, true);
        await history(b, [
          ...success,
          ...success,
          ...success,
          ['loadReader', exhausted],
          'stopLocalTask',
        ]);
      }
    });
    // Repeat a retained debit through the production ledger API while stopped.
    const { key, hash } = JSON.parse(readFileSync(join(directory, '2.credit'), 'utf8'));
    readerBudget(directory, limit)(key, hash);
    exact(observed.at(-1).after, limit, limit);
  }
  assert.deepEqual(stops.B, retainedStop);
  save('budget-receipts.json', observed);
  return replayed;
}
