import type { TaskBackendSender } from './taskBackend.js';
import type { TaskDispatchEndpoint } from '../contracts/preparation.js';
import { authenticatedTaskDispatch } from '../adapters/project/taskDispatchTransport.js';
export {
  dispatchBodyLimit,
  dispatchFingerprint,
  dispatchQueue,
  parsePrivateTlsFiles,
  parseTaskDispatchEndpoint,
  readDispatchTls,
  temporalClientTls,
} from '../adapters/project/taskDispatchTransport.js';

export function connectTaskDispatch(endpoint: TaskDispatchEndpoint): TaskBackendSender {
  const call = <T>(action: string, value: unknown) =>
    authenticatedTaskDispatch(endpoint)<T>(action, value);
  return {
    issue: (request, input) => call('issue-start', { request, input }),
    send: (request, grant, input) => call('start', { request, grant, input }),
    reconcile: (origin) => call('reconcile', origin),
    command: (origin, runId, command) => call('command', { origin, runId, command }),
    termination: {
      issue: (origin, reasonHash) => call('issue-terminate', { origin, reasonHash }),
      execute: (grant, reason) => call('terminate', { grant, reason }),
    },
  };
}
