// Each invocation reopens the host's records in a fresh process. The parent
// retains the original inputs, budget receipt and exclusive test authority.
import { appendFileSync, readFileSync } from 'node:fs';
import { artifactStore } from '../../src/adapters/artifacts/files.ts';
import { nativeTaskSource } from '../../src/adapters/codex/nativeTaskSource.ts';
import { openReaderBudget } from '../../src/adapters/codex/readerBudget.ts';
import { dispatchInstanceStore } from '../../src/worker/dispatchInstanceStore.ts';
import { hostStartAdmission } from '../../src/worker/hostStartAdmission.ts';

const [file, mode] = process.argv.slice(2);
const t = JSON.parse(readFileSync(file, 'utf8'));
appendFileSync(file + '.processes', JSON.stringify({ mode, pid: process.pid }) + '\n', {
  mode: 0o600,
});
process.chdir(t.issuer.chatWorkspace);
const store = artifactStore(t.artifactRoot, { existingOnly: true });
const instances = dispatchInstanceStore({
  ...t.paths,
  authority: () => t.authority,
  authenticatedActor: () => t.actor,
});
const ledger = mode === 'missing-limit' ? t.damaged : t;
const budget = openReaderBudget(ledger.credits, 1, { existingOnly: true });
const host = hostStartAdmission({
  directory: t.paths.directory,
  transcript: t.transcript,
  scope: t.scope,
  source: nativeTaskSource(store, t.issuer),
  preparation: {
    readInput: () => t.value,
    consent: () => (mode === 'stale' ? t.stale : t.consent),
  },
  currentInstance() {
    const current = instances.current();
    // Crash during the first observation, before acquiring any decision lock.
    if (mode === 'interrupt') process.exit(73);
    return current;
  },
  authorize: () => t.admission,
  authorizeFirst(_binding, _journal, runId) {
    if (runId !== t.runId) throw new Error('unexpected-first-run');
    return t.admission;
  },
  firstBudget: () => ({ binding: budget.binding, previous: ledger.previous, required: 1 }),
});

try {
  await host.admitFirstVerified(t.receipt, new Date(Date.now() + 115000), (first) => {
    // Append every invocation so a duplicate remains visible even after exit.
    appendFileSync(file + '.actions', JSON.stringify(first) + '\n', {
      mode: 0o600,
      flush: true,
    });
  });
} catch (error) {
  if (mode !== 'repeat' && mode !== 'stale') throw error;
  console.log(JSON.stringify({ denied: error.message }));
}
// Lose the reply after the decision and the local action, with locks released.
if (mode === 'lose') process.exit(74);
