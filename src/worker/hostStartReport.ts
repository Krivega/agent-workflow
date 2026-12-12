import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { publishFile, syncDirectory } from '../adapters/artifacts/files.js';
import type { StartReport } from '../client/preparedTaskJournal.js';
import { reportDirectory, protectedPath, stamp } from '../client/storedStartReport.js';
export {
  checkReportParent,
  checkStartReport,
  checkRetainedReport,
  readHostStartReport,
} from '../client/storedStartReport.js';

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
