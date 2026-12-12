import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import {
  digest,
  privateDirectory,
  publishFile,
  readPrivateFile,
  syncDirectory,
} from '../artifacts/files.js';
import { requireContract } from '../../contracts/project.js';

import {
  creditName,
  ledgerImage,
  PendingLimitPublication,
  verifyExtensions,
  type TaskBudgetRecord,
} from './budgetLedger.js';
import { withBudgetLock } from './budgetLock.js';
import { budgetExtensions } from './budgetExtension.js';

export function readerLimitBytes(limit: number) {
  return Buffer.from(JSON.stringify({ schemaVersion: 1, limit }));
}

export function readerBudget(directory: string, limit: number) {
  return openReaderBudget(directory, limit).consume;
}

export function openReaderBudget(
  directory: string,
  limit: number,
  options: { existingOnly?: boolean } = {},
) {
  requireContract(Number.isSafeInteger(limit) && limit >= 0, 'reader-model-budget-invalid');
  const root = options.existingOnly ? resolve(directory) : privateDirectory(directory);
  const stat = lstatSync(root, { bigint: true });
  if (options.existingOnly)
    requireContract(stat.isDirectory() && realpathSync(root) === root, 'unsafe-directory');
  function checkRoot() {
    const current = lstatSync(root, { bigint: true });
    requireContract(
      current.dev === stat.dev &&
        current.ino === stat.ino &&
        current.birthtimeNs === stat.birthtimeNs,
      'task-budget-host-changed',
    );
  }
  const bytes = readerLimitBytes(limit);
  const extension = budgetExtensions(root).at(-1);
  if (extension === undefined) {
    try {
      if (!options.existingOnly && !existsSync(join(root, 'limit')))
        publishFile(join(root, 'limit'), bytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    requireContract(
      readPrivateFile(join(root, 'limit')).equals(bytes),
      'reader-model-budget-conflict',
    );
  } else {
    requireContract(extension.limit === limit, 'reader-model-budget-conflict');
  }

  const identity = { dev: String(Number(stat.dev)), ino: String(Number(stat.ino)) };
  const effective = extension?.bytes ?? bytes;
  const limitRef = { sha256: digest(effective), bytes: effective.length };
  // Opening also serves STOP. Remember visible immutable files without requiring an idle ledger.
  const seen = new Map<number, string>();
  let unreadable: { error: unknown } | undefined;
  try {
    for (const name of readdirSync(root).filter((name) => creditName.test(name))) {
      seen.set(Number.parseInt(name, 10), digest(readPrivateFile(join(root, name))));
    }
  } catch (error) {
    // Do not silently start with a shorter prefix if an opening read failed.
    unreadable = { error };
  }
  function observe(record: TaskBudgetRecord) {
    if (unreadable) throw unreadable.error;
    checkRoot();
    requireContract(
      same(record.binding, identity) && same(record.limitRef, limitRef),
      'task-budget-host-changed',
    );
    for (const [index, hash] of seen)
      requireContract(record.credits[index]?.ref.sha256 === hash, 'task-budget-rewound');
    for (const credit of record.credits) seen.set(credit.index, credit.ref.sha256);
  }
  function validate(key: string, hash: string) {
    requireContract(
      /^[a-f0-9]{64}$/u.test(key) && /^[a-f0-9]{64}$/u.test(hash),
      'reader-model-credit-invalid',
    );
    checkRoot();
  }
  function consumeLocked(key: string, hash: string, check: () => void) {
    // Share a single short wait across all reads. Never replay publication.
    const deadline = performance.now() + 200;
    let pauses = 0;
    function inspect(temporary?: string) {
      for (;;) {
        try {
          const image = ledgerImage(root, null, 'locked', {
            extension: extension?.bytes,
            temporary,
          });
          verifyExtensions(image);
          observe(image.record);
          check();
          return image.record.credits;
        } catch (error) {
          const remaining = deadline - performance.now();
          if (!(error instanceof PendingLimitPublication) || remaining <= 0 || pauses === 20)
            throw error;
          checkRoot();
          check();
          pauses++;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10, remaining));
        }
      }
    }
    const credits = inspect();
    const previous = credits.find((credit) => credit.key === key);
    if (previous) {
      requireContract(previous.hash === hash, 'reader-model-credit-conflict');
      // The first publication may have failed after link and before the directory was synced.
      // Restoring the same bytes may also have replaced the file itself.
      const fd = openSync(
        join(root, previous.index + '.credit'),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncDirectory(root);
    } else {
      const index = credits.length;
      requireContract(index < limit, 'reader-model-budget-exhausted');
      const credit = Buffer.from(JSON.stringify({ key, hash }));
      publishFile(join(root, index + '.credit'), credit, 0o600, {
        checkRoot,
        beforeLink(temporary) {
          requireContract(inspect(temporary).length === index, 'task-budget-inventory-changed');
        },
        // A failed link can still have published the name. Forget only confirmed absence.
        linking() {
          check();
          seen.set(index, digest(credit));
        },
        absent() {
          check();
          seen.delete(index);
        },
      });
    }
    inspect();
  }
  function consume(key: string, hash: string) {
    validate(key, hash);
    withBudgetLock(root, (check) => consumeLocked(key, hash, check));
  }
  function withDebits<T>(action: (check: () => void, debit: typeof consume) => T) {
    return withBudgetLock(root, (check) =>
      action(check, (key, hash) => {
        validate(key, hash);
        consumeLocked(key, hash, check);
      }),
    );
  }
  return { consume, withDebits, binding: { directory: root, identity, limit, limitRef, observe } };
}
