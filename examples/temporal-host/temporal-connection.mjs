import { parsePrivateTlsFiles, temporalClientTls } from '../../dist/client/taskDispatch.js';

// Shared by the installed Worker and the updater inspecting this release.
export function workerConnectionOptions(address, temporalTls) {
  if (temporalTls === undefined) return { address };
  return { address, tls: temporalClientTls(parsePrivateTlsFiles(temporalTls)) };
}
