import { generateKeyPairSync } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { artifactStore, digest } from '../../src/adapters/artifacts/files.js';
import {
  nativeTaskSource,
  preparedChatNativeSource,
} from '../../src/adapters/codex/nativeTaskSource.js';
import {
  observeTemplateHost,
  signObservedTemplateApproval,
  taskTemplateApproval,
} from '../../src/adapters/project/taskTemplates.js';
import { preparedHostPublication } from '../../src/adapters/project/taskStartAdmission.js';
import { pinnedPreparedTaskSource } from '../../src/worker/host.js';

import { desktopTurn, desktopPin, pinnedDesktopHeader, line } from './pinnedDesktopFixture.js';

const roots: string[] = [];
const threadId = 'c11a35a8-bafd-4418-9d6d-8211a43b0fa9';
const turnId = '428c18d8-187c-4321-8318-d825936c25d1';
const message = 'Подтверждаю подготовку задачи.';
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aw-prepared-source-')));
  roots.push(root);
  const sessionsRoot = join(root, 'sessions'),
    sessionWorkspace = join(root, 'project'),
    turnWorkspace = join(root, 'checkout');
  for (const dir of [sessionsRoot, sessionWorkspace, turnWorkspace])
    mkdirSync(dir, { mode: 0o700 });
  const issuer = { owner: 'operator', threadId, sessionsRoot, chatWorkspace: sessionWorkspace };
  const transcript = join(sessionsRoot, 'rollout-' + threadId + '.jsonl');
  const header = pinnedDesktopHeader(threadId, sessionWorkspace);
  const { started, context, user, delivery } = desktopTurn(
    threadId,
    turnId,
    turnWorkspace,
    message,
  );
  const rows = [header, started, context, user, delivery];
  const save = () => writeFileSync(transcript, rows.map(line).join(''), { mode: 0o600 });
  const primary = () => ({ transcript, turnId, user: { line: 4, sha256: digest(line(user)) } });
  save();
  const pin = desktopPin(
    issuer.owner,
    threadId,
    transcript,
    header,
    sessionWorkspace,
    turnWorkspace,
  );
  const store = artifactStore(join(root, 'evidence'));
  const open = () => pinnedPreparedTaskSource(store, issuer, pin);
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(turnWorkspace);
  vi.stubEnv('CODEX_THREAD_ID', threadId);
  return {
    root,
    issuer,
    store,
    pin,
    open,
    rows,
    header,
    started,
    context,
    user,
    delivery,
    line,
    primary,
    save,
    cwd,
    transcript,
  };
}

it('связывает первичное сообщение с обоими каталогами и изолирует доказательство старта', async () => {
  const f = fixture();
  const publish = vi.spyOn(f.store, 'publish');
  const source = f.open();
  source.inspectPrimary(f.primary());
  expect(publish).not.toHaveBeenCalled();
  const binding = await source.issue(f.primary());
  source.verifyPrincipal(binding);
  expect(binding.source).toEqual({ locator: f.transcript + '#L4', hash: f.primary().user.sha256 });
  expect(publish).toHaveBeenCalledTimes(1);
  const legacy = nativeTaskSource(f.store, f.issuer);
  await expect(legacy.issue(f.primary())).rejects.toThrow();
  await expect(legacy.verify(binding)).rejects.toThrow();
  for (const capability of [
    'read',
    'readPrefix',
    'readPrimary',
    'verify',
    'verifyCurrent',
    'forRetainedStart',
  ])
    expect(source).not.toHaveProperty(capability);
});

it.each([
  { cli_version: '0.173.0-alpha.4.2' },
  { originator: 'codex_work_desktop' },
  { source: 'cli' },
  { thread_source: 'agent_created_thread' },
  { id: 'foreign' },
  { session_id: 'foreign' },
  { cwd: '/foreign' },
  { forked_from_id: threadId },
  { parent_thread_id: threadId },
])('отклоняет чужой формат даже при совпадающем хеше заголовка %j', async (change) => {
  const f = fixture();
  Object.assign(f.header.payload, change);
  f.save();
  f.pin.headerSha256 = digest(f.line(f.header));
  await expect(async () => f.open().issue(f.primary())).rejects.toThrow();
});

it.each(['journal', 'sessionWorkspace', 'turnWorkspace'] as const)(
  'перепроверяет физическую привязку %s при каждом чтении',
  async (key) => {
    const f = fixture();
    const source = f.open();
    const binding = await source.issue(f.primary());
    const { path } = f.pin[key];
    renameSync(path, path + '.prior');
    if (key === 'journal') writeFileSync(path, readFileSync(path + '.prior'), { mode: 0o600 });
    else mkdirSync(path, { mode: 0o700 });
    await expect(async () => source.inspectPrimary(f.primary())).rejects.toThrow();
    await expect(async () => source.verifyPrincipal(binding)).rejects.toThrow();
  },
);

it('отклоняет другую рабочую копию, активный чат и нечитаемый приватно журнал', async () => {
  const f = fixture();
  const source = f.open();
  f.cwd.mockReturnValue(f.pin.sessionWorkspace.path);
  expect(() => source.inspectPrimary(f.primary())).toThrow();
  await expect(source.issue(f.primary())).rejects.toThrow();
  f.cwd.mockReturnValue(f.pin.turnWorkspace.path);
  vi.stubEnv('CODEX_THREAD_ID', 'other');
  expect(() => source.inspectPrimary(f.primary())).toThrow();
  await expect(source.issue(f.primary())).rejects.toThrow();
  vi.stubEnv('CODEX_THREAD_ID', threadId);
  chmodSync(f.transcript, 0o644);
  await expect(source.issue(f.primary())).rejects.toThrow();
});

it.each([
  '<send_user_message_question_reply>Подтверждаю</send_user_message_question_reply>',
  '<external_codex_apps_open_page>Подтверждаю</external_codex_apps_open_page>',
  '<skill>Подтверждаю</skill>',
])('не принимает обёртку интерфейса как подтверждение %s', async (wrapper) => {
  const f = fixture();
  f.user.payload.content[0]!.text = wrapper;
  f.delivery.payload.item.content[0]!.text = wrapper;
  f.save();
  await expect(async () => f.open().issue(f.primary())).rejects.toThrow();
});

it.each([
  [
    'чужой корневой ход',
    (f) => {
      f.context.payload.root_turn_id = 'other';
    },
  ],
  [
    'чужой каталог хода',
    (f) => {
      f.context.payload.cwd = f.pin.sessionWorkspace.path;
    },
  ],
  [
    'повтор доставки',
    (f) => {
      f.rows.push(f.delivery);
    },
  ],
  [
    'нет доставки',
    (f) => {
      f.rows.pop();
    },
  ],
  [
    'доставка другого текста',
    (f) => {
      f.delivery.payload.item.content[0]!.text = 'Другой';
    },
  ],
  [
    'делегированное сообщение',
    (f) => {
      f.user.payload.internal_chat_message_metadata_passthrough.content_item_metadata[0]!.provenance.type =
        'agent';
    },
  ],
  [
    'следующий ход',
    (f) => {
      f.rows.push({ ...f.started, payload: { ...f.started.payload, turn_id: 'next' } });
    },
  ],
  [
    'другой последний пользователь',
    (f) => {
      f.rows.push(f.user);
    },
  ],
] satisfies [string, (f: ReturnType<typeof fixture>) => void][])(
  'отклоняет случай «%s»',
  async (_name, change) => {
    const f = fixture();
    change(f);
    f.save();
    await expect(async () => f.open().issue(f.primary())).rejects.toThrow();
  },
);

it('перечитывает ход после публикации доказательства', async () => {
  const f = fixture();
  const publish = f.store.publish;
  vi.spyOn(f.store, 'publish').mockImplementationOnce((bytes) => {
    const ref = publish(bytes);
    appendFileSync(
      f.transcript,
      f.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'next' } }),
    );
    return ref;
  });
  await expect(async () => f.open().issue(f.primary())).rejects.toThrow();
});

it.each([
  { schemaVersion: 2 },
  { owner: 'other' },
  { threadId: 'other' },
  { headerSha256: 'invalid' },
  { extra: 'unexpected' },
])('проверяет все поля записи хоста %j', (change) => {
  const f = fixture();
  expect(() => pinnedPreparedTaskSource(f.store, f.issuer, { ...f.pin, ...change })).toThrow();
});

it('проверяет каждый адрес и числовой идентификатор', () => {
  const f = fixture();
  for (const key of ['sessionWorkspace', 'turnWorkspace', 'journal'] as const) {
    for (const field of [
      { path: 'relative' },
      { uid: -1 },
      { device: 'other' },
      { inode: 0.1 },
      { extra: 'other' },
    ]) {
      expect(() =>
        pinnedPreparedTaskSource(f.store, f.issuer, {
          ...f.pin,
          [key]: { ...f.pin[key], ...field },
        }),
      ).toThrow();
    }
  }
  expect(() =>
    pinnedPreparedTaskSource(f.store, f.issuer, {
      ...f.pin,
      turnWorkspace: f.pin.sessionWorkspace,
    }),
  ).toThrow();
  expect(() =>
    pinnedPreparedTaskSource(
      f.store,
      { ...f.issuer, chatWorkspace: f.pin.turnWorkspace.path },
      f.pin,
    ),
  ).toThrow();
});

it('требует закреплённый путь и первый заголовок', async () => {
  const f = fixture();
  const other = join(f.issuer.sessionsRoot, 'other.jsonl');
  writeFileSync(other, readFileSync(f.transcript), { mode: 0o600 });
  const source = f.open();
  await expect(source.issue({ ...f.primary(), transcript: other })).rejects.toThrow();
  f.rows.unshift(f.started);
  f.save();
  await expect(source.issue(f.primary())).rejects.toThrow();
});

it.each([
  [
    'client_authored',
    (f) => {
      f.user.metadata.client_authored = true;
    },
  ],
  [
    'complete',
    (f) => {
      f.user.metadata.retained_source.complete = false;
    },
  ],
  [
    'turn',
    (f) => {
      f.user.metadata.retained_source.id.turn_id = 'other';
    },
  ],
  [
    'role',
    (f) => {
      f.user.metadata.retained_source.id.role = 'assistant';
    },
  ],
  [
    'message',
    (f) => {
      f.user.metadata.retained_source.id.message_id = 'other';
    },
  ],
  [
    'revision',
    (f) => {
      f.user.metadata.retained_source.revision = 'other';
    },
  ],
  [
    'parent_thread_id',
    (f) => {
      Object.assign(f.context.payload, { parent_thread_id: 'other' });
    },
  ],
  [
    'parent_turn_id',
    (f) => {
      Object.assign(f.context.payload, { parent_turn_id: 'other' });
    },
  ],
  [
    'delivery-id',
    (f) => {
      Reflect.deleteProperty(f.delivery.payload.item, 'id');
    },
  ],
  [
    'delivery-client_id',
    (f) => {
      Object.assign(f.delivery.payload.item, { client_id: 'invalid' });
    },
  ],
  [
    'receipt order',
    (f) => {
      f.rows.splice(-1, 0, f.started);
    },
  ],
  [
    'attribution',
    (f) => {
      f.started.payload.turn_attribution.turn_trigger = 'agent';
    },
  ],
  [
    'task_complete',
    (f) => {
      f.rows.push({ ...f.started, payload: { ...f.started.payload, type: 'task_complete' } });
    },
  ],
  [
    'turn_aborted',
    (f) => {
      f.rows.push({ ...f.started, payload: { ...f.started.payload, type: 'turn_aborted' } });
    },
  ],
] satisfies [string, (f: ReturnType<typeof fixture>) => void][])(
  'отклоняет нарушение первичного договора %s',
  async (_name, change) => {
    const f = fixture();
    change(f);
    f.save();
    const source = f.open();
    await expect(source.issue(f.primary())).rejects.toThrow();
    expect(() => source.inspectPrimary(f.primary())).toThrow();
  },
);

it('сохраняет историческое происхождение после новой строки без выдачи текущего полномочия', async () => {
  const f = fixture();
  const source = f.open();
  const primary = f.primary();
  const original = source.inspectPrimary(primary);
  const binding = await source.issue(primary);
  const next = desktopTurn(threadId, turnId, f.pin.turnWorkspace.path, 'Позднее сообщение.');
  appendFileSync(f.transcript, f.line(next.user) + f.line(next.delivery));
  expect(() => source.inspectPrimary(primary)).toThrow();
  await expect(source.issue(primary)).rejects.toThrow();
  appendFileSync(
    f.transcript,
    f.line({ type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId } }),
  );
  expect(source.inspectRecordedPrimary(primary)).toEqual(original);
  source.verifyPrincipal(binding);
});

it('перепроверяет точную запись хоста и хеш исторического префикса', async () => {
  const f = fixture();
  const source = f.open();
  const binding = await source.issue(f.primary());
  const proof = JSON.parse(f.store.read(binding.proof).toString()) as {
    kind: string;
    pin: unknown;
  };
  for (const change of [
    { kind: 'task-native-principal/1' },
    { pin: { ...f.pin, owner: 'foreign' } },
  ]) {
    const ref = f.store.publish(Buffer.from(JSON.stringify({ ...proof, ...change })));
    expect(() => source.verifyPrincipal({ ...binding, proof: ref })).toThrow(
      'task-native-principal-proof',
    );
  }
  Object.assign(f.context.payload, { timestamp: 'изменённый префикс' });
  f.save();
  expect(() => source.verifyPrincipal(binding)).toThrow('task-native-principal-prefix');
});

it('закрытый адаптер старта отказывает в историческом решении и в назначении другого каталога', async () => {
  const f = fixture();
  const source = f.open();
  const binding = await source.issue(f.primary());
  const adapter = preparedChatNativeSource(source);
  expect(() => adapter.readPrimary(f.primary(), binding.proof)).toThrow(
    'task-prepared-desktop-operation',
  );
  expect(() =>
    adapter.verifyCurrent(binding, undefined, undefined, f.pin.sessionWorkspace.path),
  ).toThrow('task-prepared-desktop-operation');
});

it('подписывает сводку из закреплённого хода только для шаблонной карточки V2', async () => {
  const f = fixture();
  const baseRegistration = {
    project: {
      schemaVersion: 1,
      projectId: 'neutral',
      workspaceId: 'checkout',
      rules: ['AGENTS.md'],
      cardRoot: 'tasks',
      roles: [{ id: 'planner', profile: 'planner.md' }],
      checks: ['validate'],
    },
    generation: 1,
    hostId: 'host',
    owner: f.issuer.owner,
    workspaceRoot: f.issuer.chatWorkspace,
    artifactRoot: join(f.root, 'evidence'),
  };
  const registration = { ...baseRegistration, preparedWorkflowVersion: 2 as const };
  const observer = generateKeyPairSync('ed25519');
  const publisher = generateKeyPairSync('ed25519');
  const publicKey = (pair: typeof observer) =>
    pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const content = {
    kind: 'host-start-preparation/2',
    threadId,
    workspace: registration.workspaceRoot,
    transcript: f.transcript,
    target: {
      workflowId: 'aw/task/neutral/example',
      taskId: 'example',
      projectId: registration.project.projectId,
      workspaceId: registration.project.workspaceId,
      roleId: 'task',
      hostId: registration.hostId,
      owner: registration.owner,
      generation: registration.generation,
      requirementsRevision: 1,
    },
    preparationId: 'prep',
    consentId: 'consent',
    summaryRevision: 1,
    warning: 'Предупреждение',
    summary: { taskTemplate: { template: 'api', version: 1 } },
    inputs: digest('inputs'),
  };
  const { preview } = preparedHostPublication(content);
  const displayTurn = 'publication-turn';
  const display = desktopTurn(threadId, displayTurn, f.pin.turnWorkspace.path, 'Покажи сводку');
  const publication = {
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      thread_id: threadId,
      turn_id: displayTurn,
      item: {
        type: 'AgentMessage',
        phase: 'final_answer',
        content: [{ type: 'Text', text: preview.publicationText }],
      },
    },
  };
  f.user.payload.content[0]!.text = preview.approvalText;
  f.delivery.payload.item.content[0]!.text = preview.approvalText;
  const rows = [
    f.header,
    display.started,
    display.context,
    display.user,
    display.delivery,
    publication,
    ...f.rows.slice(1),
  ];
  writeFileSync(f.transcript, rows.map(f.line).join(''));
  const source = f.open();
  const initial = f.line(f.header);
  const authority = {
    threadId,
    socket: join(f.root, 'unused.sock'),
    observerKey: publicKey(observer),
    publisherKey: publicKey(publisher),
    journal: {
      ...f.pin.journal,
      sessionsRoot: f.issuer.sessionsRoot,
      prefix: { sha256: digest(initial), bytes: Buffer.byteLength(initial) },
    },
  };
  const request = {
    schemaVersion: 2 as const,
    kind: 'observe-template-approval' as const,
    preview,
    challenge: {
      nonce: digest('challenge'),
      previewDigest: preview.previewDigest,
      publicationDigest: digest(preview.publicationText),
      approvalDigest: digest(preview.approvalText),
      source: { ...f.primary(), user: { ...f.primary().user, line: 9 } },
    },
  };
  const observe = async (input: typeof request) => {
    const result = await observeTemplateHost(
      registration,
      source,
      input,
      observer.privateKey,
      authority.journal,
    );
    if (!('observation' in result)) throw new Error('expected a template observation');
    return result;
  };
  const observed = await observe(request);
  const signed = await signObservedTemplateApproval(
    observed,
    authority.observerKey,
    publisher.privateKey,
    request,
    f.root,
    observe,
    () => {},
  );
  taskTemplateApproval(registration, authority, preview).verifyCurrent(
    f.store.publish(Buffer.from(JSON.stringify(signed))),
    {
      source: request.challenge.source,
      publication: { locator: f.transcript + '#L6', hash: digest(f.line(publication)) },
      prefix: observed.observation.prefix,
    },
  );
  await expect(
    observeTemplateHost(baseRegistration, source, request, observer.privateKey, authority.journal),
  ).rejects.toThrow('task-prepared-desktop-operation');
  for (const change of [{ kind: 'host-start-preparation/1' }, { workspace: '/foreign' }]) {
    const { preview: altered } = preparedHostPublication({ ...content, ...change });
    await expect(
      observe({
        ...request,
        preview: altered,
        challenge: {
          ...request.challenge,
          previewDigest: altered.previewDigest,
          publicationDigest: digest(altered.publicationText),
          approvalDigest: digest(altered.approvalText),
        },
      }),
    ).rejects.toThrow('task-template-prepared-preview');
  }
  await expect(
    observeTemplateHost(
      registration,
      source,
      {
        schemaVersion: 1,
        kind: 'verify-start-principal',
        nonce: digest('verify'),
        principal: observed.observation.principal,
        consent: null,
      },
      observer.privateKey,
      authority.journal,
    ),
  ).rejects.toThrow('task-prepared-desktop-operation');
  f.cwd.mockReturnValue(registration.workspaceRoot);
  await expect(observe(request)).rejects.toThrow('task-native-current-host');
});

it.each(['id', 'client_id'] as const)(
  'отказывается от повторного идентификатора квитанции %s в другом ходе',
  async (field) => {
    const f = fixture();
    const next = desktopTurn(threadId, 'next', f.pin.turnWorkspace.path, 'Новый ход');
    next.delivery.payload.item[field] = f.delivery.payload.item[field];
    appendFileSync(
      f.transcript,
      [next.started, next.context, next.user, next.delivery].map(f.line).join(''),
    );
    const current = {
      transcript: f.transcript,
      turnId: 'next',
      user: { line: 8, sha256: digest(f.line(next.user)) },
    };
    await expect(f.open().issue(current)).rejects.toThrow('task-native-user-delivery');
  },
);

it('сверяет id первичного сообщения с удержанной записью', async () => {
  const f = fixture();
  f.user.payload.id = 'msg_7f66990a-9505-4bbe-bf49-f9cc3a29f0c3';
  f.save();
  await expect(f.open().issue(f.primary())).rejects.toThrow('task-native-primary-user');
});

it('перечитывает исходные байты заголовка даже при совпадающем содержимом JSON', async () => {
  const f = fixture();
  const source = f.open();
  const binding = await source.issue(f.primary());
  const original = readFileSync(f.transcript, 'utf8');
  writeFileSync(f.transcript, ' ' + original);
  expect(() => source.verifyPrincipal(binding)).toThrow('task-native-session');
  await expect(source.issue(f.primary())).rejects.toThrow('task-native-session');
});

it('отзывает подтверждение происхождения при поздней квитанции делегированной доставки', async () => {
  const f = fixture();
  const source = f.open();
  const binding = await source.issue(f.primary());
  appendFileSync(
    f.transcript,
    f.line({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        namespace: 'codex_app',
        name: 'send_message_to_thread',
        internal_chat_message_metadata_passthrough: { turn_id: turnId },
      },
    }),
  );
  expect(() => source.verifyPrincipal(binding)).toThrow('task-native-delegated');
  expect(() => source.inspectRecordedPrimary(f.primary())).toThrow('task-native-delegated');
});
