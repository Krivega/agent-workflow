import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { artifactStore } from '../../dist/adapters/artifacts/files.js';
import { taskResumeAuthorities } from '../../dist/adapters/codex/taskResumeGrant.js';

export function openTaskResumeAuthorities({ registration, issuer, grants }) {
  const store = artifactStore(registration.artifactRoot, { existingOnly: true });
  return taskResumeAuthorities(store, issuer, registration, grants);
}

export async function taskResumeReader(options) {
  const worker = new Worker(new URL(import.meta.url), { workerData: options });
  const pending = new Map();
  const ready = Promise.withResolvers();
  let sequence = 0;
  let failure;

  function fail(error) {
    failure ??= error;
    ready.reject(failure);
    for (const { reject } of pending.values()) reject(failure);
    pending.clear();
  }

  worker.on('error', fail);
  worker.on('exit', (code) => fail(new Error('task-resume-reader-exited:' + code)));
  worker.on('message', (message) => {
    if (message.ready === true) {
      ready.resolve();
      return;
    }
    const request = pending.get(message.id);
    if (request === undefined) {
      fail(new Error('task-resume-reader-response'));
      return;
    }
    pending.delete(message.id);
    if (message.error !== undefined) request.reject(message.error);
    else request.resolve(message.result);
  });
  await ready.promise;

  function request(operation, args) {
    if (failure !== undefined) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, operation, args });
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  }

  return {
    verifyStart: (...args) => request('verifyStart', args),
    resumeGrant: {
      matches: (...args) => request('matches', args),
      verify: (...args) => request('verify', args),
    },
    close: () => worker.terminate(),
  };
}

if (!isMainThread) {
  const { verifyStart, resumeGrant } = openTaskResumeAuthorities(workerData);
  const operations = { verifyStart, matches: resumeGrant.matches, verify: resumeGrant.verify };
  parentPort.on('message', async ({ id, operation, args }) => {
    try {
      parentPort.postMessage({ id, result: await operations[operation](...args) });
    } catch (error) {
      parentPort.postMessage({ id, error });
    }
  });
  parentPort.postMessage({ ready: true });
}
