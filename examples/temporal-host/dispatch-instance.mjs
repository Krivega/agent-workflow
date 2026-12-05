import assert from 'node:assert/strict';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Connection } from '@temporalio/client';
import { digest } from '../../dist/adapters/artifacts/files.js';
import { taskBackendHome } from '../../dist/adapters/project/taskBackend.js';
import { text } from '../../dist/contracts/project.js';
import { parsePrivateTlsFiles, temporalClientTls } from '../../dist/client/taskDispatch.js';
import { pollerIdentity, observePollerProgress } from '../../dist/worker/observePollers.js';

function sha(value) {
  assert.match(value, /^[a-f0-9]{64}$/u);
  return value;
}

function observation(bytes, expected, local) {
  assert.equal(digest(bytes), sha(expected));
  const row = JSON.parse(bytes.toString('utf8'));
  const configuration = {
    ...local,
    configurationSha256: sha(row.configuration.configurationSha256),
  };
  const owner = { pid: row.owner.pid, id: row.owner.id };
  const identity = pollerIdentity(configuration, owner);
  let previous = -1;
  const others = row.others.map(({ taskQueue, type, identities }) => {
    const index = local.pollers.findIndex(
      (pair) => pair.taskQueue === taskQueue && pair.type === type,
    );
    assert(index > previous);
    previous = index;
    assert(
      Array.isArray(identities) &&
        identities.length &&
        new Set(identities).size === identities.length,
    );
    for (const other of identities) assert(text(other) !== identity && other.isWellFormed());
    return { taskQueue, type, identities };
  });
  // Rebuild the exact update.py line. This also rejects duplicate keys, rounded
  // numbers, invalid UTF-8, extra fields, a different order and missing LF.
  const canonical = {
    kind: 'worker-update-observation',
    schemaVersion: 1,
    archiveSha256: sha(row.archiveSha256),
    lockfileSha256: sha(row.lockfileSha256),
    configuration,
    owner,
    identity,
    others,
  };
  assert(bytes.equals(Buffer.from(JSON.stringify(canonical) + '\n')));
  return { configuration, owner, historicalOtherPairs: others.length };
}

export function dispatchInstanceInputs(root, privatePath, expected) {
  const end = performance.now() + 120000;
  const backendHome = (workspace) => taskBackendHome(workspace, end);
  const fail = () => {
    console.error('dispatch-instance-unverified');
    process.exit(1);
  };
  process.once('uncaughtException', fail);
  const watchdog = setTimeout(fail, 120000);
  const files = new Map();
  function stamp(path) {
    const { dev, ino, ctimeNs } = lstatSync(path, { bigint: true });
    return [dev, ino, ctimeNs];
  }
  const directory = stamp(privatePath(root, true)).slice(0, 2);
  function read(path) {
    const before = stamp(path);
    privatePath(path, false);
    const bytes = readFileSync(path);
    assert.deepEqual(stamp(path), before);
    const snapshot = { before, sha256: digest(bytes) };
    if (files.has(path)) assert.deepEqual(files.get(path), snapshot);
    else files.set(path, snapshot);
    return bytes;
  }
  function json(path) {
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read(path));
    let count = 0;
    const value = JSON.parse(source, (_key, item, context) => {
      if (item && typeof item === 'object' && !Array.isArray(item))
        count += Object.keys(item).length;
      if (typeof item === 'number') assert.equal(context.source, String(item));
      return item;
    });
    assert.equal(source.replace(/"(?:[^"\\]|\\.)*"/gu, '').split(':').length - 1, count);
    return value;
  }
  return {
    json,
    backendHome,
    async check(local, entries) {
      function directoryId(path) {
        assert.equal(realpathSync(path), path);
        const stat = lstatSync(path, { bigint: true });
        assert(stat.isDirectory());
        return [path, stat.dev, stat.ino];
      }
      function workspaceIds() {
        return entries.map(({ registration: { workspaceRoot }, retainedStartApproval }) => {
          const primary = directoryId(workspaceRoot);
          if (retainedStartApproval === undefined) return { primary };
          const { workspace } = retainedStartApproval;
          const retained = directoryId(workspace);
          const backend = backendHome(workspaceRoot);
          assert.equal(backendHome(workspace), backend);
          return { primary, retained, commonGit: directoryId(dirname(backend)) };
        });
      }
      const originalWorkspaces = workspaceIds();
      const { configuration, owner, historicalOtherPairs } = observation(
        read(join(root, 'dispatch-instance.json')),
        expected,
        local,
      );
      const paths = parsePrivateTlsFiles(json(join(root, 'dispatch.json')).temporalTls);
      // CA and certificate use the same path policy as dispatch. Its TLS reader
      // validates the private key and rejects noncanonical paths for all three.
      const tlsStamps = Object.values(paths).map(stamp);
      const tls = temporalClientTls(paths);
      const connection = Connection.lazy({ address: local.address, tls });
      let progress;
      try {
        // Leave the final second for closing and the local recheck.
        const deadline = new Date(Date.now() + Math.floor(end - performance.now()) - 1000);
        progress = await observePollerProgress(connection, configuration, owner, deadline);
      } finally {
        await connection.close();
      }
      assert.deepEqual(temporalClientTls(paths), tls);
      assert.deepEqual(Object.values(paths).map(stamp), tlsStamps);
      for (const path of files.keys()) read(path);
      assert.deepEqual(workspaceIds(), originalWorkspaces);
      assert.deepEqual(stamp(privatePath(root, true)).slice(0, 2), directory);
      assert(performance.now() < end);
      const result = { observationSha256: expected, historicalOtherPairs, ...progress };
      await new Promise((resolve, reject) =>
        process.stdout.write(JSON.stringify(result) + '\n', (error) =>
          error ? reject(error) : resolve(),
        ),
      );
      assert(performance.now() < end);
      clearTimeout(watchdog);
    },
  };
}
