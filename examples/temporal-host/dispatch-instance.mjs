import assert from 'node:assert/strict';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Connection } from '@temporalio/client';
import { digest } from '../../dist/adapters/artifacts/files.js';
import { taskBackendHome } from '../../dist/adapters/project/taskBackend.js';
import { parseDispatchObservation } from '../../dist/worker/dispatchInstance.js';
import { parsePrivateTlsFiles, temporalClientTls } from '../../dist/client/taskDispatch.js';
import { observePollerProgress } from '../../dist/worker/observePollers.js';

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
      const { configuration, owner, historicalOtherPairs } = parseDispatchObservation(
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
