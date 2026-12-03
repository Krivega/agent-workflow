import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { digest } from '../../src/adapters/artifacts/files.js';
import { nativeTaskSource } from '../../src/adapters/codex/nativeTaskSource.js';
import {
  createTemplateApprovalServer,
  observeTemplateHost,
  publishTaskTemplateCatalog,
  publishTemplateApproval,
} from '../../src/adapters/project/taskTemplates.js';
import { parseRouteDefinition, parseTemplateDefinition } from '../../src/policy/taskTemplates.js';
import { preparedTaskCliFixture } from './preparedTaskCliFixture.js';

export async function temporalTemplateStartFixture(
  human: string,
  name: 'standard' | 'audit',
  directories: string[],
) {
  const example = (path: string) =>
    readFileSync(new URL('../../examples/task-templates/' + path, import.meta.url), 'utf8');
  const f = await preparedTaskCliFixture(example(name + '.md'), human, name, [
    'architect',
    'auditor',
  ]);
  const paths = [
    'catalog/templates/api/1.json',
    'catalog/routes/standard/1.json',
    'catalog/routes/audit/1.json',
  ];
  const routes = paths.slice(1).map((path) => parseRouteDefinition(JSON.parse(example(path))));
  for (const path of paths) {
    const file = join(f.workspace, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, example(path));
  }
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: f.workspace, encoding: 'utf8' }).trim();
  function commitCatalog() {
    git('add', '--', 'catalog');
    git(
      '-c',
      'user.name=Template Test',
      '-c',
      'user.email=template@example.test',
      'commit',
      '-qm',
      'Pin route catalog',
    );

    return git('rev-parse', 'HEAD');
  }
  const commit = commitCatalog();
  const directory = realpathSync(mkdtempSync('/tmp/aw-route-approval-'));
  directories.push(directory);
  const observationSocket = join(directory, 'observer.sock');
  const observer = generateKeyPairSync('ed25519');
  const publisher = generateKeyPairSync('ed25519');
  const publicKey = (pair: typeof observer) =>
    pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const initial = readFileSync(f.transcript);
  const stat = lstatSync(f.transcript);
  const approval = {
    socket: join(directory, 'publisher.sock'),
    threadId: f.threadId,
    observerKey: publicKey(observer),
    publisherKey: publicKey(publisher),
    journal: {
      sessionsRoot: dirname(f.transcript),
      path: f.transcript,
      uid: stat.uid,
      device: stat.dev,
      inode: stat.ino,
      prefix: { sha256: digest(initial), bytes: initial.length },
    },
  };
  const taskTemplates = { path: 'catalog', commit, approval };
  const registration = { ...f.config.registration, taskTemplates };
  publishTaskTemplateCatalog(registration, taskTemplates);
  const native = nativeTaskSource(f.store, {
    sessionsRoot: dirname(f.transcript),
    chatWorkspace: f.workspace,
    threadId: f.threadId,
    owner: registration.owner,
  });
  const desktop = createTemplateApprovalServer((request) =>
    observeTemplateHost(registration, native, request, observer.privateKey, approval.journal),
  );
  const issuer = createTemplateApprovalServer((request) =>
    publishTemplateApproval(
      request,
      observationSocket,
      approval.observerKey,
      publisher.privateKey,
      directory,
      () => {},
    ),
  );
  function confirm(publicationText: string, text: string) {
    const row = (type: string, payload: unknown) => JSON.stringify({ type, payload }) + '\n';
    const display = row('event_msg', {
      type: 'item_completed',
      thread_id: f.threadId,
      turn_id: 'prepared-start-turn',
      item: {
        type: 'AgentMessage',
        phase: 'final_answer',
        content: [{ type: 'Text', text: publicationText }],
      },
    });
    const turnId = 'approval-turn';
    const user = row('response_item', {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text }],
      internal_chat_message_metadata_passthrough: {
        turn_id: turnId,
        create_time: 2,
        content_item_kinds: ['user.text'],
        content_item_metadata: [{ provenance: { type: 'user' } }],
      },
    });
    const line = initial.toString().split('\n').length + 3;
    appendFileSync(
      f.transcript,
      display +
        row('event_msg', { type: 'task_started', turn_id: turnId }) +
        row('turn_context', { turn_id: turnId, cwd: f.workspace }) +
        user +
        row('event_msg', {
          type: 'item_completed',
          thread_id: f.threadId,
          turn_id: turnId,
          item: { type: 'UserMessage', content: [{ type: 'text', text, text_elements: [] }] },
        }),
    );
    return { transcript: f.transcript, turnId, user: { line, sha256: digest(user) } };
  }
  return {
    f,
    registration,
    routes,
    confirm,
    publishNextVersion() {
      const template = parseTemplateDefinition(JSON.parse(example('catalog/templates/api/1.json')));
      const route = routes.find((row) => row.name === name)!;
      const next = {
        ...route,
        version: 2,
        steps: route.steps.map((step) =>
          step.id === 'check' ? { ...step, role: 'reviewer' } : step,
        ),
      };
      writeFileSync(join(f.workspace, 'catalog/routes', name, '2.json'), JSON.stringify(next));
      writeFileSync(
        join(f.workspace, 'catalog/templates/api/2.json'),
        JSON.stringify({
          ...template,
          version: 2,
          routes: { default: { name, version: 2 }, alternatives: [] },
        }),
      );
      const catalog = { ...taskTemplates, commit: commitCatalog() };
      const updated = { ...registration, taskTemplates: catalog };
      publishTaskTemplateCatalog(updated, catalog);
      return updated;
    },
    async withApproval<T>(run: () => Promise<T>) {
      desktop.listen(observationSocket);
      await once(desktop, 'listening');
      try {
        issuer.listen(approval.socket);
        await once(issuer, 'listening');
        try {
          return await run();
        } finally {
          issuer.close();
          await once(issuer, 'close');
        }
      } finally {
        desktop.close();
        await once(desktop, 'close');
      }
    },
  };
}
