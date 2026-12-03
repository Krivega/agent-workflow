import {
  Client,
  Connection,
  WorkflowUpdateFailedError,
  WorkflowUpdateRPCTimeoutOrCancelledError,
} from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import * as child from 'node:child_process';
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as tls from 'node:tls';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import {
  authenticatedTaskDispatch,
  dispatchBodyLimit,
} from '../../src/adapters/project/taskDispatchTransport.js';
import { controlFixture } from './controlFixture.js';
import { join } from 'node:path';
import { assertNoUnretiredDispatchReader } from '../../src/worker/taskDispatchReaders.js';
import { createTaskDispatchService } from '../../src/worker/taskDispatch.js';
import {
  checkDispatchCommandResult,
  dispatchArguments,
  parseTaskDispatchCommand,
  readDispatchArguments,
  rejectedDispatchCommand,
} from '../../src/client/taskDispatchCommand.js';

vi.mock('node:fs', { spy: true });
vi.mock('node:child_process', { spy: true });
vi.mock('node:https', { spy: true });
vi.mock('node:tls', { spy: true });
const realFs = await vi.importActual<typeof fs>('node:fs');
const realChild = await vi.importActual<typeof child>('node:child_process');

it('answers only valid dispatch requests and tolerates a disconnected caller', async () => {
  const { root } = controlFixture();
  const connection = Connection.lazy({ address: '127.0.0.1:7233' });
  let handler!: (request: IncomingMessage, response: ServerResponse) => void;
  const capture = vi.spyOn(https, 'createServer').mockImplementation(((
    _options: https.ServerOptions,
    listener: typeof handler,
  ) => {
    handler = listener;
    return {};
  }) as unknown as typeof https.createServer);
  try {
    createTaskDispatchService({
      client: new Client({ connection, namespace: 'fixture' }),
      tls: {},
      taskQueue: 'fixture',
      root: join(root, 'test-dispatch'),
      projects: [],
      rights: () => [],
    });
  } finally {
    capture.mockRestore();
    await connection.close();
  }
  const socket = Object.assign(Object.create(tls.TLSSocket.prototype) as object, {
    authorized: true,
    getPeerCertificate: () => ({ fingerprint256: 'a'.repeat(64) }),
  });
  async function send(bytes: string, method: string, destroyed = false) {
    const response = { statusCode: 200, destroyed, end: vi.fn() };
    const request = {
      method,
      socket,
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(bytes);
      },
    };
    handler(request as unknown as IncomingMessage, response as unknown as ServerResponse);
    await new Promise<void>((complete) => setImmediate(complete));
    return response;
  }
  const method = await send('{}', 'POST');
  expect(method.statusCode).toBe(403);
  expect(method.end).toHaveBeenCalledWith('{"error":"task-dispatch-method"}');
  const denied = await send('{}', 'GET');
  expect(denied.end).toHaveBeenCalledWith('{"error":"task-dispatch-not-authorized"}');
  const badInput = await send('invalid JSON', 'POST');
  expect(badInput.end).toHaveBeenCalledWith('{"error":"task-dispatch-refused"}');
  expect((await send('invalid JSON', 'POST', true)).end).not.toHaveBeenCalled();
});

it('rejects mismatched peer identities, oversized replies and a stalled dispatch', async () => {
  const { root } = controlFixture();
  const path = join(root, 'test-key');
  fs.writeFileSync(path, 'private fixture', { mode: 0o600 });
  const call = authenticatedTaskDispatch({
    url: 'https://localhost/',
    ca: path,
    cert: path,
    key: path,
    serverFingerprint: 'a'.repeat(64),
  });
  let verifyPeer: https.RequestOptions['checkServerIdentity'];
  let onResponse: (value: IncomingMessage) => void;
  const req = Object.assign(new EventEmitter(), {
    end: vi.fn(),
    destroy(error: Error) {
      req.emit('error', error);
      req.emit('close');
    },
  });
  const request = vi.spyOn(https, 'request').mockImplementation(((
    _url: URL,
    options: https.RequestOptions,
    respond: (value: IncomingMessage) => void,
  ) => {
    verifyPeer = options.checkServerIdentity;
    onResponse = respond;
    return req;
  }) as unknown as typeof https.request);
  const hostname = vi.spyOn(tls, 'checkServerIdentity').mockReturnValue(undefined);
  vi.useFakeTimers();
  try {
    const oversized = expect(call('command', {})).rejects.toThrow('task-dispatch-response-size');
    const certificate = { fingerprint256: 'BB:BB' } as tls.DetailedPeerCertificate;
    const wrongHost = new Error('unexpected hostname');
    hostname.mockReturnValueOnce(wrongHost);
    expect(verifyPeer?.('localhost', certificate)).toBe(wrongHost);
    expect(verifyPeer?.('localhost', certificate)?.message).toBe('task-dispatch-server-identity');
    expect(
      verifyPeer?.('localhost', { ...certificate, fingerprint256: 'a'.repeat(64) }),
    ).toBeUndefined();
    const response = Object.assign(new EventEmitter(), {
      destroy(error: Error) {
        response.emit('error', error);
      },
    });
    onResponse!(response as unknown as IncomingMessage);
    response.emit('data', Buffer.alloc(dispatchBodyLimit + 1));
    req.emit('close');
    await oversized;
    const stalled = expect(call('command', {})).rejects.toThrow('task-dispatch-timeout');
    await vi.advanceTimersByTimeAsync(5000);
    await stalled;
  } finally {
    vi.useRealTimers();
    request.mockRestore();
    hostname.mockRestore();
  }
});
describe('protected command values and receipts', () => {
  it('keeps wire data for Temporal values through server-side parsing', () => {
    const args = [undefined, null, { label: 'значение' }, Uint8Array.of(0, 7), new Uint8Array()];
    const signal = parseTaskDispatchCommand({
      operation: 'signal',
      name: 'notify',
      args: dispatchArguments(args),
    });
    expect(signal.operation).toBe('signal');
    if (signal.operation === 'cancel') throw new Error('wrong command');
    expect(readDispatchArguments(signal.args)).toEqual([
      undefined,
      null,
      { label: 'значение' },
      Uint8Array.of(0, 7),
      new Uint8Array(),
    ]);
    expect(parseTaskDispatchCommand({ operation: 'cancel' })).toEqual({ operation: 'cancel' });
    expect(
      parseTaskDispatchCommand({ operation: 'update', name: 'put', args: [], updateId: 'ref' }),
    ).toEqual({ operation: 'update', name: 'put', args: [], updateId: 'ref' });
  });
  it('fails closed on malformed operations, extra fields and noncanonical binary data', () => {
    expect(() => parseTaskDispatchCommand({ operation: 'start' })).toThrow(
      'task-dispatch-operation',
    );
    expect(() => parseTaskDispatchCommand({ operation: 'cancel', workflowId: 'other' })).toThrow();
    expect(() =>
      parseTaskDispatchCommand({ operation: 'signal', name: 'notify', args: {} }),
    ).toThrow('task-dispatch-command-arguments');
    for (const data of ['a', 1])
      expect(() =>
        parseTaskDispatchCommand({
          operation: 'signal',
          name: 'notify',
          args: [{ metadata: {}, data }],
        }),
      ).toThrow('task-dispatch-command-payload');
    expect(() => checkDispatchCommandResult({ status: 'accepted', runId: 'B' }, 'A')).toThrow(
      'task-dispatch-command-receipt',
    );
    expect(() => checkDispatchCommandResult({ status: 'accepted', runId: 'A' }, 'A')).not.toThrow();
  });
  it('retains the Temporal rejected-update type, application cause and binary details', () => {
    const error = new WorkflowUpdateFailedError(
      'rejected',
      ApplicationFailure.nonRetryable(
        'invalid amount',
        'DispatchDenied',
        Buffer.from([1, 2]),
        new Uint8Array(),
      ),
    );
    const receipt = rejectedDispatchCommand(error);
    try {
      checkDispatchCommandResult(receipt, 'A');
      throw new Error('update unexpectedly accepted');
    } catch (replayed) {
      expect(replayed).toBeInstanceOf(WorkflowUpdateFailedError);
      expect(replayed).toMatchObject({
        message: 'rejected',
        cause: {
          type: 'DispatchDenied',
          nonRetryable: true,
          details: [Uint8Array.of(1, 2), new Uint8Array()],
        },
      });
    }
    expect(() =>
      checkDispatchCommandResult(
        rejectedDispatchCommand(new WorkflowUpdateFailedError('no cause', undefined)),
        'A',
      ),
    ).toThrow(WorkflowUpdateFailedError);
    expect(() =>
      checkDispatchCommandResult(
        rejectedDispatchCommand(new WorkflowUpdateRPCTimeoutOrCancelledError('deadline')),
        'A',
      ),
    ).toThrow(WorkflowUpdateRPCTimeoutOrCancelledError);
    const unrelated = new Error('unexpected');
    expect(() => rejectedDispatchCommand(unrelated)).toThrow(unrelated);
  });
});

describe('host observations before policy publication', () => {
  function linux(inspect: (state: { cwd: string; args: string; configTime: number }) => void) {
    const saved = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const state = {
      cwd: '/external',
      args: '/usr/bin/node\0/app/examples/temporal-host/worker.mjs\0--run\0/external\0',
      configTime: 50_000,
    };
    const missing = (code: string) => Object.assign(new Error(code), { code });
    const realRead = realFs.readFileSync;
    const realStat = realFs.lstatSync;
    const realDir = realFs.readdirSync;
    const realLink = realFs.readlinkSync;
    const realExec = realChild.execFileSync;
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(((
      path: string,
      ...args: unknown[]
    ) => {
      if (path === '/proc/8001/cmdline') {
        if (state.args === 'gone') throw missing('ESRCH');
        return state.args;
      }
      if (path === '/proc/8001/stat')
        return '8001 (node) S ' + Array.from({ length: 19 }, () => '100').join(' ');
      if (path === '/proc/stat') return 'btime 100\n';
      if (path === '/external/worker.json')
        return '{"projects":[{"file":"/external/registration.json"}]}';
      if (path === '/external/registration.json')
        return '{"registration":{"workspaceRoot":"/another"}}';
      return Reflect.apply(realRead, fs, [path, ...args]) as Buffer;
    }) as typeof fs.readFileSync);
    const stat = vi.spyOn(fs, 'lstatSync').mockImplementation(((
      path: string,
      ...args: unknown[]
    ) =>
      path.startsWith('/external/')
        ? {
            isFile: () => true,
            dev: 1,
            ino: 2,
            ctimeNs: BigInt(state.configTime) * 1_000_000n,
            mtimeNs: BigInt(state.configTime) * 1_000_000n,
          }
        : (Reflect.apply(realStat, fs, [path, ...args]) as fs.Stats)) as typeof fs.lstatSync);
    const directories = vi
      .spyOn(fs, 'readdirSync')
      .mockImplementation(((path: string, ...args: unknown[]) =>
        path === '/proc'
          ? ['self', '8001']
          : (Reflect.apply(realDir, fs, [path, ...args]) as string[])) as typeof fs.readdirSync);
    const links = vi.spyOn(fs, 'readlinkSync').mockImplementation(((
      path: string,
      ...args: unknown[]
    ) => {
      if (path !== '/proc/8001/cwd') return Reflect.apply(realLink, fs, [path, ...args]) as string;
      if (['ENOENT', 'EACCES', 'EIO'].includes(state.cwd)) throw missing(state.cwd);
      return state.cwd;
    }) as typeof fs.readlinkSync);
    const exec = vi
      .spyOn(child, 'execFileSync')
      .mockImplementation(((path: string, ...args: unknown[]) =>
        path === '/usr/bin/getconf'
          ? '100\n'
          : (Reflect.apply(realExec, child, [
              path,
              ...args,
            ]) as Buffer)) as typeof child.execFileSync);
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      inspect(state);
    } finally {
      Object.defineProperty(process, 'platform', saved);
      for (const mock of [read, stat, directories, links, exec]) mock.mockRestore();
    }
  }

  it('distinguishes a retired Linux reader from an unobservable live reader', () => {
    linux((state) => {
      const observed = () => assertNoUnretiredDispatchReader(['/workspace'], 0);
      expect(observed).not.toThrow();
      state.configTime = 500_000;
      expect(observed).toThrow('task-dispatch-policy-reader-observer');
      state.cwd = '/workspace/nested';
      expect(observed).toThrow('task-dispatch-policy-live-reader');
      state.cwd = 'ENOENT';
      state.args = 'gone';
      expect(observed).not.toThrow();
      state.cwd = 'EACCES';
      expect(observed).toThrow('task-dispatch-policy-reader-observer');
      state.cwd = 'EIO';
      expect(observed).toThrow('EIO');
      const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { value: 'freebsd' });
      try {
        expect(observed).toThrow('task-dispatch-policy-reader-observer');
      } finally {
        Object.defineProperty(process, 'platform', original);
      }
    });
  });

  type MacState = { lsof: string; ps: string; psError?: Error; precise?: string | Error };
  function macOS(inspect: (state: MacState) => void) {
    const saved = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const state: MacState = { lsof: '', ps: '' };
    const exec = vi.spyOn(child, 'execFileSync').mockImplementation(((binary: string) => {
      if (binary === '/usr/sbin/lsof') return state.lsof;
      if (binary === '/bin/ps') {
        if (state.psError) throw state.psError;
        return state.ps;
      }
      if (binary === '/usr/bin/python3') {
        if (state.precise instanceof Error) throw state.precise;
        return state.precise;
      }
      throw new Error('unexpected command: ' + binary);
    }) as typeof child.execFileSync);
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      inspect(state);
      expect(exec).toHaveBeenNthCalledWith(
        1,
        '/usr/sbin/lsof',
        ['-nP', '-d', 'cwd', '-Fpn'],
        expect.objectContaining({ env: { LC_ALL: 'C' } }),
      );
      expect(exec).toHaveBeenNthCalledWith(
        2,
        '/bin/ps',
        ['-axww', '-o', 'pid=', '-o', 'lstart=', '-o', 'command='],
        expect.objectContaining({ env: { LC_ALL: 'C' } }),
      );
    } finally {
      Object.defineProperty(process, 'platform', saved);
      exec.mockRestore();
    }
  }

  const macStart = 'Wed Dec  2 09:00:00 2020';

  it('correlates macOS process paths by PID and aborts when ps fails', () => {
    macOS((state) => {
      const successor = process.pid + 1;
      const reader = process.pid + 2;
      const observed = () => assertNoUnretiredDispatchReader(['/workspace'], successor);
      state.lsof = [
        `p${process.pid}`,
        'fcwd',
        'n/workspace',
        `p${successor}`,
        'fcwd',
        'n/workspace',
        '',
      ].join('\n');
      const exempt = ` ${process.pid} ${macStart} node\n ${successor} ${macStart} node\n`;
      state.ps = exempt + ` ${reader} ${macStart} node /outside\n`;
      expect(observed).not.toThrow();

      state.lsof += `p${reader}\nfcwd\nn/workspace/linked worktree\n`;
      expect(observed).toThrow('task-dispatch-policy-live-reader');

      state.lsof = '';
      state.ps = exempt + ` ${reader} ${macStart} node /workspace/fixture.mjs\n`;
      expect(observed).toThrow('task-dispatch-policy-live-reader');

      state.psError = new Error('ps timed out');
      expect(observed).toThrow(state.psError);
    });
  });

  it('checks the macOS Worker registration scope and changes since startup', () => {
    const { root, workspace } = controlFixture();
    const settings = join(root, 'worker.json');
    const registration = join(root, 'external.json');
    fs.writeFileSync(settings, JSON.stringify({ projects: [{ file: registration }] }));
    fs.writeFileSync(registration, JSON.stringify({ registration: { workspaceRoot: workspace } }));
    const second = BigInt(Date.parse(macStart)) * 1_000_000n;
    let changed = second;
    const stat = vi.spyOn(fs, 'lstatSync').mockImplementation(((
      path: string,
      ...args: unknown[]
    ) => {
      const result = Reflect.apply(realFs.lstatSync, fs, [path, ...args]) as fs.Stats;
      return path === settings || path === registration
        ? Object.assign(result, { ctimeNs: changed - 1n, mtimeNs: changed })
        : result;
    }) as typeof fs.lstatSync);
    try {
      macOS((state) => {
        const reader = process.pid + 2;
        state.ps = ` ${reader} ${macStart} node /fixtures/examples/temporal-host/worker.mjs --run "${root}"\n`;
        const observed = () => assertNoUnretiredDispatchReader([workspace], 0);
        expect(observed).toThrow('task-dispatch-policy-live-reader');
        fs.writeFileSync(
          registration,
          JSON.stringify({ registration: { workspaceRoot: '/outside' } }),
        );
        expect(observed).not.toThrow();
        const refused = 'task-dispatch-policy-reader-observer';
        const start = second / 1000n + 209722n;
        state.precise = String(start) + '\n';
        changed = start * 1000n - 1n;
        expect(observed).not.toThrow();
        changed = start * 1000n + 1n;
        expect(observed).toThrow(refused);
        changed = second + 208000000n;
        for (const invalid of ['bad', String(start + 1000000n), new Error('unavailable')]) {
          state.precise = invalid;
          expect(observed).toThrow(refused);
        }
        state.precise = String(start);
        const now = vi.spyOn(Date, 'now').mockReturnValue(Number(second / 1000000n) + 209);
        try {
          expect(observed).toThrow(refused);
        } finally {
          now.mockRestore();
        }
        state.ps = state.ps.replace(macStart, 'Wed Xxx  2 09:00:00 2020');
        expect(observed).toThrow(refused);
        state.ps = state.ps.replace('Wed Xxx  2 09:00:00 2020', macStart);
        changed = second + 1000000000n;
        expect(observed).toThrow(refused);
      });
    } finally {
      stat.mockRestore();
    }
  });
});
