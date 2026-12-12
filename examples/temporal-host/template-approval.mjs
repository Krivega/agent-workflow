import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { once } from 'node:events';
import {
  artifactStore,
  digest,
  privateDirectory,
  readPrivateFile,
} from '../../dist/adapters/artifacts/files.js';
import {
  nativeTaskSource,
  pinnedPreparedTaskSource,
} from '../../dist/adapters/codex/nativeTaskSource.js';
import {
  createTemplateApprovalServer,
  observeTemplateHost,
  publishTemplateApproval,
} from '../../dist/adapters/project/taskTemplates.js';
import { parsePreparedTaskRegistration } from '../../dist/client/localTask.js';

function privateFile(path) {
  assert(isAbsolute(path) && realpathSync(path) === path);
  const stat = lstatSync(path);
  assert(
    stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && !(stat.mode & 0o077),
  );
  return readFileSync(path);
}

const [role, file, ...extra] = process.argv.slice(2);
assert(
  (role === 'observe' || role === 'publish') && file && !extra.length,
  'Use observe|publish CONFIG',
);
const config = JSON.parse(privateFile(file));
const key = createPrivateKey(privateFile(config.key));
const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');
assert(key.asymmetricKeyType === 'ed25519');

let server;
if (role === 'observe') {
  const raw = JSON.parse(privateFile(config.registration));
  const { registration } = parsePreparedTaskRegistration(raw, raw.registration.workspaceRoot);
  const authority = registration.taskTemplates?.approval;
  assert(authority && publicKey === authority.observerKey);
  assert(process.getuid() === authority.journal.uid);
  const sessions = lstatSync(authority.journal.sessionsRoot);
  assert(
    sessions.isDirectory() && sessions.uid === authority.journal.uid && !(sessions.mode & 0o022),
  );
  const store = artifactStore(registration.artifactRoot, { existingOnly: true });
  const issuer = {
    sessionsRoot: authority.journal.sessionsRoot,
    chatWorkspace: registration.workspaceRoot,
    threadId: authority.threadId,
    owner: registration.owner,
  };
  const pin =
    config.preparedDesktopPin === undefined
      ? undefined
      : JSON.parse(privateFile(config.preparedDesktopPin));
  let native;
  if (pin === undefined) {
    native = nativeTaskSource(store, issuer);
    process.chdir(registration.workspaceRoot);
  } else {
    assert.equal(registration.preparedWorkflowVersion, 2);
    native = pinnedPreparedTaskSource(store, issuer, pin);
    const { path, uid, device, inode } = authority.journal;
    assert.deepEqual(pin.journal, { path, uid, device, inode });
    process.chdir(pin.turnWorkspace.path);
  }
  process.env.CODEX_THREAD_ID = authority.threadId;
  server = createTemplateApprovalServer((request) =>
    observeTemplateHost(registration, native, request, key, authority.journal),
  );
} else {
  assert.equal(publicKey, config.publisherKey);
  const journal = privateDirectory(config.publisherJournal);
  const pins = [config.policy, config.registrationPin];
  function assertPolicy() {
    for (const { path, sha256, uid } of pins) {
      const before = lstatSync(path, { bigint: true });
      assert(
        before.isFile() &&
          before.nlink === 1n &&
          before.uid === BigInt(uid) &&
          !(before.mode & 0o022n),
      );
      assert.equal(digest(readPrivateFile(path)), sha256);
      const after = lstatSync(path, { bigint: true });
      assert.deepEqual(
        [after.dev, after.ino, after.mode, after.size, after.mtimeNs, after.ctimeNs],
        [before.dev, before.ino, before.mode, before.size, before.mtimeNs, before.ctimeNs],
      );
    }
  }
  assertPolicy();
  const registration = JSON.parse(readPrivateFile(config.registrationPin.path)).registration;
  const authority = registration.taskTemplates.approval;
  assert(
    process.getuid() !== authority.journal.uid,
    'Observer and publisher must use distinct accounts',
  );
  assert.equal(config.observerKey, authority.observerKey);
  assert.equal(publicKey, authority.publisherKey);
  assert.equal(config.socket, authority.socket);
  server = createTemplateApprovalServer((request) =>
    publishTemplateApproval(
      request,
      config.observerSocket,
      config.observerKey,
      key,
      journal,
      assertPolicy,
    ),
  );
}
assert(isAbsolute(config.socket));
process.umask(0o117);
server.listen(config.socket);
await once(server, 'listening');
chmodSync(config.socket, 0o660);
const closed = once(server, 'close');
process.once('SIGINT', () => server.close());
process.once('SIGTERM', () => server.close());
await closed;
