import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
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
