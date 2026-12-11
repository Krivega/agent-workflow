import { describe, expect, it } from 'vitest';
import { digest } from '../../src/adapters/artifacts/files.js';
import { parsePreparedTaskRegistration } from '../../src/client/preparedTaskRegistration.js';
import { fixedAssignment, type PreparedReservation } from '../../src/client/preparedTaskJournal.js';

const project = {
  schemaVersion: 1,
  projectId: 'p',
  workspaceId: 'ws',
  rules: ['r'],
  cardRoot: 'tasks',
  roles: [{ id: 'writer', profile: 'writer.md' }],
  checks: ['check'],
};
const config = {
  schemaVersion: 1,
  address: '127.0.0.1:321',
  namespace: 'trial',
  taskQueue: 'work',
  registration: {
    project,
    hostId: 'host',
    owner: 'owner',
    generation: 1,
    workspaceRoot: '/w',
    artifactRoot: '/a',
    commands: {},
    taskBackend: 'required',
  },
};
const ref = { sha256: digest('executor'), bytes: 8 };
const roster = [{ id: 'one', binding: ref }];
function assignment(version?: number, executors?: typeof roster, verified = true) {
  const route = parsePreparedTaskRegistration(
    {
      ...config,
      registration: {
        ...config.registration,
        ...(version !== undefined && { preparedWorkflowVersion: version }),
      },
    },
    '/w',
  );
  const reservation = {
    startNonce: 'nonce',
    admission: ref,
    ...(verified && { instance: { binding: {} } }),
    ...(executors && { executors }),
    dispatch: { route, input: { startAdmission: ref } },
  } as unknown as PreparedReservation;
  return fixedAssignment(
    { directory: '/r', identity: 'sender', fingerprint: 'fp' },
    { target: { workflowId: 'aw/task/p/t' }, summary: ref } as Parameters<
      typeof fixedAssignment
    >[1],
    reservation,
    'head',
  );
}
describe('immutable prepared successor roster', () => {
  it('pins registered V2, ordered participant bindings and digest in original start', () => {
    const selected = assignment(2, roster);
    expect(selected.workflowType).toBe('PreparedLocalTaskWorkflowV2');
    expect(selected.options.args[0]).toMatchObject({
      schemaVersion: 2,
      executors: roster,
      rosterSha256: digest(JSON.stringify(roster)),
    });
    expect(assignment().workflowType).toBe('PreparedLocalTaskWorkflowV1');
  });
  it('rejects unknown versions, roster downgrades and missing verified participants', () => {
    expect(() => assignment(3, roster)).toThrow('task-chat-temporal-registration-version');
    for (const invoke of [
      () => assignment(undefined, roster),
      () => assignment(2),
      () => assignment(2, roster, false),
    ])
      expect(invoke).toThrow('task-dispatch-origin-conflict');
    expect(() => assignment(2, [...roster, ...roster])).toThrow('task-dispatch-origin-unknown');
  });
});

it('preserves primary stop references and original per-participant Run across handoff', async () => {
  const { stopResults } = await import('../../src/client/preparedExecutorStops.js');
  const results: PromiseSettledResult<typeof ref | null>[] = [
    { status: 'fulfilled', value: ref },
    { status: 'fulfilled', value: null },
    { status: 'rejected', reason: new Error('inaccessible') },
  ];
  const members = ['first', 'second', 'third'].map((id) => ({ id, binding: ref }));
  expect(stopResults(members, results, 'root-run')).toEqual([
    { id: 'first', status: 'confirmed', runId: 'root-run', ack: ref },
    { id: 'second', status: 'unknown', runId: 'root-run' },
    { id: 'third', status: 'unknown', runId: 'root-run' },
  ]);
  expect(stopResults(members, results)).toEqual([
    { id: 'first', status: 'confirmed' },
    { id: 'second', status: 'unknown' },
    { id: 'third', status: 'unknown' },
  ]);
});

it('reports successor delivery independently of each original executor confirmation', async () => {
  const { revocationMessage } = await import('../../src/client/taskStartRevocation.js');
  const receipt = {
    acceptedAtMs: 1,
    delayMs: 0,
    mayHaveSent: true,
    startNonce: 'nonce',
    executors: {
      status: 'confirmed' as const,
      executors: [{ id: 'one', status: 'confirmed' as const }],
    },
  };
  const display = (
    runId: string | null,
    delivery: 'unknown' | 'signal-recorded' | 'held-run-ended',
  ) => revocationMessage({ ...receipt, successor: { runId, delivery } }, null);
  expect(display(null, 'unknown')).toContain('Run преемника не подтверждён');
  expect(display('next', 'unknown')).toContain(
    'Доставка запрета в Run преемника next не подтверждена',
  );
  expect(display('next', 'signal-recorded')).toContain(
    'Temporal записал запрет в историю Run преемника next',
  );
  expect(display('next', 'held-run-ended')).toContain(
    'Run преемника next принял запрет и завершился',
  );
  expect(display('next', 'held-run-ended')).toContain('1 из 1');
});

it('keeps individual executor uncertainty visible after root signal or closure', async () => {
  const { revocationMessage } = await import('../../src/client/taskStartRevocation.js');
  const receipt = {
    acceptedAtMs: 1,
    delayMs: 0,
    mayHaveSent: true,
    startNonce: 'nonce',
    executors: { status: 'unknown' as const, executors: [] },
  };
  expect(revocationMessage({ ...receipt, delivery: 'unknown' }, null)).toContain(
    'Завершение исходного Run после запрета пока не подтверждено.',
  );
  const received = revocationMessage({ ...receipt, delivery: 'received' }, null);
  expect(received).toContain('Temporal записал запрет в историю исходного Run.');
  expect(received).toContain('Состав исполнителей не подтверждён.');
  const ended = revocationMessage(
    {
      ...receipt,
      delivery: 'run-ended-after-admission',
      executors: {
        status: 'unknown',
        executors: [{ id: 'one', status: 'unknown' }],
      },
    },
    null,
  );
  expect(ended).toContain('Исходный Run принял запрет и завершился.');
  expect(ended).toContain('0 из 1 закреплённых исполнителей.');
  expect(ended).toContain('Удерживайте новые действия.');
});
