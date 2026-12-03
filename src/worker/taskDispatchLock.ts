import { lstatSync, mkdirSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from '../adapters/artifacts/files.js';

export function hostPreparationDirectory(root: string, projectId: string, taskId: string) {
  return join(root, 'start-v2-' + digest(JSON.stringify([projectId, taskId])));
}

export function hasHostPreparation(directory: string) {
  return ['', '.head', '.head.next', '.time', '.stop', '.withdrawal'].some(
    (suffix) => lstatSync(directory + suffix, { throwIfNoEntry: false }) !== undefined,
  );
}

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
