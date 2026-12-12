import {
  mkdirSync,
  rmdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  renameSync,
  readdirSync,
  lstatSync,
} from 'node:fs';
import * as fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { controlFixture } from './controlFixture.js';
import { openReaderBudget, readerBudget } from '../../src/adapters/codex/readerBudget.js';
import {
  captureTaskBudget,
  inspectTaskBudget,
  extendTaskBudget,
  verifyTaskBudget,
  verifyTaskBudgetForNewRun,
  inspectTaskBudgetForRun,
  TaskBudgetBusy,
  type TaskBudgetRecord,
} from '../../src/worker/taskBudget.js';
import * as files from '../../src/adapters/artifacts/files.js';

vi.mock('node:fs', async (original) => ({ ...(await original<typeof fs>()) }));
afterEach(() => vi.restoreAllMocks());
function fixture() {
  const f = controlFixture(),
    directory = join(f.root, 'credits'),
    { consume: charge, binding } = openReaderBudget(directory, 3),
    one = [files.digest('first-operation'), files.digest('first-request')] as const;
  charge(...one);
  const before = captureTaskBudget(directory, f.store, null);
  return {
    ...f,
    directory,
    charge,
    binding,
    one,
    before,
    capture: () => captureTaskBudget(directory, f.store, before.manifest),
  };
}
function snapshot(directory: string): unknown[] {
  return readdirSync(directory)
    .sort()
    .map((name) => {
      const path = join(directory, name);
      return {
        name,
        content: lstatSync(path).isDirectory()
          ? snapshot(path)
          : readFileSync(path).toString('hex'),
      };
    });
}
describe('readonly model budget verification', () => {
  it('reopens the existing budget without initializing missing evidence or following redirects', () => {
    const f = fixture();
    const reopen = (path = f.directory) => openReaderBudget(path, 3, { existingOnly: true });
    const before = snapshot(f.directory);
    expect(inspectTaskBudgetForRun(reopen().binding, 'original')).toEqual({
      limit: 3,
      used: 1,
      remaining: 2,
    });
    expect(snapshot(f.directory)).toEqual(before);
    const redirect = join(f.root, 'redirect');
    fs.symlinkSync(f.directory, redirect);
    expect(() => reopen(redirect)).toThrow('unsafe-directory');
    expect(() => reopen(join(f.directory, 'limit'))).toThrow();
    unlinkSync(join(f.directory, 'limit'));
    const damaged = snapshot(f.directory);
    expect(() => reopen()).toThrow();
    expect(snapshot(f.directory)).toEqual(damaged);
    const missing = join(f.root, 'missing');
    expect(() => reopen(missing)).toThrow();
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('holds a pending capture before trying to read a retained manifest', () => {
    const f = fixture(),
      read = vi.spyOn(f.store, 'read');
    mkdirSync(join(f.directory, 'lock'));
    expect(f.capture).toThrow('task-budget-operation-pending');
    expect(read).not.toHaveBeenCalled();
  });
  it('inspects a zero-credit ledger without creating a budget-zero artifact or any file', () => {
    const f = controlFixture(),
      directory = join(f.root, 'zero-credits');
    readerBudget(directory, 0);
    const before = snapshot(f.root),
      publish = vi.spyOn(f.store, 'publish');
    expect(inspectTaskBudget(directory, f.store, null)).toMatchObject({ limit: 0, credits: [] });
    expect(publish).not.toHaveBeenCalled();
    expect(snapshot(f.root)).toEqual(before);
  });
  it('returns exactly the capture record and verifies its entire image without a write', () => {
    const f = fixture(),
      before = snapshot(f.root),
      publish = vi.spyOn(f.store, 'publish');
    const record = inspectTaskBudget(f.directory, f.store, f.before.manifest);
    expect(verifyTaskBudget(f.directory, f.store, f.before)).toEqual(record);
    expect(Buffer.from(JSON.stringify(record))).toEqual(f.store.read(f.before.manifest));
    expect(record.credits).toEqual([
      {
        index: 0,
        key: f.one[0],
        hash: f.one[1],
        ref: {
          sha256: files.digest(readFileSync(join(f.directory, '0.credit'))),
          bytes: readFileSync(join(f.directory, '0.credit')).length,
        },
      },
    ]);
    expect(publish).not.toHaveBeenCalled();
    expect(snapshot(f.root)).toEqual(before);
  });
  it('keeps capture bytes, return shape and its one final publication unchanged', () => {
    const f = fixture(),
      record = inspectTaskBudget(f.directory, f.store, f.before.manifest),
      publish = vi.spyOn(f.store, 'publish');
    expect(f.capture()).toEqual(f.before);
    expect(publish).toHaveBeenCalledExactlyOnceWith(Buffer.from(JSON.stringify(record)));
  });
  it('accepts growth only through a new capture and preserves both immutable prefixes', () => {
    const f = fixture();
    f.charge(files.digest('second-operation'), files.digest('second-request'));
    expect(inspectTaskBudget(f.directory, f.store, f.before.manifest).credits).toHaveLength(2);
    const publish = vi.spyOn(f.store, 'publish');
    expect(() => verifyTaskBudget(f.directory, f.store, f.before)).toThrow(
      'task-budget-current-mismatch',
    );
    expect(publish).not.toHaveBeenCalled();
    publish.mockRestore();
    const next = f.capture(),
      before = snapshot(f.root);
    expect(verifyTaskBudget(f.directory, f.store, next).credits).toHaveLength(2);
    expect(JSON.parse(f.store.read(f.before.manifest).toString()) as unknown).toMatchObject({
      credits: [{ index: 0 }],
    });
    expect(snapshot(f.root)).toEqual(before);
  });
  it.each([
    'missing',
    'extra',
    'corrupt',
    'lock',
    'limit',
    'used',
    'manifest-whitespace',
    'manifest-extra',
  ])('refuses %s without repairing or publishing the budget', (mode) => {
    const f = fixture(),
      expected = { ...f.before };
    if (mode === 'missing') unlinkSync(join(f.directory, '0.credit'));
    if (mode === 'extra') writeFileSync(join(f.directory, 'extra.credit'), '{}');
    if (mode === 'corrupt')
      writeFileSync(
        join(f.directory, '0.credit'),
        JSON.stringify({ key: f.one[0], hash: 'unknown' }),
      );
    if (mode === 'lock') mkdirSync(join(f.directory, 'lock'));
    if (mode === 'limit') expected.limit++;
    if (mode === 'used') expected.used++;
    if (mode.startsWith('manifest-')) {
      const bytes = f.store.read(f.before.manifest);
      expected.manifest = f.store.publish(
        mode === 'manifest-whitespace'
          ? Buffer.concat([bytes, Buffer.from('\n')])
          : Buffer.from(
              JSON.stringify({ ...(JSON.parse(bytes.toString()) as object), extra: true }),
            ),
      );
    }
    const before = snapshot(f.root),
      publish = vi.spyOn(f.store, 'publish');
    expect(() => verifyTaskBudget(f.directory, f.store, expected)).toThrow();
    expect(publish).not.toHaveBeenCalled();
    expect(snapshot(f.root)).toEqual(before);
  });
  it.each([
    { schemaVersion: 2, limit: 3 },
    { schemaVersion: 1, limit: -1 },
    { schemaVersion: 1, limit: 1.5 },
    { schemaVersion: 1, limit: '3' },
  ])('preserves the existing malformed limit refusal %j', (limit) => {
    const f = fixture();
    writeFileSync(join(f.directory, 'limit'), JSON.stringify(limit));
    expect(() => inspectTaskBudget(f.directory, f.store, null)).toThrow(
      'task-budget-limit-unknown',
    );
  });
  it.each([
    { key: null, hash: 'a'.repeat(64) },
    { key: 'unknown', hash: 'a'.repeat(64) },
    { key: 'a'.repeat(64), hash: null },
  ])('preserves the existing malformed credit refusal %j', (credit) => {
    const f = fixture();
    writeFileSync(join(f.directory, '0.credit'), JSON.stringify(credit));
    expect(() => inspectTaskBudget(f.directory, f.store, null)).toThrow(
      'task-budget-credit-unknown',
    );
  });
  describe.each(['retained', 'new'])('%s Run exact verification', (mode) => {
    it.each([
      ['root', 1, false],
      ['root', 2, false],
      ['manifest', 1, false],
      ['manifest', 2, false],
      ['root', 1, true],
    ] as const)(
      'rejects lost artifact %s during credit pass %i (pending %s)',
      (loss, pass, pending) => {
        const f = fixture(),
          root = join(f.root, 'artifacts'),
          store = files.artifactStore(root, { existingOnly: true }),
          read = files.readPrivateFile;
        let reads = 0;
        vi.spyOn(files, 'readPrivateFile').mockImplementation((path) => {
          const bytes = read(path);
          if (path === join(f.directory, '0.credit') && ++reads === pass) {
            if (loss === 'root') {
              renameSync(root, root + '-old');
              mkdirSync(root);
            } else unlinkSync(join(root, f.before.manifest.sha256));
            // A first-pass loss must still fail at prefix verification, before the inventory recheck.
            if (pending) mkdirSync(join(f.directory, 'lock'));
          }
          return bytes;
        });
        const verify = () =>
          mode === 'retained'
            ? verifyTaskBudget(f.directory, store, f.before)
            : verifyTaskBudgetForNewRun(f.directory, store, f.before, 3);
        expect(verify).toThrow(loss === 'root' ? 'artifact-root-changed' : 'ENOENT');
      },
    );
  });
  it('checks the pinned manifest before a pending ledger during exact verification', () => {
    const f = fixture();
    unlinkSync(join(f.root, 'artifacts', f.before.manifest.sha256));
    mkdirSync(join(f.directory, 'lock'));
    expect(() => verifyTaskBudget(f.directory, f.store, f.before)).toThrow('ENOENT');
  });
  it.each(['extra', 'lock', 'limit', 'credit', 'root'])(
    'detects a concurrent %s change without a false readonly verification',
    (mode) => {
      const f = fixture(),
        read = files.readPrivateFile,
        publish = vi.spyOn(f.store, 'publish');
      let reads = 0;
      vi.spyOn(files, 'readPrivateFile').mockImplementation((path) => {
        const bytes = read(path);
        if (path === join(f.directory, '0.credit') && ++reads === (mode === 'root' ? 2 : 1)) {
          if (mode === 'extra') writeFileSync(join(f.directory, 'late'), '{}');
          if (mode === 'lock') mkdirSync(join(f.directory, 'lock'));
          if (mode === 'limit')
            writeFileSync(
              join(f.directory, 'limit'),
              JSON.stringify({ schemaVersion: 1, limit: 3 }) + '\n',
            );
          if (mode === 'credit')
            writeFileSync(path, JSON.stringify({ key: f.one[0], hash: files.digest('late') }));
          if (mode === 'root') {
            renameSync(f.directory, f.directory + '-old');
            mkdirSync(f.directory);
            for (const name of ['limit', '0.credit'])
              writeFileSync(
                join(f.directory, name),
                readFileSync(join(f.directory + '-old', name)),
              );
          }
        }
        return bytes;
      });
      expect(() => verifyTaskBudget(f.directory, f.store, f.before)).toThrow(
        mode === 'root' ? 'task-budget-root-unknown' : 'task-budget-inventory-changed',
      );
      expect(publish).not.toHaveBeenCalled();
    },
  );
});
describe('first budget observation of a new v1 Run on a stopped host', () => {
  it('preserves real charges, retries and exhaustion without writing on inspection', () => {
    const f = fixture(),
      before = snapshot(f.root),
      publish = vi.spyOn(f.store, 'publish');
    const result = { limit: 3, used: 1, remaining: 2 };
    expect(verifyTaskBudgetForNewRun(f.directory, f.store, f.before, 3)).toEqual(result);
    expect(inspectTaskBudgetForRun(f.binding, 'run')).toEqual(result);
    expect(publish).not.toHaveBeenCalled();
    expect(snapshot(f.root)).toEqual(before);
    const charge = readerBudget(f.directory, 3);
    charge(...f.one);
    charge(files.digest('second'), files.digest('b'));
    charge(files.digest('third'), files.digest('c'));
    expect(() => charge(files.digest('fourth'), files.digest('d'))).toThrow(
      'reader-model-budget-exhausted',
    );
    expect(() => verifyTaskBudgetForNewRun(f.directory, f.store, f.before, 3)).toThrow(
      'task-budget-current-mismatch',
    );
    expect(verifyTaskBudgetForNewRun(f.directory, f.store, f.capture(), 3)).toEqual({
      limit: 3,
      used: 3,
      remaining: 0,
    });
  });
  it('refuses even a stripped grant while the original Run can verify its summary and continue', () => {
    const f = fixture();
    extendTaskBudget(f.directory, f.store, f.before, 5, 'original');
    const current = f.capture(),
      summary = { limit: current.limit, used: current.used, manifest: current.manifest };
    const before = snapshot(f.root);
    for (const receipt of [current, summary]) {
      expect(() => verifyTaskBudgetForNewRun(f.directory, f.store, receipt, 5)).toThrow(
        'task-budget-new-run-extension',
      );
    }
    expect(() =>
      inspectTaskBudgetForRun(openReaderBudget(f.directory, 5).binding, 'other'),
    ).toThrow('task-budget-run-mismatch');
    expect(snapshot(f.root)).toEqual(before);
    expect(verifyTaskBudget(f.directory, f.store, summary).limit).toBe(5);
    const resumed = readerBudget(f.directory, 5);
    resumed(...f.one);
    resumed(files.digest('next'), files.digest('request'));
    expect(captureTaskBudget(f.directory, f.store, summary.manifest)).toMatchObject({
      limit: 5,
      used: 2,
      extendedFrom: { ...f.before.manifest, runId: 'original' },
    });
  });
  it('refuses an invented grant, a different configured limit and an unrelated manifest', () => {
    const f = fixture();
    const fake = { ...f.before, extendedFrom: { ...f.before.manifest, runId: 'other' } };
    expect(() => verifyTaskBudgetForNewRun(f.directory, f.store, fake, 3)).toThrow(
      'task-budget-new-run-extension',
    );
    expect(() => verifyTaskBudgetForNewRun(f.directory, f.store, f.before, 4)).toThrow(
      'task-budget-new-run-limit',
    );
    expect(() =>
      verifyTaskBudgetForNewRun(f.directory, f.store, { ...f.before, manifest: f.proof }, 3),
    ).toThrow();
  });
  it('rejects noncanonical limit bytes even with an exact manifest', () => {
    const f = fixture();
    writeFileSync(join(f.directory, 'limit'), '{"limit":3,"schemaVersion":1}');
    const exact = captureTaskBudget(f.directory, f.store, null);
    expect(() => verifyTaskBudgetForNewRun(f.directory, f.store, exact, 3)).toThrow(
      'task-budget-new-run-limit',
    );
    expect(() => readerBudget(f.directory, 3)).toThrow('reader-model-budget-conflict');
  });
  it('does not initialize a missing ledger or accept pending or discontinuous usage', () => {
    const f = fixture(),
      before = snapshot(f.root);
    expect(() => verifyTaskBudgetForNewRun(join(f.root, 'absent'), f.store, f.before, 3)).toThrow();
    expect(snapshot(f.root)).toEqual(before);
    mkdirSync(join(f.directory, 'lock'));
    expect(() => inspectTaskBudgetForRun(f.binding, 'run')).toThrow(
      'task-budget-operation-pending',
    );
    rmdirSync(join(f.directory, 'lock'));
    renameSync(join(f.directory, '0.credit'), join(f.directory, '1.credit'));
    expect(() => inspectTaskBudgetForRun(f.binding, 'run')).toThrow('task-budget-prefix-unknown');
  });
  it('binds the root before the first ledger read even without a retained manifest', () => {
    const f = fixture(),
      read = files.readPrivateFile;
    vi.spyOn(files, 'readPrivateFile').mockImplementationOnce((path) => {
      const bytes = read(path);
      renameSync(f.directory, f.directory + '-old');
      mkdirSync(f.directory);
      for (const name of ['limit', '0.credit'])
        writeFileSync(join(f.directory, name), readFileSync(join(f.directory + '-old', name)));
      return bytes;
    });
    expect(() => inspectTaskBudgetForRun(f.binding, 'run')).toThrow('task-budget-root-unknown');
  });
});
describe('running host budget', () => {
  it.each(['lock', 'charge', 'unknown'])(
    'distinguishes concurrent %s during a live read',
    (mode) => {
      const f = fixture(),
        read = files.readPrivateFile;
      let changed = false;
      vi.spyOn(files, 'readPrivateFile').mockImplementation((path) => {
        const bytes = read(path);
        if (!changed && path === join(f.directory, mode === 'lock' ? 'limit' : '0.credit')) {
          changed = true;
          if (mode === 'lock') mkdirSync(join(f.directory, 'lock'));
          else if (mode === 'charge') f.charge(files.digest('new'), files.digest('request'));
          else writeFileSync(join(f.directory, 'unknown'), '{}');
        }
        return bytes;
      });
      const inspect = () => inspectTaskBudgetForRun(f.binding, 'run');
      if (mode === 'unknown') expect(inspect).toThrow('task-budget-inventory-changed');
      else expect(inspect).toThrow(TaskBudgetBusy);
      if (mode === 'charge') expect(inspect().used).toBe(2);
    },
  );
  it.each(['key', 'hash', 'binding', 'shorter', 'over-limit', 'earlier'] as const)(
    'rejects an untrue %s in the extension history',
    (mode) => {
      const f = fixture(),
        path = join(f.directory, 'extension.json'),
        next = join(f.directory, 'extension-5.json');
      extendTaskBudget(f.directory, f.store, f.before, 5, 'run');
      const charge = readerBudget(f.directory, 5);
      for (let n = 1; n <= 3; n++) charge(files.digest('k' + n), files.digest('h' + n));
      extendTaskBudget(f.directory, f.store, f.capture(), 6, 'run');
      const original = openReaderBudget(f.directory, 6).binding;
      expect(inspectTaskBudgetForRun(original, 'run')).toEqual({ limit: 6, used: 4, remaining: 2 });
      const first = JSON.parse(readFileSync(path, 'utf8')) as { previous: TaskBudgetRecord },
        last = JSON.parse(readFileSync(next, 'utf8')) as { previous: TaskBudgetRecord };
      if (mode === 'shorter') last.previous.credits = [];
      else if (mode === 'binding') Object.assign(last.previous.binding, { extra: 'forged' });
      else if (mode === 'earlier' || mode === 'over-limit') {
        if (mode === 'earlier') first.previous.credits[0]!.key = files.digest('wrong');
        else first.previous.credits = last.previous.credits;
        const bytes = Buffer.from(JSON.stringify(first));
        writeFileSync(path, bytes);
        last.previous.limitRef = { sha256: files.digest(bytes), bytes: bytes.length };
      } else last.previous.credits[0]![mode] = files.digest('wrong');
      writeFileSync(next, JSON.stringify(last));
      const { binding, consume } = openReaderBudget(f.directory, 6);
      expect(() => consume(...f.one)).toThrow('task-budget-extension-prefix');
      expect(() => inspectTaskBudgetForRun(binding, 'run')).toThrow('task-budget-extension-prefix');
    },
  );
});
describe('primary model budget prefix across Workflow rollover', () => {
  it('retains already reserved unknown expense and only grows the same immutable prefix', () => {
    const f = fixture();
    expect(f.before).toMatchObject({ limit: 3, used: 1 });
    f.charge(...f.one);
    expect(f.capture().used).toBe(1);
    f.charge(files.digest('second-operation'), files.digest('second-request'));
    const next = f.capture();
    expect(next).toMatchObject({ limit: 3, used: 2 });
    expect(next.manifest).not.toEqual(f.before.manifest);
    expect(JSON.parse(f.store.read(next.manifest).toString())).toMatchObject({
      kind: 'task-model-budget',
      credits: [{ index: 0 }, { index: 1 }],
    });
  });
  it.each(['reset', 'limit', 'changed-credit', 'gap', 'duplicate', 'extra', 'lock', 'root'])(
    'rejects %s instead of presenting previously used model starts as zero',
    (defect) => {
      const f = fixture(),
        publish = vi.spyOn(f.store, 'publish');
      if (defect === 'reset') unlinkSync(join(f.directory, '0.credit'));
      if (defect === 'limit')
        writeFileSync(join(f.directory, 'limit'), JSON.stringify({ schemaVersion: 1, limit: 15 }));
      if (defect === 'changed-credit')
        writeFileSync(
          join(f.directory, '0.credit'),
          JSON.stringify({ key: f.one[0], hash: files.digest('other') }),
        );
      if (defect === 'gap')
        renameSync(join(f.directory, '0.credit'), join(f.directory, '1.credit'));
      if (defect === 'duplicate')
        writeFileSync(join(f.directory, '1.credit'), readFileSync(join(f.directory, '0.credit')));
      if (defect === 'extra') writeFileSync(join(f.directory, 'unregistered'), '{}');
      if (defect === 'lock') mkdirSync(join(f.directory, 'lock'));
      if (defect === 'root') {
        renameSync(f.directory, f.directory + '-original');
        mkdirSync(f.directory);
        for (const name of ['limit', '0.credit'])
          writeFileSync(
            join(f.directory, name),
            readFileSync(join(f.directory + '-original', name)),
          );
      }
      expect(f.capture).toThrow();
      expect(publish).not.toHaveBeenCalled();
    },
  );
  it('detects a changed credit after its first read without publishing a false budget snapshot', () => {
    const f = fixture(),
      read = files.readPrivateFile,
      publish = vi.spyOn(f.store, 'publish');
    let changed = false;
    vi.spyOn(files, 'readPrivateFile').mockImplementation((path) => {
      const bytes = read(path);
      if (path === join(f.directory, '0.credit') && !changed) {
        changed = true;
        writeFileSync(path, JSON.stringify({ key: f.one[0], hash: files.digest('late-change') }));
      }
      return bytes;
    });
    expect(f.capture).toThrow('task-budget-inventory-changed');
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('explicit dedicated host budget extension', () => {
  it('keeps the first two credits and their immutable receipt across a 7 to 9 extension and restart', () => {
    const f = controlFixture(),
      directory = join(f.root, 'credits'),
      old = readerBudget(directory, 7);
    const spend = (consumer: typeof old, n: number) =>
      consumer(files.digest('key' + n), files.digest('request' + n));
    spend(old, 0);
    spend(old, 1);
    const held = captureTaskBudget(directory, f.store, null),
      original = snapshot(directory);
    expect(() => readerBudget(directory, 9)).toThrow('reader-model-budget-conflict');
    extendTaskBudget(directory, f.store, held, 9, 'run');
    expect(
      snapshot(directory).filter((x) => (x as { name: string }).name !== 'extension.json'),
    ).toEqual(original);
    const first = captureTaskBudget(directory, f.store, held.manifest);
    expect(first).toMatchObject({ limit: 9, used: 2, extendedFrom: held.manifest });
    expect(() => readerBudget(directory, 7)).toThrow('reader-model-budget-conflict');
    const resumed = readerBudget(directory, 9);
    for (let n = 0; n < 9; n++) spend(resumed, n);
    expect(() => spend(resumed, 9)).toThrow('reader-model-budget-exhausted');
    const final = captureTaskBudget(directory, f.store, first.manifest);
    expect(final).toMatchObject({ limit: 9, used: 9 });
    expect(final.extendedFrom).toEqual({ ...held.manifest, runId: 'run' });
    extendTaskBudget(directory, f.store, held, 9, 'run');
    expect(() => extendTaskBudget(directory, f.store, held, 10, 'run')).toThrow(
      'task-budget-extension-conflict',
    );
    const grant = join(directory, 'extension.json'),
      savedGrant = readFileSync(grant);
    unlinkSync(grant);
    expect(() => spend(resumed, 2)).toThrow('task-budget-extension-changed');
    writeFileSync(grant, savedGrant);
    const credit = join(directory, '0.credit');
    writeFileSync(credit, readFileSync(join(directory, '1.credit')));
    expect(() => readerBudget(directory, 9)).toThrow('task-budget-extension-prefix');
  });
  it('retains both grants and all five credits across restart and duplicate requests', () => {
    const f = controlFixture();
    const directory = join(f.root, 'credits');
    const initial = readerBudget(directory, 7);
    const spend = (consumer: typeof initial, n: number) =>
      consumer(files.digest('key' + n), files.digest('request' + n));
    spend(initial, 0);
    spend(initial, 1);
    const first = captureTaskBudget(directory, f.store, null);
    extendTaskBudget(directory, f.store, first, 9, 'run');
    const nine = readerBudget(directory, 9);
    for (let n = 2; n < 5; n++) spend(nine, n);
    const second = captureTaskBudget(directory, f.store, first.manifest);
    expect(second).toMatchObject({ limit: 9, used: 5 });
    const before = snapshot(directory);
    expect(() => extendTaskBudget(directory, f.store, second, 12, 'other')).toThrow(
      'task-budget-extension-conflict',
    );
    extendTaskBudget(directory, f.store, second, 12, 'run');
    expect(
      snapshot(directory).filter((x) => (x as { name: string }).name !== 'extension-9.json'),
    ).toEqual(before);
    const expected = snapshot(directory);
    extendTaskBudget(directory, f.store, second, 12, 'run');
    extendTaskBudget(directory, f.store, first, 9, 'run');
    expect(snapshot(directory)).toEqual(expected);
    expect(() => spend(nine, 5)).toThrow('task-budget-extension-changed');
    const reopened = readerBudget(directory, 12);
    expect(captureTaskBudget(directory, f.store, second.manifest)).toMatchObject({
      limit: 12,
      used: 5,
      extendedFrom: { ...second.manifest, runId: 'run' },
    });
    for (let n = 0; n < 12; n++) spend(reopened, n);
    expect(() => spend(reopened, 12)).toThrow('reader-model-budget-exhausted');
    const parent = join(directory, 'extension.json');
    const bytes = readFileSync(parent);
    writeFileSync(parent, Buffer.concat([bytes, Buffer.from(' ')]));
    expect(() => readerBudget(directory, 12)).toThrow('task-budget-extension-mismatch');
    unlinkSync(parent);
    expect(() => readerBudget(directory, 12)).toThrow('task-budget-extension-chain');
  });
  it('rejects invalid grants, stale usage, wrong directories and pending operations', () => {
    const f = fixture();
    expect(() => extendTaskBudget(f.directory, f.store, f.before, 3, 'run')).toThrow(
      'task-budget-extension-invalid',
    );
    expect(() =>
      extendTaskBudget(f.directory, f.store, { ...f.before, used: 0 }, 4, 'run'),
    ).toThrow('task-budget-current-mismatch');
    f.charge(files.digest('other'), files.digest('other-request'));
    expect(() => extendTaskBudget(f.directory, f.store, f.before, 4, 'run')).toThrow(
      'task-budget-current-mismatch',
    );
    const current = f.capture();
    mkdirSync(join(f.directory, 'lock'));
    expect(() => extendTaskBudget(f.directory, f.store, current, 4, 'run')).toThrow();
    rmdirSync(join(f.directory, 'lock'));
    extendTaskBudget(f.directory, f.store, current, 4, 'run');
    const other = join(f.root, 'other');
    readerBudget(other, 3);
    writeFileSync(join(other, 'extension.json'), readFileSync(join(f.directory, 'extension.json')));
    expect(() => readerBudget(other, 4)).toThrow('task-budget-extension-mismatch');
  });
});

describe('live debit continuity', () => {
  it.each(['open', 'prepare', 'capture', 'repeat'])(
    'retains another writer’s prefix at %s',
    (mode) => {
      const f = fixture(),
        next = [files.digest('next'), files.digest('request')] as const;
      readerBudget(f.directory, 3)(...next);
      const debit = mode === 'open' ? readerBudget(f.directory, 3) : f.charge;
      if (mode === 'prepare') inspectTaskBudgetForRun(f.binding, 'run');
      if (mode === 'capture') captureTaskBudget(f.binding, f.store, null);
      if (mode === 'repeat') debit(...f.one);
      const path = join(f.directory, '1.credit'),
        bytes = readFileSync(path);
      unlinkSync(path);
      expect(() => debit(...f.one)).toThrow('task-budget-rewound');
      expect(() => debit(...next)).toThrow('task-budget-rewound');
      writeFileSync(path, bytes);
      debit(...next);
      expect(f.capture().used).toBe(2);
    },
  );
  it.each(['key', 'hash', 'bytes', 'hole', 'limit', 'directory'])(
    'refuses changed %s on debit',
    (mode) => {
      const f = fixture(),
        path = join(f.directory, '0.credit');
      if (mode === 'directory') {
        renameSync(f.directory, f.directory + '-old');
        mkdirSync(f.directory);
        writeFileSync(
          join(f.directory, 'limit'),
          readFileSync(join(f.directory + '-old', 'limit')),
        );
      } else if (mode === 'limit')
        writeFileSync(join(f.directory, 'limit'), '{"schemaVersion":1,"limit":4}');
      else if (mode === 'hole') renameSync(path, join(f.directory, '1.credit'));
      else if (mode === 'bytes') writeFileSync(path, readFileSync(path, 'utf8') + ' ');
      else
        writeFileSync(
          path,
          JSON.stringify({ key: f.one[0], hash: f.one[1], [mode]: files.digest('changed') }),
        );
      const before = snapshot(f.directory);
      expect(() => f.charge(files.digest('new'), files.digest('request'))).toThrow();
      expect(snapshot(f.directory)).toEqual(before);
      if (mode === 'directory') {
        renameSync(f.directory, f.directory + '-new');
        renameSync(f.directory + '-old', f.directory);
        f.charge(...f.one);
      }
    },
  );
  it('keeps a replacement lock and refuses publication', () => {
    const f = fixture(),
      lock = join(f.directory, 'lock'),
      publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementationOnce((...args) => {
      rmdirSync(lock);
      mkdirSync(lock);
      publish(...args);
    });
    expect(() => f.charge(files.digest('new'), files.digest('request'))).toThrow(
      'task-budget-lock-changed',
    );
    expect(readdirSync(f.directory).sort()).toEqual(['0.credit', 'limit', 'lock']);
    const reopen = readerBudget(f.directory, 3);
    expect(() => reopen(...f.one)).toThrow('EEXIST');
  });
});

describe('debit publication boundaries', () => {
  it('allows opening for STOP after an unreadable credit but never assumes a shorter prefix', () => {
    const f = fixture(),
      path = join(f.directory, '1.credit');
    mkdirSync(path);
    const reopen = readerBudget(f.directory, 3);
    rmdirSync(path);
    expect(() => reopen(...f.one)).toThrow('unsafe-private-file');
    expect(f.capture()).toEqual(f.before);
  });
  it('rejects a false duplicate even when the first credit matches', () => {
    const f = fixture();
    writeFileSync(join(f.directory, '1.credit'), readFileSync(join(f.directory, '0.credit')));
    expect(() => f.charge(...f.one)).toThrow('task-budget-prefix-unknown');
  });
  it('rejects prefix loss while staging a new debit', () => {
    const f = fixture(),
      sync = fs.fsyncSync;
    vi.spyOn(fs, 'fsyncSync').mockImplementationOnce((fd) => {
      sync(fd);
      unlinkSync(join(f.directory, '0.credit'));
    });
    expect(() => f.charge(files.digest('next'), files.digest('request'))).toThrow(
      'task-budget-rewound',
    );
    expect(readdirSync(f.directory)).toEqual(['limit']);
  });
  it('accepts an identical limit published concurrently', () => {
    const f = controlFixture(),
      directory = join(f.root, 'credits'),
      publish = files.publishFile;
    vi.spyOn(files, 'publishFile').mockImplementationOnce((path, bytes) => {
      publish(path, bytes);
      publish(path, bytes);
    });
    readerBudget(directory, 1)(files.digest('key'), files.digest('hash'));
    expect(captureTaskBudget(directory, f.store, null).used).toBe(1);
  });
  it('can retry a failure before link without recording a phantom debit', () => {
    const f = fixture();
    vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
      throw Error('before-link');
    });
    const debit = () => f.charge(files.digest('next'), files.digest('request'));
    expect(debit).toThrow('before-link');
    expect(f.capture()).toEqual(f.before);
    debit();
    expect(f.capture().used).toBe(2);
  });
  it('remembers link before sync, requires the original bytes and retries directory sync', () => {
    const f = fixture(),
      syncFile = fs.fsyncSync;
    vi.spyOn(fs, 'fsyncSync')
      .mockImplementationOnce(syncFile)
      .mockImplementationOnce(() => {
        throw Error('before-sync');
      });
    const debit = () => f.charge(files.digest('next'), files.digest('request'));
    expect(debit).toThrow('before-sync');
    const path = join(f.directory, '1.credit'),
      bytes = readFileSync(path);
    unlinkSync(path);
    expect(debit).toThrow('task-budget-rewound');
    writeFileSync(path, bytes);
    const sync = vi.spyOn(files, 'syncDirectory').mockImplementationOnce(() => {
      throw Error('sync-failed');
    });
    expect(debit).toThrow('sync-failed');
    debit();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(f.capture().used).toBe(2);
  });
  it('requires durable credit bytes before confirming a repeat', () => {
    const f = fixture(),
      sync = fs.fsyncSync;
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      if (fs.fstatSync(fd).isFile()) throw Error('file-sync-failed');
      sync(fd);
    });
    expect(() => f.charge(...f.one)).toThrow('file-sync-failed');
  });
  it('rejects loss during retry and can recover after restoring the exact prefix', () => {
    const f = fixture(),
      path = join(f.directory, '0.credit'),
      bytes = readFileSync(path);
    vi.spyOn(files, 'syncDirectory').mockImplementationOnce(() => unlinkSync(path));
    expect(() => f.charge(...f.one)).toThrow('task-budget-rewound');
    writeFileSync(path, bytes);
    f.charge(...f.one);
  });
  it('does not release the replacement directory lock after publication', () => {
    const f = fixture(),
      publish = files.publishFile,
      old = f.directory + '-old';
    vi.spyOn(files, 'publishFile').mockImplementationOnce((...args) => {
      publish(...args);
      renameSync(f.directory, old);
      mkdirSync(f.directory);
      mkdirSync(join(f.directory, 'lock'));
    });
    const debit = () => f.charge(files.digest('next'), files.digest('request'));
    expect(debit).toThrow('task-budget-lock-changed');
    expect(readdirSync(f.directory)).toEqual(['lock']);
    expect(readdirSync(old).sort()).toEqual(['0.credit', '1.credit', 'limit', 'lock']);
  });
});

describe('uncertain link and staging ownership', () => {
  it('leaves a foreign lock if its parent changed during acquisition', () => {
    const f = fixture(),
      mkdir = fs.mkdirSync;
    const spy = vi.spyOn(fs, 'mkdirSync').mockImplementationOnce((path) => {
      mkdir(path);
      renameSync(f.directory, f.directory + '-old');
      mkdir(f.directory);
      mkdir(path);
      return undefined;
    });
    expect(() => f.charge(...f.one)).toThrow('task-budget-lock-changed');
    spy.mockRestore();
    expect(readdirSync(f.directory)).toEqual(['lock']);
  });
  it('keeps an observed debit when link reports an error after publication', () => {
    const f = fixture(),
      link = fs.linkSync;
    vi.spyOn(fs, 'linkSync').mockImplementationOnce((source, target) => {
      link(source, target);
      throw Error('link-unknown');
    });
    const debit = () => f.charge(files.digest('next'), files.digest('request'));
    expect(debit).toThrow('link-unknown');
    const path = join(f.directory, '1.credit'),
      bytes = readFileSync(path);
    unlinkSync(path);
    expect(debit).toThrow('task-budget-rewound');
    writeFileSync(path, bytes);
    debit();
  });
  it.each(['file', 'root', 'bytes'])(
    'rejects staged %s substitution and preserves foreign files',
    (mode) => {
      const f = fixture(),
        sync = fs.fsyncSync;
      let temporary = '';
      vi.spyOn(fs, 'fsyncSync').mockImplementationOnce((fd) => {
        sync(fd);
        temporary = join(
          f.directory,
          readdirSync(f.directory).find((name) => name.startsWith('.pending-'))!,
        );
        if (mode === 'root') {
          renameSync(f.directory, f.directory + '-old');
          mkdirSync(f.directory);
          mkdirSync(join(f.directory, 'lock'));
        } else if (mode === 'file') unlinkSync(temporary);
        writeFileSync(temporary, 'foreign');
      });
      expect(() => f.charge(files.digest('next'), files.digest('request'))).toThrow();
      expect(readdirSync(f.directory)).not.toContain('1.credit');
      if (mode !== 'bytes') expect(readFileSync(temporary, 'utf8')).toBe('foreign');
      if (mode === 'root') expect(readdirSync(f.directory)).toContain('lock');
    },
  );
});

describe('overlapping first limit publications', () => {
  it.each(['file', 'directory'])('waits for the other opener at %s sync', async (boundary) => {
    const f = controlFixture(),
      directory = join(f.root, 'credits'),
      release = join(f.root, 'release');
    const script = `import fs from 'node:fs';
      import {syncBuiltinESMExports} from 'node:module';
      const [source,root,boundary,release]=process.argv.slice(1);
      const sync=fs.fsyncSync;
      fs.fsyncSync=fd=>{
        if(fs.fstatSync(fd).isDirectory()===(boundary==='directory')){
          fs.writeSync(1,'ready');
          while(!fs.existsSync(release)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1);
        }
        sync(fd);
      };
      syncBuiltinESMExports();
      const {readerBudget}=await import(source);
      readerBudget(root,1);`;
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        script,
        new URL('../../src/adapters/codex/readerBudget.ts', import.meta.url).href,
        directory,
        boundary,
        release,
      ],
      { timeout: 4500 },
    );
    const done = once(child, 'exit');
    try {
      await Promise.race([
        once(child.stdout, 'data'),
        done.then(() => {
          throw Error('opener exited before sync: ' + String(child.stderr.read()));
        }),
      ]);
      const debit = readerBudget(directory, 1);
      const read = fs.readdirSync;
      let overlapped = false,
        lockedReads = 0;
      vi.spyOn(fs, 'readdirSync').mockImplementation(((path: string) => {
        const names = read(path);
        if (
          path === directory &&
          names.includes('lock') &&
          ++lockedReads === 2 && // The first listing reads extensions, the second captures inventory.
          names.some((name) => name.startsWith('.pending-')) &&
          !overlapped
        ) {
          overlapped = true;
          writeFileSync(release, '');
        }
        return names;
      }) as typeof fs.readdirSync);
      debit(files.digest('key'), files.digest('hash'));
      expect(overlapped).toBe(true);
      expect(await done).toEqual([0, null]);
      expect(captureTaskBudget(directory, f.store, null).used).toBe(1);
    } finally {
      writeFileSync(release, '');
      await done;
    }
  });
  it.each(['clean', 'rewound'])(
    'rereads after late staging without replaying publication (%s)',
    (mode) => {
      const f = fixture(),
        path = join(f.directory, '.pending-00000000-0000-4000-8000-000000000000'),
        read = files.readPrivateFile,
        publish = vi.spyOn(files, 'publishFile');
      let staged = false;
      vi.spyOn(files, 'readPrivateFile').mockImplementation((file) => {
        const bytes = read(file);
        if (!staged && file === join(f.directory, '1.credit')) {
          staged = true;
          writeFileSync(path, read(join(f.directory, 'limit')));
        }
        return bytes;
      });
      vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
        unlinkSync(path);
        if (mode === 'rewound') unlinkSync(join(f.directory, '1.credit'));
        return 'timed-out';
      });
      const debit = () => f.charge(files.digest('new'), files.digest('request'));
      if (mode === 'rewound') expect(debit).toThrow('task-budget-rewound');
      else debit();
      expect(staged).toBe(true);
      expect(publish).toHaveBeenCalledTimes(1);
    },
  );
  it('bounds pauses even with a frozen clock and retains a foreign lock', () => {
    const f = fixture(),
      path = join(f.directory, '.pending-00000000-0000-4000-8000-000000000000'),
      lock = join(f.directory, 'lock');
    writeFileSync(path, '');
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    expect(() => f.charge(...f.one)).toThrow('task-budget-inventory-unknown');
    expect(wait).toHaveBeenCalledTimes(20);
    wait.mockImplementationOnce(() => {
      rmdirSync(lock);
      mkdirSync(lock);
      unlinkSync(path);
      return 'timed-out';
    });
    expect(() => f.charge(...f.one)).toThrow('task-budget-lock-changed');
    expect(lstatSync(lock).isDirectory()).toBe(true);
  });
  it('does not wait through unrelated inventory changes', () => {
    const f = fixture();
    writeFileSync(join(f.directory, '.pending-00000000-0000-4000-8000-000000000000'), '');
    writeFileSync(join(f.directory, 'unknown'), '');
    const wait = vi.spyOn(Atomics, 'wait');
    expect(() => f.charge(...f.one)).toThrow('task-budget-inventory-unknown');
    expect(wait).not.toHaveBeenCalled();
  });
  it('refuses a leftover pending file without deleting it or charging', () => {
    const f = fixture(),
      path = join(f.directory, '.pending-00000000-0000-4000-8000-000000000000');
    writeFileSync(path, readFileSync(join(f.directory, 'limit')));
    const before = snapshot(f.directory);
    expect(() => f.charge(files.digest('new'), files.digest('request'))).toThrow(
      'task-budget-inventory-unknown',
    );
    expect(snapshot(f.directory)).toEqual(before);
  });
});
