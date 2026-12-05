import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';

function stamp(stat) {
  assert(stat.isFile(), 'budget-owner-not-file');
  return { dev: String(stat.dev), ino: String(stat.ino), ctimeNs: String(stat.ctimeNs) };
}

function capture(path) {
  const before = stamp(lstatSync(path, { bigint: true }));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = () => stamp(fstatSync(fd, { bigint: true }));
    assert.deepEqual(opened(), before, 'budget-owner-changed');
    const bytes = readFileSync(fd);
    assert.deepEqual(opened(), before, 'budget-owner-changed');
    assert.deepEqual(stamp(lstatSync(path, { bigint: true })), before, 'budget-owner-changed');
    return {
      bytes,
      stamp: { ...before, sha256: createHash('sha256').update(bytes).digest('hex') },
    };
  } finally {
    closeSync(fd);
  }
}

export function bindBudgetOwner(path) {
  const initial = capture(path);
  function verify(record, key) {
    const current = capture(path);
    record[key] = current.stamp;
    assert(current.bytes.equals(initial.bytes), 'budget-owner-changed');
    assert.deepEqual(current.stamp, initial.stamp, 'budget-owner-changed');
    return current.bytes;
  }
  return {
    owner: JSON.parse(initial.bytes.toString()),
    ownerFile: initial.stamp,
    ownerBase64: initial.bytes.toString('base64'),
    finish(record) {
      return JSON.parse(verify(record, 'ownerFileAfter').toString());
    },
    async describeTaskQueue(sample, request) {
      verify(sample, 'ownerBefore');
      let result;
      try {
        result = await request();
      } catch (failure) {
        try {
          verify(sample, 'ownerAfter');
        } catch (changed) {
          throw new AggregateError([failure, changed], 'budget-owner-check-failed', {
            cause: failure,
          });
        }
        throw failure;
      }
      try {
        verify(sample, 'ownerAfter');
      } finally {
        // Retain the server reply even when it cannot be attributed to this owner.
        sample.pollers = (result.pollers ?? []).map(({ identity, lastAccessTime }) => ({
          identity,
          seconds: lastAccessTime?.seconds?.toString(),
          nanos: lastAccessTime?.nanos,
        }));
      }
      return result;
    },
  };
}
