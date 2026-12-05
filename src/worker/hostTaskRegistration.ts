import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import {
  digest,
  publishFile,
  readPrivateFile,
  readProjectFile,
  syncDirectory,
} from '../adapters/artifacts/files.js';
import {
  inspectTaskBindings,
  parseTaskBackendPolicy,
  requireUnpreparedTask,
  taskBackendGuard,
  taskDispatchControlPath,
  taskDispatchOriginPath,
  trustedTaskBackendRegistration,
} from '../adapters/project/taskBackend.js';
import { parsePreparedTaskRegistration } from '../client/localTask.js';
import {
  exactFields,
  identifier,
  object,
  relativePath,
  requireContract,
} from '../contracts/project.js';
import {
  hasHostPreparation,
  hostPreparationDirectory,
  withPolicyAdmissionLock,
} from './taskDispatchLock.js';

type Inventory = ReturnType<typeof inspectTaskBindings>;
type Request = {
  projectId: string;
  workspaceId: string;
  workspaceRoot: string;
  owner: string;
  hostId: string;
  generation: number;
  taskId: string;
  card: string;
  sha256: string;
};
// Only the trusted local sender supplies these settings. Its authenticated
// identity and the owner's current project grants never come from the request.
type Host = {
  directory: string;
  workspace: string;
  current(): { config: unknown; policyOwner: string; actor: string; registrars: readonly string[] };
};
type Receipt = {
  version: 1;
  previous: string | null;
  directory: string;
  policyOwner: string;
  actor: string;
  request: Request;
  binding: Inventory['scope']['binding'];
  assignments: Inventory['assignments'];
  before: string;
  after: string;
};
const conflict = 'backend-registration-conflict';
const unknown = 'backend-registration-unknown';
const denied = 'backend-registration-denied';
const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function ownedDirectory(path: string) {
  const stat = lstatSync(path);
  requireContract(
    stat.isDirectory() &&
      realpathSync(path) === path &&
      stat.uid === process.geteuid?.() &&
      (stat.mode & 0o022) === 0,
    denied,
  );
}

// Publish a whole intent directory first. Only moving its ready policy into
// place commits the receipt. A surviving ready file can resume that exact move.
// Its absence never authorizes replay over an older or unrelated policy.
function history(home: string, directory: string) {
  const path = join(home, 'backend-policy.json');
  const ledger = join(home, 'backend-registrations');
  const bytes = readPrivateFile(path);
  // Independent names at the sender detect loss of the ledger or its tail
  // even if no open preparation has observed the new policy yet.
  const prefix = 'registration-' + digest(home) + '-';
  const witnesses = new Set(readdirSync(directory).filter((name) => name.startsWith(prefix)));
  let missingWitness: string | undefined;
  const rows: Receipt[] = [];
  let previous: string | null = null;
  let pending: string | undefined;
  if (present(ledger)) {
    ownedDirectory(home);
    ownedDirectory(directory);
    ownedDirectory(ledger);
    const names = readdirSync(ledger).sort(
      (a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10),
    );
    for (const [index, name] of names.entries()) {
      const folder = join(ledger, name);
      ownedDirectory(folder);
      const raw = readPrivateFile(join(folder, 'receipt'));
      const receipt = JSON.parse(raw.toString()) as Receipt;
      requireContract(
        name === index + '-' + digest(raw) &&
          receipt.version === 1 &&
          receipt.directory === directory &&
          receipt.previous === previous &&
          (index === 0 || rows[index - 1]!.after === receipt.before),
        unknown,
      );
      const next = join(folder, 'next');
      if (present(next)) {
        requireContract(index === names.length - 1, unknown);
        pending = next;
      }
      const witness = prefix + name;
      if (witnesses.delete(witness))
        requireContract(readPrivateFile(join(directory, witness)).toString() === name, unknown);
      else {
        requireContract(pending !== undefined, unknown);
        missingWitness = join(directory, witness);
      }
      rows.push(receipt);
      previous = name;
    }
    const last = rows.at(-1);
    requireContract(
      last !== undefined && digest(bytes) === (pending ? last.before : last.after),
      unknown,
    );
    // A crash may have lost the reply just after rename. Persist both
    // directories before accepting the resulting state on any read path.
    syncDirectory(home);
    syncDirectory(join(ledger, previous!));
  }
  requireContract(witnesses.size === 0, unknown);
  return { path, ledger, bytes, rows, previous, pending, missingWitness };
}

function checkHistory(rows: Receipt[], inventory: Inventory) {
  const {
    scope: { binding },
    assignments,
  } = inventory;
  for (const row of rows) {
    if (row.binding.projectId !== binding.projectId) continue;
    requireContract(
      inventory.policy.bindings.some((entry) => same(entry, row.binding)) &&
        Object.entries(row.assignments).every(([name, hash]) => assignments[name] === hash) &&
        digest(readProjectFile(row.binding.workspaceRoot, row.binding.card)) === row.request.sha256,
      conflict,
    );
  }
}

// Called under the sender lock even when A has not yet observed B. A pending
// registration or rollback blocks authorization without preventing revocation.
export function checkRegisteredTasks(directory: string, inventory: Inventory) {
  const log = history(inventory.policy.home, directory);
  requireContract(
    !log.pending &&
      same(parseTaskBackendPolicy(inventory.policy.home, log.bytes), inventory.policy),
    unknown,
  );
  checkHistory(log.rows, inventory);
}

function checkReplacement(path: string, metadata: { mode: number; uid: number; gid: number }) {
  const stat = lstatSync(path);
  requireContract(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.uid === metadata.uid &&
      stat.gid === metadata.gid &&
      stat.mode === metadata.mode,
    unknown,
  );
}

function stage(
  home: string,
  log: ReturnType<typeof history>,
  receipt: Receipt,
  bytes: Buffer,
  metadata: { mode: number; uid: number; gid: number },
) {
  const staging = mkdtempSync(join(home, '.registration-'));
  const raw = Buffer.from(JSON.stringify(receipt));
  const name = log.rows.length + '-' + digest(raw);
  const folder = join(staging, name);
  mkdirSync(folder, { mode: 0o700 });
  publishFile(join(folder, 'receipt'), raw);
  publishFile(join(folder, 'next'), bytes, metadata.mode & 0o777);
  checkReplacement(join(folder, 'next'), metadata);
  syncDirectory(folder);
  syncDirectory(staging);
  if (log.previous === null) renameSync(staging, log.ledger);
  else {
    renameSync(folder, join(log.ledger, name));
    rmdirSync(staging);
  }
}

function inspectRegistration(
  host: Host,
  request: Request,
  guard: ReturnType<typeof taskBackendGuard>,
) {
  const { workspace, directory } = host;
  const { projectId, workspaceId, taskId, card } = request;
  requireContract(!present(join(directory, 'quiesced')), 'task-dispatch-quiesced');
  const { config, policyOwner, actor, registrars } = host.current();
  requireContract(
    identifier(actor) === identifier(policyOwner) ||
      (Array.isArray(registrars) && registrars.includes(actor)),
    denied,
  );
  const policy = guard.assert()!;
  const { home, bindings } = policy;
  ownedDirectory(home);
  const seed = bindings?.find((row) => row.projectId === projectId);
  requireContract(bindings && seed && seed.workspaceId === workspaceId, conflict);
  const pinned = trustedTaskBackendRegistration(policy, workspace, seed);
  const { registration } = parsePreparedTaskRegistration(pinned, workspace);
  requireContract(
    same(pinned, config) &&
      registration.owner === request.owner &&
      registration.hostId === request.hostId &&
      registration.generation === request.generation,
    conflict,
  );
  const log = history(home, directory);
  requireContract(same(parseTaskBackendPolicy(home, log.bytes), policy), unknown);
  const metadata = lstatSync(log.path);
  requireContract(metadata.uid === process.geteuid?.(), denied);
  const binding = { ...seed, taskId, card };
  const prior = log.rows.find(
    (row) => row.binding.projectId === projectId && row.binding.taskId === taskId,
  );
  const complete = prior !== undefined && !(log.pending && prior === log.rows.at(-1));
  requireContract(!log.pending || (prior && !complete), unknown);
  if (prior)
    requireContract(
      same(prior.request, request) &&
        same(prior.binding, binding) &&
        prior.actor === actor &&
        prior.policyOwner === policyOwner,
      conflict,
    );
  if (!complete) {
    const workflow = 'aw/task/' + projectId + '/' + taskId;
    const archive = taskDispatchOriginPath(workspace, workflow);
    const dispatch = join(directory, digest(workflow));
    requireContract(
      !bindings.some((row) => row.projectId === projectId && row.taskId === taskId) &&
        !hasHostPreparation(hostPreparationDirectory(directory, projectId, taskId)) &&
        ![
          archive + '.json',
          archive + '.run.json',
          taskDispatchControlPath(workspace, projectId, workflow),
          dispatch + '.intent.json',
          dispatch + '.run.json',
          dispatch + '.sending',
          join(home, 'backend-assignments', projectId, 'assignment-lock'),
        ].some(present),
      conflict,
    );
  }
  const proposed = complete ? bindings : [...bindings, binding];
  const inventory = inspectTaskBindings(
    { ...policy, bindings: proposed },
    workspace,
    projectId,
    taskId,
    complete,
  );
  checkHistory(log.rows, inventory);
  requireContract(digest(readProjectFile(workspace, card)) === request.sha256, conflict);
  if (!complete)
    requireUnpreparedTask(home, projectId, taskId, {
      cardName: basename(card),
      origin: request.sha256,
    });
  const bytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 3,
      newTasks: policy.newTasks,
      startAdmission: policy.startAdmission,
      bindings: proposed,
    }),
  );
  const receipt: Receipt = prior ?? {
    version: 1,
    previous: log.previous,
    directory,
    policyOwner,
    actor,
    request,
    binding,
    assignments: inventory.assignments,
    before: digest(log.bytes),
    after: digest(bytes),
  };
  requireContract(readPrivateFile(log.path).equals(log.bytes), unknown);
  return { home, log, metadata, bytes, receipt, complete };
}

export function registerHostTask(host: Host, value: Request): Receipt {
  const request = structuredClone(value);
  exactFields(object(request), [
    'projectId',
    'workspaceId',
    'workspaceRoot',
    'owner',
    'hostId',
    'generation',
    'taskId',
    'card',
    'sha256',
  ]);
  identifier(request.taskId);
  relativePath(request.card);
  const { workspace } = host;
  requireContract(request.workspaceRoot === workspace, conflict);
  const directory = host.directory;
  ownedDirectory(directory);
  const guard = taskBackendGuard(workspace, true);
  const settings = { workspace, directory, current: () => host.current() };
  return withPolicyAdmissionLock(directory, workspace, (checkLock) => {
    const inspect = () => inspectRegistration(settings, request, guard);
    const initial = inspect();
    checkLock();
    if (!initial.complete) {
      if (!initial.log.pending)
        stage(initial.home, initial.log, initial.receipt, initial.bytes, initial.metadata);
      const intent = history(initial.home, directory);
      requireContract(intent.pending && same(intent.rows.at(-1), initial.receipt), unknown);
      syncDirectory(intent.ledger);
      syncDirectory(initial.home);
      if (intent.missingWitness) publishFile(intent.missingWitness, Buffer.from(intent.previous!));
      syncDirectory(directory);
      const { log, metadata, bytes, receipt } = inspect();
      const next = log.pending;
      requireContract(
        next &&
          !log.missingWitness &&
          same(receipt, initial.receipt) &&
          digest(bytes) === receipt.after &&
          readPrivateFile(next).equals(bytes),
        unknown,
      );
      checkReplacement(next, metadata);
      requireContract(readPrivateFile(log.path).equals(log.bytes), unknown);
      checkLock();
      renameSync(next, log.path);
    }
    const result = inspect();
    requireContract(result.complete && same(result.receipt, initial.receipt), unknown);
    return result.receipt;
  });
}
