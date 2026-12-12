import { requireContract, text } from '../contracts/project.js';
import { hostIdentity } from './hostIdentity.js';

interface Pair {
  taskQueue: string;
  type: string;
}
export interface Configuration {
  schemaVersion: number;
  address: string;
  namespace: string;
  taskQueue: string;
  registrationsSha256: string;
  configurationSha256: string;
  pollers: readonly Pair[];
}
interface Owner {
  pid: number;
  id: string;
}
interface Poller {
  identity?: string | null;
  lastAccessTime?: { seconds?: { toString(): string } | null; nanos?: number | null } | null;
}
interface Service {
  describeTaskQueue(request: {
    namespace: string;
    taskQueue: { name: string; kind: 1 };
    taskQueueType: 1 | 2;
  }): Promise<{ pollers?: Poller[] | null }>;
}

export function pollerIdentity(configuration: Configuration, owner: Owner) {
  requireContract(configuration.schemaVersion === 1, 'poller-version');
  text(configuration.address);
  text(configuration.namespace);
  text(configuration.taskQueue);
  requireContract(
    /^[a-f0-9]{64}$/u.test(text(configuration.registrationsSha256)),
    'poller-registrations',
  );
  requireContract(Number.isSafeInteger(owner.pid) && owner.pid > 0, 'poller-pid');
  requireContract(
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(text(owner.id)),
    'poller-instance',
  );
  const seen = new Set<string>();
  requireContract(configuration.pollers.length > 0, 'missing-poller-pairs');
  for (const { taskQueue, type } of configuration.pollers) {
    requireContract(type === 'Workflow' || type === 'Activity', 'poller-type');
    const key = type + ':' + text(taskQueue);
    requireContract(!seen.has(key), 'duplicate-poller-pair');
    seen.add(key);
  }
  return hostIdentity(owner.pid, owner.id, text(configuration.configurationSha256));
}

async function read(service: Service, configuration: Configuration, owner: Owner, strict: boolean) {
  const identity = pollerIdentity(configuration, owner);
  const others: (Pair & { identities: string[] })[] = [];
  const matches: Poller[][] = [];
  for (const { taskQueue, type } of configuration.pollers) {
    const { pollers } = await service.describeTaskQueue({
      namespace: configuration.namespace,
      taskQueue: { name: taskQueue, kind: 1 },
      taskQueueType: type === 'Workflow' ? 1 : 2,
    });
    const found: Poller[] = [];
    const foreign = new Set<string>();
    for (const poller of pollers ?? []) {
      if (poller.identity === identity) found.push(poller);
      else foreign.add(text(poller.identity));
    }
    requireContract(found.length > 0, 'missing-poller ' + taskQueue + ' ' + type);
    requireContract(!strict || foreign.size === 0, 'unexpected-poller ' + taskQueue + ' ' + type);
    if (foreign.size) others.push({ taskQueue, type, identities: [...foreign] });
    matches.push(found);
  }
  return { identity, others, matches };
}

export async function observePollers(
  service: Service,
  configuration: Configuration,
  owner: Owner,
  strict = false,
) {
  const { identity, others } = await read(service, configuration, owner, strict);
  return { identity, others };
}

export async function observePollerTimes(
  service: Service,
  configuration: Configuration,
  owner: Owner,
) {
  const { matches } = await read(service, configuration, owner, true);
  return matches.map((records) => {
    requireContract(records.length === 1, 'ambiguous-poller-time');
    const time = records[0]!.lastAccessTime;
    const seconds = time?.seconds?.toString();
    const nanos = time?.nanos;
    requireContract(seconds !== undefined && /^\d{1,12}$/u.test(seconds), 'poller-seconds');
    requireContract(
      typeof nanos === 'number' && Number.isInteger(nanos) && nanos >= 0 && nanos < 1e9,
      'poller-nanos',
    );
    return BigInt(seconds) * 1000000000n + BigInt(nanos);
  });
}

interface ObservationConnection {
  workflowService: Service;
  withDeadline<T>(deadline: Date, run: () => Promise<T>): Promise<T>;
}

// The caller owns the connection and closes it even if an RPC never settles.
export async function observePollerProgress(
  connection: ObservationConnection,
  configuration: Configuration,
  owner: Owner,
  deadline: Date,
) {
  const remaining = deadline.getTime() - Date.now();
  const end = performance.now() + remaining;
  const check = () => requireContract(performance.now() < end, 'poller-deadline');
  check();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pause: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('poller-deadline')), remaining);
  });
  const sample = () =>
    Promise.race([
      expired,
      connection.withDeadline(deadline, () =>
        observePollerTimes(connection.workflowService, configuration, owner),
      ),
    ]);
  try {
    const first = await sample();
    let previous = first;
    for (;;) {
      check();
      await Promise.race([
        expired,
        new Promise<void>((resolve) => {
          pause = setTimeout(resolve, 2000);
        }),
      ]);
      check();
      const last = await sample();
      check();
      requireContract(
        last.every((time, index) => time >= previous[index]!),
        'poller-time-regressed',
      );
      if (last.every((time, index) => time > first[index]!))
        return { firstNs: first.map(String), lastNs: last.map(String) };
      previous = last;
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(pause);
  }
}
