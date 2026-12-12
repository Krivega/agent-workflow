import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { isDeepStrictEqual as sameValue } from 'node:util';
import { requireWorkflow } from '../src/contracts/localValues.js';
import { readPrivateFile } from '../src/adapters/artifacts/files.js';
import { controlRef } from '../src/policy/readerControl.js';
import {
  privateBackendFileOwner,
  taskBackendHome,
  taskBackendPolicy,
} from '../src/adapters/project/taskBackend.js';
import {
  chatDiagnostic,
  taskChatHelpRequested,
  temporalReadSyntax,
  temporalStartSyntax,
  temporalTaskChatHelp,
} from './taskChatHelp.js';

const inputFlag = '--temporal-input';
const registrationFlag = '--temporal-registration';
const previewFlag = '--preview-digest';
const hostFlag = '--prepared-host';
const inputHashFlag = '--input-hash';
const approvalFlag = '--template-approval';
const receiptFlag = '--start-receipt';
const disputed = 'task-dispatch-origin-unknown';
const workflowFlag = '--workflow-id';

export function isTemporalTaskChat(args: readonly string[]) {
  return (
    taskChatHelpRequested(args) ||
    ['prepare-template', 'preview', 'status', 'result'].includes(args[0]!) ||
    (args[0] === 'start' &&
      args.some((arg) =>
        [inputFlag, registrationFlag, previewFlag, approvalFlag, hostFlag].includes(arg),
      ))
  );
}

function options(
  args: readonly string[],
  flags: readonly string[],
  reason: string,
  optional: readonly string[],
) {
  const values = new Map<string, string>();
  for (let i = 1; i < args.length; i += 2) {
    const key = args[i]!,
      value = args[i + 1];
    requireWorkflow(
      (flags.includes(key) || optional.includes(key)) &&
        !values.has(key) &&
        value &&
        !value.startsWith('--'),
      reason,
    );
    values.set(key, value);
  }
  requireWorkflow(
    flags.every((key) => values.has(key)),
    reason,
  );
  return values;
}

export function privateConfigBytes(registration: string, shared = false) {
  const stat = lstatSync(registration);
  requireWorkflow(
    realpathSync(registration) === registration &&
      stat.isFile() &&
      stat.nlink === 1 &&
      (shared
        ? privateBackendFileOwner(registration, stat)
        : stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0),
    'task-chat-temporal-registration-private',
  );
  const bytes = readPrivateFile(registration);
  const after = lstatSync(registration);
  requireWorkflow(
    sameValue(
      [stat.dev, stat.ino, stat.ctimeMs, stat.size],
      [after.dev, after.ino, after.ctimeMs, after.size],
    ),
    'task-chat-temporal-registration-changed',
  );
  return bytes;
}

function registrationBytes(root: string, registration: string) {
  requireWorkflow(
    registration !== root && !registration.startsWith(root + sep),
    'task-chat-temporal-registration-private',
  );
  return privateConfigBytes(registration, true);
}

function temporalReason(cause: unknown) {
  if (cause instanceof SyntaxError) return 'task-chat-temporal-json-invalid';
  if (cause instanceof Error) {
    if (/^[a-z][a-z0-9-]*$/u.test(cause.message)) return cause.message;
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'task-chat-temporal-file-missing';
    if (code === 'EACCES' || code === 'EPERM') return 'task-chat-temporal-file-inaccessible';
  }
  return 'task-chat-temporal-failed';
}

function readCommand(
  action: 'status' | 'result',
  workflowId: string,
  registration: string,
  receipt?: string,
) {
  const quoted = `'${registration.replaceAll("'", "'\\''")}'`;
  const selection = receipt === undefined ? '' : ` ${receiptFlag} ${receipt}`;
  return `agent-workflow task-chat ${action} --workflow-id ${workflowId} --temporal-registration ${quoted}${selection}`;
}

function runningGuidance(phase: string, nextStatus: string) {
  if (phase.endsWith('-unknown'))
    return 'Сверить первичные квитанции и состояние Worker для указанной фазы.';
  if (phase === 'waiting-human-gates')
    return 'Открыть решение владельца по процедуре ASK/decision.';
  if (phase === 'waiting-human' || phase === 'human-paused')
    return 'Проверить причину остановки и решение владельца о продолжении.';
  return nextStatus;
}

export async function runTemporalTaskChat(
  args: readonly string[],
  root: string,
  write: (s: string) => void,
  error: (s: string) => void,
) {
  if (taskChatHelpRequested(args)) {
    write(temporalTaskChatHelp);
    return 0;
  }
  const [action] = args;
  const reading = action === 'status' || action === 'result';
  let submitted: string | undefined;
  let registration: string | undefined;
  try {
    requireWorkflow(
      reading || action === 'start' || action === 'preview' || action === 'prepare-template',
      'task-chat-action-required',
    );
    const host = args.includes(hostFlag);
    if (host)
      requireWorkflow(
        (action === 'preview' || action === 'start') &&
          args.indexOf(hostFlag) === args.lastIndexOf(hostFlag),
        'task-chat-temporal-input-required',
      );
    if (host && args.includes(inputHashFlag)) {
      const flags = [workflowFlag, inputHashFlag];
      if (action === 'start') flags.push(previewFlag);
      const values = options(
        args.filter((arg) => arg !== hostFlag),
        flags,
        'task-chat-temporal-input-required',
        action === 'start' ? [approvalFlag] : [],
      );
      const workflowId = values.get(workflowFlag)!;
      const inputHash = values.get(inputHashFlag)!;
      const approvalPath = values.get(approvalFlag);
      const { requestInheritedPreparedChat } = await import('@krivega/agent-workflow/local-task');
      const result = await requestInheritedPreparedChat(
        action === 'preview'
          ? { action, workflowId, inputHash }
          : {
              action: 'start',
              workflowId,
              inputHash,
              previewDigest: values.get(previewFlag)!,
              ...(approvalPath !== undefined && {
                templateApproval: controlRef(
                  JSON.parse(
                    privateConfigBytes(resolve(root, approvalPath)).toString('utf8'),
                  ) as unknown,
                ),
              }),
            },
      );
      if (result.status === 'accepted' || result.status === 'unknown')
        submitted = result.workflowId;
      write(JSON.stringify({ ...result, backend: 'temporal', next_action: null }));
      return result.status === 'accepted' || result.status === 'preview' ? 0 : 1;
    }
    const values = options(
      host ? args.filter((arg) => arg !== hostFlag) : args,
      reading ? [workflowFlag, registrationFlag] : [inputFlag, registrationFlag],
      reading ? 'task-chat-temporal-read-input-required' : 'task-chat-temporal-input-required',
      reading ? [receiptFlag] : action === 'start' ? [previewFlag, approvalFlag] : [],
    );
    const previewDigest = values.get(previewFlag);
    requireWorkflow(
      previewDigest === undefined || /^[0-9a-f]{64}$/u.test(previewDigest),
      'task-chat-temporal-preview-digest',
    );
    root = realpathSync(root);
    const policy = reading ? null : taskBackendPolicy(root);
    const hasArchive =
      (reading || action === 'start') && existsSync(join(taskBackendHome(root), 'backend-starts'));
    if (!reading && !hasArchive) {
      requireWorkflow(policy?.startAdmission !== undefined, 'task-start-policy-required');
      requireWorkflow(policy.newTasks === 'temporal', 'backend-new-tasks-blocked');
    }
    const registrationPath = resolve(root, values.get(registrationFlag)!);
    registration = registrationPath;
    const settingsBytes = registrationBytes(root, registrationPath);
    const settings = JSON.parse(settingsBytes.toString('utf8')) as unknown;
    if (reading) {
      const workflowId = values.get(workflowFlag)!;
      const receipt = values.get(receiptFlag);
      const { readPreparedLocalTask } = await import('@krivega/agent-workflow/task-execution');
      const archived = hasArchive
        ? await (
            await import('@krivega/agent-workflow/local-task')
          ).readDispatchedLocalTask(root, settings, workflowId, action, undefined, receipt)
        : undefined;
      const observation =
        archived ?? (await readPreparedLocalTask(root, settings, workflowId, action, receipt));
      // An older SDK can ignore extra arguments. Never expose its unpinned result.
      if (
        observation.status === 'unknown' ||
        (receipt !== undefined &&
          (observation.status !== 'incomplete' || observation.receipt !== receipt))
      ) {
        const reason = observation.status === 'unknown' ? observation.reason : disputed;
        const local =
          observation.status === 'unknown' &&
          observation.reason === 'task-prepared-history-unknown' &&
          observation.workflowId === workflowId &&
          (receipt === undefined || observation.receipt === receipt)
            ? {
                receipt: observation.receipt,
                runId: observation.runId,
                revoked: observation.revoked,
                revocation: observation.revocation,
              }
            : {};
        write(
          JSON.stringify({ status: 'unknown', reason, workflowId, ...local, next_action: null }),
        );
        return 1;
      }
      if (observation.status === 'incomplete') {
        write(
          JSON.stringify({
            ...observation,
            next_action: readCommand('status', workflowId, registrationPath, observation.receipt),
          }),
        );
        return 1;
      }
      write(
        JSON.stringify({
          ...observation,
          next_action:
            'phase' in observation
              ? runningGuidance(
                  observation.phase,
                  readCommand('status', workflowId, registrationPath),
                )
              : action === 'status'
                ? readCommand('result', workflowId, registrationPath)
                : null,
        }),
      );
      return 0;
    }
    const inputPath = resolve(root, values.get(inputFlag)!);
    const inputBytes = readPrivateFile(inputPath);
    const input = JSON.parse(inputBytes.toString('utf8')) as unknown;
    const { previewPreparedLocalTask, startPreparedLocalTask } =
      await import('@krivega/agent-workflow/local-task');
    const registrationOptions =
      policy?.bindings === undefined && action !== 'start' ? undefined : { registrationPath };
    if (action === 'prepare-template') {
      const { prepareTemplatedLocalTask } = await import('@krivega/agent-workflow/local-task');
      write(
        JSON.stringify(await prepareTemplatedLocalTask(root, input, settings, registrationOptions)),
      );
      return 0;
    }
    if (action === 'preview' && !host) {
      write(
        JSON.stringify(
          await (registrationOptions === undefined
            ? previewPreparedLocalTask(root, input, settings)
            : previewPreparedLocalTask(root, input, settings, registrationOptions)),
        ),
      );
      return 0;
    }
    const approvalFlagPath = values.get(approvalFlag);
    const approvalPath =
      approvalFlagPath === undefined ? undefined : resolve(root, approvalFlagPath);
    const approvalBytes = approvalPath === undefined ? undefined : privateConfigBytes(approvalPath);
    const templateApproval =
      approvalBytes === undefined
        ? undefined
        : controlRef(JSON.parse(approvalBytes.toString('utf8')) as unknown);
    function checkFiles() {
      requireWorkflow(
        settingsBytes.equals(registrationBytes(root, registrationPath)) &&
          inputBytes.equals(readPrivateFile(inputPath)) &&
          (approvalPath === undefined || approvalBytes!.equals(privateConfigBytes(approvalPath))),
        'task-chat-temporal-preview-changed',
      );
    }
    if (host) {
      const { taskChatPreparedHost } = await import('@krivega/agent-workflow/local-task');
      const result = await taskChatPreparedHost(root, input, settings, {
        action: action === 'preview' ? 'preview' : 'start',
        registrationPath,
        checkFiles,
        ...(templateApproval !== undefined && { templateApproval }),
        ...(previewDigest !== undefined && { previewDigest }),
      });
      if (result.status === 'accepted' || result.status === 'unknown')
        submitted = result.workflowId;
      write(
        JSON.stringify({
          ...result,
          backend: 'temporal',
          ...(result.status === 'accepted' && {
            next_action: readCommand('status', result.workflowId, registrationPath, result.receipt),
          }),
          ...((result.status === 'unknown' || result.status === 'refused') && {
            next_action: null,
          }),
        }),
      );
      return result.status === 'accepted' || result.status === 'preview' ? 0 : 1;
    }
    const result = await startPreparedLocalTask(root, input, settings, {
      ...registrationOptions,
      ...(templateApproval === undefined ? {} : { templateApproval }),
      onSubmit(workflowId) {
        submitted = workflowId;
      },
      ...(previewDigest === undefined && templateApproval === undefined
        ? {}
        : {
            ...(previewDigest === undefined ? {} : { previewDigest }),
            checkFiles,
          }),
    });
    write(
      JSON.stringify({
        ...result,
        next_action:
          result.status === 'unknown'
            ? null
            : readCommand('status', result.workflowId, registrationPath),
      }),
    );
    return result.status === 'unknown' ? 1 : 0;
  } catch (cause) {
    const reason = temporalReason(cause);
    const uncertainOrigin = reason === disputed || reason === 'task-start-origin-unknown';
    const status =
      uncertainOrigin || submitted !== undefined
        ? 'unknown'
        : reason === 'task-chat-temporal-task-not-found'
          ? 'not-found'
          : reason === 'task-chat-temporal-server-unavailable'
            ? 'unavailable'
            : 'refused';
    const next_action =
      uncertainOrigin || (submitted !== undefined && registration === undefined)
        ? null
        : submitted !== undefined
          ? `Сверить исходный запуск командой ${readCommand('status', submitted, registration!)}. Сохранить исходный ID.`
          : reading
            ? temporalReadSyntax(action)
            : reason === 'task-chat-temporal-preview-changed' || action === 'preview'
              ? 'Повторить task-chat preview с исходными параметрами.'
              : temporalStartSyntax;
    error(reason);
    write(
      JSON.stringify({
        status,
        reason,
        next_action,
        details: {
          locator: chatDiagnostic,
          ...(submitted === undefined ? {} : { workflowId: submitted }),
        },
      }),
    );
    return 1;
  }
}
