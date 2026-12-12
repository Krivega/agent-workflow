import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { bindBudgetOwner } from './budgetOwner.mjs';
import { runBudgetHost } from './budgetHost.mjs';

test('a failed Reader joins the delayed observation and preserves both failures', async () => {
  const reader = new Error('reader');
  const observation = new Error('observation');
  const pending = Promise.withResolvers();
  const finalizer = {};
  const host = {
    async runUntil(callback, worker) {
      assert.equal(worker, finalizer);
      void callback().catch(() => {});
      throw reader;
    },
    isClosing: () => true,
  };
  let settled = false;
  const result = runBudgetHost(
    host,
    () => finalizer,
    () => pending.promise,
    assert.fail,
  ).finally(() => {
    settled = true;
  });
  const checked = assert.rejects(
    result,
    (error) =>
      error instanceof AggregateError &&
      error.cause === reader &&
      error.errors.length === 2 &&
      error.errors[0] === reader &&
      error.errors[1] === observation,
  );
  await setImmediate();
  assert.equal(settled, false);
  pending.reject(observation);
  await checked;
});

test('observation completing during host shutdown cannot start a budget scenario', async () => {
  let closing = false;
  const reader = new Error('reader');
  const host = {
    async runUntil(callback) {
      const pending = callback();
      closing = true;
      await pending;
      throw reader;
    },
    isClosing: () => closing,
  };
  await assert.rejects(
    runBudgetHost(
      host,
      () => ({}),
      async () => {},
      assert.fail,
    ),
    (error) => error === reader,
  );
});

test('finalizer setup failure still enters Reader cleanup and keeps the cause', async () => {
  const setup = new Error('setup');
  let cleaned = false;
  const host = {
    async runUntil(callback, worker) {
      assert.equal(worker, undefined);
      try {
        await callback();
      } finally {
        cleaned = true;
      }
    },
  };
  await assert.rejects(
    runBudgetHost(
      host,
      () => {
        throw setup;
      },
      assert.fail,
      assert.fail,
    ),
    (error) => error === setup,
  );
  assert(cleaned);
});

test('a callback failure already reported by host cleanup appears once', async () => {
  const scenario = new Error('scenario');
  const cleanup = new Error('cleanup');
  const combined = new AggregateError([scenario, cleanup]);
  const host = {
    async runUntil(callback) {
      await assert.rejects(callback(), (error) => error === scenario);
      throw combined;
    },
    isClosing: () => false,
  };
  await assert.rejects(
    runBudgetHost(
      host,
      () => ({}),
      async () => {},
      () => {
        throw scenario;
      },
    ),
    (error) => error === combined,
  );
});

function ownerFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'budget-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'host-owner');
  const bytes = '{"pid":42}';
  writeFileSync(path, bytes, { mode: 0o600 });
  return { path, bytes, binding: bindBudgetOwner(path) };
}

test('a temporary substitution during an intermediate poll invalidates even the restored original', async (t) => {
  const { path, bytes, binding } = ownerFixture(t);
  const first = {};
  await binding.describeTaskQueue(first, async () => ({ pollers: [] }));
  assert.deepEqual(first.ownerBefore, binding.ownerFile);
  assert.deepEqual(first.ownerAfter, binding.ownerFile);
  // Some filesystems assign one ctime to all writes within a clock tick.
  const deadline = Date.now() + 3000;
  for (;;) {
    writeFileSync(path + '.clock', '');
    if (statSync(path + '.clock', { bigint: true }).ctimeNs > BigInt(binding.ownerFile.ctimeNs))
      break;
    assert(Date.now() < deadline, 'filesystem ctime did not advance');
    await delay(10);
  }
  const next = {};
  await assert.rejects(
    binding.describeTaskQueue(next, async () => {
      renameSync(path, path + '.original');
      writeFileSync(path, bytes, { mode: 0o600 });
      renameSync(path + '.original', path);
      return { pollers: [] };
    }),
    /budget-owner-changed/u,
  );
  assert.deepEqual(next.pollers, []);
  assert.equal(next.ownerBefore.ino, next.ownerAfter.ino);
  assert.equal(next.ownerBefore.sha256, next.ownerAfter.sha256);
  assert.notEqual(next.ownerBefore.ctimeNs, next.ownerAfter.ctimeNs);
});

test('another inode with identical bytes fails before the RPC', async (t) => {
  const { path, bytes, binding } = ownerFixture(t);
  renameSync(path, path + '.original');
  writeFileSync(path, bytes, { mode: 0o600 });
  const sample = {};
  await assert.rejects(binding.describeTaskQueue(sample, assert.fail), /budget-owner-changed/u);
  assert.notEqual(sample.ownerBefore.ino, binding.ownerFile.ino);
});

test('a missing-poller failure cannot hide changed bytes with the same parsed owner', async (t) => {
  const { path, bytes, binding } = ownerFixture(t);
  const failure = new Error('missing-poller budget-live Workflow');
  const sample = {};
  await assert.rejects(
    binding.describeTaskQueue(sample, async () => {
      writeFileSync(path, bytes + '\n');
      throw failure;
    }),
    (error) =>
      error instanceof AggregateError &&
      error.message === 'budget-owner-check-failed' &&
      error.errors[0] === failure &&
      error.errors[1].message === 'budget-owner-changed',
  );
  assert.notEqual(sample.ownerBefore.sha256, sample.ownerAfter.sha256);
});
