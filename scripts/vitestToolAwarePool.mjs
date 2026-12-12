import { ForksPoolWorker } from 'vitest/node';
import { externalToolSlots, usesExternalTools } from './vitestToolDependencies.mjs';

// One budget is shared by both projects. Waiting tools retain Vitest's worker lifecycle,
// RPC, cancellation and coverage; their total workers stay within maxWorkers.
const budgets = new WeakMap();
const suiteKey = (project, file) => `${project}\0${file}`;

function toolBudget(ctx) {
  if (!budgets.has(ctx)) budgets.set(ctx, { active: 0, queue: [], workers: ctx.config.maxWorkers });
  return budgets.get(ctx);
}

export function registerOrdinarySuites(ctx, suites) {
  toolBudget(ctx).ordinary = new Set(
    suites.map((suite) => suiteKey(suite.project.name, suite.moduleId)),
  );
}

class ToolAwareWorker extends ForksPoolWorker {
  name = 'tool-aware';
  reportMemory = true;
  release;
  pending;
  stopped = false;
  constructor(options) {
    // shortcut: ARM64 V8 GC crash; remove after pinning nodejs/node@fb0d0ca28993802d67360edc84d467fe3ccdc20b.
    super(
      process.arch === 'arm64'
        ? { ...options, execArgv: [...options.execArgv, '--no-sparkplug'] }
        : options,
    );
    this.budget = toolBudget(options.project.vitest);
    this.projectName = options.project.name;
  }
  async start() {
    await super.start();
    this.on('message', (message) => {
      if (message?.__vitest_worker_response__ && message.type === 'testfileFinished') this.free();
    });
    this.on('error', () => this.free());
    this.on('exit', () => this.retire());
  }
  free() {
    if (!this.release) return;
    this.release = false;
    this.budget.active -= 1;
    this.dispatchNext();
  }
  dispatchNext() {
    const { active, queue, ordinary, workers } = this.budget;
    // Once all ordinary suites have been dispatched, Vitest's own total worker limit suffices.
    const limit = ordinary?.size === 0 ? workers : externalToolSlots(workers);
    if (active < limit) queue.shift()?.();
  }
  send(message) {
    if (message.type !== 'run' && message.type !== 'collect') return super.send(message);
    const { files } = message.context;
    const tool = files.some(({ filepath }) => usesExternalTools(filepath));
    for (const { filepath } of files)
      this.budget.ordinary?.delete(suiteKey(this.projectName, filepath));
    if (!tool) {
      super.send(message);
      this.dispatchNext();
      return;
    }
    this.pending = () => {
      this.pending = undefined;
      if (this.stopped) return;
      this.budget.active += 1;
      this.release = true;
      super.send(message);
    };
    this.budget.queue.push(this.pending);
    this.dispatchNext();
  }
  retire() {
    this.stopped = true;
    if (this.pending)
      this.budget.queue = this.budget.queue.filter((dispatch) => dispatch !== this.pending);
    this.pending = undefined;
    this.free();
  }
  async stop() {
    this.retire();
    await super.stop();
  }
}
export default {
  name: 'tool-aware',
  createPoolWorker: (options) => new ToolAwareWorker(options),
};
