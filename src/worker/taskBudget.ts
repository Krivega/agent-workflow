import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import type { ArtifactRef } from '../contracts/preparation.js';
import type { TaskExecutionBudget } from '../contracts/taskExecution.js';
import { exactFields, identifier, object, requireContract } from '../contracts/project.js';
import type { artifactStore } from '../adapters/artifacts/files.js';
import { openReaderBudget, readerLimitBytes } from '../adapters/codex/readerBudget.js';
import {
  ledgerImage,
  retainedPrefix,
  type TaskBudgetRecord,
  verifyExtensions,
} from '../adapters/codex/budgetLedger.js';
import { withBudgetLock } from '../adapters/codex/budgetLock.js';
import { digest, publishFile } from '../adapters/artifacts/files.js';
import { controlRef } from '../policy/readerControl.js';

export { TaskBudgetBusy, type TaskBudgetRecord } from '../adapters/codex/budgetLedger.js';
/** Validates one current ledger image and its retained prefix without publishing an artifact. */
export function inspectTaskBudget(
  directory: string,
  store: ReturnType<typeof artifactStore>,
  previous: ArtifactRef | null,
): TaskBudgetRecord {
  return ledgerImage(directory, retainedPrefix(store, previous), 'read').record;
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
  host.observe(image.record);
  return runningBalance(host.limit, runId, image);
}

function runningBalance(limit: number, runId: string, image: ReturnType<typeof ledgerImage>) {
  const { chain } = image;
  requireContract(chain.length === 0 || chain.at(-1)!.runId === runId, 'task-budget-run-mismatch');
  verifyExtensions(image);
  return compatibleBalance(image, limit);
}

export type FirstTaskBudget = {
  binding: ReturnType<typeof openReaderBudget>['binding'];
  previous: ArtifactRef;
  required: number;
};

// The trusted host independently retains the current manifest. Accepting
// just a shorter prefix could hide lost debits after reopening the ledger.
export function withFirstTaskBudget<T>(
  { binding, previous, required }: FirstTaskBudget,
  runId: string,
  store: ReturnType<typeof artifactStore>,
  decide: (
    budget: { limit: number; used: number; required: number; manifest: ArtifactRef },
    check: () => void,
    charge?: () => ArtifactRef,
  ) => T,
  debit?: { hash: string; retained: ArtifactRef[] },
) {
  let manifest = controlRef(previous);
  const { directory } = binding;
  function locked(check: () => void, consume?: (key: string, hash: string) => void) {
    function current() {
      const image = ledgerImage(directory, null, 'locked');
      requireContract(
        store.read(manifest).equals(Buffer.from(JSON.stringify(image.record))),
        'task-budget-current-mismatch',
      );
      check();
      return image;
    }
    binding.observe(current().record);
    // The observer owns its argument. Derive the balance from fresh bytes.
    const { limit, used, remaining } = runningBalance(binding.limit, runId, current());
    requireContract(
      Number.isSafeInteger(required) && required > 0 && required <= remaining,
      'reader-model-budget-exhausted',
    );
    const budget = { limit, used, required, manifest };
    if (!debit) return decide(budget, current);
    const { hash, retained } = debit;
    return decide(budget, current, () => {
      const { record } = current();
      for (const ref of retained) {
        const earlier = object(JSON.parse(store.read(ref).toString()));
        if (earlier.directory === directory)
          requireContract(
            same(earlier.binding, record.binding) &&
              Array.isArray(earlier.credits) &&
              same(earlier.credits, record.credits.slice(0, earlier.credits.length)),
            'task-budget-rewound',
          );
      }
      // A partial publication consumes the attempt. Never silently adopt a prior charge.
      requireContract(
        !record.credits.some((credit) => credit.hash === hash),
        'task-budget-debit-already-recorded',
      );
      const credits = [...record.credits];
      for (let unit = 0; unit < required; unit++) {
        const key = digest(JSON.stringify([hash, unit]));
        const bytes = Buffer.from(JSON.stringify({ key, hash }));
        credits.push({
          index: credits.length,
          key,
          hash,
          ref: { sha256: digest(bytes), bytes: bytes.length },
        });
        consume!(key, hash);
      }
      const after = ledgerImage(directory, null, 'locked').record;
      requireContract(same(after, { ...record, credits }), 'task-budget-inventory-changed');
      manifest = store.publish(Buffer.from(JSON.stringify(after)));
      current();
      return manifest;
    });
  }
  return debit
    ? openReaderBudget(directory, binding.limit, { existingOnly: true }).withDebits(locked)
    : withBudgetLock(directory, locked);
}

export function captureTaskBudget(
  source: string | ReturnType<typeof openReaderBudget>['binding'],
  store: ReturnType<typeof artifactStore>,
  previous: ArtifactRef | null,
): TaskExecutionBudget {
  const directory = typeof source === 'string' ? source : source.directory;
  const { record, chain } = ledgerImage(directory, retainedPrefix(store, previous), 'read');
  if (typeof source !== 'string') source.observe(record);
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
  withBudgetLock(directory, (check) => {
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
    check();
    publishFile(
      join(directory, parent ? 'extension-' + parent.limit + '.json' : 'extension.json'),
      Buffer.from(JSON.stringify({ schemaVersion: 1, runId, limit, previous })),
    );
  });
}
