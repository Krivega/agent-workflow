import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import scenario from '../../docs/evidence/agent-autonomy-baseline/scenario.json';
import { ManagedTaskWorkflow } from '../../src/workflows/taskExecution.js';
import {
  parseTaskHumanExecutionResume,
  checkTaskHumanExecutionResume,
  taskInterruption,
} from '../../src/policy/taskExecution.js';
import { taskControlTarget } from '../../src/policy/taskContinuation.js';
import { makeTaskExecutionCommand } from '../../src/client/taskExecution.js';
import type { HumanManagedTaskInput } from '../../src/contracts/localTask.js';
import type { ArtifactRef } from '../../src/contracts/preparation.js';
import type { PayloadReaderCommand } from '../../src/contracts/readerControl.js';
import type { ReviewInput } from '../../src/contracts/review.js';

afterEach(() => vi.restoreAllMocks());

it('measures the legacy Workflow on the repairable plan', async () => {
  const run = await exercise(true);
  expect(run.writes).toHaveBeenCalledTimes(1);
  compare('repairable', run);
  expect(run.metrics.threshold).toBe(6531);
  expect(earlier(run.metrics.writerActive, run.metrics.threshold)).toBe(false);
  expect(run.events.filter((e) => e.name === 'hold')[22]?.at).toBe(6531);
  expect(run.metrics.closed).toEqual(targets);
});

it('observes every writer invocation even if the Workflow later cancels', async () => {
  const run = await exercise(false);
  expect(run.metrics.status).toBe('cancelled');
  expect(run.writes).not.toHaveBeenCalled();
  expect(run.events.filter((e) => e.name === 'hold').at(-1)?.detail).toBe('binding');
  expect(run.events.some((e) => e.name === 'edit' || e.name === 'integrate')).toBe(false);
  compare('blocked', run);
});

it('checks the contents of the repair independently of attempt number', () => {
  const all = repair({}, scenario.groups);
  expect(findings(all, true)).toEqual([]);
  expect(findings({ ...all, 47: 'only the key matches' }, true)).toEqual(['47']);
  expect(findings(all, false)).toEqual(['binding']);
  expect(findings({}, true)).toEqual(['45', '47']);
});

it('rechecks only the remaining group for a changed input (outside the measured pair)', async () => {
  const partial = { ...repair({}, scenario.groups), 47: 'key only' };
  const run = await exercise(true, partial);
  expect(run.events.filter((e) => e.name === 'hold').map((e) => e.detail)).toEqual(['47']);
  expect(run.metrics).toMatchObject({ status: 'done', resume: 1, used: 5 });
  expect(run.writes).toHaveBeenCalledOnce();
});

it('rejects missing events, clock changes, harness failures and overspending', async () => {
  const { events, seal } = await exercise(false);
  expect(() => measure(events.slice(1), seal)).toThrow();
  const missing = events.filter((_, i) => i !== 5);
  expect(() => measure(missing, seal)).toThrow();
  const shifted = events.map((e) => ({ ...e, at: e.at + 1 }));
  expect(() => measure(shifted, { ...seal, digest: ref(shifted).sha256 })).toThrow('clock');
  expect(() => measure(events, { ...seal, used: 1 })).toThrow('counters');
  expect(() => measure(events.slice(0, -1), seal)).toThrow();
  expect(() =>
    measure(
      events.map((e) => ({ ...e, at: e.at + 1 })),
      seal,
    ),
  ).toThrow();
  expect(() => measure(events, { ...seal, status: 'error' })).toThrow();
  expect(() => measure(events, { ...seal, used: 43 })).toThrow();
  expect(() => measure(events, { ...seal, elapsed: 10801 })).toThrow();
});

it('counts unchanged third reviews and fresh turns on already accepted inputs', () => {
  const events: Event[] = [];
  let at = 0;
  function add(name: Event['name'], detail = 'same') {
    at += seconds[name];
    events.push({ name, detail, at });
  }
  add('start');
  add('idle');
  for (let n = 0; n < 3; n++) {
    add('review');
    add('load');
    add('pass');
  }
  add('writer');
  add('load');
  add('idle');
  add('end', 'done');
  const metrics = measure(events, {
    elapsed: at,
    status: 'done',
    used: 4,
    digest: ref(events).sha256,
  });
  expect(metrics).toMatchObject({ thirds: 1, rechecks: 2, threshold: 150, calendar: 215 });
});

it('uses the first boundary and never credits equality', () => {
  const boundary = (names: string[]) =>
    cutoff(
      names.map((name, i) => ({ name, at: i * 10, detail: '' })),
      1_000,
    );
  expect(boundary(['start', 'writer', 'hold'])).toBe(10);
  expect(boundary(['start', ...Array<string>(23).fill('hold'), 'writer'])).toBe(230);
  expect(boundary(['start', 'end'])).toBe(1000);
  expect(earlier(50, 50)).toBe(false);
  expect(earlier(null, 50)).toBe(false);
  expect(earlier(49, 50)).toBe(true);
});

type Plan = Record<string, string>;
const targets = Object.keys(scenario.criteria);
function repair(plan: Plan, groups: typeof scenario.groups): Plan {
  return groups.reduce<Plan>((value, g) => ({ ...value, ...g.requirements }), plan);
}
function findings(plan: Plan, binding: boolean) {
  for (const g of scenario.groups) {
    const missing = Object.entries(g.requirements).filter(([id, test]) => plan[id] !== test);
    if (missing.length) return missing.map(([id]) => id);
  }
  return binding ? [] : ['binding'];
}
function ref(value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value));
  return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

// All operations are serial. Timestamp is completion, except instantaneous role starts.
const seconds = {
  start: 0,
  admit: 3,
  budget: 1,
  prepare: 8,
  review: 0,
  repair: 0,
  writer: 0,
  accept: 0,
  load: 5,
  fail: 45,
  pass: 45,
  amend: 60,
  unanswered: 120,
  childFailure: 12,
  admissionFailure: 3,
  timeout: 1800,
  cleanup: 6,
  hold: 2,
  dispatch: 10,
  idle: 30,
  resume: 3,
  cancel: 3,
  snapshot: 4,
  check: 15,
  edit: 40,
  intent: 2,
  integrate: 8,
  packet: 3,
  finish: 2,
  end: 0,
  question: 0,
  json: 0,
};
type Event = { at: number; name: keyof typeof seconds; detail: string };
type Seal = { digest: string; status: string; elapsed: number; used: number };
function cutoff(events: { at: number; name: string }[], elapsed: number) {
  const writer = events.find((e) => e.name === 'writer');
  const hold = events.filter((e) => e.name === 'hold')[22];
  return Math.min(writer?.at ?? Infinity, hold?.at ?? Infinity, elapsed);
}
function earlier(start: number | null, threshold: number) {
  return start !== null && start < threshold;
}
function measure(events: Event[], seal: Seal) {
  if (
    ref(events).sha256 !== seal.digest ||
    !['done', 'cancelled'].includes(seal.status) ||
    events[0]?.name !== 'start' ||
    events.at(-1)?.name !== 'end' ||
    events.at(-1)?.detail !== seal.status ||
    seal.elapsed > scenario.deadlineSeconds ||
    seal.used > scenario.turnLimit
  )
    throw Error('open: incomplete trial');
  let time = 0;
  for (const event of events) {
    time += seconds[event.name];
    if (time !== event.at) throw Error('open: inconsistent clock');
  }
  const named = (name: Event['name']) => events.filter((e) => e.name === name);
  const turns = {
    review: named('review').length,
    repair: named('repair').length,
    writer: named('writer').length,
    accept: named('accept').length,
  };
  const roles = events.filter((e) => Object.hasOwn(turns, e.name));
  if (time !== seal.elapsed || roles.length !== seal.used || roles.length !== named('load').length)
    throw Error('open: inconsistent counters');
  const active = (at: number) => at - seconds.idle * named('idle').filter((e) => e.at <= at).length;
  const first = roles.find((e) => e.name === 'writer');
  const boundary = cutoff(events, time);
  const counts = new Map<string, number>(),
    accepted = new Set<string>();
  let thirds = 0,
    rechecks = 0;
  for (const e of events) {
    if (e.name === 'pass') accepted.add(e.detail);
    if (e.name !== 'review' && e.name !== 'accept') continue;
    const count = (counts.get(e.detail) ?? 0) + 1;
    counts.set(e.detail, count);
    if (count >= 3) thirds++;
    if (accepted.has(e.detail)) rechecks++;
  }
  return {
    status: seal.status,
    calendar: time,
    boundary,
    threshold: active(boundary),
    writer: first?.at ?? null,
    writerActive: first ? active(first.at) : null,
    writerTurn: first ? roles.indexOf(first) + 1 : null,
    edit: named('edit')[0]?.at ?? null,
    holds: named('hold').length,
    resume: named('resume').length,
    cancel: named('cancel').length,
    external: named('resume').length + named('cancel').length,
    manual: named('cancel').length,
    questions: named('question').length,
    json: named('json').length,
    turns,
    used: roles.length,
    loads: named('load').length,
    thirds,
    rechecks,
    closed: named('finish').flatMap((e) => e.detail.split(',')),
    tokens: null,
  };
}

const sdk = vi.hoisted(() => ({
  handlers: new Map<string, (arg?: unknown) => unknown>(),
  activities: {} as object,
  respond: async () => {},
  child: async (_input: ReviewInput): Promise<unknown> => undefined,
}));
vi.mock('@temporalio/workflow', async (importOriginal) => {
  const workflow = await importOriginal<object>();
  return {
    ...workflow,
    workflowInfo: () => ({ workflowId: 'aw/task/neutral/one', taskQueue: 'local', runId: 'trial' }),
    setHandler: (definition: { name: string }, handler: (arg?: unknown) => unknown) =>
      sdk.handlers.set(definition.name, handler),
    proxyActivities: () => sdk.activities,
    executeChild: (_workflow: unknown, options: { args: [ReviewInput] }) =>
      sdk.child(options.args[0]),
    patched: () => true,
    allHandlersFinished: () => true,
    isCancellation: () => false,
    CancellationScope: class {
      run<T>(fn: () => Promise<T>) {
        return fn();
      }
      cancel() {}
      static nonCancellable<T>(fn: () => Promise<T>) {
        return fn();
      }
    },
    condition: async (ready: () => boolean) => {
      if (ready()) return;
      // The other pending condition races execution against interruption.
      const status = sdk.handlers.get('localTaskStatus')!() as { phase: string };
      if (status.phase !== 'waiting-human') return new Promise<void>(() => {});
      await sdk.respond();
      if (!ready()) throw Error('unexpected unresolved wait');
    },
  };
});

function inputFor(
  binding: boolean,
  plan: Plan,
  revision = 1,
  attempt = 0,
  previous: ArtifactRef | null = null,
): HumanManagedTaskInput {
  const preparation = {
    schemaVersion: 1 as const,
    project: {
      schemaVersion: 1 as const,
      projectId: 'neutral',
      workspaceId: 'main',
      rules: ['AGENTS.md'],
      cardRoot: 'tasks',
      roles: [{ id: 'architecture', profile: 'roles/architecture.md' }],
      checks: scenario.checks,
    },
    taskId: 'one',
    hostId: 'local',
    owner: 'owner',
    generation: 1,
    revision,
    card: 'tasks/one.md',
  };
  return {
    schemaVersion: 12,
    admission: {
      schemaVersion: 3,
      preparation,
      plan: { path: 'plan.json', sha256: ref({ scenario, binding, plan }).sha256 },
      planning: ref({ role: 'architecture', phase: 'planning', plan }),
      acceptance: ref(scenario.criteria),
    },
    executor: { path: 'roles/coder.md', sha256: ref('coder').sha256 },
    baseline: 'validate',
    continuation: { attempt, previous },
    startAdmission: ref({ binding, revision }),
  };
}

async function exercise(binding: boolean, initialPlan: Plan = {}) {
  sdk.handlers.clear();
  const events: Event[] = [];
  let now = 0,
    used = 0,
    revision = 0,
    plan: Plan = initialPlan,
    input = inputFor(binding, plan),
    held = ref(null);
  let reported: string[] = [],
    reason = '',
    candidate: Plan = {},
    integrated: Plan = {},
    verified: string[] = [];
  const faults = new Set<string>();
  function record(name: Event['name'], detail = '') {
    now += seconds[name];
    events.push({ at: now, name, detail });
    return ref(events.at(-1));
  }
  vi.spyOn(Date, 'now').mockImplementation(() => now * 1000);
  function role(name: 'review' | 'repair' | 'writer' | 'accept', key: string) {
    if (used >= scenario.turnLimit || now >= scenario.deadlineSeconds) throw Error('trial limit');
    used++;
    record(name, key);
    record('load', key);
  }
  // Transient faults apply to operations on specific unresolved material, once per fault.
  function fault(
    ids: string[],
    name: 'unanswered' | 'childFailure' | 'admissionFailure' | 'timeout',
    slot = '',
  ) {
    const id = findings(plan, binding)[0] ?? '';
    const key = name + id + slot;
    if (!ids.includes(id) || faults.has(key)) return false;
    faults.add(key);
    reason = name;
    record(name, id);
    return true;
  }
  function request(phase: string): ReviewInput {
    return {
      schemaVersion: 1,
      preparation: input.admission.preparation,
      reviewId: phase + input.continuation.attempt,
      request: ref({ phase, binding, plan, integrated }),
    };
  }
  sdk.child = async (packet) => {
    const acceptance = packet.reviewId.startsWith('acceptance');
    const key = packet.request.sha256;
    role(acceptance ? 'accept' : 'review', key);
    if (acceptance) {
      // Separate simulated reviewer checks the integrated tree against the frozen contract.
      verified = targets.filter(
        (id) => integrated[id] === scenario.criteria[id as keyof typeof scenario.criteria],
      );
      const complete = verified.length === targets.length && !findings(integrated, binding).length;
      return { status: 'reviewed', complete, manifest: record(complete ? 'pass' : 'fail', key) };
    }
    if (fault(['90'], 'childFailure')) throw Error(reason);
    if (fault(['53', '58', '67', '79', '94'], 'unanswered'))
      return { status: 'reviewed', complete: false, manifest: ref(reason) };
    reported = findings(plan, binding);
    reason = reported.length ? reported.join(',') : '';
    return {
      status: 'reviewed',
      complete: !reported.length,
      manifest: reported.length ? record('fail', reason) : record('pass', key),
    };
  };
  // A future decision can request several groups. Charge the same price per group
  // regardless of whether the caller is the external responder or the Workflow.
  function amend(ids: string[]) {
    for (const group of scenario.groups) {
      const keys = Object.keys(group.requirements);
      if (!keys.some((id) => ids.includes(id))) continue;
      role('repair', input.admission.plan.sha256);
      plan = repair(plan, [group]);
      record('amend', keys.join(','));
    }
    return plan;
  }
  const writes = vi.fn(async () => {
    role('writer', input.admission.plan.sha256);
    const before = ref(candidate);
    candidate = { ...plan, ...scenario.criteria };
    const tree = ref(candidate);
    expect(tree).not.toEqual(before);
    record('edit', tree.sha256);
    return { session: 'coder', answer: tree, stop: tree, tree };
  });
  const cancellation = { schemaVersion: 1, kind: 'task-interruption', reason: 'binding' };
  const continuation = () =>
    ({
      schemaVersion: 2,
      kind: 'task-execution-resume',
      held,
      admission: input.admission,
      startAdmission: input.startAdmission,
    }) as const;
  const ack = (command: PayloadReaderCommand) => ({
    commandId: command.commandId,
    hash: command.hash,
    revision: ++revision,
    authorization: record(command.action === 'resume' ? 'resume' : 'cancel'),
  });
  sdk.activities = {
    prepareTaskExecution: (current: HumanManagedTaskInput) => {
      expect(current).toEqual(input);
      if (fault(['83'], 'admissionFailure')) throw Error(reason);
      return record('admit');
    },
    prepareTaskHuman: () => {
      const manifest = {
        schemaVersion: 1,
        kind: 'task-human-gate-manifest',
        target: taskControlTarget(input),
        card: { path: 'tasks/one.md', ...ref(scenario.criteria) },
        requirements: ref(scenario.criteria),
        declaration: input.startAdmission,
        criteria: targets.map((id) => ({
          id,
          text: id,
          kind: 'check',
          applicable: true,
          reason: 'mandatory',
        })),
      };
      return { manifest, ref: ref(manifest) };
    },
    captureTaskExecutionBudget: () => ({
      limit: scenario.turnLimit,
      used,
      manifest: record('budget', String(used)),
    }),
    prepareSubstantialPlanning: () => {
      if (fault(['94'], 'timeout', 'a') || fault(['94'], 'timeout', 'b')) throw Error(reason);
      record('prepare');
      return request('planning');
    },
    stopLocalTask: () => record('cleanup'),
    holdTaskExecution: (_input: unknown, _progress: unknown, _stop: unknown, error: string) => {
      if (
        !reason ||
        !error.includes(
          reported.length || reason === 'unanswered' ? 'task-planning-failed' : reason,
        )
      )
        throw Error('unexpected hold ' + error);
      held = record('hold', reason);
      return { status: 'held', held };
    },
    findTaskExecutionCommand: () => null,
    interruptTaskExecution: (_input: unknown, c: PayloadReaderCommand) => {
      expect(c.action).toBe('cancel');
      expect(c.source).toEqual(ref('owner'));
      expect(c.payload).toEqual(ref(cancellation));
      expect(taskInterruption(cancellation)).toBe('binding');
      return ack(c);
    },
    resumeTaskExecution: (
      previous: HumanManagedTaskInput,
      stop: ArtifactRef,
      c: PayloadReaderCommand,
    ) => {
      const payload = continuation();
      expect(c.source).toEqual(ref('initial-grant'));
      expect(c.payload).toEqual(ref(payload));
      checkTaskHumanExecutionResume(previous, parseTaskHumanExecutionResume(payload));
      expect(stop).toEqual(held);
      const receipt = ack(c);
      input = { ...input, continuation: { attempt: c.attempt, previous: receipt.authorization } };
      return { input, ack: receipt };
    },
    prepareLocalTask: () => record('snapshot'),
    checkLocalTask: (_input: unknown, _snapshot: unknown, phase: string) => ({
      status: 'PASS',
      manifest: record('check', phase),
    }),
    writeLocalTask: writes,
    planLocalIntegration: () => record('intent'),
    integrateLocalTask: () => {
      integrated = { ...candidate };
      return record('integrate', ref(integrated).sha256);
    },
    prepareLocalAcceptance: () => {
      record('packet');
      return request('acceptance');
    },
    finishTaskHuman: () => {
      expect(verified).toEqual(targets);
      const result = record('finish', verified.join(','));
      return { status: 'done', result, projection: result };
    },
  };
  sdk.respond = async () => {
    const current = input,
      action = reported.includes('binding') ? 'cancel' : 'resume';
    record('dispatch');
    if (action === 'cancel') record('idle');
    if (action === 'resume') {
      amend(reported);
      input = inputFor(
        binding,
        plan,
        current.admission.preparation.revision + Number(reported.length > 0),
        current.continuation.attempt + 1,
        held,
      );
    }
    reported = [];
    reason = '';
    const command = makeTaskExecutionCommand({
      schemaVersion: 2,
      commandId: action + revision,
      target: taskControlTarget(current),
      expectedRevision: revision,
      author: 'owner',
      action,
      attempt: input.continuation.attempt,
      source: ref(action === 'cancel' ? 'owner' : 'initial-grant'),
      payload: ref(action === 'cancel' ? cancellation : continuation()),
    });
    await sdk.handlers.get('taskExecutionControl')!(command);
  };
  record('start', input.admission.plan.sha256);
  const result = await ManagedTaskWorkflow(input);
  record('end', result.status);
  expect(result.history).toHaveLength(events.filter((e) => e.name === 'hold').length);
  expect(result.commands).toHaveLength(revision);
  expect(result.budget?.limit).toBe(scenario.turnLimit);
  const seal = {
    digest: ref(events).sha256,
    status: result.status,
    elapsed: result.elapsedMs / 1000,
    used: result.budget!.used,
  };
  return { events, seal, writes, metrics: measure(events, seal) };
}

function compare(name: string, run: Awaited<ReturnType<typeof exercise>>) {
  const trace =
    [
      JSON.stringify(run.metrics),
      JSON.stringify(run.seal),
      ...run.events.map((e) => [e.at, e.name, e.detail].join(' ').trimEnd()),
    ].join('\n') + '\n';
  expect(trace).toBe(
    readFileSync(
      new URL('../../docs/evidence/agent-autonomy-baseline/' + name + '.txt', import.meta.url),
      'utf8',
    ),
  );
}
