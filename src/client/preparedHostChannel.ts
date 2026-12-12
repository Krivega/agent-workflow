import { randomUUID } from 'node:crypto';
import { fstatSync } from 'node:fs';
import { Socket } from 'node:net';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { digest } from '../adapters/artifacts/files.js';
import type { ArtifactRef } from '../contracts/preparation.js';
import { exactFields, object, requireContract, text } from '../contracts/project.js';
import { controlRef } from '../policy/readerControl.js';

export type PreparedChatPipes = { input: Readable; output: Writable };
export type PreparedChatRequest = { workflowId: string; inputHash: string } & (
  { action: 'preview' } | { action: 'start'; previewDigest: string; templateApproval?: ArtifactRef }
);
export type PreparedChatResult = { workflowId: string } & (
  | {
      status: 'preview';
      previewDigest: string;
      approvalText: string;
      publicationText: string;
      revoke: string;
    }
  | { status: 'accepted'; runId: string; receipt: string }
  | { status: 'refused' | 'unknown'; reason: string }
);
const invalid = 'task-prepared-host-channel';
const hash = /^[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const limit = 1024 * 1024;

function parseRequest(value: unknown): PreparedChatRequest {
  const row = object(value);
  const workflowId = text(row.workflowId),
    inputHash = text(row.inputHash);
  requireContract(
    /^aw\/task\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(
      workflowId,
    ) && hash.test(inputHash),
    invalid,
  );
  const common = ['action', 'workflowId', 'inputHash'];
  if (row.action === 'preview') {
    exactFields(row, common);
    return { action: 'preview', workflowId, inputHash };
  }
  exactFields(row, [
    ...common,
    'previewDigest',
    ...(Object.hasOwn(row, 'templateApproval') ? ['templateApproval'] : []),
  ]);
  const previewDigest = text(row.previewDigest);
  requireContract(row.action === 'start' && hash.test(previewDigest), invalid);
  return {
    action: 'start',
    workflowId,
    inputHash,
    previewDigest,
    ...(row.templateApproval !== undefined && {
      templateApproval: controlRef(row.templateApproval),
    }),
  };
}

function parseResult(value: unknown, request: PreparedChatRequest): PreparedChatResult {
  const row = object(value);
  const { workflowId } = request;
  requireContract(row.workflowId === workflowId, invalid);
  if (row.status === 'preview') {
    exactFields(row, [
      'workflowId',
      'status',
      'previewDigest',
      'approvalText',
      'publicationText',
      'revoke',
    ]);
    const previewDigest = text(row.previewDigest),
      approvalText = text(row.approvalText),
      revoke = text(row.revoke);
    requireContract(
      request.action === 'preview' &&
        hash.test(previewDigest) &&
        typeof row.publicationText === 'string' &&
        row.publicationText.length > 0,
      invalid,
    );
    return {
      workflowId,
      status: 'preview',
      previewDigest,
      approvalText,
      publicationText: row.publicationText,
      revoke,
    };
  }
  if (row.status === 'accepted') {
    exactFields(row, ['workflowId', 'status', 'runId', 'receipt']);
    const runId = text(row.runId),
      receipt = text(row.receipt);
    requireContract(
      request.action === 'start' && uuid.test(runId) && /^[0-9]+-[a-f0-9]{64}$/u.test(receipt),
      invalid,
    );
    return { workflowId, status: 'accepted', runId, receipt };
  }
  exactFields(row, ['workflowId', 'status', 'reason']);
  const reason = text(row.reason);
  requireContract(
    (row.status === 'refused' || row.status === 'unknown') && /^[a-z][a-z0-9-]*$/u.test(reason),
    invalid,
  );
  return { workflowId, status: row.status, reason };
}

async function read(chunks: AsyncIterable<unknown>) {
  let size = 0;
  const bytes: Buffer[] = [];
  for await (const chunk of chunks) {
    requireContract(chunk instanceof Uint8Array, invalid);
    size += chunk.length;
    requireContract(size <= limit, invalid);
    bytes.push(Buffer.from(chunk));
  }
  const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(bytes));
  const value = object(JSON.parse(body) as unknown);
  requireContract(JSON.stringify(value) === body, invalid);
  return value;
}

// Only the trusted launcher supplies these descriptors. A reply hash binds one
// exchange; it does not establish a host identity or confer authority to start.
export function inheritedPreparedChatPipes(): PreparedChatPipes {
  try {
    const [input, output] = [fstatSync(3, { bigint: true }), fstatSync(4, { bigint: true })];
    requireContract(
      (input.isFIFO() || input.isSocket()) &&
        (output.isFIFO() || output.isSocket()) &&
        (input.dev !== output.dev || input.ino !== output.ino),
      invalid,
    );
    return {
      input: new Socket({ fd: 3, readable: true, writable: false }),
      output: new Socket({ fd: 4, readable: false, writable: true }),
    };
  } catch {
    throw new Error(invalid);
  }
}

export async function answerPreparedChat(
  { input, output }: PreparedChatPipes,
  answer: (request: PreparedChatRequest) => Promise<PreparedChatResult>,
) {
  await pipeline(
    input,
    async function* (chunks) {
      const envelope = await read(chunks);
      exactFields(envelope, ['id', 'request']);
      requireContract(uuid.test(text(envelope.id)), invalid);
      const request = parseRequest(envelope.request);
      const result = parseResult(await answer(request), request);
      const body = Buffer.from(JSON.stringify({ ref: digest(JSON.stringify(envelope)), result }));
      requireContract(body.length <= limit, invalid);
      yield body;
    },
    output,
    { signal: AbortSignal.timeout(120000) },
  );
}

async function exchangePreparedChat(
  { input, output }: PreparedChatPipes,
  request: PreparedChatRequest,
): Promise<PreparedChatResult> {
  const body = JSON.stringify({ id: randomUUID(), request });
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]);
  try {
    const [reply] = await Promise.all([
      pipeline(input, read, { signal }),
      pipeline([Buffer.from(body)], output, { signal }),
    ]);
    exactFields(reply, ['ref', 'result']);
    requireContract(reply.ref === digest(body), invalid);
    return parseResult(reply.result, request);
  } catch {
    return {
      workflowId: request.workflowId,
      status: request.action === 'start' ? 'unknown' : 'refused',
      reason: invalid,
    };
  } finally {
    controller.abort();
  }
}

export function requestPreparedChat(pipes: PreparedChatPipes, value: PreparedChatRequest) {
  return exchangePreparedChat(pipes, parseRequest(value));
}

export function requestInheritedPreparedChat(value: PreparedChatRequest) {
  const request = parseRequest(value);
  return exchangePreparedChat(inheritedPreparedChatPipes(), request);
}
