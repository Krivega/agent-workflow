import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { NativeTaskPrimarySource } from '../adapters/codex/nativeTaskSource.js';
import { digest } from '../adapters/artifacts/files.js';
import { exactFields, object, requireContract } from '../contracts/project.js';
import { revocationMessage } from './taskStartRevocation.js';

// A fresh pair of private inherited pipes for one request. Only the trusted
// launcher binds the peer. The digest detects crossed replies, not authorship.
export type RevocationPipes = { input: Readable; output: Writable };
type Request =
  | { action: 'display' }
  | { action: 'deliver' | 'inspect'; revoke: string; source: NativeTaskPrimarySource };
type Reply = { state: 'preview' | 'accepted' | 'other' | 'unknown'; message: string };
const invalid = 'task-revocation-channel';

async function read(bytes: AsyncIterable<unknown>) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of bytes) {
    requireContract(chunk instanceof Uint8Array, invalid);
    size += chunk.length;
    requireContract(size <= 8192, invalid);
    chunks.push(Buffer.from(chunk));
  }
  const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  const value = object(JSON.parse(body) as unknown);
  requireContract(JSON.stringify(value) === body, invalid);
  return value;
}

export async function answerRevocation(
  { input, output }: RevocationPipes,
  answer: (request: Record<string, unknown>) => Reply | Promise<Reply>,
) {
  await pipeline(
    input,
    async function* (bytes) {
      const envelope = await read(bytes);
      exactFields(envelope, ['id', 'request']);
      const result = await answer(object(envelope.request));
      yield Buffer.from(JSON.stringify({ ref: digest(JSON.stringify(envelope)), ...result }));
    },
    output,
    { signal: AbortSignal.timeout(30_000) },
  );
}

// show acknowledges synchronous local presentation only. Even a broken
// observer must not veto a prohibition or cause a second delivery.
export async function requestStartRevocation(
  { input, output }: RevocationPipes,
  request: Request,
  show: (message: string) => boolean,
) {
  const envelope = { id: randomUUID(), request };
  const body = JSON.stringify(envelope);
  const display = request.action === 'display';
  const start = performance.now();
  const waiting = (elapsed = Math.floor(performance.now() - start), action?: string) =>
    request.action === 'inspect'
      ? revocationMessage(null, null, action) + ' Текущая сверка длится ' + elapsed + ' мс.'
      : revocationMessage(null, elapsed, action);
  let shown = true;
  function present(message: string) {
    try {
      if (show(message) !== true) shown = false;
    } catch {
      shown = false;
    }
  }
  if (!display) present(waiting(0));
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
  const timer = display ? undefined : setInterval(() => present(waiting()), 1000);
  let result: Reply;
  try {
    const [reply] = await Promise.all([
      pipeline(input, read, { signal }),
      pipeline([Buffer.from(body)], output, { signal }),
    ]);
    exactFields(reply, ['ref', 'state', 'message']);
    const { state, message } = reply;
    requireContract(
      reply.ref === digest(body) &&
        (state === 'preview' || state === 'accepted' || state === 'other' || state === 'unknown') &&
        (state === 'preview') === display &&
        typeof message === 'string' &&
        message.length > 0,
      invalid,
    );
    result = {
      state,
      message: state === 'unknown' ? waiting(undefined, message) : message,
    };
  } catch {
    result = {
      state: 'unknown',
      message: display
        ? 'Показ не подтверждён. Не запрашивайте согласие.'
        : waiting() +
          ' Ответ не подтверждён. Сверьте то же сообщение без повторной доставки. Остановка не подтверждена.',
    };
  } finally {
    clearInterval(timer);
    controller.abort();
  }
  present(result.message);
  return { ...result, shown };
}
