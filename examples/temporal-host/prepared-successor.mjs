import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { parsePrivateTlsFiles } from '../../dist/client/taskDispatch.js';
import {
  inspectPreparedSuccessorWithdrawal,
  inspectPreparedTransfer,
} from '../../dist/client/preparedSuccessorStatus.js';
import { taskPermissionBytes } from '../../dist/adapters/project/taskPermissionLock.js';
import { requireContract, identifier } from '../../dist/contracts/project.js';
import {
  deliverPreparedSuccessorWithdrawal,
  transferPreparedRun,
} from '../../dist/worker/preparedSuccessor.js';

try {
  const [action, workspace, project, task, receipt, tls, ...extra] = process.argv.slice(2);
  const read = action === 'inspect' || action === 'inspect-transfer';
  requireContract(
    (read || action === 'transfer' || action === 'withdraw') &&
      workspace &&
      isAbsolute(workspace) &&
      realpathSync(workspace) === workspace &&
      /^[0-9]+-[a-f0-9]{64}$/u.test(receipt) &&
      (tls === undefined) === read &&
      !extra.length,
    'prepared-successor-arguments',
  );
  const key = [workspace, identifier(project), identifier(task), receipt];
  const result = read
    ? await (
        action === 'inspect-transfer' ? inspectPreparedTransfer : inspectPreparedSuccessorWithdrawal
      )(...key)
    : await (action === 'transfer' ? transferPreparedRun : deliverPreparedSuccessorWithdrawal)(
        ...key,
        parsePrivateTlsFiles(JSON.parse(taskPermissionBytes(tls).bytes.toString())),
      );
  console.log(JSON.stringify(result));
  if (
    'status' in result
      ? result.status !== 'transferred'
      : result.delivery !== 'held-run-ended' || result.executorStops.status !== 'confirmed'
  )
    process.exitCode = 1;
} catch {
  console.error('prepared-successor-unknown');
  process.exitCode = 1;
}
