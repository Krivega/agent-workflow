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
import type { RouteStep } from '../../src/contracts/taskTemplates.js';
import { preparedTaskCliFixture } from './preparedTaskCliFixture.js';

export async function temporalTemplateStartFixture(
  card: string,
  human: string,
  name: 'standard' | 'audit',
  directories: string[],
) {
  const selection = { template: { name: 'api', version: 1 }, route: { name, version: 1 } };
  const f = await preparedTaskCliFixture(
    card + '\n```task-template\n' + JSON.stringify(selection) + '\n```\n',
    human,
    name,
  );
  const { project } = f.input.admission.preparation;
  const role = project.roles[0]!.id;
  const output = { name: 'findings', kind: 'review-findings', version: 1 };
  const routes = ['standard', 'audit'].map((name) => {
    const planning = name === 'standard' ? 'inspect' : 'compare';
    const steps: RouteStep[] = [
      {
        id: planning,
        role,
        phase: 'planning',
        task: planning,
        optional: false,
        outputs: [output],
        inputs: [],
      },
      {
        id: 'verify',
        role: project.roles[1]!.id,
        phase: 'planning',
        task: 'Verify the expected checks',
        optional: false,
        outputs: [output],
        inputs: [],
      },
      {
        id: 'check',
        role,
        phase: 'acceptance',
        task: 'Check the findings',
        optional: false,
        outputs: [],
        inputs: [planning, 'verify'].map((step) => ({ step, ...output })),
      },
    ];
    return { schemaVersion: 1, projectId: project.projectId, name, version: 1, steps };
  });
  const template = {
    schemaVersion: 1,
    projectId: project.projectId,
    ...selection.template,
    routes: {
      default: { name: 'standard', version: 1 },
      alternatives: [{ name: 'audit', version: 1 }],
    },
    assignments: [{ role, task: 'Review the API', allowedTasks: [] }],
    checks: ['validate'],
    criteria: [],
  };
  for (const [path, value] of [
    ['catalog/templates/api/1.json', template],
    ...routes.map((route) => ['catalog/routes/' + route.name + '/1.json', route] as const),
  ] as const) {
    const file = join(f.workspace, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  }
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: f.workspace, encoding: 'utf8' }).trim();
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
  const taskTemplates = { path: 'catalog', commit: git('rev-parse', 'HEAD'), approval };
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
