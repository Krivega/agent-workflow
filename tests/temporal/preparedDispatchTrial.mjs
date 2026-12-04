// Disposable host for taskStartAdmission.test.ts. Run in its own process so
// neither a thrown SDK error nor an abrupt exit can leave an in-memory grant.
import { appendFileSync, readFileSync } from 'node:fs';
import { Client, Connection, WorkflowClient } from '@temporalio/client';
import { artifactStore } from '../../src/adapters/artifacts/files.ts';
import { nativeTaskSource } from '../../src/adapters/codex/nativeTaskSource.ts';
import { createTaskDispatchService } from '../../src/worker/taskDispatch.ts';

const file = process.argv[2];
const t = JSON.parse(readFileSync(file, 'utf8'));
process.chdir(t.issuer.chatWorkspace);
const source = nativeTaskSource(
  artifactStore(t.registration.artifactRoot, { existingOnly: true }),
  t.issuer,
);
const connection = Connection.lazy(t.connection);
const client = new Client({ connection, namespace: 'default', identity: t.taskQueue });
const trace = (event) =>
  appendFileSync(file + '.trace', JSON.stringify(event) + '\n', { mode: 0o600 });
const start = WorkflowClient.prototype.start;
WorkflowClient.prototype.start = function (type, options) {
  trace({ type, options });
  return start.call(this, type, options);
};
const sender = createTaskDispatchService({
  tls: {},
  client,
  taskQueue: t.taskQueue,
  root: t.directory,
  projects: [{ registration: t.registration, authority: source }],
  rights: () => [t.right],
}).preparedTrial(
  {
    source,
    transcript: t.transcript,
    scope: t.scope,
    authorize: () => t.admission,
    preparation: { readInput: () => t.value, consent: () => t.consent },
  },
  t.right.fingerprint,
);
if (t.interrupt) Connection.prototype.withDeadline = () => process.exit(73);
try {
  trace({ unexpected: await sender.send(t.nonce) });
} catch (error) {
  trace({ error: error.message, cause: error.cause?.message, code: error.cause?.cause?.code });
} finally {
  await connection.close();
}
