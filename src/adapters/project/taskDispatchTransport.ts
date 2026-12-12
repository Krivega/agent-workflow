import { checkServerIdentity } from 'node:tls';
import { execFileSync } from 'node:child_process';
import { request } from 'node:https';
import { isAbsolute } from 'node:path';
import { lstatSync } from 'node:fs';
import { readPrivateFile } from '../artifacts/files.js';
import { exactFields, object, requireContract, text } from '../../contracts/project.js';
import {
  taskDispatchRoles,
  type PrivateTlsFiles,
  type TaskDispatchEndpoint,
  type TaskDispatchRole,
} from '../../contracts/preparation.js';

export function dispatchFingerprint(value: unknown) {
  const fingerprint = text(value);
  requireContract(/^[a-f0-9]{64}$/u.test(fingerprint), 'task-dispatch-fingerprint');
  return fingerprint;
}

export function parseTaskDispatchEndpoint(value: unknown): TaskDispatchEndpoint {
  const row = object(value);
  exactFields(row, [
    'url',
    'ca',
    'cert',
    'key',
    'serverFingerprint',
    ...(Object.hasOwn(row, 'roleQueues') ? ['roleQueues'] : []),
  ]);
  const url = new URL(text(row.url));
  requireContract(
    url.protocol === 'https:' &&
      url.pathname === '/' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    'task-dispatch-endpoint',
  );
  const roleQueues = row.roleQueues === undefined ? undefined : object(row.roleQueues);
  requireContract(
    roleQueues === undefined ||
      Object.keys(roleQueues).every((key) => taskDispatchRoles.includes(key as TaskDispatchRole)),
    'task-dispatch-role-queues',
  );
  return {
    url: url.href,
    ca: text(row.ca),
    cert: text(row.cert),
    key: text(row.key),
    serverFingerprint: dispatchFingerprint(row.serverFingerprint),
    ...(roleQueues === undefined
      ? {}
      : {
          roleQueues: Object.fromEntries(
            Object.entries(roleQueues).map(([role, queue]) => [role, text(queue)]),
          ),
        }),
  };
}

export function taskDispatchWorkflowType(workflowType: string) {
  if (workflowType === 'PreparationWorkflow' || workflowType === 'LocalTaskWorkflow')
    return workflowType;
  requireContract(
    taskDispatchRoles.includes(workflowType as TaskDispatchRole),
    'task-dispatch-role',
  );
  return workflowType as TaskDispatchRole;
}

export function dispatchQueue(
  endpoint: TaskDispatchEndpoint | undefined,
  primaryQueue: string,
  workflowType: string,
) {
  const type = taskDispatchWorkflowType(workflowType);
  if (type === 'PreparationWorkflow' || type === 'LocalTaskWorkflow') return primaryQueue;
  const queue = endpoint?.roleQueues?.[type];
  requireContract(queue !== undefined && queue !== primaryQueue, 'task-dispatch-role-queue');
  return queue;
}

export function parsePrivateTlsFiles(value: unknown): PrivateTlsFiles {
  const row = object(value);
  exactFields(row, ['ca', 'cert', 'key']);
  return { ca: text(row.ca), cert: text(row.cert), key: text(row.key) };
}

export function readDispatchTls(files: PrivateTlsFiles) {
  const stat = lstatSync(files.key);
  requireContract(
    [files.ca, files.cert, files.key].every(isAbsolute) &&
      stat.isFile() &&
      stat.nlink === 1 &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o077) === 0,
    'task-dispatch-key-private',
  );
  return {
    ca: readPrivateFile(files.ca),
    cert: readPrivateFile(files.cert),
    key: readPrivateFile(files.key),
  };
}

export function temporalClientTls(files: PrivateTlsFiles) {
  const { ca, cert, key } = readDispatchTls(files);
  return { serverRootCACertificate: ca, clientCertPair: { crt: cert, key } };
}

export const dispatchBodyLimit = 1024 * 1024;

export function authenticatedTaskDispatch(endpoint: TaskDispatchEndpoint) {
  const tls = readDispatchTls(endpoint);
  return function call<T>(action: string, value: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const bytes = Buffer.from(JSON.stringify(value));
      requireContract(bytes.length <= dispatchBodyLimit, 'task-dispatch-request-size');
      const req = request(
        new URL(action, endpoint.url),
        {
          ...tls,
          method: 'POST',
          agent: false,
          headers: { 'content-type': 'application/json', 'content-length': bytes.length },
          checkServerIdentity(host, certificate) {
            const invalid = checkServerIdentity(host, certificate);
            if (invalid !== undefined) return invalid;
            if (
              certificate.fingerprint256.replaceAll(':', '').toLowerCase() !==
              endpoint.serverFingerprint
            )
              return new Error('task-dispatch-server-identity');
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('error', reject);
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > dispatchBodyLimit)
              response.destroy(new Error('task-dispatch-response-size'));
            else chunks.push(chunk);
          });
          response.on('end', () => {
            try {
              const result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
              if (response.statusCode !== 200) {
                const reason = object(result).error;
                requireContract(
                  typeof reason === 'string' && /^task-[a-z0-9-]+$/u.test(reason),
                  'task-dispatch-unknown',
                );
                throw new Error(reason);
              }
              resolve(result as T);
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      const deadline = setTimeout(() => req.destroy(new Error('task-dispatch-timeout')), 5000);
      deadline.unref();
      req.once('close', () => clearTimeout(deadline));
      req.on('error', reject);
      req.end(bytes);
    });
  };
}

// Fixed release-owned bridge for the synchronous v1 SDK contract.
export function reserveThroughTaskDispatch(endpoint: TaskDispatchEndpoint, value: unknown) {
  const bridge = `
    import { readFileSync } from 'node:fs';
    import { authenticatedTaskDispatch, parseTaskDispatchEndpoint } from ${JSON.stringify(import.meta.url)};
    const { endpoint, value } = JSON.parse(readFileSync(0, 'utf8'));
    try {
      const receipt = await authenticatedTaskDispatch(parseTaskDispatchEndpoint(endpoint))('reserve', value);
      process.stdout.write(JSON.stringify({ receipt }));
    } catch (error) {
      if (error instanceof Error && /^task-[a-z0-9-]+$/.test(error.message))
        process.stdout.write(JSON.stringify({ error: error.message }));
      else process.exitCode = 1;
    }`;
  let result: Record<string, unknown>;
  try {
    result = object(
      JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '--eval', bridge], {
          env: {},
          input: JSON.stringify({ endpoint, value }),
          timeout: 6500,
          maxBuffer: dispatchBodyLimit,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'ignore'],
        }),
      ),
    );
  } catch {
    throw new Error('task-dispatch-reservation-unknown');
  }
  if (typeof result.error === 'string') throw new Error(result.error);
  exactFields(result, ['receipt']);
  return result.receipt;
}
