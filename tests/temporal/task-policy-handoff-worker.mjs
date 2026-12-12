// Isolated Temporal Worker with the legacy v1/v2 policy boundary and fixed Activity outputs.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { NativeConnection, Worker } from '@temporalio/worker';
import { claimWrittenTask } from '../../dist/worker/writtenTaskRecovery.js';
import { digest } from '../../dist/adapters/artifacts/files.js';

const settings = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const policy = JSON.parse(readFileSync(settings.policy, 'utf8'));
assert.ok(policy.schemaVersion === 1 || policy.schemaVersion === 2, 'legacy-policy-version');
const connection = await NativeConnection.connect({ address: settings.address });
try {
  const handoff = settings.handoff;
  if (handoff) {
    const owner = Buffer.from(
      JSON.stringify({
        pid: process.pid,
        id: handoff.id,
        tasks: true,
        taskBindings: 3,
      }),
    );
    const refuse = () => {
      throw new Error('external role disabled for the isolated handoff');
    };
    await claimWrittenTask(
      connection,
      settings.queue,
      [
        {
          registration: handoff.registration,
          authority: { verify: refuse },
          rpc: { request: refuse, completed: refuse },
          localTasks: { profile: handoff.profile, createRuntime: refuse },
        },
      ],
      handoff.profile,
      handoff.root,
      handoff.execution,
      owner,
      settings.namespace,
    );
  }
  const worker = await Worker.create({
    connection,
    namespace: settings.namespace,
    taskQueue: settings.queue,
    workflowBundle: { codePath: settings.bundle },
    activities: {
      prepareLocalTask: () => settings.snapshot,
      checkLocalTask: () => settings.baseline,
      writeLocalTask: () => settings.writer,
      ...(handoff === undefined
        ? {}
        : {
            confirmHandoff: () => {
              const reservation = digest(readFileSync(handoff.reservation));
              assert.equal(reservation, handoff.reservationHash);
              return { runId: handoff.execution.runId, reservationHash: reservation };
            },
          }),
    },
  });
  const stopped = once(process, 'message');
  const running = worker.run();
  process.send({
    pid: process.pid,
    policy: policy.schemaVersion,
    ...(handoff === undefined
      ? {}
      : {
          owner: handoff.id,
          reservationHash: digest(readFileSync(handoff.reservation)),
        }),
  });
  const [command] = await stopped;
  assert.equal(command, 'stop');
  worker.shutdown();
  await running;
} finally {
  await connection.close();
  process.disconnect();
}
