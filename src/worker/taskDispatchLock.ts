import { mkdirSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';

export function takeAdmissionLock(root: string) {
  const lock = join(root, 'admission-lock');
  mkdirSync(lock, { mode: 0o700 });
  return () => rmdirSync(lock);
}

export function withAdmissionLock<T>(root: string, run: () => T) {
  const release = takeAdmissionLock(root);
  try {
    return run();
  } finally {
    release();
  }
}
