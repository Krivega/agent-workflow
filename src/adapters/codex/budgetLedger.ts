import { existsSync, lstatSync, realpathSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import type { ArtifactRef } from '../../contracts/preparation.js';
import { exactFields, object, requireContract } from '../../contracts/project.js';
import { type artifactStore, digest, readPrivateFile } from '../artifacts/files.js';
import { budgetExtensions } from './budgetExtension.js';

export interface TaskBudgetRecord {
  schemaVersion: 1;
  kind: 'task-model-budget';
  directory: string;
  binding: { dev: string; ino: string };
  limit: number;
  limitRef: ArtifactRef;
  credits: { index: number; key: string; hash: string; ref: ArtifactRef }[];
}

export function retainedPrefix(store: ReturnType<typeof artifactStore>, ref: ArtifactRef | null) {
  return ref === null ? null : { ref, store };
}

export class TaskBudgetBusy extends Error {}
export class PendingLimitPublication extends Error {}

// A concurrent opener may still be publishing limit without the debit lock.
// The name permits only a fresh read. No snapshot may include this file.
const pending = /^\.pending-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

export const creditName = /^(?:0|[1-9][0-9]*)\.credit$/u;

function possibleCharge(before: string[], after: string[]) {
  const original = new Set(before),
    current = new Set(after);
  return (
    current.has('lock') ||
    (before.every((name) => current.has(name)) &&
      after.every((name) => original.has(name) || creditName.test(name)))
  );
}

export function ledgerImage(
  directory: string,
  previous: ReturnType<typeof retainedPrefix>,
  mode: 'read' | 'running' | 'locked',
  debit?: { extension: Buffer | undefined; temporary: string | undefined },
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
  if (debit)
    requireContract(same(extension?.bytes, debit.extension), 'task-budget-extension-changed');
  const effective = extension?.limit ?? Number(limit.limit);
  const effectiveBytes = extension?.bytes ?? limitBytes;
  const names = readdirSync(directory).sort(),
    credits = [];
  if (mode === 'running' && names.includes('lock'))
    throw new TaskBudgetBusy('task-budget-operation-pending');
  let publishingLimit = false;
  for (const name of names) {
    if (
      name === 'limit' ||
      join(directory, name) === debit?.temporary ||
      chain.some((entry) => entry.name === name) ||
      (locked && name === 'lock')
    )
      continue;
    if (debit && !extension && pending.test(name)) {
      publishingLimit = true;
      continue;
    }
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
  if (publishingLimit) throw new PendingLimitPublication('task-budget-inventory-unknown');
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
    if (
      debit &&
      !extension &&
      same(
        names,
        endNames.filter((name) => !pending.test(name) || join(directory, name) === debit.temporary),
      )
    )
      throw new PendingLimitPublication('task-budget-inventory-changed');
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

export function verifyExtensions(image: ReturnType<typeof ledgerImage>) {
  const { record, chain } = image;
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
}
