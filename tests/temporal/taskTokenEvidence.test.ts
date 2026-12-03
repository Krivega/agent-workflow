import { it, expect, vi, afterEach } from 'vitest';
import { preparedTaskCliFixture } from './preparedTaskCliFixture.js';
import { tokenEvidence } from './taskTokenEvidenceFixture.js';
import { readTaskTokenUsage } from '../../src/client/taskTokenEvidence.js';

import { finishedTask } from '../../src/client/localTaskResult.js';
import type { Client } from '@temporalio/client';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
async function fixture() {
  const human = 'Owner confirms';
  const f = await preparedTaskCliFixture(
    '# Task\n\n## Критерии приёмки\n\n- [ ] K1: Проверить вычисление\n- [ ] ' + human + '\n',
    human,
  );
  const { input, save, store } = f;
  const first = tokenEvidence(input, save);
  const held = save({
    kind: 'task-execution-held',
    input,
    progress: { phase: 'candidate-checks', records: first.records.slice(0, 3) },
  });
  const transition = save({
    kind: 'task-execution-continuation',
    admission: input.admission,
    input,
    held,
  });
  const next = { ...input, continuation: { attempt: 1, previous: transition } };
  const second = tokenEvidence(next, save);
  const read = (result = second.result(), history = [held], commands = [transition]) =>
    readTaskTokenUsage(store, input, { result, history, commands });
  const wrong = { ...input, startAdmission: first.planning.plan };
  return { f, input, save, store, first, second, held, next, read, wrong };
}

it('counts a linked attempt once even when repeated in history', async () => {
  const { read, second, held, first, next, save } = await fixture();
  const report = read();
  expect(report).toMatchObject({
    complete: true,
    total: { total: 90 },
    retries: { total: 60 },
    stages: { planning: { total: 20 }, execution: { total: 40 }, acceptance: { total: 30 } },
  });
  expect(read(second.result(), [held, held])).toEqual(report);
  expect(read(first.result(), [], [])).toMatchObject({ complete: true, total: { total: 60 } });
  expect(
    read(first.result([save({ ...first.writer, input: next }), ...first.records.slice(3)]), [], []),
  ).toMatchObject({ complete: false, total: { total: 30 } });
  expect(read(save({}), [], [])).toMatchObject({ complete: false, total: null });
  expect(
    read(
      first.result([
        save({ ...first.planning, complete: false }),
        save({ ...first.writer, tokenUsage: null }),
      ]),
      [],
      [],
    ),
  ).toMatchObject({ complete: false, total: { total: 10 } });

  expect(read(second.result(), [], [])).toEqual(report);
});
it('follows a human replan also retained in commands', async () => {
  const { save, input, first, next, read } = await fixture();
  const humanTransition = save({
    kind: 'task-human-execution-control',
    input,
    replan: true,
    next: { attempt: 1, admission: input.admission, startAdmission: input.startAdmission },
    context: { technical: first.technical },
  });
  const replanned = { ...next, continuation: { attempt: 1, previous: humanTransition } };
  const final = tokenEvidence(replanned, save);
  const paused = save({
    kind: 'task-human-execution-control',
    input: replanned,
    context: { technical: final.technical },
  });
  expect(read(final.result(), [], [humanTransition, paused])).toMatchObject({
    complete: true,
    total: { total: 120 },
    retries: { total: 60 },
  });
});
it('retains partial measurements on interruption', async () => {
  const { save, input, first, store } = await fixture();
  const early = save({
    kind: 'task-execution-held',
    input,
    progress: { phase: 'admitting', records: [] },
  });
  expect(readTaskTokenUsage(store, input, { history: [early], commands: [] })).toMatchObject({
    total: null,
    attempts: [{ attempt: 0, total: null }],
  });
  const interrupted = save({
    kind: 'task-execution-held',
    input,
    progress: { phase: 'writing', records: first.records.slice(0, 2) },
  });
  expect(readTaskTokenUsage(store, input, { history: [interrupted], commands: [] })).toMatchObject({
    complete: false,
    total: { total: 10 },
    gaps: ['token-usage-cancelled', 'token-usage-interrupted'],
  });
});
it('does not charge a reused review', async () => {
  const { first, save, read } = await fixture();
  const plan = {
    kind: 'reader-review-plan',
    input: first.planning.input,
    request: { phase: 'planning' },
    decisions: [{ action: 'reuse' }, { action: 'not-applicable' }],
  };
  const reused = save({ ...first.planning, plan: save(plan) });
  expect(read(first.result([reused, ...first.records.slice(2)]), [], [])).toMatchObject({
    complete: true,
    total: { total: 50 },
  });
});
it('rejects substitution of the admission at either end of a transition', async () => {
  const { read, wrong, save, next } = await fixture();
  expect(read(tokenEvidence(wrong, save).result(), [], [])).toMatchObject({
    complete: false,
    total: null,
  });
  expect(
    read(tokenEvidence({ ...next, startAdmission: wrong.startAdmission }, save).result(), [], []),
  ).toMatchObject({ complete: false, total: null });
});
it('marks the loss of a previous reader session', async () => {
  const { first, store, save, read } = await fixture();
  const original = first.planning.reports[0]!;
  const answer = JSON.parse(store.read(original.answer).toString()) as Record<string, unknown>;
  const restarted = save({
    ...first.planning,
    reports: [{ ...original, answer: save({ ...answer, attempt: 1 }) }],
  });
  expect(read(first.result([restarted, ...first.records.slice(2)]), [], [])).toMatchObject({
    complete: false,
    total: { total: 60 },
    gaps: ['token-usage-evidence:0:planning'],
  });
});
it('recovers cancellation evidence across ContinueAsNew only for the bound task', async () => {
  const { input, first, store, save, wrong, held } = await fixture();
  const checkpoint = {
    kind: 'task-human-checkpoint',
    schemaVersion: 2,
    initial: input,
    input,
    wait: { kind: 'human-gates' },
    technical: first.technical,
  };
  const cancel = (value: unknown) =>
    readTaskTokenUsage(store, input, { history: [], commands: [], checkpoint: save(value) });
  expect(cancel(checkpoint)).toMatchObject({
    complete: false,
    total: { total: 60 },
    gaps: ['token-usage-cancelled'],
  });
  expect(cancel({ ...checkpoint, initial: wrong })).toMatchObject({ complete: false, total: null });
  expect(cancel({ ...checkpoint, wait: { kind: 'execution-held', held } })).toMatchObject({
    complete: false,
    total: { total: 30 },
  });
});
it('retains undamaged turns and shows attempts without readings', async () => {
  const { save, first, read } = await fixture();
  const damaged = save({
    ...first.writer,
    tokenUsage: { schemaVersion: 1, turns: [null, ...first.writer.tokenUsage.turns.slice(1)] },
  });
  expect(read(first.result([damaged]), [], [])).toMatchObject({
    complete: false,
    total: { total: 18 },
  });
  expect(read(first.result([]), [], [])).toMatchObject({
    complete: false,
    total: null,
    attempts: [{ attempt: 0, total: null }],
  });
});
it('preserves the workflow outcome when the store disappears', async () => {
  const { f, first, held, input } = await fixture();
  const client = {
    workflow: {
      getHandle: () => ({
        result: () => ({
          status: 'done',
          history: [],
          commands: [],
          checkpoint: null,
          result: first.result(),
          projection: held,
        }),
      }),
    },
  } as unknown as Client;
  expect(
    await finishedTask(client, 'task', 'run', 'COMPLETED', {
      root: f.root + '/absent',
      initial: input,
    }),
  ).toMatchObject({ status: 'done', tokenUsage: { complete: false, total: null } });
});
