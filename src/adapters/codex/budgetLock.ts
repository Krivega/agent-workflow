import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  rmdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { requireContract } from '../../contracts/project.js';

export function withBudgetLock<T>(root: string, action: (check: () => void) => T): T {
  const parent = lstatSync(root, { bigint: true });
  const lock = join(root, 'lock');
  mkdirSync(lock, { mode: 0o700 });
  // Keep the inode allocated even if someone removes the directory during the operation.
  const fd = openSync(lock, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const own = fstatSync(fd, { bigint: true });
    function check() {
      const directory = lstatSync(root, { bigint: true });
      const current = lstatSync(lock, { bigint: true });
      requireContract(
        directory.dev === parent.dev &&
          directory.ino === parent.ino &&
          current.dev === own.dev &&
          current.ino === own.ino,
        'task-budget-lock-changed',
      );
    }
    try {
      check();
      return action(check);
    } finally {
      check();
      rmdirSync(lock);
    }
  } finally {
    closeSync(fd);
  }
}
