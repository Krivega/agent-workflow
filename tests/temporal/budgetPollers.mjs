import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { digest } from '../../dist/adapters/artifacts/files.js';
import { registrationsSha256 } from '../../dist/worker/hostIdentity.js';
import {
  observePollers,
  observePollerProgress,
  pollerIdentity,
} from '../../dist/worker/observePollers.js';

export function budgetPollers(connection, address, taskQueue, pollers, registration, root, save) {
  const owners = new Map();
  const entries = [{ registration, threadId: 'budget-live' }];
  const registrations = registrationsSha256(entries);
  save('poller-registrations.json', entries);
  return (limit, profile) => {
    const inputs = { address, namespace: 'default', taskQueue, limit, profile };
    const configuration = {
      schemaVersion: 1,
      address,
      namespace: 'default',
      taskQueue,
      pollers,
      registrationsSha256: registrations,
      configurationSha256: digest(JSON.stringify([registrations, digest(JSON.stringify(inputs))])),
    };
    return {
      configuration,
      async check(identity) {
        const readOwner = () => JSON.parse(readFileSync(join(root, 'host-owner'), 'utf8'));
        const owner = readOwner();
        assert.equal(owner.pid, process.pid);
        assert(!owners.has(owner.id));
        assert.equal(identity, pollerIdentity(configuration, owner));
        owners.set(owner.id, identity);
        const name = 'pollers-' + owners.size + '.json';
        const evidence = { inputs, configuration, owner, identity, samples: [], refusals: [] };
        const deadline = new Date(Date.now() + 119000);
        const service = {
          async describeTaskQueue(request) {
            const result = await connection.workflowService.describeTaskQueue(request);
            evidence.samples.push({
              request,
              pollers: (result.pollers ?? []).map(({ identity: actual, lastAccessTime }) => ({
                identity: actual,
                seconds: lastAccessTime?.seconds?.toString(),
                nanos: lastAccessTime?.nanos,
              })),
            });
            return result;
          },
        };
        const observe = (config, expected, strict = false) =>
          connection.withDeadline(deadline, () =>
            observePollers(service, config, expected, strict),
          );
        try {
          for (;;) {
            assert(Date.now() < deadline.getTime(), 'poller startup deadline');
            try {
              evidence.observation = await observe(configuration, owner, owners.size === 1);
              break;
            } catch (error) {
              if (!error.message.startsWith('missing-poller ')) throw error;
              await delay(100);
            }
          }
          assert.equal(evidence.observation.identity, identity);
          // Compare the same replies. Cached pollers may disappear before another RPC.
          const pairs = evidence.samples.slice(-pollers.length);
          const others = [];
          for (const [index, pair] of pollers.entries()) {
            const sample = pairs[index];
            assert.deepEqual(sample.request, {
              namespace: configuration.namespace,
              taskQueue: { name: pair.taskQueue, kind: 1 },
              taskQueueType: pair.type === 'Workflow' ? 1 : 2,
            });
            const identities = new Set(sample.pollers.map((row) => row.identity));
            assert(identities.delete(identity));
            for (const previous of identities) assert([...owners.values()].includes(previous));
            if (identities.size) others.push({ ...pair, identities: [...identities] });
          }
          assert.deepEqual(evidence.observation.others, others);
          for (const [config, expected] of [
            [configuration, { ...owner, id: randomUUID() }],
            [{ ...configuration, configurationSha256: digest('wrong') }, owner],
          ]) {
            for (const pair of pollers) {
              const message = 'missing-poller ' + pair.taskQueue + ' ' + pair.type;
              await assert.rejects(observe({ ...config, pollers: [pair] }, expected), { message });
              evidence.refusals.push({
                ...pair,
                identity: pollerIdentity(config, expected),
                message,
              });
            }
          }
          if (owners.size === 1)
            evidence.progress = await observePollerProgress(
              {
                workflowService: service,
                withDeadline: (time, run) => connection.withDeadline(time, run),
              },
              configuration,
              owner,
              deadline,
            );
          evidence.ownerAfter = readOwner();
          assert.deepEqual(evidence.ownerAfter, owner);
          evidence.verified = true;
        } finally {
          save(name, evidence);
        }
      },
    };
  };
}
