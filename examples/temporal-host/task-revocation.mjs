// Source-tree example. The trusted launcher connects private, one-use pipes
// to the original chat. No sender settings or credentials belong here.
import { writeSync } from 'node:fs';
import { addAbortSignal } from 'node:stream';
import { Socket } from 'node:net';
import { requestStartRevocation } from '../../src/client/taskStartRevocationDelivery.ts';

try {
  const chunks = [];
  let size = 0;
  for await (const chunk of addAbortSignal(AbortSignal.timeout(30_000), process.stdin)) {
    size += chunk.length;
    if (size > 8192) throw new Error('request-too-large');
    chunks.push(chunk);
  }
  const request = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
  );
  const result = await requestStartRevocation(
    {
      input: new Socket({ fd: 4, readable: true, writable: false }),
      output: new Socket({ fd: 3, readable: false, writable: true }),
    },
    request,
    (message) => {
      const bytes = Buffer.from(message + '\n');
      return writeSync(1, bytes) === bytes.length;
    },
  );
  if (!result.shown) {
    process.exitCode = 2;
    process.stderr.write(
      'Локальный показ неполон. Итог операции ' + result.state + '. ' + result.message + '\n',
    );
  } else if (!['preview', 'accepted'].includes(result.state)) process.exitCode = 1;
} catch {
  process.stderr.write('Ответ не подтверждён. При отзыве сверьте то же сообщение без повтора.\n');
  process.exitCode = 1;
}
