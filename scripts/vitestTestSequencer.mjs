import { readFileSync } from 'node:fs';
import { BaseSequencer } from 'vitest/node';
import { externalToolSlots, usesExternalTools } from './vitestToolDependencies.mjs';
import { registerOrdinarySuites } from './vitestToolAwarePool.mjs';

export default class ToolTestSequencer extends BaseSequencer {
  async sort(tests) {
    const ordered = await super.sort(tests);
    const workers = this.ctx.config.maxWorkers;
    const toolSlots = externalToolSlots(workers);
    const failed = [],
      waitingFailedTools = [],
      tools = [],
      ordinary = [],
      allOrdinary = [],
      deferred = [];
    let failedTools = 0;
    for (const test of ordered) {
      const source = readFileSync(test.moduleId, 'utf8');
      const tool = usesExternalTools(test.moduleId);
      if (!tool) allOrdinary.push(test);
      if (/^\s*\/\/ @vitest-defer\b/m.test(source)) deferred.push(test);
      else if (this.ctx.cache.getTestSpecificationResult(test)?.failed) {
        if (tool && workers > 1 && failedTools === toolSlots) waitingFailedTools.push(test);
        else {
          failed.push(test);
          if (tool) failedTools++;
        }
      } else if (tool) tools.push(test);
      else ordinary.push(test);
    }
    registerOrdinarySuites(this.ctx, allOrdinary);
    if (workers > 1) {
      // A queued tool occupies a Vitest worker even before it starts. Keep the
      // reserved worker runnable even when the cache prioritizes failed tools.
      const initial = toolSlots - failedTools;
      return [
        ...failed,
        ...tools.slice(0, initial),
        ...ordinary,
        ...waitingFailedTools,
        ...tools.slice(initial),
        ...deferred,
      ];
    }
    const result = [...failed];
    let ordinaryIndex = 0;
    for (const tool of tools) {
      result.push(tool);
      result.push(...ordinary.slice(ordinaryIndex, ordinaryIndex + 2));
      ordinaryIndex += 2;
    }
    return [...result, ...ordinary.slice(ordinaryIndex), ...deferred];
  }
}
