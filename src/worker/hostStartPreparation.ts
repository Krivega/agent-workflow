import { isDeepStrictEqual as same } from 'node:util';
import { digest } from '../adapters/artifacts/files.js';
import {
  preparedChatNativeSource,
  type PinnedPreparedTaskSource,
  type PreparedChatSource,
  type NativeTaskPrimarySource,
} from '../adapters/codex/nativeTaskSource.js';
import {
  checkTaskPolicyExtension,
  scopedTaskPolicy,
  trustedTaskBackendRegistration,
} from '../adapters/project/taskBackend.js';
import {
  checkInitialStartOnHost,
  preparedHostPublication,
  preparedHostSummaryKind,
} from '../adapters/project/taskStartAdmission.js';
import {
  taskTemplateApproval,
  verifyTemplatePublication,
} from '../adapters/project/taskTemplates.js';
import { parsePreparedTaskRegistration } from '../client/localTask.js';
import { checkedTaskSummary, preparedTaskInput } from '../client/taskStartPreview.js';
import { revocationWarning, type StartScope } from '../client/taskStartRevocation.js';
import type { ArtifactRef } from '../contracts/preparation.js';
import { requireContract } from '../contracts/project.js';
import { controlRef } from '../policy/readerControl.js';
import { reportAvailability } from '../policy/reportAvailability.js';
import { taskHumanCanonical } from '../policy/taskHuman.js';
import { hostQueues } from './hostQueues.js';

type Source = PreparedChatSource;
type Consent = { source: NativeTaskPrimarySource; signature?: ArtifactRef };
export type HostPreparation = { readInput(): unknown; consent(): Consent };
const changed = 'task-chat-temporal-preview-changed';

// Only the sender supplies the source and identity. Rebuild from the registered
// file and local evidence on each decision. A preview by itself grants nothing.
export function inspectHostPreparation(
  source: Source,
  transcript: string,
  identity: Omit<StartScope, 'summary'>,
  value: unknown,
  purpose: 'start' | 'retained' = 'start',
) {
  const { target, preparationId, consentId, summaryRevision } = identity;
  const { chatWorkspace: workspace, threadId, sessionsRoot } = source.issuer;
  const policy = scopedTaskPolicy(workspace, target.projectId, target.taskId);
  const parsed = preparedTaskInput(value);
  const { preparation } = parsed.input.admission;
  const config = trustedTaskBackendRegistration(policy.policy, workspace, {
    ...target,
    card: preparation.card,
  });
  const route = parsePreparedTaskRegistration(config, workspace);
  const { registration } = route;
  const authority = registration.taskTemplates?.approval;
  requireContract(
    authority === undefined || authority.threadId === threadId,
    'task-native-principal-owner',
  );
  const admitted = checkInitialStartOnHost(
    registration,
    parsed.input.startAdmission,
    preparation,
    transcript,
    (principal) => source.verifyCurrent(principal, undefined, authority?.journal),
  );
  requireContract(same(admitted.admission.target, target), changed);
  if (purpose === 'start') hostQueues(route.taskQueue, [route]);
  const { summary, fingerprint, templated } = checkedTaskSummary(
    { ...parsed, route, policy: policy.policy },
    admitted,
  );
  requireContract(
    !templated || authority !== undefined,
    'task-template-approval-authority-required',
  );
  const scopeIds = { target, preparationId, consentId, summaryRevision };
  const content = {
    kind: preparedHostSummaryKind,
    ...scopeIds,
    threadId,
    workspace,
    transcript,
    warning: revocationWarning(scopeIds),
    summary: { ...summary, reportAvailability },
    inputs: digest(taskHumanCanonical({ policy: policy.scope, route, ...parsed, fingerprint })),
  };
  const { bytes, preview } = preparedHostPublication(content);
  const scope = { ...scopeIds, summary: { sha256: preview.previewDigest, bytes: bytes.length } };
  function currentPolicy() {
    const current = scopedTaskPolicy(workspace, target.projectId, target.taskId);
    checkTaskPolicyExtension(policy, current);
    return current;
  }
  function verify(consent: Consent, prefix: ArtifactRef) {
    const history = source.read(transcript);
    requireContract(consent.source.transcript === transcript, changed);
    const journal = authority?.journal ?? {
      sessionsRoot,
      path: transcript,
      ...history.identity,
      prefix,
    };
    const observed = verifyTemplatePublication(source, consent.source, preview, journal);
    const earlier = source.readPrefix(transcript, prefix);
    requireContract(!earlier.rows.some((row) => same(row.ref, observed.publication)), changed);
    const proof = {
      source: consent.source,
      publication: observed.publication,
      prefix: observed.prefix,
    };
    if (templated) {
      requireContract(
        authority !== undefined && consent.signature !== undefined,
        'task-template-approval-required',
      );
      taskTemplateApproval(registration, authority, preview).verifyCurrent(
        consent.signature,
        proof,
      );
    } else requireContract(consent.signature === undefined, changed);
    return {
      ...proof,
      ...(consent.signature === undefined ? {} : { signature: controlRef(consent.signature) }),
    };
  }
  return {
    scope,
    summaryBytes: bytes,
    preview,
    policy,
    verify,
    currentPolicy,
    origin: admitted.admission.card.sha256,
    dispatch: structuredClone({ ...parsed, route }),
  };
}

/** Derive the scope from the registered input before enrolling a prepared chat. */
export function inspectPreparedChatScope(
  source: Source | PinnedPreparedTaskSource,
  transcript: string,
  identity: Omit<StartScope, 'summary'>,
  input: unknown,
) {
  const { scope, preview } = inspectHostPreparation(
    preparedChatNativeSource(source),
    transcript,
    identity,
    input,
  );
  return { scope, preview };
}
