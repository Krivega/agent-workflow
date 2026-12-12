import { checkPinnedTurn } from '../codex/preparedDesktopPin.js';
import { execFileSync } from 'node:child_process';
import { createPublicKey, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import type {
  ArtifactRef,
  LocalProjectRegistration,
  PreparationInput,
  TemplateCatalog,
  TemplateApprovalAuthority,
} from '../../contracts/preparation.js';
import {
  exactFields,
  object,
  relativePath,
  parseProject,
  requireContract,
  text,
} from '../../contracts/project.js';
import type {
  PreparedTaskTemplate,
  RouteStep,
  TaskRouteProducedOutput,
  TaskRouteRun,
  TaskRouteStoredOutput,
  TemplateVersion,
} from '../../contracts/taskTemplates.js';
import type {
  TaskStartConsent,
  TaskStartPrincipalAuthority,
  TaskStartPrincipalBinding,
  TaskStartRegistration,
} from '../../contracts/taskStartAdmission.js';
import { controlRef } from '../../policy/readerControl.js';
import { parseTaskStartPrincipal } from '../../policy/taskStartAdmission.js';
import { parseTaskHumanTarget, taskHumanCanonical } from '../../policy/taskHuman.js';
import {
  preparedChatNativeSource,
  type NativeTaskPrimarySource,
  type PinnedPreparedTaskSource,
  type nativeTaskSource,
} from '../codex/nativeTaskSource.js';
import {
  comparisonDesktopHistory,
  hasNativeDesktopInboundDelivery,
  nativeDesktopCommandTurn,
} from '../codex/nativeDesktopUser.js';
import { checkRegistration } from '../../policy/preparation.js';
import {
  checkedTaskRouteOutputs,
  resolveTaskTemplate,
  parseTemplateDefinition,
  parseRouteDefinition,
  selectTaskTemplateRoute,
  taskTemplateSelection,
} from '../../policy/taskTemplates.js';
import {
  artifactStore,
  digest,
  privateDirectory,
  publishFile,
  readPrivateFile,
  readProjectFile,
  syncDirectory,
} from '../artifacts/files.js';
import { prepareBackendInventory, taskBackendHome } from './taskBackend.js';
import { preparedHostPublication, preparedHostSummaryKind } from './taskStartAdmission.js';
import { takeTaskRecoveryLock } from './taskPermissionLock.js';

const maxDefinitionBytes = 1024 * 1024;
const fingerprint = (bytes: Buffer): ArtifactRef => ({
  sha256: digest(bytes),
  bytes: bytes.length,
});

function gitTreeReader(workspace: string, commit: string) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  const args = ['--no-replace-objects', '--literal-pathspecs'];
  function git(command: string[]) {
    return execFileSync('git', [...args, ...command], {
      cwd: workspace,
      env: { ...env, GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: maxDefinitionBytes,
    });
  }
  try {
    requireContract(
      git(['cat-file', '-t', commit]).toString() === 'commit\n',
      'task-template-git-commit',
    );
  } catch {
    throw new Error('task-template-git-commit');
  }
  function read(path: string) {
    const entry = git(['ls-tree', '-z', commit, '--', path]).toString();
    const match = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)\0$/u.exec(entry);
    requireContract(match !== null && match[2] === path, 'task-template-definition-not-found');
    const bytes = git(['cat-file', 'blob', match[1]!]);
    const content = JSON.parse(bytes.toString('utf8')) as unknown;
    return { content, ref: fingerprint(Buffer.from(taskHumanCanonical(content))) };
  }
  function paths(root: string) {
    return git(['ls-tree', '-r', '-z', '--name-only', commit, '--', root])
      .toString()
      .split('\0')
      .filter(Boolean);
  }
  return { read, paths };
}

export function resolveRegisteredTaskTemplate(
  registration: LocalProjectRegistration,
  input: PreparationInput,
  catalog: TemplateCatalog,
): PreparedTaskTemplate {
  checkRegistration(input, registration);
  const bytes = readProjectFile(registration.workspaceRoot, input.card);
  const prepared = resolveTaskTemplateFromCard(registration, input, catalog, bytes);
  requireContract(
    readProjectFile(registration.workspaceRoot, input.card).equals(bytes),
    'task-start-card-changed',
  );
  return prepared;
}

export function readRetainedTaskTemplate(
  registration: LocalProjectRegistration,
  input: PreparationInput,
  ref: ArtifactRef,
  card: ArtifactRef,
): PreparedTaskTemplate {
  checkRegistration(input, registration);
  const store = artifactStore(registration.artifactRoot, { existingOnly: true });
  store.read(card);
  // A protected start checked the definitions and committed the digest of this exact result.
  // Recovery uses those approved bytes even when the source Git object is unavailable.
  const retained = object(JSON.parse(store.read(ref).toString('utf8')) as unknown);
  requireContract(
    retained.schemaVersion === 1 &&
      retained.kind === 'prepared-task-template' &&
      same(retained.target, {
        projectId: input.project.projectId,
        workspaceId: input.project.workspaceId,
        hostId: input.hostId,
        owner: input.owner,
        generation: input.generation,
        taskId: input.taskId,
        revision: input.revision,
        card: input.card,
        content: card,
      }),
    'task-template-result-mismatch',
  );
  return retained as unknown as PreparedTaskTemplate;
}

function resolveTaskTemplateFromCard(
  registration: LocalProjectRegistration,
  input: PreparationInput,
  catalog: TemplateCatalog,
  bytes: Buffer,
): PreparedTaskTemplate {
  const selection = taskTemplateSelection(bytes.toString('utf8'));
  requireContract(selection !== null, 'task-template-selection-required');
  const { read } = gitTreeReader(registration.workspaceRoot, catalog.commit);
  const load = (directory: 'templates' | 'routes', ref: TemplateVersion) =>
    read(`${catalog.path}/${directory}/${ref.name}/${ref.version}.json`);
  const template = load('templates', selection.template);
  const { selected } = selectTaskTemplateRoute(selection, template.content);
  const route = load('routes', selected);
  const result = resolveTaskTemplate({
    project: parseProject(registration.project),
    availableChecks: Object.keys(registration.commands),
    selection,
    template: template.content,
    route: route.content,
  });
  return {
    schemaVersion: 1,
    kind: 'prepared-task-template',
    target: {
      projectId: input.project.projectId,
      workspaceId: input.project.workspaceId,
      hostId: input.hostId,
      owner: input.owner,
      generation: input.generation,
      taskId: input.taskId,
      revision: input.revision,
      card: input.card,
      content: fingerprint(bytes),
    },
    catalog,
    definitions: { template: template.ref, route: route.ref },
    ...result,
  };
}

function catalogVersionPath(home: string, project: string, kind: string, version: TemplateVersion) {
  return join(home, 'template-versions', project, kind, version.name, version.version + '.json');
}

function checkCatalogVersion(path: string, bytes: Buffer) {
  requireContract(existsSync(path), 'task-template-version-not-published');
  requireContract(
    lstatSync(path).nlink === 1 && readPrivateFile(path).equals(bytes),
    'task-template-version-redefined',
  );
}

export function publishTaskTemplateCatalog(
  registration: LocalProjectRegistration,
  catalog: TemplateCatalog,
) {
  const project = parseProject(registration.project);
  const home = taskBackendHome(registration.workspaceRoot);
  const { read, paths } = gitTreeReader(registration.workspaceRoot, catalog.commit);
  function definitions<
    T extends ReturnType<typeof parseTemplateDefinition> | ReturnType<typeof parseRouteDefinition>,
  >(kind: 'template' | 'route', parse: (value: unknown) => T) {
    const root = catalog.path + '/' + kind + 's';
    return paths(root).map((path) => {
      const { content, ref } = read(relativePath(path));
      const value = parse(content);
      requireContract(
        value.projectId === project.projectId &&
          path === root + '/' + value.name + '/' + value.version + '.json',
        'task-template-catalog-identity',
      );
      return {
        value,
        path: catalogVersionPath(home, project.projectId, kind, value),
        bytes: encode(ref),
      };
    });
  }
  const templates = definitions('template', parseTemplateDefinition);
  const routes = definitions('route', parseRouteDefinition);
  for (const { value: template } of templates) {
    for (const version of [template.routes.default, ...template.routes.alternatives]) {
      const route = routes.find(
        ({ value }) => value.name === version.name && value.version === version.version,
      );
      requireContract(route !== undefined, 'task-template-definition-not-found');
      resolveTaskTemplate({
        project,
        availableChecks: Object.keys(registration.commands),
        selection: {
          template: { name: template.name, version: template.version },
          route: version,
          assignments: [],
          checks: [],
          criteria: [],
          steps: [],
        },
        template,
        route: route.value,
      });
    }
  }
  const inventory = join(home, 'template-versions');
  prepareBackendInventory(home, inventory);
  const locks = join(inventory, '.publication');
  const lock = takeTaskRecoveryLock(locks);
  try {
    const versions = [...templates, ...routes];
    requireContract(templates.length > 0 && routes.length > 0, 'task-template-catalog-empty');
    for (const { path, bytes } of versions) if (existsSync(path)) checkCatalogVersion(path, bytes);
    for (const { path, bytes } of versions) {
      if (!existsSync(path)) {
        const directory = dirname(path);
        for (const entry of [dirname(dirname(directory)), dirname(directory), directory])
          prepareBackendInventory(home, entry);
        publishFile(path, bytes, prepareBackendInventory(home, directory));
      }
      checkCatalogVersion(path, bytes);
    }
    const directory = join(inventory, project.projectId, 'catalogs');
    const mode = prepareBackendInventory(home, directory);
    const receipt = join(directory, catalog.commit + '.json');
    const bytes = encode({
      schemaVersion: 1,
      catalog: catalog.path,
      versions: versions.map(({ path, bytes }) => ({
        path: relativePath(path.slice(inventory.length + 1)),
        definition: JSON.parse(bytes.toString()) as unknown,
      })),
    });
    if (!existsSync(receipt)) publishFile(receipt, bytes, mode);
    checkCatalogVersion(receipt, bytes);
  } finally {
    lock.release();
  }
}

export function taskTemplateArtifacts(registration: LocalProjectRegistration, backendHome: string) {
  const store = artifactStore(registration.artifactRoot, { existingOnly: true });
  const encode = (result: PreparedTaskTemplate) => Buffer.from(JSON.stringify(result));
  function versionFiles(result: PreparedTaskTemplate) {
    return (['template', 'route'] as const).map((kind) => {
      const version = result[kind];
      const path = catalogVersionPath(backendHome, result.target.projectId, kind, version);
      const bytes = Buffer.from(JSON.stringify(result.definitions[kind]));
      return { path, bytes };
    });
  }
  function checkPublished(result: PreparedTaskTemplate) {
    const versions = versionFiles(result);
    for (const { path, bytes } of versions) checkCatalogVersion(path, bytes);
    const inventory = join(backendHome, 'template-versions');
    const receipt = join(
      inventory,
      result.target.projectId,
      'catalogs',
      result.catalog.commit + '.json',
    );
    requireContract(existsSync(receipt), 'task-template-version-not-published');
    const index = object(JSON.parse(readPrivateFile(receipt).toString()) as unknown);
    const entries = index.versions;
    requireContract(
      index.schemaVersion === 1 && index.catalog === result.catalog.path && Array.isArray(entries),
      'task-template-catalog-identity',
    );
    for (const { path, bytes } of versions) {
      requireContract(
        entries.some((entry: unknown) => {
          const item = object(entry);
          return (
            item.path === path.slice(inventory.length + 1) &&
            Buffer.from(JSON.stringify(item.definition)).equals(bytes)
          );
        }),
        'task-template-catalog-identity',
      );
    }
  }
  return {
    publish(result: PreparedTaskTemplate) {
      checkPublished(result);
      return store.publish(encode(result));
    },
    verify(ref: ArtifactRef, expected: PreparedTaskTemplate) {
      const contents = store.read(ref);
      requireContract(contents.equals(encode(expected)), 'task-template-result-mismatch');
      checkPublished(expected);
      return expected;
    },
  };
}

/** Publishes a step atomically by its execution identity and checks content on every read. */
export function taskTemplateRouteOutputs(artifactRoot: string) {
  const store = artifactStore(artifactRoot, { existingOnly: true });
  const directory = join(artifactRoot, 'template-route-outputs');
  const encode = (value: unknown) => Buffer.from(taskHumanCanonical(value));
  const path = (run: TaskRouteRun, step: RouteStep) =>
    join(directory, digest(encode([run, step.id])));
  function read(run: TaskRouteRun, step: RouteStep): TaskRouteStoredOutput[] | null {
    const metadata = lstatSync(directory, { throwIfNoEntry: false });
    if (metadata === undefined) return null;
    requireContract(
      metadata.isDirectory() &&
        realpathSync(directory) === directory &&
        metadata.uid === process.getuid?.() &&
        (metadata.mode & 0o077) === 0,
      'task-template-route-output-directory',
    );
    const file = path(run, step);
    if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return null;
    const bytes = readPrivateFile(file);
    const decoded: unknown = JSON.parse(bytes.toString('utf8'));
    requireContract(
      Array.isArray(decoded) && bytes.equals(encode(decoded)),
      'task-template-route-output-receipt',
    );
    const verified = checkedTaskRouteOutputs(run, step, decoded as TaskRouteStoredOutput[]);
    for (const value of verified) {
      const { manifest, ...body } = value;
      requireContract(
        store.read(manifest).equals(encode(body)),
        'task-template-route-output-receipt',
      );
      store.read(value.content);
    }
    // A concurrent publisher may have linked the receipt before syncing its directory.
    syncDirectory(directory);
    return verified;
  }
  return {
    read,
    publish(run: TaskRouteRun, step: RouteStep, output: readonly TaskRouteProducedOutput[]) {
      const bodies = output.map(({ output, content }) => ({
        schemaVersion: 1 as const,
        kind: 'task-route-output' as const,
        run,
        step: step.id,
        output,
        content,
      }));
      const encoded = bodies.map(encode);
      const values = checkedTaskRouteOutputs(
        run,
        step,
        bodies.map((body, index) => {
          const bytes = encoded[index]!;
          return { ...body, manifest: { sha256: digest(bytes), bytes: bytes.length } };
        }),
      );
      const current = read(run, step);
      if (current !== null) {
        requireContract(same(current, values), 'task-template-route-output-conflict');
        return current;
      }
      for (const body of bodies) store.read(body.content);
      for (const bytes of encoded) store.publish(bytes);
      privateDirectory(directory);
      syncDirectory(artifactRoot);
      try {
        publishFile(path(run, step), encode(values));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const retained = read(run, step);
      requireContract(
        retained !== null && same(retained, values),
        'task-template-route-output-conflict',
      );
      return retained;
    },
    verify(run: TaskRouteRun, step: RouteStep, output: TaskRouteStoredOutput) {
      requireContract(
        read(run, step)?.some((entry) => same(entry, output)) === true,
        'task-template-route-output-receipt',
      );
    },
  };
}

type NativeAuthority = ReturnType<typeof nativeTaskSource>;
type PublicationSource = Pick<NativeAuthority, 'issuer' | 'preparedTurnWorkspace' | 'readPrimary'>;
type TemplatePreviewApproval = {
  previewDigest: string;
  approvalText: string;
  publicationText: string;
};

export function verifyTemplatePublication(
  authority: PublicationSource,
  source: NativeTaskPrimarySource,
  preview: TemplatePreviewApproval,
  journal: TemplateApprovalAuthority['journal'],
) {
  requireContract(
    source.transcript === journal.path && authority.issuer.sessionsRoot === journal.sessionsRoot,
    'task-template-approval-journal',
  );
  const observed = authority.readPrimary(source);
  requireContract(
    same(observed.identity, { uid: journal.uid, device: journal.device, inode: journal.inode }) &&
      same(fingerprint(observed.bytes.subarray(0, journal.prefix.bytes)), journal.prefix),
    'task-template-approval-journal',
  );
  requireContract(
    observed.lastTurn === source.turnId && observed.latestUser === observed.index,
    'task-template-approval-superseded',
  );
  const user = object(observed.selected.record.payload);
  requireContract(
    same(user.content, [{ type: 'input_text', text: preview.approvalText }]),
    'task-template-approval-text',
  );
  const history = comparisonDesktopHistory(observed.rows);
  const contexts = history
    .filter(({ record }) => record.type === 'turn_context')
    .map(({ record }) => object(record.payload));
  const records = observed.rows.map(({ record }) => record);
  const publications = observed.rows.slice(0, observed.index).filter(({ record }, at) => {
    if (record.type !== 'event_msg') return false;
    const payload = object(record.payload);
    if (
      payload.type !== 'item_completed' ||
      payload.thread_id !== authority.issuer.threadId ||
      typeof payload.turn_id !== 'string' ||
      payload.turn_id === source.turnId ||
      !nativeDesktopCommandTurn(
        contexts,
        payload.turn_id,
        authority.preparedTurnWorkspace ?? authority.issuer.chatWorkspace,
      ) ||
      (authority.preparedTurnWorkspace !== undefined &&
        !contexts.some(
          (turn) =>
            turn.turn_id === payload.turn_id &&
            turn.root_turn_id === payload.turn_id &&
            !Object.hasOwn(turn, 'parent_thread_id') &&
            !Object.hasOwn(turn, 'parent_turn_id'),
        )) ||
      hasNativeDesktopInboundDelivery(records, payload.turn_id)
    )
      return false;
    const item = object(payload.item);
    const published =
      item.type === 'AgentMessage' &&
      (item.phase === 'final_answer' || item.phase === 'commentary') &&
      same(item.content, [{ type: 'Text', text: preview.publicationText }]);
    if (published && authority.preparedTurnWorkspace !== undefined)
      checkPinnedTurn(observed.rows, at, payload.turn_id, true);
    return published;
  });
  requireContract(publications.length > 0, 'task-template-preview-publication');
  return {
    publication: publications.at(-1)!.ref,
    prefix: fingerprint(observed.prefix),
    snapshot: observed.snapshot,
  };
}

type ApprovalChallenge = {
  nonce: string;
  previewDigest: string;
  publicationDigest: string;
  approvalDigest: string;
  source: NativeTaskPrimarySource;
};

type ApprovalRequest = {
  schemaVersion: 2;
  kind: 'observe-template-approval';
  challenge: ApprovalChallenge;
  preview: TemplatePreviewApproval;
};
type VerificationRequest = {
  schemaVersion: 1;
  kind: 'verify-start-principal';
  nonce: string;
  principal: TaskStartPrincipalBinding;
  consent: TaskStartConsent | null;
};
type TemplateHostRequest = ApprovalRequest | VerificationRequest;

function verifyPreparedTemplatePreview(
  registration: TaskStartRegistration,
  authority: PublicationSource,
  request: ApprovalRequest,
) {
  const { preview, challenge } = request;
  const envelope = object(JSON.parse(preview.publicationText) as unknown);
  const content = object(envelope.content);
  const target = parseTaskHumanTarget(content.target);
  const project = parseProject(registration.project);
  object(object(content.summary).taskTemplate);
  const expected = preparedHostPublication({ ...content, target }).preview;
  requireContract(
    same(
      [
        content.kind,
        content.threadId,
        content.workspace,
        content.transcript,
        target.owner,
        target.hostId,
        target.generation,
        target.projectId,
        target.workspaceId,
        preview,
      ],
      [
        preparedHostSummaryKind,
        authority.issuer.threadId,
        registration.workspaceRoot,
        challenge.source.transcript,
        registration.owner,
        registration.hostId,
        registration.generation,
        project.projectId,
        project.workspaceId,
        expected,
      ],
    ),
    'task-template-prepared-preview',
  );
}

export async function observeTemplateHost(
  registration: TaskStartRegistration & Pick<LocalProjectRegistration, 'preparedWorkflowVersion'>,
  authority: NativeAuthority | PinnedPreparedTaskSource,
  request: TemplateHostRequest,
  key: KeyObject,
  journal: TemplateApprovalAuthority['journal'],
) {
  if ('inspectPrimary' in authority) {
    requireContract(
      registration.preparedWorkflowVersion === 2 && request.kind === 'observe-template-approval',
      'task-prepared-desktop-operation',
    );
    const source = preparedChatNativeSource(authority);
    verifyPreparedTemplatePreview(registration, source, request);
    return observeTemplateApproval(
      registration,
      { ...source, issue: authority.issue },
      request,
      key,
      journal,
    );
  }
  if (request.kind === 'observe-template-approval')
    return observeTemplateApproval(registration, authority, request, key, journal);
  requireContract(
    request.schemaVersion === 1 && /^[a-f0-9]{64}$/u.test(request.nonce),
    'task-template-approval-challenge',
  );
  await authority.verify(
    parseTaskStartPrincipal(request.principal),
    request.consent ?? undefined,
    journal,
  );
  return { request, signature: sign(null, encode(request), key).toString('base64') };
}

export function templateStartPrincipalAuthority(
  authority: TemplateApprovalAuthority,
): Pick<TaskStartPrincipalAuthority, 'verify'> {
  return {
    async verify(principal, consent) {
      const request: VerificationRequest = {
        schemaVersion: 1,
        kind: 'verify-start-principal',
        nonce: randomBytes(32).toString('hex'),
        principal,
        consent: consent ?? null,
      };
      const response = object(await requestApproval(authority.socket, request));
      exactFields(response, ['request', 'signature']);
      requireContract(same(response.request, request), 'task-template-approval-mismatch');
      checkSignature(
        request,
        response.signature,
        authority.observerKey,
        'task-template-observer-signature',
      );
    },
  };
}

function expectedChallenge(
  preview: TemplatePreviewApproval,
  nonce: string,
  source: NativeTaskPrimarySource,
): ApprovalChallenge {
  requireContract(/^[a-f0-9]{64}$/u.test(nonce), 'task-template-approval-challenge');
  return {
    nonce,
    previewDigest: preview.previewDigest,
    publicationDigest: digest(preview.publicationText),
    approvalDigest: digest(preview.approvalText),
    source,
  };
}

function encode(value: unknown) {
  return Buffer.from(JSON.stringify(value));
}

function key(signed: string) {
  const pub = createPublicKey({ key: Buffer.from(signed, 'base64'), type: 'spki', format: 'der' });
  requireContract(pub.asymmetricKeyType === 'ed25519', 'task-template-approval-key');
  return pub;
}

function checkSignature(value: unknown, signature: unknown, trusted: string, reason: string) {
  requireContract(
    typeof signature === 'string' && /^[A-Za-z0-9+/]{86}==$/u.test(signature),
    reason,
  );
  requireContract(
    verify(null, encode(value), key(trusted), Buffer.from(signature, 'base64')),
    reason,
  );
}

export async function observeTemplateApproval(
  registration: TaskStartRegistration,
  authority: PublicationSource & Pick<NativeAuthority, 'issue'>,
  request: ApprovalRequest,
  observer: KeyObject,
  journal: TemplateApprovalAuthority['journal'],
) {
  requireContract(
    request.schemaVersion === 2 &&
      request.kind === 'observe-template-approval' &&
      same(
        request.challenge,
        expectedChallenge(request.preview, request.challenge.nonce, request.challenge.source),
      ),
    'task-template-approval-challenge',
  );
  const store = artifactStore(registration.artifactRoot, { existingOnly: true });
  const source = request.challenge.source;
  const observed = verifyTemplatePublication(authority, source, request.preview, journal);
  const { prefix } = observed;
  const principal = await authority.issue(request.challenge.source);
  const proof = object(JSON.parse(store.read(principal.proof).toString('utf8')) as unknown);
  requireContract(
    same(controlRef(proof.prefix), prefix) &&
      same(verifyTemplatePublication(authority, source, request.preview, journal), observed),
    'task-template-approval-mismatch',
  );
  const observation = { challenge: request.challenge, ...observed, principal, journal };
  return {
    observation,
    observerSignature: sign(null, encode(observation), observer).toString('base64'),
  };
}

export async function signObservedTemplateApproval(
  evidence: Awaited<ReturnType<typeof observeTemplateApproval>>,
  observedBy: string,
  publisher: KeyObject,
  request: ApprovalRequest,
  publisherJournal: string,
  freshObservation: (request: ApprovalRequest) => ReturnType<typeof observeTemplateApproval>,
  assertPolicy: () => void,
) {
  checkSignature(
    evidence.observation,
    evidence.observerSignature,
    observedBy,
    'task-template-observer-signature',
  );
  const { challenge, ...approved } = evidence.observation;
  requireContract(
    same(challenge, request.challenge) &&
      same(
        challenge,
        expectedChallenge(request.preview, challenge.nonce, request.challenge.source),
      ),
    'task-template-approval-mismatch',
  );
  const challengeNow = { ...challenge, nonce: randomBytes(32).toString('hex') };
  const pending = { request, evidence, challengeNow };
  assertPolicy();
  publishFile(join(publisherJournal, challenge.nonce + '.pending.json'), encode(pending));
  const fresh = await freshObservation({ ...request, challenge: challengeNow });
  checkSignature(
    fresh.observation,
    fresh.observerSignature,
    observedBy,
    'task-template-observer-signature',
  );
  const { challenge: returned, ...current } = fresh.observation;
  requireContract(
    same(returned, challengeNow) && same(current, approved),
    'task-template-approval-mismatch',
  );
  assertPolicy();
  const body = { schemaVersion: 2, kind: 'task-template-approval', ...evidence };
  return { ...body, publisherSignature: sign(null, encode(body), publisher).toString('base64') };
}

export function createTemplateApprovalServer(
  handle: (request: TemplateHostRequest) => Promise<unknown>,
) {
  return createServer({ allowHalfOpen: true }, (socket) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxDefinitionBytes) socket.destroy();
      else chunks.push(chunk);
    });
    socket.once('end', () => {
      void (async () => {
        const request = object(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
        exactFields(
          request,
          request.kind === 'verify-start-principal'
            ? ['schemaVersion', 'kind', 'nonce', 'principal', 'consent']
            : ['schemaVersion', 'kind', 'challenge', 'preview'],
        );
        socket.end(encode(await handle(request as TemplateHostRequest)));
      })().catch(() => socket.destroy());
    });
  });
}

export function publishTemplateApproval(
  request: TemplateHostRequest,
  observerSocket: string,
  observedBy: string,
  publisher: KeyObject,
  publisherJournal: string,
  assertPolicy: () => void,
) {
  if (request.kind === 'verify-start-principal') {
    assertPolicy();
    return requestApproval(observerSocket, request);
  }
  const observe = async (challenge: ApprovalRequest) =>
    (await requestApproval(observerSocket, challenge)) as Awaited<
      ReturnType<typeof observeTemplateApproval>
    >;
  return observe(request).then((evidence) =>
    signObservedTemplateApproval(
      evidence,
      observedBy,
      publisher,
      request,
      publisherJournal,
      observe,
      assertPolicy,
    ),
  );
}

function requestApproval(socketPath: string, request: TemplateHostRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath, () => socket.end(encode(request)));
    const chunks: Buffer[] = [];
    let bytes = 0;
    function fail() {
      socket.destroy();
      reject(new Error('task-template-approval-transport'));
    }
    socket.setTimeout(5000, fail);
    socket.on('error', fail);
    socket.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxDefinitionBytes) {
        fail();
        return;
      }
      chunks.push(chunk);
    });
    socket.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
      } catch {
        fail();
      }
    });
  });
}

export function taskTemplateApproval(
  registration: TaskStartRegistration,
  authority: TemplateApprovalAuthority,
  preview: TemplatePreviewApproval,
) {
  const store = artifactStore(registration.artifactRoot, { existingOnly: true });
  function verifyReceipt(value: unknown, challenge?: ApprovalChallenge) {
    const row = object(value);
    exactFields(row, [
      'schemaVersion',
      'kind',
      'observation',
      'observerSignature',
      'publisherSignature',
    ]);
    const { publisherSignature, ...published } = row;
    requireContract(
      row.schemaVersion === 2 && row.kind === 'task-template-approval',
      'task-template-approval-receipt',
    );
    checkSignature(
      published,
      publisherSignature,
      authority.publisherKey,
      'task-template-publisher-signature',
    );
    const observation = object(row.observation);
    exactFields(observation, [
      'challenge',
      'publication',
      'prefix',
      'principal',
      'journal',
      'snapshot',
    ]);
    checkSignature(
      observation,
      row.observerSignature,
      authority.observerKey,
      'task-template-observer-signature',
    );
    const principal = parseTaskStartPrincipal(observation.principal);
    const observedChallenge = object(observation.challenge);
    const source = object(observedChallenge.source);
    const user = object(source.user);
    const publication = object(observation.publication);
    const snapshot = object(observation.snapshot);
    exactFields(snapshot, ['bytes', 'written', 'changed']);
    const observed = {
      transcript: text(source.transcript),
      turnId: text(source.turnId),
      user: { line: Number(user.line), sha256: text(user.sha256) },
    };
    const displayLine = Number(text(publication.locator).slice(observed.transcript.length + 2));
    requireContract(
      same(
        observedChallenge,
        expectedChallenge(preview, text(observedChallenge.nonce), observed),
      ) &&
        (challenge === undefined || same(challenge, observedChallenge)) &&
        principal.owner === registration.owner &&
        principal.threadId === authority.threadId &&
        observed.transcript === authority.journal.path &&
        same(observation.journal, authority.journal) &&
        typeof snapshot.bytes === 'number' &&
        Number.isSafeInteger(snapshot.bytes) &&
        snapshot.bytes >= controlRef(observation.prefix).bytes &&
        /^\d+$/u.test(text(snapshot.written)) &&
        /^\d+$/u.test(text(snapshot.changed)) &&
        principal.turnId === observed.turnId &&
        principal.source.locator === observed.transcript + '#L' + observed.user.line &&
        principal.source.hash === observed.user.sha256 &&
        publication.locator === observed.transcript + '#L' + displayLine &&
        Number.isSafeInteger(displayLine) &&
        displayLine > 0 &&
        displayLine < observed.user.line,
      'task-template-approval-mismatch',
    );
    controlRef(observation.prefix);
    controlRef({ sha256: publication.hash, bytes: 0 });
    return { source: observed, publication, prefix: observation.prefix };
  }
  return {
    async issue(source: NativeTaskPrimarySource, checkCurrent: () => void) {
      const challenge = expectedChallenge(preview, randomBytes(32).toString('hex'), source);
      const proof = await requestApproval(authority.socket, {
        schemaVersion: 2,
        kind: 'observe-template-approval',
        challenge,
        preview,
      });
      verifyReceipt(proof, challenge);
      checkCurrent();
      return store.publish(encode(proof));
    },
    verify(ref: ArtifactRef) {
      verifyReceipt(JSON.parse(store.read(ref).toString('utf8')) as unknown);
    },
    verifyCurrent(
      ref: ArtifactRef,
      expected: { source: NativeTaskPrimarySource } & Pick<
        ReturnType<typeof verifyTemplatePublication>,
        'publication' | 'prefix'
      >,
    ) {
      const observed = verifyReceipt(JSON.parse(store.read(ref).toString('utf8')) as unknown);
      requireContract(same(observed, expected), 'task-template-approval-mismatch');
    },
  };
}
