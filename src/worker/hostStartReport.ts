import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import {
  digest,
  publishFile,
  readPrivateFile,
  syncDirectory,
} from '../adapters/artifacts/files.js';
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
  type StartReport,
  type State,
} from '../client/preparedTaskJournal.js';
import type { ArtifactRef } from '../contracts/preparation.js';
import { requireContract } from '../contracts/project.js';

const unavailable = 'task-dispatch-report-unavailable';

function protectedPath(path: string, kind: 'parent' | 'report' | 'file') {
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

function reportDirectory(directory: string) {
  checkReportParent(directory);
  protectedPath(directory, 'parent');
  return directory + '.report';
}

function stamp(bytes: Buffer) {
  return { sha256: digest(bytes), bytes: bytes.length };
}

export function retainStartSummary(directory: string, summary: Buffer) {
  const root = reportDirectory(directory);
  mkdirSync(root, { mode: 0o700 });
  syncDirectory(dirname(root));
  protectedPath(root, 'report');
  publishFile(join(root, 'summary'), summary);
}

// Only the two exact texts compared by verifyTemplatePublication. Raw JSONL
// envelopes may contain unrelated metadata. Their original refs stay in consent.
export function retainStartMessages(
  directory: string,
  preview: { publicationText: string; approvalText: string },
): StartReport {
  const root = reportDirectory(directory);
  protectedPath(root, 'report');
  const publication = Buffer.from(preview.publicationText);
  const consent = Buffer.from(preview.approvalText);
  publishFile(join(root, 'publication'), publication);
  publishFile(join(root, 'consent'), consent);
  return { version: 1, messages: { publication: stamp(publication), consent: stamp(consent) } };
}

export function checkStartReport(directory: string, state: State) {
  return readReport(directory, state, true);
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
    function read(name: string, ref: ArtifactRef) {
      const path = join(root, name);
      protectedPath(path, 'file');
      const bytes = readPrivateFile(path);
      requireContract(same(stamp(bytes), ref), unavailable);
      return bytes.toString();
    }
    const summary = read('summary', state.binding.summary);
    if (report.messages === null) {
      requireContract(state.reservation === null, unavailable);
      return { summary, messages: null, proof: null };
    }
    requireContract(state.reservation !== null, unavailable);
    const proof = reservedDispatch(state.reservation).consent;
    return {
      summary,
      messages: {
        publication: read('publication', report.messages.publication),
        consent: read('consent', report.messages.consent),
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
  const directory = preparedTaskDirectory(workspace, projectId, taskId);
  requireContract(directory !== null, unavailable);
  const { state, names, consistent, reportConsistent } = readStoredHistory(directory);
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
  const report = readReport(directory, state, false);
  checkPreparedTask(home, preparedOwner(directory, preparation), names);
  return { binding, transcript, identity, prefix, ...report };
}

export function checkRetainedReport(
  directory: string,
  entry: ReturnType<typeof readStoredHistory>,
) {
  requireContract(entry.reportConsistent, unavailable);
  return checkStartReport(directory, entry.state);
}
