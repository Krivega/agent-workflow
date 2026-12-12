import { runTemporalTaskChat } from '../../cli/temporalStart.js';
import * as packaged from '@krivega/agent-workflow/local-task';
import { join } from 'node:path';
import * as net from 'node:net';
import * as fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { PassThrough, Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  inheritedPreparedChatPipes,
  requestInheritedPreparedChat,
  answerPreparedChat,
  requestPreparedChat,
  type PreparedChatRequest,
  type PreparedChatResult,
} from '../../src/client/preparedHostChannel.js';
import { preparedTaskCliFixture } from './preparedTaskCliFixture.js';
import { startPreparedLocalTask, taskChatPreparedHost } from '../../src/client/localTask.js';
import { writeFileSync } from 'node:fs';

vi.mock('node:fs', { spy: true });
vi.mock('node:net', async (original) => {
  const actual = await original<typeof net>();
  return { ...actual, Socket: vi.fn(actual.Socket) };
});
vi.mock('@krivega/agent-workflow/local-task', async () => {
  const sdk = await import('../../src/client/localTask.js');
  return {
    ...sdk,
    taskChatPreparedHost: vi.fn(sdk.taskChatPreparedHost),
    requestInheritedPreparedChat: vi.fn(sdk.requestInheritedPreparedChat),
  };
});
const common = { workflowId: 'aw/task/neutral/one', inputHash: 'a'.repeat(64) };
const preview = { action: 'preview', ...common } as const;
const start = { action: 'start', ...common, previewDigest: 'b'.repeat(64) } as const;
const approval = { sha256: 'c'.repeat(64), bytes: 10 };
const accepted = {
  status: 'accepted',
  workflowId: common.workflowId,
  runId: randomUUID(),
  receipt: '9-' + 'a'.repeat(64),
} as const;
const displayed = {
  status: 'preview',
  workflowId: common.workflowId,
  previewDigest: start.previewDigest,
  approvalText: 'Согласен',
  publicationText: 'Проверяемая сводка',
  revoke: 'Отзываю',
} as const;
const refused = {
  status: 'refused',
  workflowId: common.workflowId,
  reason: 'task-test-refused',
} as const;
const unknown = { ...refused, status: 'unknown' } as const;
const failed = { workflowId: common.workflowId, reason: 'task-prepared-host-channel' } as const;
function pipes() {
  const req = new PassThrough(),
    res = new PassThrough();
  return { host: { input: req, output: res }, chat: { input: res, output: req } };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('одноразовый канал защищённого старта', () => {
  it('требует две раздельные трубы лаунчера и сохраняет их направление', async () => {
    const stat = (fd: number, ok = true) => ({
      dev: 1n,
      ino: BigInt(fd),
      isFIFO: () => false,
      isSocket: () => ok,
    });
    const inspect = vi.spyOn(fs, 'fstatSync');
    inspect.mockImplementation((fd) => stat(fd, false) as unknown as fs.Stats);
    expect(() => inheritedPreparedChatPipes()).toThrow('task-prepared-host-channel');
    inspect.mockImplementation(() => stat(3) as unknown as fs.Stats);
    expect(() => inheritedPreparedChatPipes()).toThrow('task-prepared-host-channel');
    inspect.mockImplementation((fd) => stat(fd) as unknown as fs.Stats);
    vi.mocked(net.Socket).mockImplementation(
      class extends PassThrough {} as unknown as typeof net.Socket,
    );
    const opened = inheritedPreparedChatPipes();
    expect(net.Socket).toHaveBeenCalledWith({ fd: 3, readable: true, writable: false });
    expect(net.Socket).toHaveBeenCalledWith({ fd: 4, readable: false, writable: true });
    opened.input.destroy();
    opened.output.destroy();
    inspect.mockImplementation((await vi.importActual<typeof fs>('node:fs')).fstatSync);
  });
  it.each([
    [preview, displayed],
    [start, accepted],
    [{ ...start, templateApproval: approval }, refused],
    [start, { ...refused, status: 'unknown' }],
  ] as const)('передаёт точную операцию и связанный с ней ответ', async (request, result) => {
    const { host, chat } = pipes();
    const answer = vi.fn(async () => result);
    const [reply] = await Promise.all([
      requestPreparedChat(chat, request),
      answerPreparedChat(host, answer),
    ]);
    expect(reply).toEqual(result);
    expect(answer).toHaveBeenCalledExactlyOnceWith(request);
  });
  it.each([
    Buffer.from('{}'),
    Buffer.from('{"id":1,"id":2}'),
    Buffer.from([255]),
    Buffer.alloc(1024 * 1024 + 1),
    ...[
      { id: 'bad', request: preview },
      { id: randomUUID(), request: { ...preview, workflowId: '../wrong' } },
      { id: randomUUID(), request: { ...preview, inputHash: 'bad' } },
      { id: randomUUID(), request: { ...preview, templateApproval: approval } },
      { id: randomUUID(), request: { ...start, action: 'other' } },
      { id: randomUUID(), request: { ...start, previewDigest: 'bad' } },
      { id: randomUUID(), request: { ...start, templateApproval: { sha256: 'bad', bytes: 0 } } },
    ].map((row) => Buffer.from(JSON.stringify(row))),
  ])('не отдаёт хосту неподходящий запрос', async (bytes) => {
    const answer = vi.fn(async () => accepted);
    await expect(
      answerPreparedChat({ input: Readable.from([bytes]), output: new PassThrough() }, answer),
    ).rejects.toThrow();
    expect(answer).not.toHaveBeenCalled();
  });
  it('проверяет тип входящего блока', async () => {
    await expect(
      answerPreparedChat(
        { input: Readable.from(['not-bytes']), output: new PassThrough() },
        async () => accepted,
      ),
    ).rejects.toThrow('task-prepared-host-channel');
  });
  it.each([
    [start, displayed],
    [preview, accepted],
    [start, { ...accepted, runId: 'wrong' }],
    [start, { ...accepted, receipt: 'wrong' }],
    [preview, { ...displayed, previewDigest: 'other' }],
    [preview, { ...displayed, publicationText: '' }],
    [start, { ...refused, status: 'other' }],
    [start, { ...refused, reason: 'undefined!' }],
    [start, { ...accepted, workflowId: 'aw/task/other/one' }],
    [preview, { ...displayed, publicationText: 'a'.repeat(1024 * 1024) }],
  ] as const)('не выдаёт неподходящий результат', async (request, result) => {
    const input = Readable.from([Buffer.from(JSON.stringify({ id: randomUUID(), request }))]);
    await expect(
      answerPreparedChat(
        { input, output: new PassThrough() },
        async () => result as PreparedChatResult,
      ),
    ).rejects.toThrow();
  });
  it.each([start, preview])(
    'различает утерю ответа до и после возможной отправки',
    async (request) => {
      const reply = await requestPreparedChat(
        {
          input: Readable.from([Buffer.from('{"ref":"foreign","result":{}}')]),
          output: new PassThrough(),
        },
        request,
      );
      expect(reply).toEqual({
        ...failed,
        status: request.action === 'start' ? 'unknown' : 'refused',
      });
    },
  );
  it('не принимает корректно обёрнутый ответ о другой задаче', async () => {
    const input = new PassThrough();
    const output = new Writable({
      write(bytes: Buffer, _encoding, done) {
        input.end(
          Buffer.from(
            JSON.stringify({
              ref: createHash('sha256').update(bytes).digest('hex'),
              result: { ...accepted, workflowId: 'aw/task/other/two' },
            }),
          ),
        );
        done();
      },
    });
    expect(await requestPreparedChat({ input, output }, start)).toEqual({
      ...failed,
      status: 'unknown',
    });
  });
});

it.each([false, true])(
  'защищённый клиент связывает вход, сводку и подпись шаблона, шаблон=%s',
  async (template) => {
    const human = 'Понять результат';
    const f = await preparedTaskCliFixture(
      '# Карточка\n\n## Критерии приёмки\n\n- [ ] K1: Проверить вычисление\n- [x] ' + human + '\n',
      human,
    );
    const config = {
      ...f.config,
      registration: { ...f.config.registration, preparedWorkflowVersion: 2 },
    };
    f.pin(config);
    const options = { registrationPath: f.registrationPath, checkFiles: vi.fn() };
    const value = template
      ? { schemaVersion: 1, kind: 'templated-task-start', input: f.input, result: approval }
      : f.input;
    const inputHash = createHash('sha256').update(JSON.stringify(value)).digest('hex');
    async function exchange(request: PreparedChatRequest, expected: PreparedChatResult) {
      const { chat, host } = pipes();
      const answer = vi.fn(async () => expected);
      const [result] = await Promise.all([
        taskChatPreparedHost(f.workspace, value, config, { ...options, ...request }, () => chat),
        answerPreparedChat(host, answer),
      ]);
      expect(answer).toHaveBeenCalledExactlyOnceWith(request);
      expect(result).toEqual(expected);
    }
    await exchange({ ...preview, inputHash }, displayed);
    await exchange(
      { ...start, inputHash, ...(template && { templateApproval: approval }) },
      accepted,
    );
    const broken = () => {
      throw Error('unexpected-pipe');
    };
    await expect(
      taskChatPreparedHost(f.workspace, value, config, { ...options, action: 'start' }, broken),
    ).rejects.toThrow('task-chat-temporal-preview-digest');
    await expect(
      taskChatPreparedHost(
        f.workspace,
        value,
        config,
        {
          ...options,
          action: 'start',
          previewDigest: start.previewDigest,
          ...(!template && { templateApproval: approval }),
        },
        broken,
      ),
    ).rejects.toThrow('task-template-approval-required');
    await expect(
      taskChatPreparedHost(
        f.workspace,
        value,
        config,
        { ...options, action: 'other' as 'start', previewDigest: start.previewDigest },
        broken,
      ),
    ).rejects.toThrow('task-chat-action-required');
    await expect(
      taskChatPreparedHost(
        f.workspace,
        value,
        config,
        { ...options, action: 'preview', templateApproval: approval },
        broken,
      ),
    ).rejects.toThrow('task-chat-temporal-input-required');
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce(() => {
      throw new Error('inherited descriptor unavailable');
    });
    await expect(
      taskChatPreparedHost(f.workspace, value, config, { ...options, action: 'preview' }),
    ).rejects.toThrow('task-prepared-host-channel');
    if (!template) {
      await expect(
        startPreparedLocalTask(f.workspace, value, config, {
          registrationPath: f.registrationPath,
        }),
      ).rejects.toThrow('task-prepared-host-required');
      f.pin();
      await expect(
        taskChatPreparedHost(
          f.workspace,
          value,
          f.config,
          { ...options, action: 'preview' },
          broken,
        ),
      ).rejects.toThrow('task-prepared-host-version');
      const policy = f.home + '/backend-policy.json';
      writeFileSync(
        policy,
        JSON.stringify({
          schemaVersion: 2,
          newTasks: 'temporal',
          startAdmission: 'task-start-admission/1',
        }),
      );
      await expect(
        taskChatPreparedHost(f.workspace, value, config, { ...options, action: 'preview' }, broken),
      ).rejects.toThrow('backend-registration-binding');
    }
  },
);

it('CLI принимает --prepared-host только для подготовленного показа и старта, привязывает чтение к квитанции', async () => {
  const human = 'Понять результат';
  const f = await preparedTaskCliFixture(
    '# Карточка\n\n## Критерии приёмки\n\n- [ ] K1: Проверить вычисление\n- [x] ' + human + '\n',
    human,
  );
  const inputPath = join(f.root, 'input.json');
  writeFileSync(inputPath, JSON.stringify(f.input), { mode: 0o600 });
  const args = ['--temporal-input', inputPath, '--temporal-registration', f.registrationPath];
  const sig = join(f.root, 'template-approval.json');
  writeFileSync(sig, JSON.stringify(approval), { mode: 0o600 });
  const sdk = vi.mocked(packaged.taskChatPreparedHost);
  for (const [command, result, code] of [
    [['preview', '--prepared-host', ...args], displayed, 0],
    [
      [
        'start',
        ...args,
        '--prepared-host',
        '--preview-digest',
        start.previewDigest,
        '--template-approval',
        sig,
      ],
      accepted,
      0,
    ],
    [['start', ...args, '--prepared-host', '--preview-digest', start.previewDigest], refused, 1],
    [['start', ...args, '--prepared-host', '--preview-digest', start.previewDigest], unknown, 1],
  ] as const) {
    sdk.mockImplementationOnce(async (_ws, _value, _config, options) => {
      options.checkFiles();
      return result;
    });
    const write = vi.fn<(s: string) => void>();
    expect(await runTemporalTaskChat(command, f.workspace, write, vi.fn())).toBe(code);
    const response = JSON.parse(write.mock.calls[0]![0]) as { next_action?: string };
    expect(response).toMatchObject(result);
    if (result.status === 'accepted')
      expect(response.next_action).toContain('--start-receipt ' + accepted.receipt);
    if (result.status === 'refused' || result.status === 'unknown')
      expect(response.next_action).toBeNull();
  }
  sdk.mockResolvedValueOnce(unknown);
  const writeAfterUnknown = vi.fn<(s: string) => void>().mockImplementationOnce(() => {
    throw Error('output-lost');
  });
  expect(
    await runTemporalTaskChat(
      ['start', ...args, '--prepared-host', '--preview-digest', start.previewDigest],
      f.workspace,
      writeAfterUnknown,
      vi.fn(),
    ),
  ).toBe(1);
  expect(JSON.parse(writeAfterUnknown.mock.calls[1]![0])).toMatchObject({
    status: 'unknown',
    next_action: `Сверить исходный запуск командой agent-workflow task-chat status --workflow-id ${common.workflowId} --temporal-registration '${f.registrationPath.replaceAll("'", "'\\''")}'. Сохранить исходный ID.`,
    details: { workflowId: common.workflowId },
  });
  for (const command of [
    ['start', '--prepared-host', '--prepared-host', ...args],
    ['prepare-template', '--prepared-host', ...args],
    ['status', '--prepared-host', ...args],
  ]) {
    const write = vi.fn<(s: string) => void>();
    expect(await runTemporalTaskChat(command, f.workspace, write, vi.fn())).toBe(1);
    expect(JSON.parse(write.mock.calls[0]![0])).toMatchObject({
      status: 'refused',
      reason: 'task-chat-temporal-input-required',
    });
  }
  expect(sdk).toHaveBeenCalledTimes(5);
});

it('передаёт ссылки без чтения регистрации или файлов проекта', async () => {
  const request = vi.mocked(packaged.requestInheritedPreparedChat);
  const flags = [
    '--prepared-host',
    '--workflow-id',
    common.workflowId,
    '--input-hash',
    common.inputHash,
  ];
  const human = 'Понять результат';
  const f = await preparedTaskCliFixture(
    '# Карточка\n\n## Критерии приёмки\n\n- [ ] K1: Проверить вычисление\n- [x] ' + human + '\n',
    human,
  );
  const externalApproval = join(f.root, 'approval-ref.json');
  writeFileSync(externalApproval, JSON.stringify(approval), { mode: 0o600 });
  for (const [command, expected, reply, code] of [
    [['preview', ...flags], preview, displayed, 0],
    [['start', ...flags, '--preview-digest', start.previewDigest], start, accepted, 0],
    [
      [
        'start',
        ...flags,
        '--preview-digest',
        start.previewDigest,
        '--template-approval',
        externalApproval,
      ],
      { ...start, templateApproval: approval },
      refused,
      1,
    ],
  ] as const) {
    request.mockResolvedValueOnce(reply);
    const write = vi.fn<(s: string) => void>();
    expect(
      await runTemporalTaskChat(command, join(f.root, 'absent-workspace'), write, vi.fn()),
    ).toBe(code);
    expect(request).toHaveBeenLastCalledWith(expected);
    expect(JSON.parse(write.mock.calls[0]![0])).toEqual({
      ...reply,
      backend: 'temporal',
      next_action: null,
    });
  }
  for (const command of [
    ['preview', ...flags, '--temporal-registration', f.registrationPath],
    ['preview', ...flags, '--template-approval', externalApproval],
    ['start', ...flags],
  ]) {
    expect(await runTemporalTaskChat(command, f.root, vi.fn(), vi.fn())).toBe(1);
  }
  const startFlags = ['start', ...flags, '--preview-digest', start.previewDigest];
  for (const result of [accepted, unknown]) {
    request.mockResolvedValueOnce(result);
    const write = vi.fn<(s: string) => void>().mockImplementationOnce(() => {
      throw Error('output-lost');
    });
    expect(await runTemporalTaskChat(startFlags, f.root, write, vi.fn())).toBe(1);
    expect(JSON.parse(write.mock.calls[1]![0])).toMatchObject({
      status: 'unknown',
      next_action: null,
      details: { workflowId: common.workflowId },
    });
  }
  expect(request).toHaveBeenCalledTimes(5);
});

it('проверяет ссылки перед открытием каналов и обменивается через отдельные дескрипторы', async () => {
  const inspect = vi.spyOn(fs, 'fstatSync');
  expect(() => requestInheritedPreparedChat({ ...start, inputHash: 'invalid' })).toThrow();
  expect(inspect).not.toHaveBeenCalled();
  inspect.mockImplementation(
    (fd) => ({ isFIFO: () => true, dev: 1n, ino: BigInt(fd) }) as unknown as fs.Stats,
  );
  const { chat, host } = pipes();
  vi.mocked(net.Socket).mockImplementation(function (options: net.SocketConstructorOpts) {
    return options.fd === 3 ? chat.input : chat.output;
  } as unknown as typeof net.Socket);
  const [reply] = await Promise.all([
    requestInheritedPreparedChat(start),
    answerPreparedChat(host, async () => accepted),
  ]);
  expect(reply).toEqual(accepted);
});
