import { expect, it } from 'vitest';
import { revocationMessage } from '../../src/client/taskStartRevocation.js';

it('reports Workflow delivery and the exact number of independently stopped executors', () => {
  const members = [{ id: 'check', status: 'confirmed' as const }];
  const accepted = { acceptedAtMs: 1, delayMs: 0, mayHaveSent: true, startNonce: 'start' };
  const full = { status: 'confirmed' as const, executors: members };
  const ended = revocationMessage(
    { ...accepted, delivery: 'run-ended-after-admission', executors: full },
    null,
  );
  expect(ended).toContain('Исходный Run принял запрет и завершился.');
  expect(ended).toContain('1 из 1');
  const received = revocationMessage({ ...accepted, delivery: 'received', executors: full }, null);
  expect(received).toContain('Temporal записал запрет');
  const unidentified = revocationMessage(
    { ...accepted, executors: { status: 'unknown', executors: [] } },
    null,
  );
  expect(unidentified).toContain('Состав исполнителей не подтверждён.');
  expect(unidentified).toContain('Удерживайте новые действия.');
});
