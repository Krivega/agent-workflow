import { exactFields, object, requireContract, text } from '../contracts/project.js';
import type {
  TaskTokenUsage,
  TokenTotals,
  TurnUsage,
  UsageSample,
  UsageStage,
} from '../contracts/taskTokenUsage.js';

function key(value: unknown) {
  const id = text(value);
  requireContract(id.trim().length > 0, 'token-usage-id');
  return id;
}

function count(value: unknown) {
  requireContract(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    'token-usage-counter',
  );
  return value;
}

export function parseTurnUsage(value: unknown): TurnUsage {
  const row = object(value);
  const optional = 'conflictIds' in row ? ['conflictIds'] : [];
  exactFields(row, ['session', 'turn', 'complete', 'entries', ...optional]);
  let conflictIds: string[] | undefined;
  if ('conflictIds' in row) {
    requireContract(
      row.complete === false && Array.isArray(row.conflictIds),
      'token-usage-conflicts',
    );
    conflictIds = row.conflictIds.map(key);
    requireContract(
      conflictIds.length > 0 && new Set(conflictIds).size === conflictIds.length,
      'token-usage-conflicts',
    );
  }
  requireContract(
    typeof row.complete === 'boolean' && Array.isArray(row.entries),
    'token-usage-turn',
  );
  return {
    ...(conflictIds && { conflictIds }),
    session: key(row.session),
    turn: key(row.turn),
    complete: row.complete,
    entries: row.entries.map((raw) => {
      const entry = object(raw);
      exactFields(entry, ['id', 'input', 'cached', 'output']);
      const input = count(entry.input),
        cached = count(entry.cached);
      requireContract(cached <= input, 'token-usage-cached');
      return { id: key(entry.id), input, cached, output: count(entry.output) };
    }),
  };
}

type Response = TurnUsage['entries'][number] &
  Pick<UsageSample, 'attempt' | 'stage'> & { turn: string };

const zero = (): TokenTotals => ({ input: 0, cached: 0, output: 0, total: 0 });

/** Callers supply public gap codes for expected turns that have no retained receipt. */
export function taskTokenUsage(
  samples: readonly UsageSample[],
  gaps: readonly string[],
  knownAttempts: Iterable<number> = [],
): TaskTokenUsage {
  const missing = new Set(gaps);
  const unique = new Map<string, Response | null>();
  const attempts = new Map<number, Response[]>();
  for (const attempt of knownAttempts) attempts.set(attempt, []);
  for (const { attempt, stage, usage } of samples) {
    if (!attempts.has(attempt)) attempts.set(attempt, []);
    if (!usage.complete || !usage.entries.length)
      missing.add('token-usage-incomplete:' + attempt + ':' + stage);
    for (const id of usage.conflictIds ?? []) {
      unique.set(JSON.stringify([usage.session, id]), null);
      missing.add('token-usage-conflict');
    }
    for (const entry of usage.entries) {
      const id = JSON.stringify([usage.session, entry.id]);
      const prior = unique.get(id);
      if (prior === undefined) {
        unique.set(id, { ...entry, attempt, stage, turn: usage.turn });
      } else if (prior !== null) {
        if (
          prior.turn !== usage.turn ||
          prior.stage !== stage ||
          prior.input !== entry.input ||
          prior.cached !== entry.cached ||
          prior.output !== entry.output
        ) {
          unique.set(id, null);
          missing.add('token-usage-conflict');
        } else {
          // Reusing a confirmed response in a later attempt consumes no new tokens.
          prior.attempt = Math.min(prior.attempt, attempt);
        }
      }
    }
  }
  const responses = [...unique.values()].filter((row) => row !== null);
  if (!responses.length) missing.add('token-usage-missing');
  for (const row of responses) attempts.get(row.attempt)!.push(row);

  function sum(rows: Response[]): TokenTotals | null {
    if (!rows.length) return null;
    const result = zero();
    for (const row of rows) {
      result.input += row.input;
      result.cached += row.cached;
      result.output += row.output;
    }
    result.total = result.input + result.output;
    if (!Number.isSafeInteger(result.total)) {
      missing.add('token-usage-overflow');
      return null;
    }
    return result;
  }
  function breakdown(rows: Response[]) {
    const stage = (name: UsageStage) => sum(rows.filter((row) => row.stage === name));
    return {
      total: sum(rows),
      stages: {
        planning: stage('planning'),
        execution: stage('execution'),
        acceptance: stage('acceptance'),
      },
    };
  }
  const overall = breakdown(responses);
  const byAttempt = [...attempts]
    .sort(([a], [b]) => a - b)
    .map(([attempt, rows]) => ({ attempt, ...breakdown(rows) }));
  const retries = sum(responses.filter((row) => row.attempt > 0));
  const complete = missing.size === 0;
  return {
    complete,
    gaps: [...missing].sort(),
    ...overall,
    retries: retries ?? (complete ? zero() : null),
    attempts: byAttempt,
  };
}
