import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { captureTurnUsage } from '../../src/adapters/codex/taskTokenUsage.js';

import { parseTurnUsage, taskTokenUsage } from '../../src/policy/taskTokenUsage.js';

const meta = { type: 'session_meta', payload: { id: 's' } };
const event = (type: string, turn_id = 't') => ({ type: 'event_msg', payload: { type, turn_id } });
const start = event('task_started');
const end = event('task_complete');
const counts = (input_tokens = 10, cached_input_tokens = 2, output_tokens = 3) => ({
  input_tokens,
  cached_input_tokens,
  output_tokens,
  reasoning_output_tokens: 1,
});
const response = (
  response_id = 'r',
  usage = counts(),
  thread_token_usage = usage,
  turn_id = 't',
) => ({
  type: 'token_usage_record',
  payload: { thread_id: 's', session_id: 's', turn_id, response_id, usage, thread_token_usage },
});
const cumulative = (total_token_usage = counts()) => ({
  type: 'event_msg',
  payload: { type: 'token_count', info: { total_token_usage } },
});
const entry = { id: 'r', input: 10, cached: 2, output: 3 };
const missing = { session: 's', turn: 't', entries: [], complete: false };
type Row = Record<string, unknown>;
const capture = (...rows: Row[]) => captureTurnUsage(rows, 's', 't');
const within = (...rows: Row[]) => capture(meta, start, ...rows, end);

describe('usage in a confirmed Codex turn', () => {
  it('counts each primary response once, including compaction, without adding overlapping event totals', () => {
    expect(
      within(
        response(),
        cumulative(),
        response(),
        { type: 'compacted' },
        response('next', counts(4, 0, 1), counts(14, 2, 4)),
        cumulative(),
      ),
    ).toEqual({
      session: 's',
      turn: 't',
      entries: [entry, { id: 'next', input: 4, cached: 0, output: 1 }],
      complete: true,
    });
  });
  it('uses explicit response ownership, including when no event markers were retained', () => {
    expect(
      capture(
        meta,
        response('old', counts(), counts(), 'old'),
        response('r', counts(), counts(20, 4, 6)),
      ),
    ).toEqual({ ...missing, entries: [entry], complete: true });
  });
  it('ignores a replayed prior response while checking the current thread total', () => {
    const old = response('old', counts(), counts(), 'old');
    expect(
      capture(
        meta,
        event('task_started', 'old'),
        old,
        event('task_complete', 'old'),
        start,
        old,
        response('r', counts(), counts(20, 4, 6)),
        end,
      ),
    ).toEqual({ ...missing, entries: [entry], complete: true });
  });
  it('preserves measured zero and ignores later turns outside the confirmed range', () => {
    expect(capture(meta, start, response('z', counts(0, 0, 0)), end, response('z'))).toEqual({
      ...missing,
      entries: [{ id: 'z', input: 0, cached: 0, output: 0 }],
      complete: true,
    });
  });
  it('drops conflicting IDs permanently and keeps independent measurements', () => {
    expect(within(response(), response('r', counts(12)), response(), response('other'))).toEqual({
      ...missing,
      conflictIds: ['r'],
      entries: [{ ...entry, id: 'other' }],
    });
    expect(capture(meta, response('r', counts(), counts(), 'old'), start, response(), end)).toEqual(
      { ...missing, conflictIds: ['r'] },
    );
  });
  it('marks conflicting cross-turn IDs even when an unframed journal lists the current turn first', () => {
    expect(capture(meta, response(), response('r', counts(), counts(20, 4, 6), 'other'))).toEqual({
      ...missing,
      conflictIds: ['r'],
    });
  });
  it('keeps partial response evidence without filling gaps from event totals', () => {
    expect(within(response(), cumulative(counts(11)))).toEqual({ ...missing, entries: [entry] });
    expect(
      within({ ...response(), payload: { ...response().payload, thread_token_usage: undefined } }),
    ).toEqual({ ...missing, entries: [entry] });
    expect(within(response('r', counts(), counts(8)))).toEqual({ ...missing, entries: [entry] });
    expect(within(response(), cumulative(counts(10, 4)))).toEqual({ ...missing, entries: [entry] });
    expect(within(response(), cumulative(counts(10, 2, 6)))).toEqual({
      ...missing,
      entries: [entry],
    });
  });
  it.each([
    { session_id: 'wrong' },
    { thread_id: 'wrong' },
    { turn_id: '' },
    { response_id: ' ' },
    { response_id: 1 },
    { usage: null },
    { usage: counts(1, 2) },
    { usage: counts(-1, 0) },
    { usage: counts(3, 0, 1.5) },
    { usage: counts(Number.MAX_SAFE_INTEGER + 1) },
  ])('does not charge invalid response data %j', (change) => {
    expect(within({ ...response(), payload: { ...response().payload, ...change } })).toEqual(
      'response_id' in change ? missing : { ...missing, conflictIds: ['r'] },
    );
  });
  it('excludes foreign turns and refuses missing or ambiguous session and event bindings', () => {
    expect(within(response('r', counts(), counts(), 'other'))).toEqual({
      ...missing,
      conflictIds: ['r'],
    });
    expect(capture(meta, response(), start, end)).toEqual({ ...missing, conflictIds: ['r'] });
    for (const rows of [
      [],
      [start, response(), end],
      [{ ...meta, payload: { id: 'x' } }, response()],
      [meta, meta, response()],
      [meta, start, cumulative()],
      [meta, end, start],
      [meta, start, start, end],
      [meta, start, end, end],
      [meta, start, event('task_started', 'other'), cumulative(), end],
      [meta, start, event('task_aborted'), end],

      [meta, cumulative()],
      [meta, start, end],
      [response(), meta],

      [meta, event('task_started', 'other'), response(), event('task_complete', 'other')],
      [meta, start, { type: 'event_msg', payload: { type: { toString: null } } }, end],
    ])
      expect(capture(...rows)).toEqual(missing);
  });
  it('subtracts the preceding turn and labels distinct cumulative increases by source position and hash', () => {
    const rows = [
      meta,
      event('task_started', 'old'),
      cumulative(),
      event('task_complete', 'old'),
      start,
      cumulative(),
      cumulative(counts(20, 4, 6)),
      cumulative(counts(24, 4, 7)),
      end,
    ];
    const result = capture(...rows);
    const hash = (line: number) =>
      createHash('sha256')
        .update(JSON.stringify(rows[line - 1]))
        .digest('hex');
    expect(result).toEqual({
      ...missing,
      complete: true,
      entries: [
        { ...entry, id: '7:' + hash(7) },
        { id: '8:' + hash(8), input: 4, cached: 0, output: 1 },
      ],
    });
    expect(
      capture(
        ...rows,
        event('task_started', 'later'),
        response('later', counts(), counts(), 'later'),
      ),
    ).toEqual(result);
  });
  it('uses the first session baseline, ignores empty limit updates, and does not count repeated totals', () => {
    const empty = { type: 'event_msg', payload: { type: 'token_count', info: null } };
    expect(within(empty, cumulative(), cumulative())).toMatchObject({
      complete: true,
      entries: [{ input: 10, cached: 2, output: 3 }],
    });
    expect(within(empty)).toEqual(missing);
    expect(capture(meta, cumulative(), start, cumulative(), end)).toEqual(missing);
    expect(capture(meta, empty, cumulative(counts(-1)), start, cumulative(), end)).toEqual(missing);
  });
  it('never attributes a previous unmeasured turn to the current turn', () => {
    const prefix = [meta, event('task_started', 'old'), event('task_complete', 'old'), start];
    expect(capture(...prefix, cumulative(), end)).toEqual(missing);
    expect(capture(...prefix, cumulative(), cumulative(counts(14, 2, 4)), end)).toMatchObject({
      complete: false,
      entries: [{ input: 4, cached: 0, output: 1 }],
    });
  });
  it('does not use a repeated cumulative snapshot as evidence for an unmeasured prior turn', () => {
    expect(
      capture(
        meta,
        event('task_started', 'first'),
        cumulative(),
        event('task_complete', 'first'),
        event('task_started', 'old'),
        cumulative(),
        event('task_complete', 'old'),
        start,
        cumulative(counts(20, 4, 6)),
        end,
      ),
    ).toEqual(missing);
  });
  it('keeps attributable deltas despite a malformed intervening event', () => {
    expect(
      within(cumulative(), cumulative(counts(-1)), cumulative(counts(14, 2, 4))),
    ).toMatchObject({
      complete: false,
      entries: [
        { input: 10, cached: 2, output: 3 },
        { input: 4, cached: 0, output: 1 },
      ],
    });
  });
  it('does not inflate the first delta from a regressed earlier baseline', () => {
    expect(
      capture(meta, cumulative(), cumulative(counts(4)), start, cumulative(counts(12)), end),
    ).toEqual(missing);
  });
  it('rejects regressing counters, impossible cache deltas and invalid event measurements', () => {
    for (const total of [counts(5), counts(11, 1), counts(11, 4), counts(11, 2, 1)])
      expect(within(cumulative(), cumulative(total))).toEqual(missing);
    expect(within(cumulative(counts(2, 3)))).toEqual(missing);
    expect(
      within({ ...cumulative(), payload: { ...cumulative().payload, turn_id: 'other' } }),
    ).toEqual(missing);
    expect(within({ type: 'event_msg', payload: { type: 'token_count' } })).toEqual(missing);
  });
});

it.each([[response('r', counts(12), counts(12), 'old')], [response(), response('r', counts(12))]])(
  'revokes an earlier receipt when a later journal prefix exposes a conflict %#',
  (...changes) => {
    const old = [
      meta,
      event('task_started', 'old'),
      response('r', counts(), counts(), 'old'),
      event('task_complete', 'old'),
    ];
    const earlier = captureTurnUsage(old, 's', 'old');
    expect(earlier.complete).toBe(true);
    const later = capture(...old, start, ...changes, response('s', counts(4, 0, 1)), end);
    expect(later.conflictIds).toEqual(['r']);
    const samples = [earlier, later].map((usage, attempt) => ({
      attempt,
      stage: 'execution' as const,
      usage: parseTurnUsage(usage),
    }));
    const result = taskTokenUsage(samples, []);
    expect(result).toEqual(taskTokenUsage(samples.reverse(), []));
    expect(result).toMatchObject({
      complete: false,
      total: { total: 5 },
      attempts: [{ total: null }, { total: { total: 5 } }],
    });
    expect(result.gaps).toContain('token-usage-conflict');
  },
);
