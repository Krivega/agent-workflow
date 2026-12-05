import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { digest, readPrivateFile, syncDirectory } from '../adapters/artifacts/files.js';
import {
  checkPreparedTask,
  preparedTaskDirectory,
  taskBackendHome,
} from '../adapters/project/taskBackend.js';
import {
  evidenceVersion,
  preparedOwner,
  readStoredHistory,
  reservedDispatch,
  type State,
} from './preparedTaskJournal.js';
import type { ArtifactRef } from '../contracts/preparation.js';
import { object, requireContract } from '../contracts/project.js';
import { taskHumanCanonical } from '../policy/taskHuman.js';

const unavailable = 'task-dispatch-report-unavailable';

export function protectedPath(path: string, kind: 'parent' | 'report' | 'file') {
  const stat = lstatSync(path);
  requireContract(
    realpathSync(path) === path &&
      stat.uid === process.geteuid?.() &&
      (kind === 'file'
        ? stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600
        : stat.isDirectory() &&
          (kind === 'parent' ? (stat.mode & 0o022) === 0 : (stat.mode & 0o777) === 0o700)),
    unavailable,
  );
}

export function checkReportParent(directory: string) {
  protectedPath(dirname(directory), 'parent');
}

export function reportDirectory(directory: string) {
  checkReportParent(directory);
  protectedPath(directory, 'parent');
  return directory + '.report';
}

export function stamp(bytes: Buffer) {
  return { sha256: digest(bytes), bytes: bytes.length };
}

export function checkStartReport(directory: string, state: State) {
  return readReport(directory, state, true);
}

function read(root: string, name: string, ref: ArtifactRef) {
  const path = join(root, name);
  protectedPath(path, 'file');
  const bytes = readPrivateFile(path);
  requireContract(same(stamp(bytes), ref), unavailable);
  return bytes.toString();
}

function survivingSummary(
  root: string,
  ref: ArtifactRef,
  reservationPublication: ArtifactRef | undefined,
) {
  try {
    return read(root, 'summary', ref);
  } catch {
    // The published message contains another copy. Only the original
    // canonical bytes qualify, even when the publication itself verifies.
    requireContract(reservationPublication !== undefined, unavailable);
    const publication = object(
      JSON.parse(read(root, 'publication', reservationPublication)) as unknown,
    );
    const summary = taskHumanCanonical(publication.content);
    requireContract(same(stamp(Buffer.from(summary)), ref), unavailable);
    return summary;
  }
}

// The binding commits to the summary independently of both message files.
export function inspectStartMaterials(
  directory: string,
  { state, reservationPublication }: ReturnType<typeof readStoredHistory>,
) {
  try {
    return { summary: readReport(directory, state, false).summary, complete: true };
  } catch {
    try {
      const root = reportDirectory(directory);
      protectedPath(root, 'report');
      return {
        summary: survivingSummary(root, state.binding.summary, reservationPublication),
        complete: false,
      };
    } catch {
      return { summary: null, complete: false };
    }
  }
}

function readReport(directory: string, state: State, durable: boolean) {
  try {
    const root = reportDirectory(directory);
    protectedPath(root, 'report');
    const report = state.report;
    requireContract(
      report?.version === 1 &&
        same(
          readdirSync(root).sort(),
          report.messages === null ? ['summary'] : ['consent', 'publication', 'summary'],
        ),
      unavailable,
    );
    // A failed publishFile barrier can leave a readable final link. Even on
    // success its temporary link is removed afterwards. Every admission must
    // confirm the clean directory on disk, including after an interrupted write.
    if (durable) syncDirectory(root);
    const summary = read(root, 'summary', state.binding.summary);
    if (report.messages === null) {
      requireContract(state.reservation === null, unavailable);
      return { summary, messages: null, proof: null };
    }
    requireContract(state.reservation !== null, unavailable);
    const proof = reservedDispatch(state.reservation).consent;
    return {
      summary,
      messages: {
        publication: read(root, 'publication', report.messages.publication),
        consent: read(root, 'consent', report.messages.consent),
      },
      proof,
    };
  } catch {
    throw new Error(unavailable);
  }
}

// Host only. No enrollment, lock creation, live input, transcript or policy
// regeneration. A concurrent journal advance must also pass the independent pins.
export function readHostStartReport(workspace: string, projectId: string, taskId: string) {
  const stored = storedStartReport(workspace, projectId, taskId);
  const report = stored.report();
  checkPreparedTask(stored.home, stored.owner, stored.entry.names);
  return report;
}
export function storedStartReport(workspace: string, projectId: string, taskId: string) {
  const directory = preparedTaskDirectory(workspace, projectId, taskId);
  requireContract(directory !== null, unavailable);
  const entry = readStoredHistory(directory);
  const { state, names, consistent, reportConsistent } = entry;
  const { preparation, binding, transcript, identity, prefix } = state;
  const home = taskBackendHome(workspace);
  requireContract(
    consistent &&
      reportConsistent &&
      preparation?.version === evidenceVersion &&
      preparation.policy.policy.home === home &&
      binding.workspace === workspace &&
      binding.target.projectId === projectId &&
      binding.target.taskId === taskId,
    unavailable,
  );

  checkPreparedTask(home, preparedOwner(directory, preparation), names);
  return {
    directory,
    home,
    entry,
    owner: preparedOwner(directory, preparation),
    report: () => ({
      binding,
      transcript,
      identity,
      prefix,
      ...readReport(directory, state, false),
    }),
  };
}

export function checkRetainedReport(
  directory: string,
  entry: ReturnType<typeof readStoredHistory>,
) {
  requireContract(entry.reportConsistent, unavailable);
  return checkStartReport(directory, entry.state);
}
