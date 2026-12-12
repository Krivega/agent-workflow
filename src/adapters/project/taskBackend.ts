import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { isDeepStrictEqual as same } from 'node:util';
import {
  exactFields,
  identifier,
  object,
  parseProject,
  relativePath,
  requireContract,
  text,
} from '../../contracts/project.js';
import {
  privateDirectory,
  publishFile,
  readPrivateFile,
  syncDirectory,
} from '../artifacts/files.js';
import { digest, readProjectFile } from '../artifacts/files.js';
import { taskTemplateBlockStart, type ArtifactRef } from '../../contracts/preparation.js';
import type { TaskStartAdmissionContext } from '../../contracts/taskStartAdmission.js';
import { controlRef } from '../../policy/readerControl.js';
import { checkTaskStartAdmission } from './taskStartAdmission.js';
import {
  authenticatedTaskDispatch,
  parseTaskDispatchEndpoint,
  reserveThroughTaskDispatch,
} from './taskDispatchTransport.js';

export function requireOrdinaryTaskCard(workspace: string, card: string, allowMissing = false) {
  let body: Buffer;
  try {
    body = readProjectFile(workspace, card);
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  requireContract(
    taskTemplateBlockStart(body.toString('utf8').split(/\r?\n/u)) < 0,
    'task-template-prepared-input-required',
  );
  return body;
}

export type TaskBackend = 'legacy' | 'temporal';
export interface TaskBackendAssignment {
  schemaVersion: 1;
  projectId: string;
  taskId: string;
  backend: TaskBackend;
  cardName: string;
  origin: string;
}
export interface TaskBackendAssignmentV2 extends Omit<
  TaskBackendAssignment,
  'schemaVersion' | 'backend'
> {
  schemaVersion: 2;
  backend: 'temporal';
  startAdmission: ArtifactRef;
  route?: TaskBackendRoute;
  templateInputHash?: string;
}
export interface TaskBackendRoute {
  address: string;
  namespace: string;
  taskQueue: string;
}
export type AnyTaskBackendAssignment = TaskBackendAssignment | TaskBackendAssignmentV2;
const consumers = ['legacy', 'sdk', 'worker'] as const;
type BackendBinding = {
  projectId: string;
  workspaceId: string;
  workspaceRoot: string;
  taskId: string;
  card: string;
  registration: ArtifactRef & { path: string };
};

function parseBackendBinding(value: unknown): BackendBinding {
  const row = object(value);
  exactFields(row, ['projectId', 'workspaceId', 'workspaceRoot', 'taskId', 'card', 'registration']);
  const workspaceRoot = text(row.workspaceRoot);
  const registration = object(row.registration);
  exactFields(registration, ['path', 'sha256', 'bytes']);
  const path = text(registration.path);
  requireContract(
    isAbsolute(workspaceRoot) &&
      resolve(workspaceRoot) === workspaceRoot &&
      isAbsolute(path) &&
      resolve(path) === path &&
      path !== workspaceRoot &&
      !path.startsWith(workspaceRoot + sep),
    'backend-registration-binding',
  );
  return {
    projectId: identifier(row.projectId),
    workspaceId: identifier(row.workspaceId),
    workspaceRoot,
    taskId: identifier(row.taskId),
    card: relativePath(row.card),
    registration: {
      path,
      ...controlRef({ sha256: registration.sha256, bytes: registration.bytes }),
    },
  };
}

export function taskBackendHome(workspace: string, monotonicDeadlineMs?: number): string {
  const root = realpathSync(workspace);
  const common = backendGit(root, ['rev-parse', '--git-common-dir'], monotonicDeadlineMs).trim();
  return join(realpathSync(resolve(root, common)), 'agent-workflow');
}

function backendGit(root: string, args: string[], monotonicDeadlineMs?: number) {
  const timeout =
    monotonicDeadlineMs === undefined
      ? undefined
      : Math.floor(monotonicDeadlineMs - performance.now());
  // A zero timeout disables the limit. A stopped Git cannot handle SIGTERM.
  if (timeout !== undefined)
    requireContract(Number.isSafeInteger(timeout) && timeout > 0, 'backend-git-deadline');
  return execFileSync('git', args, {
    ...(timeout === undefined ? {} : { timeout, killSignal: 'SIGKILL' as const }),
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      NODE_ENV: process.env.NODE_ENV,
      LC_ALL: 'C',
    },
  });
}

export function taskBackendWorktrees(workspace: string) {
  return backendGit(workspace, ['worktree', 'list', '--porcelain', '-z'])
    .split('\0')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => realpathSync(line.slice('worktree '.length)))
    .sort();
}

function backendLocation(workspace: string) {
  try {
    return taskBackendHome(workspace);
  } catch (error) {
    const failure = error as { status?: number; stderr?: Buffer };
    if (failure.status === 128 && failure.stderr?.toString().includes('not a git repository'))
      return null;
    throw error;
  }
}
export function taskBackendPolicy(workspace: string) {
  const workspaceRequired = declaration(
    join(realpathSync(workspace), '.agent-workflow-backend.json'),
  );
  return readBackendPolicy(workspaceRequired, backendLocation(workspace));
}

export function taskWorkflowTarget(workflowId: string) {
  const match =
    /^aw\/task\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})$/u.exec(
      workflowId,
    );
  requireContract(match !== null, 'task-chat-temporal-workflow-id');
  return { projectId: match[1]!, taskId: match[2]! };
}

export function taskDispatchOriginPath(workspace: string, workflowId: string) {
  const { projectId, taskId } = taskWorkflowTarget(workflowId);
  return join(taskBackendHome(workspace), 'backend-starts', projectId, taskId);
}

export function taskDispatchControlPath(workspace: string, projectId: string, workflowId: string) {
  return join(
    taskBackendHome(workspace),
    'backend-starts',
    identifier(projectId),
    '.origin-' + digest(workflowId),
  );
}

type TaskBackendPolicy = {
  home: string;
  newTasks: 'temporal' | 'blocked';
  startAdmission?: 'task-start-admission/1';
  bindings?: BackendBinding[];
};

export function privateBackendFileOwner(path: string, stat: { uid: number; mode: number }) {
  if (stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0) return true;
  if (stat.uid !== 0 || (stat.mode & 0o037) !== 0) return false;
  // A root-owned file can be read by distinct service accounts through a read-only group.
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const directory = lstatSync(parent);
    const worldWritable = (directory.mode & 0o002) !== 0;
    const groupCanReplaceEntry = (directory.mode & 0o020) !== 0 && (directory.mode & 0o1000) === 0;
    // A sticky state directory allows group writes without allowing replacement of root-owned pins.
    if (!directory.isDirectory() || directory.uid !== 0 || worldWritable || groupCanReplaceEntry)
      return false;
    if (dirname(parent) === parent) return true;
  }
}

function preparationWitness(home: string) {
  return join(dirname(home), 'agent-workflow-preparations');
}
// Publish the common directory before even the first sender write. An interrupted
// enrollment may never reach the project locator or either snapshot inventory.
export function beginPreparationInventory(home: string) {
  const directory = privateDirectory(preparationWitness(home));
  protectedDirectory(directory);
  syncDirectory(dirname(directory));
}

// B1 cannot interpret any generation of prepared evidence. Inspect namespaces,
// including broken links and incomplete publications, without following a pin.
export function requireLegacyTransition(policy: TaskBackendPolicy) {
  const { home, bindings } = policy;
  const unknown = 'task-dispatch-policy-transition-unknown';
  safeParent(home);
  const common = readdirSync(dirname(home)).map((name) => name.toLowerCase());
  const entries = readdirSync(home);
  requireContract(
    bindings !== undefined &&
      common.filter((name) => name === basename(home)).length === 1 &&
      !common.includes(basename(preparationWitness(home))) &&
      !entries.some((name) => {
        const lower = name.toLowerCase();
        return (
          lower === 'backend-preparations' ||
          lower === 'backend-registrations' ||
          (lower === 'backend-assignments' && name !== lower) ||
          ['.registration-', '.backend-policy-', '.pending-'].some((prefix) =>
            lower.startsWith(prefix),
          )
        );
      }) &&
      !inventoryEntries(join(home, 'backend-assignments')).some((name) =>
        name.toLowerCase().startsWith('.prepared-'),
      ),
    unknown,
  );
  for (const binding of bindings) {
    const parent = dirname(binding.registration.path);
    requireContract(
      taskBackendHome(binding.workspaceRoot) === home &&
        !readdirSync(parent).some((name) => name.toLowerCase() === basename(external(parent))),
      unknown,
    );
    trustedTaskBackendRegistration(policy, binding.workspaceRoot, binding);
  }
}

function backendEvidence(home: string) {
  return [
    join(home, 'backend-assignments'),
    join(home, 'backend-bindings'),
    join(home, 'backend-registrations'),
    join(home, 'backend-preparations'),
    preparationWitness(home),
  ];
}
function present(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function readBackendPolicy(
  workspaceRequired: boolean,
  home: string | null,
): TaskBackendPolicy | null {
  if (home === null) {
    requireContract(!workspaceRequired, 'backend-policy-required');
    return null;
  }
  const commonRequired = declaration(join(dirname(home), 'agent-workflow-backend.json'));
  const path = join(home, 'backend-policy.json');
  const metadata = lstatSync(path, { throwIfNoEntry: false });
  if (metadata === undefined) {
    requireContract(
      !workspaceRequired && !commonRequired && !backendEvidence(home).some(present),
      'backend-policy-required',
    );
    return null;
  }
  requireContract(workspaceRequired || commonRequired, 'backend-activation-required');
  requireContract(metadata.nlink === 1, 'backend-policy-linked');
  const policy = parseTaskBackendPolicy(home, readPrivateFile(path));
  if (policy.bindings !== undefined) {
    requireContract(
      metadata.isFile() && privateBackendFileOwner(path, metadata),
      'backend-policy-private',
    );
  }
  return policy;
}

export function parseTaskBackendPolicy(home: string, bytes: Buffer): TaskBackendPolicy {
  const value = object(JSON.parse(bytes.toString()));
  const v3 = value.schemaVersion === 3;
  const admitted = value.schemaVersion === 2 || (v3 && Object.hasOwn(value, 'startAdmission'));
  exactFields(value, [
    'schemaVersion',
    'newTasks',
    ...(admitted ? ['startAdmission'] : []),
    ...(v3 ? ['bindings'] : []),
  ]);
  requireContract(
    (value.schemaVersion === 1 || value.schemaVersion === 2 || v3) &&
      (!admitted || value.startAdmission === 'task-start-admission/1') &&
      (value.newTasks === 'temporal' || value.newTasks === 'blocked'),
    'backend-policy-invalid',
  );
  const policy: TaskBackendPolicy = {
    home,
    newTasks: value.newTasks,
    ...(admitted ? { startAdmission: 'task-start-admission/1' as const } : {}),
  };
  if (!v3) return policy;
  requireContract(Array.isArray(value.bindings), 'backend-policy-private');
  const bindings = value.bindings.map(parseBackendBinding);
  requireContract(
    new Set(bindings.map(({ projectId, taskId }) => projectId + '/' + taskId)).size ===
      bindings.length,
    'backend-binding-duplicate',
  );
  return { ...policy, bindings };
}

export function trustedTaskBackendRegistration(
  policy: NonNullable<ReturnType<typeof taskBackendPolicy>>,
  workspaceRoot: string,
  target: Pick<BackendBinding, 'projectId' | 'workspaceId' | 'taskId' | 'card'>,
  registrationPath?: string,
): unknown {
  const binding = policy.bindings?.find(
    ({ projectId, taskId }) => projectId === target.projectId && taskId === target.taskId,
  );
  requireContract(
    binding !== undefined &&
      binding.workspaceRoot === workspaceRoot &&
      binding.workspaceId === target.workspaceId &&
      binding.card === target.card &&
      (registrationPath === undefined || registrationPath === binding.registration.path),
    'backend-registration-binding',
  );
  const { path, sha256, bytes } = binding.registration;
  const previous = lstatSync(path);
  requireContract(
    previous.isFile() && previous.nlink === 1 && privateBackendFileOwner(path, previous),
    'backend-registration-private',
  );
  const value = readPrivateFile(path);
  const current = lstatSync(path);
  requireContract(
    previous.dev === current.dev &&
      previous.ino === current.ino &&
      previous.ctimeMs === current.ctimeMs &&
      value.length === bytes &&
      digest(value) === sha256,
    'backend-registration-changed',
  );
  return JSON.parse(value.toString('utf8')) as unknown;
}

function declaration(path: string): boolean {
  const metadata = lstatSync(path, { throwIfNoEntry: false });
  if (metadata === undefined) return false;
  requireContract(metadata.nlink === 1, 'backend-declaration-linked');
  const value = object(JSON.parse(readPrivateFile(path).toString()));
  exactFields(value, ['schemaVersion', 'required']);
  requireContract(
    value.schemaVersion === 1 && value.required === true,
    'backend-declaration-invalid',
  );
  return true;
}

export function parseTaskBackendRoute(value: unknown): TaskBackendRoute {
  const route = object(value);
  exactFields(route, ['address', 'namespace', 'taskQueue']);
  return {
    address: text(route.address),
    namespace: text(route.namespace),
    taskQueue: text(route.taskQueue),
  };
}

function assignment(value: unknown): AnyTaskBackendAssignment {
  const row = object(value);
  exactFields(row, [
    'schemaVersion',
    'projectId',
    'taskId',
    'backend',
    'cardName',
    'origin',
    ...(row.schemaVersion === 2
      ? [
          'startAdmission',
          ...(row.route === undefined ? [] : ['route']),
          ...(row.templateInputHash === undefined ? [] : ['templateInputHash']),
        ]
      : []),
  ]);
  requireContract(
    (row.schemaVersion === 1 && (row.backend === 'legacy' || row.backend === 'temporal')) ||
      (row.schemaVersion === 2 && row.backend === 'temporal'),
    'backend-assignment-invalid',
  );
  requireContract(
    typeof row.origin === 'string' && /^[a-f\d]{64}$/u.test(row.origin),
    'backend-origin-invalid',
  );
  const templateInputHash = row.templateInputHash;
  requireContract(
    templateInputHash === undefined ||
      (row.route !== undefined &&
        typeof templateInputHash === 'string' &&
        /^[a-f\d]{64}$/u.test(templateInputHash)),
    'task-template-input-binding',
  );
  const cardName = relativePath(row.cardName);
  requireContract(basename(cardName) === cardName, 'backend-card-invalid');
  const projectId = identifier(row.projectId),
    taskId = identifier(row.taskId);
  return row.schemaVersion === 2
    ? {
        schemaVersion: 2,
        projectId,
        taskId,
        backend: 'temporal',
        cardName,
        origin: row.origin,
        startAdmission: controlRef(row.startAdmission),
        ...(row.route === undefined ? {} : { route: parseTaskBackendRoute(row.route) }),
        ...(templateInputHash === undefined ? {} : { templateInputHash }),
      }
    : {
        schemaVersion: 1,
        projectId,
        taskId,
        backend: row.backend as TaskBackend,
        cardName,
        origin: row.origin,
      };
}

function projectDirectory(home: string, projectId: string) {
  return join(home, 'backend-assignments', identifier(projectId));
}
function assignmentPath(home: string, projectId: string, taskId: string) {
  return join(projectDirectory(home, projectId), identifier(taskId) + '.json');
}
function bindingPath(
  home: string,
  { projectId, taskId }: Pick<BackendBinding, 'projectId' | 'taskId'>,
) {
  return join(home, 'backend-bindings', identifier(projectId), identifier(taskId) + '.json');
}

function assignmentBinding(
  row: AnyTaskBackendAssignment,
  target: { workspaceRoot: string; workspaceId: string; card: string },
) {
  const bytes = Buffer.from(JSON.stringify(row));
  return Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      workspaceRoot: target.workspaceRoot,
      workspaceId: target.workspaceId,
      projectId: row.projectId,
      taskId: row.taskId,
      card: target.card,
      assignment: { sha256: digest(bytes), bytes: bytes.length },
    }),
  );
}

export function requireTaskBackendBinding(
  policy: TaskBackendPolicy,
  workspaceRoot: string,
  target: Pick<BackendBinding, 'projectId' | 'workspaceId' | 'taskId' | 'card'>,
  row: AnyTaskBackendAssignment,
) {
  const registration = trustedTaskBackendRegistration(policy, workspaceRoot, target);
  checkAssignmentBinding(policy.home, row, { ...target, workspaceRoot });
  return registration;
}

function checkAssignmentBinding(
  home: string,
  row: AnyTaskBackendAssignment,
  target: { workspaceRoot: string; workspaceId: string; card: string },
) {
  const path = bindingPath(home, row);
  requireContract(existsSync(path), 'backend-assignment-binding-required');
  safeParent(dirname(path));
  const current = readPrivateFile(path);
  requireContract(
    lstatSync(path).nlink === 1 && current.equals(assignmentBinding(row, target)),
    'backend-assignment-binding-conflict',
  );
  return current;
}

function sealTaskBackendBinding(
  home: string,
  row: AnyTaskBackendAssignment,
  target: { workspaceRoot: string; workspaceId: string; card: string },
) {
  const path = bindingPath(home, row);
  const bytes = assignmentBinding(row, target);
  safeParent(dirname(path));
  const mode = prepareBackendInventory(home, dirname(path));
  try {
    publishFile(path, bytes, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  requireContract(
    lstatSync(path).nlink === 1 && readPrivateFile(path).equals(bytes),
    'backend-assignment-binding-conflict',
  );
}

function readAssignment(path: string) {
  requireContract(lstatSync(path).nlink === 1, 'backend-assignment-linked');
  const bytes = readPrivateFile(path);
  const row = assignment(JSON.parse(bytes.toString()));
  requireContract(
    bytes.equals(Buffer.from(JSON.stringify(row))),
    'backend-assignment-noncanonical',
  );
  return row;
}
function safeParent(path: string): void {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing === undefined) return safeParent(dirname(path));
  requireContract(existing.isDirectory() && realpathSync(path) === path, 'backend-parent-unsafe');
}

function sharedBackendHome(home: string) {
  const stat = lstatSync(home, { throwIfNoEntry: false });
  return stat?.uid === 0 && (stat.mode & 0o1000) !== 0;
}

export function prepareBackendInventory(home: string, directory: string) {
  if (!sharedBackendHome(home)) {
    privateDirectory(directory);
    return 0o600;
  }
  const parent = dirname(directory);
  function assertProtected(path: string) {
    const stat = lstatSync(path);
    requireContract(
      stat.uid === 0 &&
        stat.isDirectory() &&
        (stat.mode & 0o027) === 0 &&
        realpathSync(path) === path,
      'backend-inventory-protection',
    );
  }
  if (parent !== home) assertProtected(parent);
  else requireContract(realpathSync(home) === home, 'backend-inventory-protection');
  if (!existsSync(directory)) {
    mkdirSync(directory, { mode: 0o750 });
    chmodSync(directory, 0o2750);
  }
  assertProtected(directory);
  return 0o640;
}

// A prepared start has no compatible v1/v2 assignment. Keep two independent
// references to every immutable sender snapshot. Either surviving copy excludes
// a competing writer. Only the complete pair can authorize the new protocol.
type PreparedOwner = {
  registrationDirectory: string;
  projectId: string;
  taskId: string;
  cardName: string;
  origin: string;
  directory: string;
};
const preparedConflict = 'backend-prepared-conflict';
const preparedUnknown = 'backend-prepared-unknown';

// Use the same key for a task's run archive and another task whose ID
// ends in ".run". Readers can check their own keys without opening unrelated
// preparations or seeing their private sender evidence.
function preparedDirectories(
  parents: string[],
  projectId: string,
  taskId: string,
  row?: { cardName: string; origin: string },
) {
  const project = '.prepared-' + identifier(projectId).toLowerCase();
  const id = identifier(taskId).toLowerCase();
  const keys = ['archive-' + id, 'archive-' + id + '.run'];
  if (row !== undefined)
    keys.push(
      'card-' + digest(row.cardName.normalize('NFC').toUpperCase()),
      'origin-' + digest(row.origin),
    );
  return parents.flatMap((parent) => keys.map((key) => join(parent, project, key)));
}

function locator(home: string, projectId: string) {
  return join(preparationWitness(home), identifier(projectId).toLowerCase());
}

function external(directory: string) {
  return join(directory, '.agent-workflow-preparations');
}

function protectedDirectory(path: string) {
  const stat = lstatSync(path);
  requireContract(
    realpathSync(path) === path &&
      stat.isDirectory() &&
      stat.uid === process.geteuid?.() &&
      (stat.mode & 0o022) === 0,
    preparedUnknown,
  );
}

function locatorBytes(path: string, directory: string) {
  return Buffer.from(
    JSON.stringify({ directory, hash: digest(JSON.stringify([path, directory])) }),
  );
}

function readLocator(path: string) {
  const bytes = readPrivateFile(path);
  const { directory } = object(JSON.parse(bytes.toString()) as unknown);
  requireContract(
    typeof directory === 'string' &&
      isAbsolute(directory) &&
      resolve(directory) === directory &&
      bytes.equals(locatorBytes(path, directory)) &&
      lstatSync(path).nlink === 1,
    preparedUnknown,
  );
  return directory;
}

// Derive the location from the host policy, never from a submitted route.
// Any surviving binding in the same project suffices after a Git rollback.
// No registration contents are needed to read historical assignments.
function exclusionRoots(home: string, projectId: string) {
  const roots = new Set([join(home, 'backend-assignments'), join(home, 'backend-preparations')]);
  const pin = locator(home, projectId);
  if (present(pin)) {
    const retained = external(readLocator(pin));
    // A retained pointer requires its inventory. Losing that directory and
    // restoring an older backend home cannot turn a prohibition into absence.
    requireContract(
      present(join(retained, '.prepared-' + projectId.toLowerCase())),
      preparedConflict,
    );
    roots.add(retained);
  }
  const path = join(home, 'backend-policy.json');
  if (present(path)) {
    const policy = parseTaskBackendPolicy(home, readPrivateFile(path));
    for (const binding of policy.bindings ?? []) {
      if (binding.projectId.toLowerCase() === projectId.toLowerCase())
        roots.add(external(dirname(binding.registration.path)));
    }
  }
  return [...roots];
}

export function requireUnpreparedTask(
  home: string,
  projectId: string,
  taskId: string,
  row?: { cardName: string; origin: string },
) {
  for (const directory of preparedDirectories(
    exclusionRoots(home, projectId),
    projectId,
    taskId,
    row,
  )) {
    safeParent(dirname(directory));
    requireContract(!present(directory), preparedConflict);
  }
}

// Compare existing directory identities, including equality and aliases on
// case-insensitive filesystems. A future inventory may not exist at enrollment.
function containsDirectory(parent: string, child: string) {
  const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const root = stat(parent);
  if (root === undefined) return false;
  for (let path = child; ; path = dirname(path)) {
    const current = stat(path);
    if (current?.dev === root.dev && current.ino === root.ino) return true;
    if (dirname(path) === path) return false;
  }
}

function separate(left: string, right: string) {
  return !containsDirectory(left, right) && !containsDirectory(right, left);
}

export function checkPreparedStorage(home: string, owner: PreparedOwner) {
  const sender = dirname(owner.directory);
  const common = dirname(home);
  const outside = external(owner.registrationDirectory);
  requireContract(
    separate(sender, common) && separate(sender, outside) && separate(common, outside),
    preparedUnknown,
  );
}

function ownerDirectories(home: string, owner: PreparedOwner) {
  checkPreparedStorage(home, owner);
  const directory = owner.registrationDirectory;
  const common = dirname(home);
  requireContract(directory !== common && !directory.startsWith(common + sep), preparedUnknown);
  protectedDirectory(directory);
  return preparedDirectories(
    [external(directory), join(home, 'backend-assignments')],
    owner.projectId,
    owner.taskId,
    owner,
  );
}

export function checkPreparedTask(home: string, owner: PreparedOwner, heads: string[]) {
  for (const path of [
    assignmentPath(home, owner.projectId, owner.taskId),
    bindingPath(home, owner),
  ]) {
    safeParent(dirname(path));
    requireContract(lstatSync(path, { throwIfNoEntry: false }) === undefined, preparedConflict);
  }
  requireContract(
    readLocator(locator(home, owner.projectId)) === owner.registrationDirectory,
    preparedUnknown,
  );
  protectedDirectory(preparationWitness(home));
  const expected = [...heads].sort();
  for (const directory of ownerDirectories(home, owner)) {
    requireContract(same(inventoryEntries(directory).sort(), expected), preparedUnknown);
    for (const path of [directory, dirname(directory), dirname(dirname(directory))])
      protectedDirectory(path);
    for (const name of heads) {
      const path = join(directory, name);
      const bytes = Buffer.from(JSON.stringify({ owner, head: name }));
      requireContract(
        lstatSync(path).nlink === 1 && readPrivateFile(path).equals(bytes),
        preparedUnknown,
      );
    }
  }
}

export function pinPreparedTask(
  home: string,
  owner: PreparedOwner,
  head: string,
  initial: boolean,
) {
  const directories = ownerDirectories(home, owner);
  const pin = locator(home, owner.projectId);
  if (!initial || present(pin))
    requireContract(readLocator(pin) === owner.registrationDirectory, preparedUnknown);
  const bytes = Buffer.from(JSON.stringify({ owner, head }));
  for (const directory of directories) {
    safeParent(directory);
    const project = dirname(directory),
      parent = dirname(project);
    if (initial) {
      prepareBackendInventory(home, parent);
      protectedDirectory(parent);
      prepareBackendInventory(home, project);
      protectedDirectory(project);
      syncDirectory(dirname(parent));
      syncDirectory(parent);
    } else requireContract(lstatSync(directory).isDirectory(), preparedUnknown);
    const mode = prepareBackendInventory(home, directory);
    protectedDirectory(directory);
    syncDirectory(project);
    publishFile(join(directory, head), bytes, mode);
  }
  // Every key, including the independent external group, is durable before
  // historical readers can observe a locator that requires the project.
  if (initial && !present(pin)) {
    beginPreparationInventory(home);
    publishFile(pin, locatorBytes(pin, owner.registrationDirectory));
  }
}

function exactSnapshot(path: string, owner: PreparedOwner, head: string) {
  try {
    return (
      lstatSync(path).nlink === 1 &&
      readPrivateFile(path).equals(Buffer.from(JSON.stringify({ owner, head })))
    );
  } catch {
    // Even an unreadable snapshot must not prevent a separate prohibition.
    return false;
  }
}

// A prohibition can only remove permission. Visit every surviving key even if
// another failed. Never fill gaps in the snapshot chain or recreate a directory.
export function independentTaskHold(
  home: string,
  owner: PreparedOwner,
  heads: readonly string[],
  detachedHash: string | null,
  repair: boolean,
) {
  const head = heads.at(-1)!;
  const hash = detachedHash ?? digest(head);
  let confirmed = false;
  for (const directory of preparedDirectories(
    [external(owner.registrationDirectory), join(home, 'backend-assignments')],
    owner.projectId,
    owner.taskId,
    owner,
  )) {
    try {
      protectedDirectory(directory);
      const snapshot = join(directory, head);
      const marker = join(directory, 'withdrawal-' + hash);
      const pinned = detachedHash === null && exactSnapshot(snapshot, owner, head);
      if (!pinned) {
        // A path from a damaged sender cannot authorize writing into a
        // private directory. Require an independent pin for this owner and
        // this chain at the destination, even when repairing a known stop.
        if (!heads.some((name) => exactSnapshot(join(directory, name), owner, name))) continue;
        if (repair && !present(marker)) publishFile(marker, Buffer.from(hash));
        requireContract(
          lstatSync(marker).nlink === 1 && readPrivateFile(marker).toString() === hash,
          preparedUnknown,
        );
      }
      syncDirectory(directory);
      // A mark inside the sender rollback is still a prohibition, but cannot
      // protect against losing that sender. Re-evaluate even old receipts.
      if (separate(dirname(owner.directory), dirname(dirname(directory)))) confirmed = true;
    } catch {
      // Keep checking the other keys. The sender's prohibition stands even
      // when no independent copy can be confirmed.
    }
  }
  return confirmed;
}

// The sender also holds admission-lock. Local assignment writers need this
// shorter lock too, including on filesystems where project case is significant.
export function withTaskAssignmentLock<T>(home: string, projectId: string, run: () => T) {
  safeParent(home);
  return withBackendLock(
    join(home, '.assignment-lock-' + identifier(projectId).toLowerCase()),
    () => run(),
  );
}

// All linked worktrees lock the policy home, including writers without write
// access to the Git directory itself. External restore must fence all writers.
export function withTaskPolicyLock<T>(workspace: string, run: (check: () => void) => T) {
  const home = taskBackendHome(workspace);
  safeParent(home);
  const stat = lstatSync(home);
  requireContract(
    [process.geteuid?.(), 0].includes(stat.uid) &&
      ((stat.mode & 0o022) === 0 || (stat.mode & 0o1000) !== 0),
    'backend-parent-unsafe',
  );
  return withBackendLock(join(home, '.policy-lock'), (owned) =>
    run(() => {
      requireContract(taskBackendHome(workspace) === home, 'backend-git-root-changed');
      owned();
    }),
  );
}

function withBackendLock<T>(lock: string, run: (check: () => void) => T) {
  const parent = dirname(lock);
  const home = lstatSync(parent, { bigint: true });
  mkdirSync(lock, { mode: 0o700 });
  const identity = lstatSync(lock, { bigint: true });
  function check() {
    safeParent(parent);
    const root = lstatSync(parent, { bigint: true });
    const current = lstatSync(lock, { bigint: true });
    requireContract(
      root.dev === home.dev &&
        root.ino === home.ino &&
        current.dev === identity.dev &&
        current.ino === identity.ino,
      'backend-root-changed',
    );
  }
  try {
    return run(check);
  } finally {
    check();
    rmdirSync(lock);
  }
}

// Explicit inventory/creation only; this records a route and grants no execution authority.
export function historicalTaskBackendV1(home: string, projectId: string, taskId: string) {
  const path = assignmentPath(home, projectId, taskId);
  safeParent(dirname(path));
  if (!existsSync(path)) return null;
  const row = readAssignment(path);
  requireContract(
    row.projectId === projectId && row.taskId === taskId,
    'backend-assignment-location',
  );
  requireUnpreparedTask(home, projectId, taskId, row);
  return row.schemaVersion === 1 ? row : null;
}

export type TaskBackendCardContext = { card: string };

export function reserveTaskBackend(
  workspace: string,
  value: TaskBackendAssignment,
  context?: TaskBackendCardContext,
): TaskBackendAssignment;
export function reserveTaskBackend(
  workspace: string,
  value: TaskBackendAssignmentV2,
  context: TaskStartAdmissionContext,
): Promise<TaskBackendAssignmentV2>;
export function reserveTaskBackend(
  workspace: string,
  value: AnyTaskBackendAssignment,
  context?: TaskStartAdmissionContext | TaskBackendCardContext,
): AnyTaskBackendAssignment | Promise<TaskBackendAssignmentV2> {
  const row = assignment(value);
  const card = context && ('preparation' in context ? context.preparation.card : context.card);
  if (row.schemaVersion === 1) {
    const existing = historicalTaskBackendV1(taskBackendHome(workspace), row.projectId, row.taskId);
    if (existing !== null) {
      requireContract(same(existing, row), 'backend-assignment-conflict');
      return existing;
    }
  }
  const policy = taskBackendPolicy(workspace);
  const binding = policy?.bindings?.find(
    ({ projectId, taskId }) => projectId === row.projectId && taskId === row.taskId,
  );
  if (policy && binding && card !== undefined) {
    const pinned = object(
      object(
        trustedTaskBackendRegistration(policy, realpathSync(workspace), {
          ...binding,
          card,
        }),
      ).registration,
    );
    requireContract(pinned.preparedWorkflowVersion !== 2, 'task-prepared-host-required');
    if (pinned.taskDispatch !== undefined) {
      const endpoint = parseTaskDispatchEndpoint(pinned.taskDispatch);
      const request = { card, assignment: row };
      if (row.schemaVersion === 1)
        return reservationReceipt(reserveThroughTaskDispatch(endpoint, request), row);
      requireContract(
        context !== undefined && 'preparation' in context,
        'task-start-context-required',
      );
      context.checkInputs?.();
      return authenticatedTaskDispatch(endpoint)('reserve', {
        ...request,
        preparation: context.preparation,
        ...(context.templateInput === undefined ? {} : { templateInput: context.templateInput }),
      }).then((receipt) => reservationReceipt(receipt, row));
    }
    requireContract(
      row.schemaVersion === 2 && existsSync(assignmentPath(policy.home, row.projectId, row.taskId)),
      'task-dispatch-not-configured',
    );
  }
  requireContract(
    row.schemaVersion !== 2 || row.templateInputHash === undefined,
    'task-dispatch-not-configured',
  );
  return reserveTaskBackendOnHost(workspace, row, context);
}

function reservationReceipt<T extends AnyTaskBackendAssignment>(value: unknown, expected: T): T {
  const receipt = assignment(value);
  requireContract(same(receipt, expected), 'task-dispatch-reservation-unknown');
  return expected;
}

export function reserveTaskBackendOnHost(
  workspace: string,
  value: TaskBackendAssignment,
  context?: TaskBackendCardContext,
): TaskBackendAssignment;
export function reserveTaskBackendOnHost(
  workspace: string,
  value: TaskBackendAssignmentV2,
  context: TaskStartAdmissionContext,
): Promise<TaskBackendAssignmentV2>;
export function reserveTaskBackendOnHost(
  workspace: string,
  value: unknown,
  context?: TaskStartAdmissionContext | TaskBackendCardContext,
): AnyTaskBackendAssignment | Promise<TaskBackendAssignmentV2>;
export function reserveTaskBackendOnHost(
  workspace: string,
  value: unknown,
  context?: TaskStartAdmissionContext | TaskBackendCardContext,
): AnyTaskBackendAssignment | Promise<TaskBackendAssignmentV2> {
  const row = assignment(value);
  const home = taskBackendHome(workspace);
  if (row.schemaVersion === 2) {
    requireContract(
      context !== undefined &&
        'preparation' in context &&
        realpathSync(workspace) === context.registration.workspaceRoot,
      'task-start-context-required',
    );
    const guard = taskBackendGuard(workspace);
    function startPolicy() {
      const policy = guard.assert();
      requireContract(policy?.startAdmission !== undefined, 'task-start-policy-required');
      return policy;
    }
    const startContext = context;
    const templateInput = context.templateInput;
    requireContract(
      templateInput === undefined
        ? row.templateInputHash === undefined
        : templateInput.schemaVersion === 12 &&
            templateInput.templateRoute !== undefined &&
            templateInput.continuation.attempt === 0 &&
            same(templateInput.admission.preparation, context.preparation) &&
            same(templateInput.startAdmission, row.startAdmission),
      'task-template-input-binding',
    );
    const selectedRoute = row.route;
    const initialPolicy = startPolicy();
    const existing = existsSync(assignmentPath(home, row.projectId, row.taskId));
    requireContract(initialPolicy.newTasks === 'temporal' || existing, 'backend-new-tasks-blocked');
    requireContract(
      existing || initialPolicy.bindings !== undefined,
      'backend-registration-binding',
    );
    function checkCard() {
      requireContract(
        row.cardName === basename(startContext.preparation.card) &&
          digest(
            templateInput === undefined
              ? requireOrdinaryTaskCard(workspace, startContext.preparation.card)!
              : readProjectFile(workspace, startContext.preparation.card),
          ) === row.origin,
        'task-start-card-changed',
      );
      if (initialPolicy.bindings === undefined) return;
      const input = startContext.preparation;
      const policy = startPolicy();
      requireContract(policy.newTasks === 'temporal' || existing, 'backend-new-tasks-blocked');
      requireContract(same(policy, initialPolicy), 'backend-policy-changed');
      const trusted = object(
        trustedTaskBackendRegistration(policy, workspace, {
          ...input.project,
          taskId: input.taskId,
          card: input.card,
        }),
      );
      const bound = object(trusted.registration);
      requireContract(bound.preparedWorkflowVersion !== 2, 'task-prepared-host-required');
      requireContract(
        same(parseProject(bound.project), parseProject(startContext.registration.project)) &&
          bound.hostId === startContext.registration.hostId &&
          bound.owner === startContext.registration.owner &&
          bound.generation === startContext.registration.generation &&
          bound.workspaceRoot === startContext.registration.workspaceRoot &&
          bound.artifactRoot === startContext.registration.artifactRoot,
        'backend-registration-binding',
      );
      requireContract(
        same(
          selectedRoute,
          parseTaskBackendRoute({
            address: trusted.address,
            namespace: trusted.namespace,
            taskQueue: trusted.taskQueue,
          }),
        ),
        'task-start-route-conflict',
      );
    }
    return checkTaskStartAdmission(
      context.registration,
      context.authority,
      row.startAdmission,
      context.preparation,
      row,
      { card: 'current', requireConsent: templateInput === undefined && !existing },
    ).then(async (verified) => {
      startPolicy();
      requireContract(verified.admission.previous === null, 'task-start-initial-required');
      if (templateInput?.schemaVersion === 12) {
        const { verifyCurrentTaskTemplate } = await import('@krivega/agent-workflow/local-task');
        const canonical = verifyCurrentTaskTemplate(workspace, templateInput, verified);
        requireContract(
          row.templateInputHash === digest(JSON.stringify(canonical)),
          'task-template-input-binding',
        );
      }
      checkCard();
      const binding = initialPolicy.bindings?.find(
        ({ projectId, taskId }) => projectId === row.projectId && taskId === row.taskId,
      );
      return reserveAssignment(
        home,
        row,
        () => {
          const policy = startPolicy();
          requireContract(policy.newTasks === 'temporal', 'backend-new-tasks-blocked');
          requireContract(policy.bindings !== undefined, 'backend-registration-binding');
          checkCard();
          context.checkInputs?.();
        },
        binding === undefined ? undefined : () => sealTaskBackendBinding(home, row, binding),
      ) as TaskBackendAssignmentV2;
    });
  }
  let currentBinding: BackendBinding;
  return reserveAssignment(
    home,
    row,
    () => {
      const policy = taskBackendPolicy(workspace);
      requireContract(policy !== null, 'backend-policy-required');
      requireContract(policy.startAdmission === undefined, 'task-start-admission-required');
      requireContract(policy.newTasks === 'temporal', 'backend-new-tasks-blocked');
      requireContract(context !== undefined && 'card' in context, 'backend-card-context-required');
      const card = relativePath(context.card);
      const binding = policy.bindings?.find(
        (entry) => entry.projectId === row.projectId && entry.taskId === row.taskId,
      );
      requireContract(binding !== undefined, 'backend-registration-binding');
      const workspaceRoot = realpathSync(workspace);
      const pinned = object(
        trustedTaskBackendRegistration(policy, workspaceRoot, { ...binding, card }),
      );
      const registration = object(pinned.registration);
      requireContract(registration.preparedWorkflowVersion !== 2, 'task-prepared-host-required');
      const project = parseProject(registration.project);
      requireContract(
        registration.workspaceRoot === workspaceRoot &&
          project.projectId === row.projectId &&
          project.workspaceId === binding.workspaceId,
        'backend-registration-binding',
      );
      requireContract(card.startsWith(project.cardRoot + '/'), 'card-outside-root');
      currentBinding = binding;
      const contents = requireOrdinaryTaskCard(workspace, card);
      requireContract(
        basename(card) === row.cardName && digest(contents!) === row.origin,
        'backend-card-conflict',
      );
    },
    () => sealTaskBackendBinding(home, row, currentBinding),
  );
}
function readProjectAssignment(directory: string, projectId: string, name: string) {
  const row = readAssignment(join(directory, name));
  requireContract(
    row.projectId === projectId && name === row.taskId + '.json',
    'backend-assignment-location',
  );
  return row;
}
function reserveAssignment(
  home: string,
  row: AnyTaskBackendAssignment,
  assertNewTaskAllowed?: () => void,
  bindAssignment?: () => void,
): AnyTaskBackendAssignment {
  const directory = projectDirectory(home, row.projectId);
  safeParent(directory);
  const path = assignmentPath(home, row.projectId, row.taskId);
  const bytes = Buffer.from(JSON.stringify(row));
  requireUnpreparedTask(home, row.projectId, row.taskId, row);
  if (existsSync(path)) {
    const identity = lstatSync(directory, { bigint: true });
    requireContract(readPrivateFile(path).equals(bytes), 'backend-assignment-conflict');
    const current = lstatSync(directory, { bigint: true });
    requireContract(
      current.dev === identity.dev && current.ino === identity.ino,
      'backend-root-changed',
    );
    return readAssignment(path);
  }
  assertNewTaskAllowed?.();
  return withTaskAssignmentLock(home, row.projectId, () => {
    requireUnpreparedTask(home, row.projectId, row.taskId, row);
    const mode = prepareBackendInventory(home, directory);
    const identity = lstatSync(directory, { bigint: true });
    const lock = join(directory, 'assignment-lock');
    mkdirSync(lock, { mode: 0o700 });
    try {
      for (const name of readdirSync(directory).filter((name) => name.endsWith('.json'))) {
        const prior = readProjectAssignment(directory, row.projectId, name);
        requireContract(
          prior.taskId === row.taskId ||
            (prior.cardName !== row.cardName && prior.origin !== row.origin),
          'backend-task-alias',
        );
      }
      assertNewTaskAllowed?.();
      bindAssignment?.();
      try {
        publishFile(path, bytes, mode);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      requireContract(readPrivateFile(path).equals(bytes), 'backend-assignment-conflict');
      return readAssignment(path);
    } finally {
      const current = lstatSync(directory, { bigint: true });
      requireContract(
        current.dev === identity.dev && current.ino === identity.ino,
        'backend-root-changed',
      );
      rmdirSync(lock);
    }
  });
}

export function requireTaskBackend(
  workspace: string,
  projectId: string,
  taskId: string,
  backend: TaskBackend,
  consumer: (typeof consumers)[number],
  card?: string,
) {
  const policy = taskBackendPolicy(workspace);
  if (policy === null) return null;
  return assignedBackend(policy.home, projectId, taskId, backend, consumer, card);
}

function assignedBackend(
  home: string,
  projectId: string,
  taskId: string,
  backend: TaskBackend,
  consumer: (typeof consumers)[number],
  card?: string,
) {
  requireContract(consumers.includes(consumer), 'backend-consumer-unknown');
  const path = assignmentPath(home, projectId, taskId);
  requireContract(existsSync(path), 'backend-assignment-required');
  const row = readAssignment(path);
  requireContract(
    row.projectId === projectId && row.taskId === taskId && row.backend === backend,
    'backend-route-conflict',
  );
  requireUnpreparedTask(home, projectId, taskId, row);
  if (card !== undefined)
    requireContract(row.cardName === basename(relativePath(card)), 'backend-card-conflict');
  return row;
}

export function listTemporalTaskIds(workspace: string, projectId: string, route: TaskBackendRoute) {
  const policy = taskBackendGuard(workspace, true).assert()!;
  const directory = projectDirectory(policy.home, projectId);
  safeParent(directory);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .flatMap((name) => {
      const row = readProjectAssignment(directory, projectId, name);
      return row.schemaVersion === 2 &&
        row.route?.address === route.address &&
        row.route.namespace === route.namespace &&
        row.route.taskQueue === route.taskQueue
        ? [row.taskId]
        : [];
    })
    .sort();
}

export function requireLegacyCardBackend(workspace: string, projectId: string, card: string) {
  const policy = taskBackendPolicy(workspace);
  if (policy === null) return;
  const directory = projectDirectory(policy.home, projectId);
  requireContract(existsSync(directory), 'backend-assignment-required');
  const rows = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readAssignment(join(directory, name)))
    .filter((row) => row.cardName === basename(relativePath(card)));
  requireContract(rows.length === 1, 'backend-assignment-required');
  requireTaskBackend(workspace, projectId, rows[0]!.taskId, 'legacy', 'legacy', card);
}

export function refuseUnroutedBackendConsumer(workspace: string) {
  requireContract(taskBackendPolicy(workspace) === null, 'backend-consumer-not-qualified');
}

export function taskBackendGuard(workspace: string, required = false) {
  const original = resolve(workspace);
  const root = realpathSync(original),
    identity = lstatSync(root, { bigint: true });
  const location = backendLocation(root);
  const common = location === null ? null : lstatSync(dirname(location), { bigint: true });
  required ||= [
    join(root, '.agent-workflow-backend.json'),
    ...(location === null
      ? []
      : [
          join(dirname(location), 'agent-workflow-backend.json'),
          join(location, 'backend-policy.json'),
          ...backendEvidence(location),
        ]),
  ].some(present);
  function assert() {
    const current = lstatSync(root, { bigint: true });
    requireContract(
      realpathSync(original) === root &&
        current.dev === identity.dev &&
        current.ino === identity.ino,
      'backend-workspace-changed',
    );
    requireContract(backendLocation(root) === location, 'backend-git-root-changed');
    if (common !== null) {
      const metadata = lstatSync(dirname(location!), { bigint: true });
      requireContract(
        metadata.dev === common.dev && metadata.ino === common.ino,
        'backend-git-root-changed',
      );
    }
    const policy = readBackendPolicy(
      declaration(join(root, '.agent-workflow-backend.json')),
      location,
    );
    required ||= policy !== null;
    requireContract(!required || policy !== null, 'backend-policy-required');
    return policy;
  }
  return {
    assert,
    require(
      projectId: string,
      taskId: string,
      backend: TaskBackend,
      consumer: (typeof consumers)[number],
      card?: string,
    ) {
      const policy = assert();
      return policy === null
        ? null
        : assignedBackend(policy.home, projectId, taskId, backend, consumer, card);
    },
  };
}

function inventoryEntries(directory: string) {
  safeParent(directory);
  return existsSync(directory) ? readdirSync(directory) : [];
}

function projectRecords(directory: string) {
  return inventoryEntries(directory).filter((name) => {
    if (!name.toLowerCase().endsWith('.json')) return false;
    requireContract(name.endsWith('.json'), 'backend-task-alias');
    return true;
  });
}

// The host may move between case-sensitive and case-insensitive filesystems.
// Reserve both future archive names even before either file has been written.
function checkArchiveNames(
  home: string,
  projectId: string,
  bindings: Iterable<string>,
  assigned: Set<string>,
) {
  const names = new Map<string, { name: string; taskId: string }>();
  for (const taskId of new Set([...bindings, ...assigned])) {
    for (const name of [taskId + '.json', taskId + '.run.json']) {
      const key = name.toLowerCase();
      requireContract(!names.has(key), 'backend-task-alias');
      names.set(key, { name, taskId });
    }
  }
  for (const entry of inventoryEntries(join(home, 'backend-starts', projectId))) {
    const owner = names.get(entry.toLowerCase());
    requireContract(
      owner === undefined || (owner.name === entry && assigned.has(owner.taskId)),
      'backend-task-alias',
    );
  }
}

// Older, unbound assignments may predate seals. If a seal survives, verify its
// canonical assignment reference even when its project policy entry is gone.
function retainedBinding(home: string, row: AnyTaskBackendAssignment) {
  const value = object(JSON.parse(readPrivateFile(bindingPath(home, row)).toString()) as unknown);
  const card = relativePath(value.card);
  requireContract(basename(card) === row.cardName, 'backend-assignment-binding-conflict');
  return {
    workspaceRoot: text(value.workspaceRoot),
    workspaceId: identifier(value.workspaceId),
    card,
  };
}

// Only the internal host preparation can tolerate additions. Existing SDK and
// assignment checks still require their original policy in full.
export function scopedTaskPolicy(workspace: string, projectId: string, taskId: string) {
  return inspectTaskBindings(taskBackendPolicy(workspace), workspace, projectId, taskId, false);
}

// The registrar checks the prospective full inventory before publishing it.
// Only a verified repeat may refer to an already assigned task.
export function inspectTaskBindings(
  policy: TaskBackendPolicy | null,
  workspace: string,
  projectId: string,
  taskId: string,
  allowAssigned: boolean,
) {
  requireContract(policy?.startAdmission !== undefined, 'task-start-policy-required');
  requireContract(policy.newTasks === 'temporal', 'backend-new-tasks-blocked');
  const { bindings, ...common } = policy;
  const binding = bindings?.find((row) => row.projectId === projectId && row.taskId === taskId);
  requireContract(bindings !== undefined && binding !== undefined, 'backend-registration-binding');
  const config = object(trustedTaskBackendRegistration(policy, workspace, binding));
  const registration = object(config.registration);
  const project = parseProject(registration.project);
  requireContract(
    registration.workspaceRoot === workspace &&
      project.projectId === projectId &&
      project.workspaceId === binding.workspaceId,
    'backend-registration-binding',
  );
  const compatibleProject = (name: string) =>
    name === projectId || name.toLowerCase() !== projectId.toLowerCase();
  requireContract(
    bindings.every((row) => compatibleProject(row.projectId)) &&
      ['backend-assignments', 'backend-bindings', 'backend-starts'].every((parent) =>
        inventoryEntries(join(policy.home, parent)).every(compatibleProject),
      ),
    'backend-task-alias',
  );
  // Match the assignment owner's alias rule even before an assignment exists.
  const tasks = new Map<string, BackendBinding>(),
    names = new Map<string, string>(),
    origins = new Map<string, string>();
  for (const row of bindings) {
    if (row.projectId !== projectId) continue;
    requireContract(
      row.workspaceRoot === workspace &&
        row.workspaceId === project.workspaceId &&
        same(row.registration, binding.registration),
      'backend-policy-changed',
    );
    requireContract(row.card.startsWith(project.cardRoot + '/'), 'card-outside-root');
    const name = basename(row.card).normalize('NFC').toUpperCase();
    const origin = digest(readProjectFile(row.workspaceRoot, row.card));
    requireContract(!names.has(name) && !origins.has(origin), 'backend-task-alias');
    tasks.set(row.taskId, row);
    names.set(name, row.taskId);
    origins.set(origin, row.taskId);
  }
  const directory = projectDirectory(policy.home, projectId);
  const assignments: Record<string, string> = {};
  const assigned = new Set<string>();
  const seals = new Set(projectRecords(dirname(bindingPath(policy.home, binding))));
  for (const name of projectRecords(directory)) {
    const prior = readProjectAssignment(directory, projectId, name);
    requireContract(allowAssigned || prior.taskId !== taskId, 'backend-assignment-conflict');
    assigned.add(prior.taskId);
    const target = tasks.get(prior.taskId);
    requireContract(
      (target === undefined || basename(target.card) === prior.cardName) &&
        names.get(prior.cardName.normalize('NFC').toUpperCase()) === target?.taskId &&
        origins.get(prior.origin) === target?.taskId,
      'backend-task-alias',
    );
    const sealed = seals.delete(name);
    // The canonical seal commits to the exact assignment bytes. Keep this
    // evidence outside the consent digest so a new independent pair can appear.
    assignments[name] =
      target !== undefined || sealed
        ? digest(
            checkAssignmentBinding(
              policy.home,
              prior,
              target ?? retainedBinding(policy.home, prior),
            ),
          )
        : digest(JSON.stringify(prior));
  }
  // The seal is published first. Its survival alone cannot establish a free ID.
  requireContract(seals.size === 0, 'backend-assignment-binding-conflict');
  checkArchiveNames(policy.home, projectId, tasks.keys(), assigned);
  return { policy: { ...common, bindings }, scope: { ...common, binding }, assignments };
}

export function checkTaskPolicyExtension(
  previous: ReturnType<typeof scopedTaskPolicy>,
  current: ReturnType<typeof scopedTaskPolicy>,
) {
  const { binding } = previous.scope;
  let index = 0;
  for (const row of current.policy.bindings) {
    if (same(row, previous.policy.bindings[index])) {
      index++;
      continue;
    }
    // Only a distinct task/card within this same registered project and copy
    // has a proven independent scope in this version.
    requireContract(
      row.projectId === binding.projectId &&
        row.workspaceId === binding.workspaceId &&
        row.workspaceRoot === binding.workspaceRoot &&
        same(row.registration, binding.registration),
      'backend-policy-changed',
    );
  }
  requireContract(
    Object.entries(previous.assignments).every(
      ([name, hash]) => current.assignments[name] === hash,
    ) &&
      index === previous.policy.bindings.length &&
      same(previous.scope, current.scope) &&
      same({ ...current.policy, bindings: previous.policy.bindings }, previous.policy),
    'backend-policy-changed',
  );
}

export function hostPreparationDirectory(root: string, projectId: string, taskId: string) {
  return join(root, 'start-v2-' + digest(JSON.stringify([projectId, taskId])));
}

// A key can be excluded as unrelated only when every surviving pointer names
// the same owner. The first snapshot supplies a candidate, never a verdict.
function inventoryOwner(home: string, projectId: string, path: string): PreparedOwner {
  protectedDirectory(path);
  const heads = inventoryEntries(path)
    .filter((name) => {
      if (!name.startsWith('withdrawal-')) return true;
      const hash = name.slice('withdrawal-'.length);
      requireContract(
        /^[a-f0-9]{64}$/u.test(hash) && readPrivateFile(join(path, name)).toString() === hash,
        preparedUnknown,
      );
      return false;
    })
    .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
  requireContract(heads.length > 0, preparedUnknown);
  const row = object(JSON.parse(readPrivateFile(join(path, heads[0]!)).toString()) as unknown);
  const value = object(row.owner);
  const owner = {
    registrationDirectory: text(value.registrationDirectory),
    projectId: identifier(value.projectId),
    taskId: identifier(value.taskId),
    cardName: text(value.cardName),
    origin: text(value.origin),
    directory: text(value.directory),
  };
  requireContract(
    owner.projectId.toLowerCase() === projectId.toLowerCase() &&
      owner.directory ===
        hostPreparationDirectory(dirname(owner.directory), owner.projectId, owner.taskId) &&
      preparedDirectories(
        [join(home, 'backend-assignments'), external(owner.registrationDirectory)],
        owner.projectId,
        owner.taskId,
        owner,
      ).includes(path),
    preparedUnknown,
  );
  for (const [index, head] of heads.entries()) {
    const file = join(path, head);
    requireContract(
      head.startsWith(index + '-') &&
        /^[0-9]+-[a-f0-9]{64}$/u.test(head) &&
        lstatSync(file).nlink === 1 &&
        exactSnapshot(file, owner, head),
      preparedUnknown,
    );
  }
  return owner;
}

// Resolve only inventory metadata here, never another task's sender journal.
// Even a remaining card or origin key must prevent fallback after loss of
// both address keys. A malformed inventory cannot prove absence.
export function preparedTaskDirectory(workspace: string, projectId: string, taskId: string) {
  const home = backendLocation(workspace);
  if (home === null) return null;
  return preparedTaskDirectoryAt(home, projectId, taskId);
}

export function preparedTaskDirectoryAt(home: string, projectId: string, taskId: string) {
  const roots = exclusionRoots(home, projectId);
  const found: string[] = [];
  let selected: PreparedOwner | undefined;
  for (const parent of roots) {
    const project = join(parent, '.prepared-' + identifier(projectId).toLowerCase());
    for (const key of inventoryEntries(project)) {
      const path = join(project, key);
      const owner = inventoryOwner(home, projectId, path);
      const addressed = preparedDirectories([parent], projectId, taskId).includes(path);
      if (!addressed && owner.taskId.toLowerCase() !== taskId.toLowerCase()) continue;
      requireContract(
        owner.projectId === projectId &&
          owner.taskId === taskId &&
          (selected === undefined || same(selected, owner)),
        preparedUnknown,
      );
      selected = owner;
      found.push(path);
    }
  }
  if (selected === undefined) return null;
  requireContract(
    readLocator(locator(home, projectId)) === selected.registrationDirectory &&
      same(found.sort(), ownerDirectories(home, selected).sort()),
    preparedUnknown,
  );
  protectedDirectory(dirname(selected.directory));
  protectedDirectory(selected.directory);
  return selected.directory;
}

// Legacy archives are never proof of absence. Include orphaned preparation
// keys, even when the two task-addressed pointers have both been lost.
export function requireLegacyTask(
  workspace: string,
  workflowId: string,
  target: { projectId: string; taskId: string } = taskWorkflowTarget(workflowId),
) {
  try {
    requireContract(
      !workflowId.startsWith('aw/task/') ||
        workflowId === 'aw/task/' + target.projectId + '/' + target.taskId,
      preparedConflict,
    );
    requireContract(
      preparedTaskDirectory(workspace, target.projectId, target.taskId) === null,
      preparedConflict,
    );
  } catch (cause) {
    throw Object.assign(new Error('task-dispatch-origin-unknown', { cause }), {
      status: 'unknown' as const,
      workflowId,
    });
  }
}
