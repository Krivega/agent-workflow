import type { TurnUsage } from '../../contracts/taskTokenUsage.js';
import { digest } from '../artifacts/files.js';

type Row = Record<string, unknown>;
type Counts = Omit<TurnUsage['entries'][number], 'id'>;
const boundaries = new Set<unknown>([
  'task_started',
  'task_complete',
  'task_aborted',
  'turn_aborted',
]);
const zero = { input: 0, cached: 0, output: 0 };

function fields(value: unknown): Row {
  return value !== null && typeof value === 'object' ? (value as Row) : {};
}

function valid(value: Counts) {
  return (
    Object.values(value).every((n) => Number.isSafeInteger(n) && n >= 0) &&
    value.cached <= value.input
  );
}

function counters(value: unknown): Counts | null {
  const raw = fields(value);
  const counts = {
    input: raw.input_tokens as number,
    cached: raw.cached_input_tokens as number,
    output: raw.output_tokens as number,
  };
  return valid(counts) ? counts : null;
}

function equal(a: Counts | null, b: Counts) {
  return a !== null && a.input === b.input && a.cached === b.cached && a.output === b.output;
}

function event(row: Row) {
  return row.type === 'event_msg' ? fields(row.payload) : {};
}

function total(event: Row) {
  return counters(fields(event.info).total_token_usage);
}

function responses(rows: readonly Row[], start: number, result: TurnUsage) {
  const preceding = new Map<string, { turn: string; counts: Counts }>();
  const current = new Map<string, Counts>();
  const conflicts = new Set<string>();
  const sum = { ...zero };
  let complete = true;
  for (const [index, row] of rows.entries()) {
    if (row.type !== 'token_usage_record') continue;
    const payload = fields(row.payload);
    const id = payload.response_id;
    if (typeof id !== 'string' || !id.trim()) {
      complete = false;
      continue;
    }
    const usage = counters(payload.usage);
    const turn = payload.turn_id;
    if (
      payload.session_id !== result.session ||
      payload.thread_id !== result.session ||
      typeof turn !== 'string' ||
      !turn.trim() ||
      usage === null
    ) {
      conflicts.add(id);
      continue;
    }
    const own = turn === result.turn;
    const earlier = preceding.get(id);
    if (earlier?.turn === turn && equal(earlier.counts, usage)) continue;
    const withinTurn = index > start;
    if (start >= 0 && own !== withinTurn) {
      conflicts.add(id);
      continue;
    }
    if (own) {
      const previous = current.get(id);
      if (previous) {
        if (!equal(previous, usage)) conflicts.add(id);
        continue;
      }
      if (earlier) conflicts.add(id);
      current.set(id, usage);
    } else {
      if (earlier || current.has(id)) conflicts.add(id);
      preceding.set(id, { turn, counts: usage });
    }
    sum.input += usage.input;
    sum.cached += usage.cached;
    sum.output += usage.output;
    if (!equal(counters(payload.thread_token_usage), sum)) complete = false;
  }
  // Compaction can add responses omitted by token_count. Never fill a gap by summing both formats.
  for (const row of rows) {
    const item = event(row);
    if (item.type !== 'token_count' || item.info === null) continue;
    const value = total(item);
    if (!value || value.input > sum.input || value.cached > sum.cached || value.output > sum.output)
      complete = false;
  }
  for (const [id, entry] of current) {
    if (!conflicts.has(id)) result.entries.push({ id, ...entry });
  }
  // A later journal prefix can invalidate a response already stored by a previous turn.
  if (conflicts.size) result.conflictIds = [...conflicts].sort();
  result.complete = complete && conflicts.size === 0 && result.entries.length > 0;
  return result;
}

function difference(value: Counts, previous: Counts) {
  return {
    input: value.input - previous.input,
    cached: value.cached - previous.cached,
    output: value.output - previous.output,
  };
}

function cumulative(rows: readonly Row[], start: number, result: TurnUsage) {
  // A previous turn without a final reading makes the first increase unattributable.
  let last: Counts = zero;
  let measured = true;
  for (let index = 0; index < start; index++) {
    const item = event(rows[index]!);
    if (item.type === 'task_started') measured = false;
    if (item.type !== 'token_count' || item.info === null) continue;
    const value = total(item);
    if (!value) measured = false;
    else if (!equal(value, last)) {
      if (!valid(difference(value, last))) return result;
      measured = true;
      last = value;
    }
  }
  let previous: Counts | null = measured ? last : null;
  let complete = measured;
  const entries: TurnUsage['entries'] = [];
  for (let index = start + 1; index < rows.length; index++) {
    const row = rows[index]!;
    const item = event(row);
    if (item.type !== 'token_count' || item.info === null) continue;
    if (item.turn_id !== undefined && item.turn_id !== result.turn) return result;
    const value = total(item);
    if (!value) {
      complete = false;
      continue;
    }
    if (previous && !equal(value, previous)) {
      const delta = difference(value, previous);
      if (!valid(delta)) return result;
      entries.push({ id: index + 1 + ':' + digest(JSON.stringify(row)), ...delta });
    }
    previous = value;
  }
  return { ...result, entries, complete: complete && entries.length > 0 };
}

/** The caller has confirmed the turn. Only matching primary journal records may supply its usage. */
export function captureTurnUsage(
  records: readonly Row[],
  session: string,
  turn: string,
): TurnUsage {
  const missing: TurnUsage = { session, turn, entries: [], complete: false };
  const headers = records.filter((row) => row.type === 'session_meta');
  if (
    headers.length !== 1 ||
    headers[0] !== records[0] ||
    fields(headers[0]!.payload).id !== session ||
    !session.trim() ||
    !turn.trim()
  )
    return missing;
  const markers = records.flatMap((row, index) => {
    const item = event(row);
    return boundaries.has(item.type) ? [{ index, type: item.type, turn: item.turn_id }] : [];
  });
  if (!markers.length) return responses(records, -1, missing);
  const own = markers.filter((item) => item.turn === turn);
  if (own.length !== 2) return missing;
  const start = own[0]!,
    end = own[1]!;
  if (
    start.type !== 'task_started' ||
    end.type !== 'task_complete' ||
    markers.indexOf(end) !== markers.indexOf(start) + 1
  )
    return missing;
  const rows = records.slice(0, end.index + 1);
  if (rows.some((row) => row.type === 'token_usage_record'))
    return responses(rows, start.index, missing);
  return cumulative(rows, start.index, missing);
}
