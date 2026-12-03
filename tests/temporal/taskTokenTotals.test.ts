import { expect, it } from 'vitest';
import type { UsageSample, UsageStage } from '../../src/contracts/taskTokenUsage.js';
import { parseTurnUsage, taskTokenUsage } from '../../src/policy/taskTokenUsage.js';

function sample(attempt: number, stage: UsageStage, total: number): UsageSample {
  return {
    attempt,
    stage,
    usage: {
      session: 'private-' + stage,
      turn: 'private-turn-' + attempt,
      complete: true,
      entries: [{ id: 'private-response-' + attempt, input: total - 10, cached: 5, output: 10 }],
    },
  };
}

const first = [
  sample(0, 'planning', 100),
  sample(0, 'execution', 200),
  sample(0, 'acceptance', 50),
];
const retry = sample(1, 'execution', 80);

it('counts cached input once and reports stages, attempts and retry contribution deterministically', () => {
  const report = taskTokenUsage([...first, retry], []);
  expect(report).toEqual(
    taskTokenUsage([retry, ...first, retry, { ...first[0]!, attempt: 1 }], []),
  );
  expect(report).toMatchObject({
    complete: true,
    gaps: [],
    total: { input: 390, cached: 20, output: 40, total: 430 },
    retries: { input: 70, cached: 5, output: 10, total: 80 },
    stages: { planning: { total: 100 }, execution: { total: 280 }, acceptance: { total: 50 } },
    attempts: [
      { attempt: 0, total: { total: 350 }, stages: { execution: { total: 200 } } },
      {
        attempt: 1,
        total: { total: 80 },
        stages: { planning: null, execution: { total: 80 }, acceptance: null },
      },
    ],
  });
  expect(JSON.stringify(report)).not.toContain('private');
});

it('retains measured amounts and reports an unmeasured turn and a caller gap', () => {
  const missing = sample(0, 'acceptance', 50);
  missing.usage.entries = [];
  const partial = sample(0, 'execution', 200);
  partial.usage.complete = false;
  const report = taskTokenUsage([first[0]!, partial, missing, retry], ['held', 'held']);
  expect(report).toMatchObject({
    complete: false,
    gaps: ['held', 'token-usage-incomplete:0:acceptance', 'token-usage-incomplete:0:execution'],
    total: { total: 380 },
    retries: { total: 80 },
    stages: { acceptance: null },
  });
});

it('distinguishes absent legacy measurements from confirmed zero', () => {
  expect(taskTokenUsage([], [])).toEqual({
    complete: false,
    gaps: ['token-usage-missing'],
    total: null,
    retries: null,
    stages: { planning: null, execution: null, acceptance: null },
    attempts: [],
  });
  const zero = sample(0, 'planning', 0);
  zero.usage.entries = [{ id: 'zero', input: 0, cached: 0, output: 0 }];
  expect(taskTokenUsage([zero], [])).toMatchObject({
    complete: true,
    total: { total: 0 },
    retries: { total: 0 },
  });
});

it('removes a conflicting response permanently but keeps other known responses', () => {
  const conflict = sample(0, 'execution', 201);
  const report = taskTokenUsage([...first, conflict, first[1]!], []);
  expect(report).toEqual(taskTokenUsage([conflict, ...first], []));
  expect(report).toMatchObject({
    complete: false,
    gaps: ['token-usage-conflict'],
    total: { total: 150 },
    retries: null,
    stages: { execution: null },
  });
  const relabelled = { ...retry, stage: 'planning' as const };
  expect(taskTokenUsage([retry, relabelled], []).total).toBeNull();
  const otherTurn = { ...retry, usage: { ...retry.usage, turn: 'different' } };
  expect(taskTokenUsage([retry, otherTurn], []).total).toBeNull();
});

it('keeps independent sessions even when their response IDs coincide', () => {
  const second = { ...retry, usage: { ...retry.usage, session: 'another-session' } };
  expect(taskTokenUsage([retry, second], [])).toMatchObject({
    complete: true,
    total: { total: 160 },
    retries: { total: 160 },
  });
});

it('does not publish rounded totals on overflow', () => {
  const large = sample(0, 'planning', 100);
  large.usage.entries[0]!.input = Number.MAX_SAFE_INTEGER - 10;
  const result = taskTokenUsage([large, retry], []);
  expect(result).toMatchObject({
    complete: false,
    gaps: ['token-usage-overflow'],
    total: null,
    retries: { total: 80 },
    stages: { planning: { total: Number.MAX_SAFE_INTEGER } },
  });
});

it('validates the retained turn before exposing any counts', () => {
  const usage = retry.usage;
  expect(parseTurnUsage(usage)).toEqual(usage);
  for (const change of [
    { session: '' },
    { turn: ' ' },
    { complete: 1 },
    { entries: null },
    { extra: 'private' },
  ])
    expect(() => parseTurnUsage({ ...usage, ...change })).toThrow();
  for (const change of [
    { id: '' },
    { cached: 71 },
    { input: -1 },
    { output: 1.5 },
    { input: Number.MAX_SAFE_INTEGER + 1 },
    { output: '1' },
    { extra: 'private' },
  ])
    expect(() =>
      parseTurnUsage({ ...usage, entries: [{ ...usage.entries[0], ...change }] }),
    ).toThrow();
});

it('limits persisted exclusions to their session even with no other readings', () => {
  const row = sample(1, 'execution', 20);
  row.usage = parseTurnUsage({
    ...row.usage,
    entries: [],
    complete: false,
    conflictIds: ['private-response-0'],
  });
  expect(taskTokenUsage([row, ...first], [], [2])).toMatchObject({
    total: { total: 150 },
    attempts: [{ attempt: 0 }, { attempt: 1 }, { attempt: 2, total: null }],
  });
});
it('validates persisted response exclusions', () => {
  const row = { ...retry.usage, complete: false };
  for (const conflictIds of [null, 'x', [' '], ['a', 'a'], []])
    expect(() => parseTurnUsage({ ...row, conflictIds })).toThrow();
  expect(() => parseTurnUsage({ ...retry.usage, conflictIds: ['x'] })).toThrow();
});
