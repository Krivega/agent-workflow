import { lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { publishFile, syncDirectory } from '../adapters/artifacts/files.js';
import { pinPreparedTask, withTaskAssignmentLock } from '../adapters/project/taskBackend.js';
import {
  checkRecordedEvents,
  observePreparedRun,
  preparedReadOptions,
  readEvent,
  recordedRun,
  retainedPair,
  withPreparedReader,
} from '../client/preparedRunEvidence.js';
import { runEvidenceVersion } from '../client/preparedTaskJournal.js';
import { activePreparedRoute } from '../client/preparedTaskOrigin.js';
import { protectedPath, stamp } from '../client/storedStartReport.js';
import { reportAvailability } from '../policy/reportAvailability.js';
import { requireContract } from '../contracts/project.js';
import { hostJournal } from './hostStartAdmission.js';
import { withAdmissionLock } from './taskDispatchLock.js';

const unknown = 'task-dispatch-events-unknown';
function publish(root: string, bytes: Buffer) {
  const ref = stamp(bytes);
  const path = join(root, ref.sha256);
  if (!lstatSync(path, { throwIfNoEntry: false })) publishFile(path, bytes);
  readEvent(root, ref);
  return ref;
}

// Host-only operation. Never accept a client, event, directory, alternative
// Run or permission from the request. Do not hold admission across network IO.
export async function capturePreparedRun(
  workspace: string,
  projectId: string,
  taskId: string,
  receipt: string,
) {
  const load = () => recordedRun(workspace, projectId, taskId, receipt);
  const before = load();
  const { origin, home, directory, root } = before;
  function readOptions(run: ReturnType<typeof load>) {
    if (run.readRoute.instance !== undefined) {
      const { preparation, reservation } = run.entry.state;
      activePreparedRoute(workspace, preparation!, reservation!);
    }
    return preparedReadOptions(run.readRoute);
  }
  const options = readOptions(before);
  return withPreparedReader(origin.assignment, options, (client, connection) =>
    connection.withDeadline(Date.now() + 5000, async () => {
      const pair = await observePreparedRun(client, before);
      requireContract(same(pair, await observePreparedRun(client, before)), unknown);
      return withAdmissionLock(dirname(directory), () =>
        withTaskAssignmentLock(home, projectId, () => {
          const current = load();
          requireContract(
            same(current.origin, origin) &&
              same(current.entry.state.firstAdmission, before.entry.state.firstAdmission) &&
              same(current.entry.state.withdrawalIntent, before.entry.state.withdrawalIntent) &&
              same(options, readOptions(current)) &&
              current.home === home &&
              current.directory === directory,
            unknown,
          );
          const {
            owner,
            entry: { state, names },
          } = current;
          const prior = state.events;
          checkRecordedEvents(current, pair);
          if (!lstatSync(root, { throwIfNoEntry: false })) mkdirSync(root, { mode: 0o700 });
          protectedPath(root, 'report');
          syncDirectory(dirname(root));
          // A different interrupted observation must stay untouched for
          // reconciliation. Check the complete inventory before adding bytes.
          const expected = new Set([stamp(pair.start).sha256]);
          if (pair.end !== null) expected.add(stamp(pair.end).sha256);
          for (const bytes of pair.heldHistory ?? []) expected.add(stamp(bytes).sha256);
          requireContract(
            readdirSync(root).every((name) => expected.has(name)),
            unknown,
          );
          const events = {
            version: runEvidenceVersion,
            receipt,
            terms: reportAvailability,
            closure: pair.closure,
            start: publish(root, pair.start),
            end: pair.end === null ? null : publish(root, pair.end),
            ...(pair.heldHistory && {
              heldHistory: pair.heldHistory.map((bytes) => publish(root, bytes)),
            }),
          } as const;
          syncDirectory(root);
          // An interrupted publish can leave exact bytes. Adopt them only after
          // both live checks. Never ignore extra files or repair lost pinned ones.
          requireContract(readdirSync(root).length === expected.size, unknown);
          if (!same(prior, events)) {
            hostJournal(directory).append(
              names,
              { ...state, events },
              (name) => pinPreparedTask(home, owner, name, false),
              false,
            );
          }
          syncDirectory(directory);
          syncDirectory(dirname(directory));
          const after = load();
          requireContract(
            same(after.origin, origin) && same(after.entry.state.events, events),
            unknown,
          );
          return retainedPair(after);
        }),
      );
    }),
  );
}
