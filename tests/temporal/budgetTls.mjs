import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:tls';
import { Connection } from '@temporalio/client';
import { parsePrivateTlsFiles, temporalClientTls } from '../../dist/client/taskDispatch.js';

function certificates(directory) {
  const openssl = (...args) => execFileSync('openssl', args, { cwd: directory, stdio: 'pipe' });
  const generate = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  openssl(
    'req',
    '-x509',
    ...generate,
    '-keyout',
    'ca.key',
    '-out',
    'ca',
    '-days',
    '1',
    '-subj',
    '/CN=Budget CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
  );
  function issue(role) {
    openssl(
      'req',
      '-new',
      ...generate,
      '-keyout',
      role + '.key',
      '-out',
      'request',
      '-subj',
      '/CN=' + role,
    );
    writeFileSync(
      join(directory, 'extensions'),
      'extendedKeyUsage=' +
        (role === 'server' ? 'server' : 'client') +
        'Auth\n' +
        (role === 'server' ? 'subjectAltName=IP:127.0.0.1\n' : ''),
    );
    openssl(
      'x509',
      '-req',
      '-in',
      'request',
      '-CA',
      'ca',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-days',
      '1',
      '-extfile',
      'extensions',
      '-out',
      role,
    );
    const files = parsePrivateTlsFiles({
      ca: join(directory, 'ca'),
      cert: join(directory, role),
      key: join(directory, role + '.key'),
    });
    for (const path of Object.values(files)) chmodSync(path, 0o600);
    return files;
  }
  issue('server');
  return { files: issue('client'), reader: () => issue('reader'), signal: () => issue('signal') };
}

// Terminate mutually authenticated HTTP/2 only for this TestWorkflowEnvironment.
export async function withBudgetTls(target, save, run) {
  assert.match(target, /^127\.0\.0\.1:\d+$/u);
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'aw-budget-tls-')));
  const sockets = new Set();
  function track(socket) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  }
  let server;
  try {
    const { files, reader, signal } = certificates(directory);
    const peers = [];
    server = createServer(
      {
        ca: readFileSync(files.ca),
        cert: readFileSync(join(directory, 'server')),
        key: readFileSync(join(directory, 'server.key')),
        requestCert: true,
        rejectUnauthorized: true,
        ALPNProtocols: ['h2'],
      },
      (peer) => {
        if (!peer.authorized || peer.alpnProtocol !== 'h2') {
          peer.destroy();
          return;
        }
        peers.push({
          authorized: peer.authorized,
          protocol: peer.alpnProtocol,
          client: peer.getPeerCertificate().fingerprint256,
          server: peer.getCertificate().fingerprint256,
        });
        const upstream = connect(Number(target.split(':')[1]), '127.0.0.1');
        track(upstream);
        for (const [source, destination] of [
          [peer, upstream],
          [upstream, peer],
        ]) {
          source.on('error', () => source.destroy());
          source.once('close', () => destination.destroy());
          source.pipe(destination);
        }
      },
    );
    server.on('connection', track);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = '127.0.0.1:' + server.address().port;
    const connection = Connection.lazy({ address, tls: temporalClientTls(files) });
    try {
      const result = await run(connection, address, files, reader, signal);
      assert(peers.length > 0);
      return result;
    } finally {
      try {
        await connection.close();
      } finally {
        save('poller-tls.json', { target, address, peers });
      }
    }
  } finally {
    try {
      if (server?.listening) {
        const closed = once(server, 'close');
        server.close();
        for (const socket of sockets) socket.destroy();
        await closed;
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
