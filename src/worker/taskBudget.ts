import { mkdirSync, rmdirSync, existsSync, lstatSync, realpathSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import type { ArtifactRef } from '../contracts/preparation.js';
import type { TaskExecutionBudget } from '../contracts/taskExecution.js';
import { exactFields, identifier, object, requireContract } from '../contracts/project.js';
import type { artifactStore } from '../adapters/artifacts/files.js';
import { type openReaderBudget, readerLimitBytes } from '../adapters/codex/readerBudget.js';
import { budgetExtensions } from '../adapters/codex/budgetExtension.js';
import { digest, publishFile, readPrivateFile } from '../adapters/artifacts/files.js';

export interface TaskBudgetRecord {
  schemaVersion: 1;
  kind: 'task-model-budget';
  directory: string;
  binding: { dev: string; ino: string };
  limit: number;
  limitRef: ArtifactRef;
  credits: { index: number; key: string; hash: string; ref: ArtifactRef }[];
}

/** Validates one current ledger image and its retained prefix without publishing an artifact. */
export function inspectTaskBudget(
  directory: string,
  store: ReturnType<typeof artifactStore>,
  previous: ArtifactRef | null,
): TaskBudgetRecord {
  return ledgerImage(directory, retainedPrefix(store, previous), 'read').record;
}

function retainedPrefix(store: ReturnType<typeof artifactStore>, ref: ArtifactRef | null) {
  return ref === null ? null : { ref, store };
}

export class TaskBudgetBusy extends Error {}

const creditName = /^(?:0|[1-9][0-9]*)\.credit$/u;

function possibleCharge(before: string[], after: string[]) {
  const original = new Set(before),
    current = new Set(after);
  return (
    current.has('lock') ||
    (before.every((name) => current.has(name)) &&
      after.every((name) => original.has(name) || creditName.test(name)))
  );
}

function ledgerImage(
  directory: string,
  previous: ReturnType<typeof retainedPrefix>,
  mode: 'read' | 'running' | 'locked',
) {
  const locked = mode === 'locked',
    Busy = mode === 'running' ? TaskBudgetBusy : Error;
  const stat = lstatSync(directory);
  requireContract(
    realpathSync(directory) === directory && stat.isDirectory(),
    'task-budget-root-unknown',
  );
  if (!locked && existsSync(join(directory, 'lock')))
    throw new Busy('task-budget-operation-pending');
  const limitBytes = readPrivateFile(join(directory, 'limit')),
    limit = object(JSON.parse(limitBytes.toString()));
  exactFields(limit, ['schemaVersion', 'limit']);
  requireContract(
    limit.schemaVersion === 1 && Number.isSafeInteger(limit.limit) && Number(limit.limit) >= 0,
    'task-budget-limit-unknown',
  );
  const chain = budgetExtensions(directory);
  const extension = chain.at(-1);
  const effective = extension?.limit ?? Number(limit.limit);
  const effectiveBytes = extension?.bytes ?? limitBytes;
  const names = readdirSync(directory).sort(),
    credits = [];
  if (mode === 'running' && names.includes('lock'))
    throw new TaskBudgetBusy('task-budget-operation-pending');
  for (const name of names) {
    if (
      name === 'limit' ||
      chain.some((entry) => entry.name === name) ||
      (locked && name === 'lock')
    )
      continue;
    requireContract(creditName.test(name), 'task-budget-inventory-unknown');
    const bytes = readPrivateFile(join(directory, name)),
      value = object(JSON.parse(bytes.toString()));
    exactFields(value, ['key', 'hash']);
    requireContract(
      typeof value.key === 'string' &&
        /^[a-f0-9]{64}$/u.test(value.key) &&
        typeof value.hash === 'string' &&
        /^[a-f0-9]{64}$/u.test(value.hash),
      'task-budget-credit-unknown',
    );
    credits.push({
      index: Number(name.slice(0, -'.credit'.length)),
      key: value.key,
      hash: value.hash,
      ref: { sha256: digest(bytes), bytes: bytes.length },
    });
  }
  credits.sort((a, b) => a.index - b.index);
  requireContract(
    credits.length <= effective &&
      credits.every((credit, index) => credit.index === index) &&
      new Set(credits.map((c) => c.key)).size === credits.length,
    'task-budget-prefix-unknown',
  );
  const record: TaskBudgetRecord = {
    schemaVersion: 1,
    kind: 'task-model-budget',
    directory,
    binding: { dev: String(stat.dev), ino: String(stat.ino) },
    limit: effective,
    limitRef: { sha256: digest(effectiveBytes), bytes: effectiveBytes.length },
    credits,
  };
  if (previous !== null) {
    const before = object(JSON.parse(previous.store.read(previous.ref).toString()));
    requireContract(
      before.schemaVersion === 1 &&
        before.kind === record.kind &&
        before.directory === directory &&
        same(before.binding, record.binding) &&
        ((before.limit === record.limit && same(before.limitRef, record.limitRef)) ||
          same(previous.ref, extension?.previous)) &&
        Array.isArray(before.credits) &&
        before.credits.length <= credits.length &&
        same(before.credits, credits.slice(0, before.credits.length)),
      'task-budget-rewound',
    );
  }
  if (!locked && existsSync(join(directory, 'lock')))
    throw new Busy('task-budget-inventory-changed');
  const endNames = readdirSync(directory).sort();
  if (!same(endNames, names)) {
    if (mode === 'running' && possibleCharge(names, endNames))
      throw new TaskBudgetBusy('task-budget-inventory-changed');
    throw new Error('task-budget-inventory-changed');
  }
  requireContract(
    same(budgetExtensions(directory), chain) &&
      readPrivateFile(join(directory, 'limit')).equals(limitBytes),
    'task-budget-inventory-changed',
  );
  for (const credit of credits) {
    const bytes = readPrivateFile(join(directory, credit.index + '.credit'));
    requireContract(
      digest(bytes) === credit.ref.sha256 && bytes.length === credit.ref.bytes,
      'task-budget-inventory-changed',
    );
  }
  const end = lstatSync(directory);
  requireContract(
    realpathSync(directory) === directory && end.dev === stat.dev && end.ino === stat.ino,
    'task-budget-root-unknown',
  );
  return { record, chain, limitBytes, initialLimit: Number(limit.limit) };
}

/** The immutable expected image must match the entire current ledger, including its bytes. */
export function verifyTaskBudget(
  directory: string,
  store: ReturnType<typeof artifactStore>,
  expected: TaskExecutionBudget,
): TaskBudgetRecord {
  return verifiedImage(directory, store, expected).record;
}

function verifiedImage(
  directory: string,
  store: ReturnType<typeof artifactStore>,
  expected: TaskExecutionBudget,
) {
  const manifest = expected.manifest,
    expectedBytes = store.read(manifest),
    image = ledgerImage(directory, { ref: manifest, store }, 'read'),
    { record } = image;
  requireContract(
    record.limit === expected.limit &&
      record.credits.length === expected.used &&
      expectedBytes.equals(Buffer.from(JSON.stringify(record))),
    'task-budget-current-mismatch',
  );
  // Prefix verification precedes the second credit pass. Recheck the bound store and digest after it.
  store.read(manifest);
  return image;
}

function compatibleBalance(
  { record, chain, limitBytes }: ReturnType<typeof ledgerImage>,
  maxTurnStarts: number,
) {
  requireContract(
    record.limit === maxTurnStarts &&
      (chain.length > 0 || limitBytes.equals(readerLimitBytes(maxTurnStarts))),
    'task-budget-new-run-limit',
  );
  const used = record.credits.length;
  return { limit: record.limit, used, remaining: record.limit - used };
}

/** Stopped host only. The caller must independently retain the exact receipt.
 * Compatibility with a fresh v1 Run does not authorize a start or guarantee enough credits. */
export function verifyTaskBudgetForNewRun(
  directory: string,
  store: ReturnType<typeof artifactStore>,
  expected: TaskExecutionBudget,
  maxTurnStarts: number,
) {
  requireContract(expected.extendedFrom === undefined, 'task-budget-new-run-extension');
  exactFields(object(expected), ['limit', 'used', 'manifest']);
  exactFields(object(expected.manifest), ['sha256', 'bytes']);
  const image = verifiedImage(directory, store, expected);
  requireContract(image.chain.length === 0, 'task-budget-new-run-extension');
  return compatibleBalance(image, maxTurnStarts);
}

/** Local compatibility only. Cannot establish continuity for a host transition. */
export function inspectTaskBudgetForRun(
  host: ReturnType<typeof openReaderBudget>['binding'],
  runId: string | undefined,
) {
  requireContract(runId !== undefined, 'task-budget-run-required');
  identifier(runId);
  const image = ledgerImage(host.directory, null, 'running');
  const { record, chain } = image;
  requireContract(
    same(record.binding, host.identity) && same(record.limitRef, host.limitRef),
    'task-budget-host-changed',
  );
  requireContract(chain.length === 0 || chain.at(-1)!.runId === runId, 'task-budget-run-mismatch');
  // Rebuild exactly what capture would have published before each offline increase.
  let used = 0,
    limit = image.initialLimit,
    bytes = image.limitBytes;
  for (const entry of chain) {
    const count = entry.previousUsed;
    const prior = Buffer.from(
      JSON.stringify({
        ...record,
        limit,
        limitRef: { sha256: digest(bytes), bytes: bytes.length },
        credits: record.credits.slice(0, count),
      }),
    );
    requireContract(
      count >= used &&
        count <= limit &&
        entry.previous.bytes === prior.length &&
        entry.previous.sha256 === digest(prior),
      'task-budget-extension-prefix',
    );
    used = count;
    limit = entry.limit;
    bytes = entry.bytes;
  }
  return compatibleBalance(image, host.limit);
}

export function captureTaskBudget(
  directory: string,
  store: ReturnType<typeof artifactStore>,
  previous: ArtifactRef | null,
): TaskExecutionBudget {
  const { record, chain } = ledgerImage(directory, retainedPrefix(store, previous), 'read');
  const extension = chain.at(-1);
  return {
    ...(extension ? { extendedFrom: { ...extension.previous, runId: extension.runId } } : {}),
    limit: record.limit,
    used: record.credits.length,
    manifest: store.publish(Buffer.from(JSON.stringify(record))),
  };
}

/** Offline administrative operation for a stopped, dedicated host. Requires its exact held budget. */
export function extendTaskBudget(
  directory: string,
  store: ReturnType<typeof artifactStore>,
  expected: TaskExecutionBudget,
  limit: number,
  runId: string,
) {
  requireContract(
    Number.isSafeInteger(limit) && limit > expected.limit,
    'task-budget-extension-invalid',
  );
  identifier(runId);
  const lock = join(directory, 'lock');
  mkdirSync(lock, { mode: 0o700 });
  try {
    const retained = store.read(expected.manifest);
    const previous = object(JSON.parse(retained.toString()));
    requireContract(
      previous.limit === expected.limit &&
        Array.isArray(previous.credits) &&
        previous.credits.length === expected.used,
      'task-budget-current-mismatch',
    );
    const { record: current, chain } = ledgerImage(directory, null, 'locked');
    const existing = chain.find((entry) => same(entry.previous, expected.manifest));
    if (existing) {
      requireContract(
        existing.limit === limit && existing.runId === runId,
        'task-budget-extension-conflict',
      );
      return;
    }
    const parent = chain.at(-1);
    requireContract(!parent || parent.runId === runId, 'task-budget-extension-conflict');
    requireContract(
      retained.equals(Buffer.from(JSON.stringify(current))),
      'task-budget-current-mismatch',
    );
    publishFile(
      join(directory, parent ? 'extension-' + parent.limit + '.json' : 'extension.json'),
      Buffer.from(JSON.stringify({ schemaVersion: 1, runId, limit, previous })),
    );
  } finally {
    rmdirSync(lock);
  }
}
