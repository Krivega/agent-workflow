import { lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { digest, publishFile, syncDirectory } from '../adapters/artifacts/files.js';
import { identifier, requireContract } from '../contracts/project.js';
import {
  directoryId,
  pinDispatchInstance,
  privateStat,
  readDispatchFile,
  type DispatchInstanceState,
} from './dispatchInstance.js';
import { withAdmissionLock } from './taskDispatchLock.js';

const conflict = 'dispatch-store-unverified';
const denied = 'dispatch-instance-denied';
type Authority = Omit<
  DispatchInstanceState,
  'generation' | 'previous' | 'receiptSha256' | 'observationSha256'
> & {
  observationSha256: string | null;
};

// Only the trusted host supplies these callbacks. It authenticates the actor,
// obtains the expected observation independently and holds exclusion across
// all writers, including replacements, rollback and recovery. An interruption
// of protection or delegation requires a fresh, never reused protection id.
type Settings = {
  directory: string;
  store: string;
  witness: string;
  authority(): Authority;
  authenticatedActor(): string;
};

// The lock and both writes must use the same paths even if a callback reloads
// its configuration object. Only the host's current authority is dynamic.
function bindPaths(source: Settings): Settings {
  const { directory, store, witness } = source;
  return {
    directory,
    store,
    witness,
    authority: () => source.authority(),
    authenticatedActor: () => source.authenticatedActor(),
  };
}

function authority(settings: Settings) {
  const { policyOwner, hostId, protection, operators, observationSha256, temporalTls, entries } =
    settings.authority();
  identifier(policyOwner);
  identifier(hostId);
  identifier(protection);
  requireContract(Array.isArray(operators), denied);
  return structuredClone({
    policyOwner,
    hostId,
    protection,
    operators,
    observationSha256,
    temporalTls,
    entries,
  });
}

function writer(settings: Settings, ownerOnly = false) {
  const policy = authority(settings);
  const actor = identifier(settings.authenticatedActor());
  requireContract(
    actor === policy.policyOwner || (!ownerOnly && policy.operators.includes(actor)),
    denied,
  );
  return { policy, actor };
}

function roots(settings: Settings) {
  const paths = [settings.directory, settings.store, settings.witness];
  const ids = paths.map((path) => {
    privateStat(path);
    return directoryId(path);
  });
  return { paths, ids };
}

type Action = 'initialize' | 'invalidate' | 'select' | 'confirm';
type Decision = {
  version: 1;
  roots: ReturnType<typeof roots>;
  hostId: string;
  parent: string | null;
  action: Action;
  actor: string;
  policyOwner: string;
  protection: string;
  generation: number;
  previous: string | null;
  observationSha256: string | null;
  receiptSha256: string | null;
};
type Entry = { record: Decision; hash: string; name: string; bytes: Buffer };

function encode(record: Decision, index: number): Entry {
  const bytes = Buffer.from(JSON.stringify(record));
  const hash = digest(bytes);
  return { record, hash, name: index + '-' + hash, bytes };
}

const intentPrefix = 'dispatch-intent-';
function intentNames(directory: string) {
  return readdirSync(directory).filter((name) => name.toLowerCase().startsWith(intentPrefix));
}

function readHistory(settings: Settings, genesis: string, repair = false) {
  const locations = roots(settings);
  const intents = intentNames(settings.directory);
  const indexed = new Map(
    intents.map((file) => {
      requireContract(file.startsWith(intentPrefix), conflict);
      const name = file.slice(intentPrefix.length);
      return [name.split('-')[0], name];
    }),
  );
  const witnesses = readdirSync(settings.witness);
  const primary = new Set(witnesses);
  const mirrors = readdirSync(settings.store);
  const stored = new Set(mirrors);
  const count = intents.length;
  const entries: Entry[] = [];
  for (let index = 0; index < count; index++) {
    const name = indexed.get(String(index));
    requireContract(name, conflict);
    const bytes = readDispatchFile(join(settings.directory, intentPrefix + name)).bytes;
    const record = JSON.parse(bytes.toString()) as Decision;
    const entry = encode(record, index);
    const previous = entries.at(-1);
    requireContract(
      name === entry.name &&
        bytes.equals(entry.bytes) &&
        record.version === 1 &&
        same(record.roots, locations) &&
        record.parent === (previous?.hash ?? null) &&
        (previous ? record.hostId === previous.record.hostId : entry.hash === genesis),
      conflict,
    );
    const finalRepair = repair && index === count - 1;
    if (primary.delete(name)) {
      requireContract(readDispatchFile(join(settings.witness, name)).bytes.equals(bytes), conflict);
    } else
      requireContract(finalRepair && record.action === 'invalidate' && !stored.has(name), conflict);
    if (stored.delete(name)) {
      requireContract(readDispatchFile(join(settings.store, name)).bytes.equals(bytes), conflict);
    } else requireContract(finalRepair, conflict);
    entries.push(entry);
  }
  requireContract(entries.length > 0 && primary.size === 0 && stored.size === 0, conflict);
  // A previous writer may have lost the reply after linking the final name
  // but before syncing its directory. Reestablish durability even on retry.
  syncDirectory(settings.directory);
  syncDirectory(settings.witness);
  syncDirectory(settings.store);
  requireContract(
    same(roots(settings), locations) &&
      same(new Set(intentNames(settings.directory)), new Set(intents)) &&
      same(new Set(readdirSync(settings.witness)), new Set(witnesses)) &&
      same(new Set(readdirSync(settings.store)), new Set(mirrors)),
    conflict,
  );
  return entries;
}

function publish(root: string, entry: Entry, prefix = '') {
  publishFile(join(root, prefix + entry.name), entry.bytes);
  syncDirectory(root);
}

// The sender's intent must survive before the witness decides. If the mirror
// write fails, rolling back the witness alone must not revive the previous pin.
function append(settings: Settings, entries: Entry[], record: Decision, check: () => void) {
  const next = encode(record, entries.length);
  for (const root of [settings.directory, settings.witness, settings.store]) {
    check();
    requireContract(same(roots(settings), record.roots), conflict);
    publish(root, next, root === settings.directory ? intentPrefix : '');
  }
  check();
  const genesis = entries[0]?.hash ?? next.hash;
  requireContract(readHistory(settings, genesis).at(-1)!.hash === next.hash, conflict);
  return next.hash;
}

// Provision once, on independently confirmed virgin storage. Retain the
// returned genesis outside both roots. Opening never bootstraps a lost store.
// Coordinated rollback of the complete history needs external exclusion.
export function initializeDispatchInstanceStore(sourceSettings: Settings) {
  const settings = bindPaths(sourceSettings);
  const { directory, store, witness } = settings;
  privateStat(directory);
  const sender = directoryId(directory);
  return withAdmissionLock(directory, () => {
    const source = writer(settings, true);
    const { policy, actor } = source;
    requireContract(store !== witness && intentNames(directory).length === 0, conflict);
    for (const path of [store, witness]) {
      requireContract(
        resolve(path) === path && !lstatSync(path, { throwIfNoEntry: false }),
        conflict,
      );
      // Parents must already exist, so the two new directories cannot nest.
      // Compare identities to catch case aliases of the sender.
      for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent))
        requireContract(!same(directoryId(parent), sender), conflict);
    }
    for (const path of [store, witness]) {
      mkdirSync(path, { mode: 0o700 });
      syncDirectory(dirname(path));
    }
    const record: Decision = {
      version: 1,
      roots: roots(settings),
      hostId: policy.hostId,
      parent: null,
      action: 'initialize',
      actor,
      policyOwner: policy.policyOwner,
      protection: policy.protection,
      generation: 1,
      previous: null,
      observationSha256: null,
      receiptSha256: null,
    };
    return append(settings, [], record, () =>
      requireContract(same(writer(settings, true), source), conflict),
    );
  });
}

export function dispatchInstanceStore(sourceSettings: Settings & { genesis: string }) {
  const settings = bindPaths(sourceSettings);
  const { directory } = settings;
  const { genesis } = sourceSettings;
  const history = () => readHistory(settings, genesis);
  const head = () => history().at(-1)!.hash;

  function state(record: Decision, policy: Authority): DispatchInstanceState {
    requireContract(
      record.observationSha256 !== null &&
        record.observationSha256 === policy.observationSha256 &&
        record.hostId === policy.hostId &&
        record.policyOwner === policy.policyOwner &&
        record.protection === policy.protection,
      conflict,
    );
    requireContract(
      record.actor === policy.policyOwner || policy.operators.includes(record.actor),
      denied,
    );
    return {
      ...policy,
      observationSha256: record.observationSha256,
      generation: record.generation,
      previous: record.previous,
      receiptSha256: record.receiptSha256,
    };
  }
  const current = () => state(history().at(-1)!.record, authority(settings));

  // An orphan can be visible after link even if the original directory sync
  // failed. Do not spend this generation until that exact receipt is durable.
  function retirement(old: Decision, abandoned: string | null) {
    requireContract(old.observationSha256 !== null && !(old.receiptSha256 && abandoned), conflict);
    const path = join(directory, 'dispatch-pin-' + old.generation);
    const previous = old.receiptSha256 ?? abandoned;
    if (previous === null) {
      requireContract(!lstatSync(path, { throwIfNoEntry: false }), conflict);
      return { generation: old.generation, previous: old.previous };
    }
    requireContract(digest(readDispatchFile(path).bytes) === previous, conflict);
    syncDirectory(directory);
    return { generation: old.generation + 1, previous };
  }

  function transition(action: 'select' | 'invalidate', expected: string, abandoned: string | null) {
    return withAdmissionLock(directory, () => {
      const source = writer(settings);
      const { actor, policy } = source;
      const entries = history();
      const last = entries.at(-1)!;
      const retry = last.record.parent === expected;
      const before = retry ? entries.at(-2)! : last;
      const old = before.record;
      requireContract(before.hash === expected && old.hostId === policy.hostId, conflict);
      requireContract(
        old.protection === policy.protection ||
          !entries.some(
            (entry) => entry.hash !== last.hash && entry.record.protection === policy.protection,
          ),
        conflict,
      );
      const next: Decision = {
        ...old,
        parent: expected,
        action,
        actor,
        policyOwner: policy.policyOwner,
        protection: policy.protection,
        observationSha256: null,
        receiptSha256: null,
      };
      if (action === 'select') {
        requireContract(
          old.observationSha256 === null &&
            policy.observationSha256 !== null &&
            /^[a-f0-9]{64}$/u.test(policy.observationSha256),
          conflict,
        );
        // Never revive an in-flight observation after invalidation, even if
        // the old generation had no local receipt and the bytes match again.
        requireContract(
          !entries.some(
            (entry) =>
              entry.record.action === 'select' &&
              entry.record.protection === policy.protection &&
              !(retry && entry === last),
          ),
          conflict,
        );
        next.observationSha256 = policy.observationSha256;
      } else {
        // A locally published, unconfirmed receipt may survive the loss of
        // delegation. Preserve its exact independently reconciled bytes as
        // history only. Never promote it to a confirmed head.
        Object.assign(next, retirement(old, abandoned));
      }
      if (retry) {
        requireContract(same(last.record, next), conflict);
        return last.hash;
      }
      return append(settings, entries, next, () =>
        requireContract(same(writer(settings), source), conflict),
      );
    });
  }

  // pinDispatchInstance calls this only under the sender's admission lock,
  // after syncing its own receipt. Keep the callback private.
  function confirm(expected: DispatchInstanceState, receiptSha256: string, actor: string) {
    const entries = history();
    const last = entries.at(-1)!;
    const check = () => {
      const actual = writer(settings);
      requireContract(
        actual.actor === actor &&
          same(state(last.record, actual.policy), expected) &&
          expected.receiptSha256 === null &&
          digest(readDispatchFile(join(directory, 'dispatch-pin-' + expected.generation)).bytes) ===
            receiptSha256,
        conflict,
      );
    };
    append(
      settings,
      entries,
      { ...last.record, parent: last.hash, action: 'confirm', actor, receiptSha256 },
      check,
    );
  }

  return {
    directory,
    head,
    current,
    invalidate: (expected: string, abandoned: string | null = null) =>
      transition('invalidate', expected, abandoned),
    select: (expected: string) => transition('select', expected, null),
    pin: (deadline: Date) =>
      pinDispatchInstance(
        { directory, current, authenticatedActor: () => settings.authenticatedActor(), confirm },
        deadline,
      ),
    // Only after independent reconciliation of the exact outcome. Without
    // the witness, only a final closure can be completed, never a grant.
    repair(expected: string) {
      return withAdmissionLock(directory, () => {
        const source = writer(settings, true);
        const entries = readHistory(settings, genesis, true);
        const last = entries.at(-1)!;
        requireContract(
          last.hash === expected && last.record.hostId === source.policy.hostId,
          conflict,
        );
        const check = () =>
          requireContract(
            same(writer(settings, true), source) && same(roots(settings), last.record.roots),
            conflict,
          );
        if (!lstatSync(join(settings.witness, last.name), { throwIfNoEntry: false })) {
          const old = entries.at(-2)?.record;
          const closed = last.record;
          requireContract(
            old &&
              closed.action === 'invalidate' &&
              closed.observationSha256 === null &&
              closed.receiptSha256 === null,
            conflict,
          );
          const orphan =
            old.receiptSha256 === null && closed.generation !== old.generation
              ? closed.previous
              : null;
          const next = retirement(old, orphan);
          requireContract(
            next.generation === closed.generation && next.previous === closed.previous,
            conflict,
          );
          check();
          publish(settings.witness, last);
        }
        const path = join(settings.store, last.name);
        check();
        if (!lstatSync(path, { throwIfNoEntry: false })) publish(settings.store, last);
        check();
        requireContract(head() === expected, conflict);
        return expected;
      });
    },
  };
}
