import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { Connection } from '@temporalio/client';
import {
  digest,
  publishFile,
  readPrivateFile,
  syncDirectory,
} from '../adapters/artifacts/files.js';
import type { TaskBackendRoute } from '../adapters/project/taskBackend.js';
import {
  parsePrivateTlsFiles,
  temporalClientTls,
} from '../adapters/project/taskDispatchTransport.js';
import { parsePreparedTaskRegistration } from '../client/preparedTaskRegistration.js';
import type { LocalProjectRegistration, PrivateTlsFiles } from '../contracts/preparation.js';
import { identifier, object, parseProject, requireContract, text } from '../contracts/project.js';
import { registrationsSha256 } from './hostIdentity.js';
import { hostQueues } from './hostQueues.js';
import { observePollerProgress, pollerIdentity, type Configuration } from './observePollers.js';
import { withAdmissionLock } from './taskDispatchLock.js';

const conflict = 'dispatch-instance-unverified';
type Local = Omit<Configuration, 'configurationSha256'>;

function sha(value: unknown) {
  const hash = text(value);
  requireContract(/^[a-f0-9]{64}$/u.test(hash), conflict);
  return hash;
}

export function parseDispatchObservation(bytes: Buffer, expected: string, local: Local) {
  requireContract(digest(bytes) === sha(expected), conflict);
  const row = object(JSON.parse(bytes.toString()) as unknown);
  const configuration = {
    schemaVersion: local.schemaVersion,
    address: local.address,
    namespace: local.namespace,
    taskQueue: local.taskQueue,
    pollers: local.pollers.map(({ taskQueue, type }) => ({ taskQueue, type })),
    registrationsSha256: local.registrationsSha256,
    configurationSha256: sha(object(row.configuration).configurationSha256),
  };
  const raw = object(row.owner);
  requireContract(typeof raw.pid === 'number', conflict);
  const owner = { pid: raw.pid, id: text(raw.id) };
  const identity = pollerIdentity(configuration, owner);
  let previous = -1;
  requireContract(Array.isArray(row.others), conflict);
  const others = row.others.map((item: unknown) => {
    const { taskQueue, type, identities } = object(item);
    const index = local.pollers.findIndex(
      (pair) => pair.taskQueue === taskQueue && pair.type === type,
    );
    requireContract(index > previous, conflict);
    previous = index;
    requireContract(
      Array.isArray(identities) &&
        identities.length &&
        new Set(identities).size === identities.length,
      conflict,
    );
    for (const other of identities as unknown[]) {
      const value = text(other);
      requireContract(value !== identity && Buffer.from(value).toString() === value, conflict);
    }
    return { taskQueue, type, identities };
  });
  // Rebuild the exact update.py line, including key order and the final LF.
  // Duplicate fields, invalid UTF-8 and rounded numbers cannot round-trip.
  const canonical = {
    kind: 'worker-update-observation',
    schemaVersion: 1,
    archiveSha256: sha(row.archiveSha256),
    lockfileSha256: sha(row.lockfileSha256),
    configuration,
    owner,
    identity,
    others,
  };
  requireContract(bytes.equals(Buffer.from(JSON.stringify(canonical) + '\n')), conflict);
  return { configuration, owner, historicalOtherPairs: others.length };
}

type Entry = { route: TaskBackendRoute; registration: LocalProjectRegistration; threadId: string };

// Trusted sender inputs only. current() rereads the authenticated policy, full
// host inventory (including retained workspaces and common Git identity where
// applicable) and an independent, rollback-resistant head. Invalidate the old
// head BEFORE replacement. Select the next generation with a null receipt.
// Never reuse an epoch after loss of exclusion or authority, even if the
// same actor returns.
// The caller holds this external protection through dispatch and handoff.
export type DispatchInstanceState = {
  policyOwner: string;
  hostId: string;
  operators: readonly string[];
  protection: string;
  generation: number;
  previous: string | null;
  receiptSha256: string | null;
  observationSha256: string;
  temporalTls: PrivateTlsFiles;
  entries: readonly Entry[];
};
type Host = { directory: string; current(): DispatchInstanceState };
type Publisher = Host & {
  authenticatedActor(): string;
  // Synchronous durable compare-and-set against the whole independent state
  // and authenticated actor under the same protection. Never infer confirmation
  // from local files, including on recovery from a missing reply.
  confirm(expected: DispatchInstanceState, receiptSha256: string, actor: string): void;
};

function inventory({ hostId, entries }: DispatchInstanceState) {
  const first = entries[0];
  requireContract(first, conflict);
  const projects = new Set<string>();
  const parsed = entries.map(({ route, registration, threadId }) => {
    const config = parsePreparedTaskRegistration(
      { schemaVersion: 1, ...route, registration },
      realpathSync(registration.workspaceRoot),
    );
    const project = parseProject(config.registration.project);
    const approval = config.registration.taskTemplates?.approval;
    requireContract(
      same(route, first.route) &&
        registration.hostId === hostId &&
        registration.owner === first.registration.owner &&
        !projects.has(project.projectId) &&
        (approval === undefined || approval.threadId === threadId),
      conflict,
    );
    projects.add(project.projectId);
    return { registration: config.registration, threadId: text(threadId) };
  });
  const queues = hostQueues(first.route.taskQueue, parsed);
  requireContract(!queues.finalization.length || parsed.length === 1, conflict);
  return {
    schemaVersion: 1,
    ...first.route,
    pollers: queues.pollers,
    registrationsSha256: registrationsSha256(parsed),
  };
}

export function directoryId(path: string) {
  const stat = lstatSync(path, { bigint: true });
  requireContract(realpathSync(path) === path && stat.isDirectory(), conflict);
  return [String(stat.dev), String(stat.ino)];
}

export function privateStat(path: string) {
  const stat = lstatSync(path, { bigint: true });
  requireContract(
    Number(stat.uid) === process.geteuid?.() && (stat.mode & 0o077n) === 0n,
    conflict,
  );
  return stat;
}

function stamp(path: string) {
  const stat = privateStat(path);
  requireContract(stat.isFile() && stat.nlink === 1n, conflict);
  return [String(stat.dev), String(stat.ino), String(stat.ctimeNs)];
}

export function readDispatchFile(path: string) {
  const before = stamp(path);
  const bytes = readPrivateFile(path);
  requireContract(same(stamp(path), before), conflict);
  return { before, bytes };
}

// Each numbered file contains its predecessor digest and the exact update
// line. The independent head authenticates the whole prefix, including its
// length. Only the selected, still unconfirmed last file may be absent.
function history(directory: string, state: DispatchInstanceState) {
  const { generation, previous, receiptSha256 } = state;
  requireContract(Number.isSafeInteger(generation) && generation > 0, conflict);
  const prefix = 'dispatch-pin-';
  const names = new Set(
    readdirSync(directory).filter((name) => name.toLowerCase().startsWith(prefix)),
  );
  let prior: string | null = null;
  for (let i = 1; i < generation; i++) {
    const name = prefix + i;
    requireContract(names.delete(name), conflict);
    const { bytes } = readDispatchFile(join(directory, name));
    requireContract(object(JSON.parse(bytes.toString()) as unknown).previous === prior, conflict);
    prior = digest(bytes);
  }
  requireContract(prior === previous, conflict);
  const name = prefix + generation;
  const path = join(directory, name);
  const saved = names.delete(name) ? readDispatchFile(path).bytes : undefined;
  requireContract(
    names.size === 0 && (receiptSha256 === null || (saved && digest(saved) === receiptSha256)),
    conflict,
  );
  return { path, saved };
}

function snapshot(host: Host, publisher?: Publisher) {
  const { directory } = host;
  privateStat(directory);
  const root = directoryId(directory);
  const state = structuredClone(host.current());
  const { policyOwner, hostId, operators, protection, generation, previous, observationSha256 } =
    state;
  identifier(policyOwner);
  identifier(hostId);
  identifier(protection);
  const { path, saved } = history(directory, state);
  let actor: string;
  if (publisher) actor = identifier(publisher.authenticatedActor());
  else {
    requireContract(state.receiptSha256 !== null && saved, conflict);
    actor = identifier(object(JSON.parse(saved.toString()) as unknown).actor);
  }
  requireContract(
    actor === policyOwner || (Array.isArray(operators) && operators.includes(actor)),
    'dispatch-instance-denied',
  );
  const observation = readDispatchFile(join(directory, 'dispatch-instance.json'));
  const { configuration, owner } = parseDispatchObservation(
    observation.bytes,
    observationSha256,
    inventory(state),
  );
  const paths = parsePrivateTlsFiles(state.temporalTls);
  const stamps = () => Object.values(paths).map((path) => stamp(path));
  const tlsFiles = stamps();
  const tls = temporalClientTls(paths);
  requireContract(same(stamps(), tlsFiles), conflict);
  const caSha256 = digest(tls.serverRootCACertificate);
  const certSha256 = digest(tls.clientCertPair.crt);
  const receipt = Buffer.from(
    JSON.stringify({
      version: 1,
      directory,
      root,
      workspaces: state.entries.map(({ registration }) => directoryId(registration.workspaceRoot)),
      hostId,
      policyOwner,
      actor,
      protection,
      generation,
      previous,
      observationSha256,
      observation: observation.bytes.toString(),
      caSha256,
      certSha256,
    }),
  );
  requireContract(!saved || saved.equals(receipt), conflict);
  return {
    state,
    actor,
    caSha256,
    certSha256,
    path,
    published: saved !== undefined,
    receipt,
    observation,
    configuration,
    owner,
    tlsFiles,
    tls,
  };
}

async function observe(host: Host, deadline: Date, publisher?: Publisher) {
  const until = Math.min(deadline.getTime(), Date.now() + 120000);
  const end = performance.now() + (until - Date.now());
  const timely = () => requireContract(Date.now() < until && performance.now() < end, conflict);
  timely();
  const initial = snapshot(host, publisher);
  const remaining = () => Math.min(until - Date.now(), Math.floor(end - performance.now()));
  const { configuration, owner, tls, receipt, state, caSha256, certSha256 } = initial;
  const { hostId, generation, observationSha256 } = state;
  const receiptSha256 = digest(receipt);
  const connection = Connection.lazy({ address: configuration.address, tls });
  async function close() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        connection.close(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('dispatch-instance-close-unknown')),
            remaining(),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  let progress;
  try {
    requireContract(connection.options.address === configuration.address, conflict);
    timely();
    progress = await observePollerProgress(
      connection,
      configuration,
      owner,
      new Date(Date.now() + remaining()),
    );
  } catch (failure) {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError([failure, cleanup], 'dispatch-instance-close-unknown', {
        cause: failure,
      });
    }
    throw failure;
  }
  await close();
  function verify() {
    timely();
    requireContract(same(snapshot(host, publisher), initial), conflict);
    timely();
  }
  verify();
  const binding = {
    hostId,
    generation,
    receiptSha256,
    observationSha256,
    configuration,
    caSha256,
    certSha256,
    progress,
  };
  return { initial, verify, binding, timely };
}

export async function pinDispatchInstance(host: Publisher, deadline: Date) {
  const { directory } = host;
  const { initial, verify, binding } = await observe(host, deadline, host);
  requireContract(host.directory === directory, conflict);
  return withAdmissionLock(directory, () => {
    verify();
    if (initial.state.receiptSha256 === null) {
      if (!initial.published) {
        publishFile(initial.path, initial.receipt);
        initial.published = true;
      }
      syncDirectory(directory);
      verify();
      host.confirm(structuredClone(initial.state), binding.receiptSha256, initial.actor);
      initial.state.receiptSha256 = binding.receiptSha256;
      verify();
    }
    return binding;
  });
}

// Consume once under the sender's admission lock immediately before its
// decision. A reservation and a send each require their own fresh observation.
export async function checkDispatchInstance(host: Host, deadline: Date) {
  const { initial, verify, binding, timely } = await observe(host, deadline);
  let consumed = false;
  const consume = (directory: string, entry: Entry) => {
    requireContract(!consumed, conflict);
    consumed = true;
    const expected = structuredClone(entry);
    requireContract(
      directory === host.directory &&
        initial.state.entries.some((candidate) => same(candidate, expected)),
      conflict,
    );
    verify();
    return binding;
  };
  return Object.assign(consume, { timely });
}
