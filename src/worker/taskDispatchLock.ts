import { lstatSync, mkdirSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { withTaskPolicyLock } from '../adapters/project/taskBackend.js';
export { hostPreparationDirectory } from '../adapters/project/taskBackend.js';

// Even a damaged marker blocks a new start. A policy transition also needs
// the original marker contents before it can rely on the stop.
export function hasQuiescenceMarker(root: string) {
  return lstatSync(join(root, 'quiesced'), { throwIfNoEntry: false }) !== undefined;
}

export function hasHostPreparation(directory: string) {
  return ['', '.head', '.head.next', '.time', '.stop', '.withdrawal', '.report', '.events'].some(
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

export function withPolicyAdmissionLock<T>(
  root: string,
  workspace: string,
  run: (check: () => void) => T,
) {
  return withAdmissionLock(root, () => withTaskPolicyLock(workspace, run));
}
