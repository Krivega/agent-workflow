import { digest } from '../adapters/artifacts/files.js';
import type { LocalProjectRegistration } from '../contracts/preparation.js';
import { requireContract } from '../contracts/project.js';

export function registrationsSha256(
  entries: readonly { registration: LocalProjectRegistration; threadId: string }[],
) {
  return digest(
    JSON.stringify(entries.map(({ registration, threadId }) => ({ registration, threadId }))),
  );
}

export function hostIdentity(pid: number, instance: string, configurationSha256?: string) {
  const prefix = pid + '@aw-' + instance;
  if (configurationSha256 === undefined) return prefix;
  requireContract(
    typeof configurationSha256 === 'string' && /^[a-f0-9]{64}$/u.test(configurationSha256),
    'invalid-host-configuration-digest',
  );
  return prefix + '-' + configurationSha256;
}
