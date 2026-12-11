import { createPrivateKey, X509Certificate } from 'node:crypto';
import { dirname } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { Connection } from '@temporalio/client';
import { defaultPayloadConverter } from '@temporalio/common';
import {
  independentTaskHold,
  pinPreparedTask,
  withTaskAssignmentLock,
} from '../adapters/project/taskBackend.js';
import { parsePrivateTlsFiles, temporalClientTls } from '../client/taskDispatch.js';
import {
  checkPinnedObservation,
  preparedReadOptions,
  recordedAssignment,
  verifyLiveEvents,
  withPreparedReader,
} from '../client/preparedRunEvidence.js';
import { preparedWithdrawal, preparedWithdrawalRequestId } from '../client/preparedTaskJournal.js';
import { activePreparedRoute } from '../client/preparedTaskOrigin.js';
import type { PrivateTlsFiles } from '../contracts/preparation.js';
import { preparedWithdrawalSignal } from '../contracts/preparedWithdrawal.js';
import { requireContract } from '../contracts/project.js';
import { hostJournal } from './hostStartAdmission.js';
import { withAdmissionLock } from './taskDispatchLock.js';

const unknown = 'task-dispatch-withdrawal-unknown';

function clientKey({ crt, key }: ReturnType<typeof temporalClientTls>['clientCertPair']) {
  const certificate = new X509Certificate(crt);
  requireContract(certificate.checkPrivateKey(createPrivateKey(key)), unknown);
  return certificate.publicKey;
}

export function preparedSignalConnection(
  options: ReturnType<typeof preparedReadOptions>,
  signalTls: PrivateTlsFiles,
) {
  requireContract('tls' in options, unknown);
  const files = parsePrivateTlsFiles(signalTls);
  const tls = temporalClientTls(files);
  requireContract(
    tls.serverRootCACertificate.equals(options.tls.serverRootCACertificate) &&
      !clientKey(tls.clientCertPair).equals(clientKey(options.tls.clientCertPair)),
    unknown,
  );
  return {
    connection: Connection.lazy({ ...options, tls }),
    check: () => requireContract(same(temporalClientTls(files), tls), unknown),
  };
}

function source(workspace: string, projectId: string, taskId: string, receipt: string) {
  const run = recordedAssignment(workspace, projectId, taskId, receipt);
  const { entry, home, owner } = run;
  const command = preparedWithdrawal(entry.state);
  activePreparedRoute(workspace, entry.state.preparation!, entry.state.reservation!);
  requireContract(independentTaskHold(home, owner, entry.names, null, false), unknown);
  const options = preparedReadOptions(run.readRoute);
  requireContract('tls' in options, unknown);
  return { run, command, options };
}
type Source = ReturnType<typeof source>;

async function observe({ run, command, options }: Source) {
  return withPreparedReader(run.origin.assignment, options, (client, connection) =>
    connection.withDeadline(Date.now() + 5000, async () => {
      const handle = client.workflow.getHandle(command.workflowId, command.runId, {
        followRuns: false,
      });
      const { events } = await handle.fetchHistory();
      const { raw } = await handle.describe();
      const pair = await verifyLiveEvents(
        client,
        run.origin,
        events,
        raw,
        command,
        run.entry.state.firstAdmission,
      );
      checkPinnedObservation(run, pair);
      return pair.delivery;
    }),
  );
}

// Host only. Read and signal use separate clients and credentials. A lost
// response, including failure before the RPC, leaves only history inspection.
export async function deliverPreparedWithdrawal(
  workspace: string,
  projectId: string,
  taskId: string,
  receipt: string,
  signalTls: PrivateTlsFiles,
) {
  try {
    const load = () => source(workspace, projectId, taskId, receipt);
    const before = load();
    const { run, command, options } = before;
    const { directory, home, owner, origin, entry } = run;
    function recheck(names: string[]) {
      const current = load();
      requireContract(
        current.run.directory === directory &&
          current.run.home === home &&
          same(current.run.entry.names, names) &&
          same(current.run.origin, origin) &&
          same(current.command, command) &&
          same(current.options, options),
        unknown,
      );
    }
    async function reconcile(snapshot: Source) {
      const observed = await observe(snapshot);
      recheck(snapshot.run.entry.names);
      return observed === 'absent' ? ('unknown' as const) : observed;
    }
    if (entry.state.withdrawalIntent !== undefined) return await reconcile(before);
    requireContract((await observe(before)) === 'absent', unknown);
    const { connection, check } = preparedSignalConnection(options, signalTls);
    try {
      const request = {
        namespace: origin.assignment.route.namespace,
        workflowExecution: { workflowId: command.workflowId, runId: command.runId },
        identity: preparedWithdrawalSignal,
        signalName: preparedWithdrawalSignal,
        requestId: preparedWithdrawalRequestId(command),
        input: { payloads: [defaultPayloadConverter.toPayload(command)] },
      };
      withAdmissionLock(dirname(directory), () =>
        withTaskAssignmentLock(home, projectId, () => {
          recheck(entry.names);
          check();
          const next = hostJournal(directory).append(
            entry.names,
            { ...entry.state, withdrawalIntent: command },
            (name) => pinPreparedTask(home, owner, name, false),
            false,
          );
          recheck([...entry.names, next]);
          check();
        }),
      );
      try {
        await connection.withDeadline(Date.now() + 5000, () =>
          connection.workflowService.signalWorkflowExecution(request),
        );
      } catch {
        // Only the pinned history can resolve whether the server accepted it.
      }
    } finally {
      await connection.close();
    }
    const after = load();
    requireContract(
      same(after.run.origin, origin) &&
        same(after.options, options) &&
        same(after.run.entry.state.withdrawalIntent, command),
      unknown,
    );
    return await reconcile(after);
  } catch {
    return 'unknown' as const;
  }
}

export { deliverPreparedExecutorStops } from './preparedExecutorStops.js';
