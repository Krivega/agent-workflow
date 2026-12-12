import {
  WorkflowUpdateFailedError,
  WorkflowUpdateRPCTimeoutOrCancelledError,
} from '@temporalio/client';
import {
  DefaultFailureConverter,
  defaultPayloadConverter,
  type ProtoFailure,
} from '@temporalio/common';
import { exactFields, object, requireContract, text } from '../contracts/project.js';

export const taskDispatchOperations = ['signal', 'cancel', 'update'] as const;
export type TaskDispatchOperation = (typeof taskDispatchOperations)[number];

type DispatchPayload = { metadata: Record<string, string>; data?: string };
export type TaskDispatchCommand =
  | { operation: 'cancel' }
  | { operation: 'signal'; name: string; args: DispatchPayload[] }
  | { operation: 'update'; name: string; args: DispatchPayload[]; updateId: string };
export type TaskDispatchCommandResult =
  | { status: 'accepted'; runId: string }
  | { status: 'failed'; message: string; failure?: string }
  | { status: 'timeout'; message: string };

export function dispatchArguments(args: unknown[]) {
  return args.map((value): DispatchPayload => {
    const payload = defaultPayloadConverter.toPayload(value);
    requireContract(payload.metadata != null, 'task-dispatch-command-payload');
    return {
      metadata: Object.fromEntries(
        Object.entries(payload.metadata).map(([key, bytes]) => [
          key,
          Buffer.from(bytes).toString('base64'),
        ]),
      ),
      ...(payload.data == null ? {} : { data: Buffer.from(payload.data).toString('base64') }),
    };
  });
}

export function parseTaskDispatchCommand(value: unknown): TaskDispatchCommand {
  const row = object(value);
  if (row.operation === 'cancel') {
    exactFields(row, ['operation']);
    return { operation: 'cancel' };
  }
  requireContract(
    row.operation === 'signal' || row.operation === 'update',
    'task-dispatch-operation',
  );
  exactFields(row, [
    'operation',
    'name',
    'args',
    ...(row.operation === 'update' ? ['updateId'] : []),
  ]);
  requireContract(Array.isArray(row.args), 'task-dispatch-command-arguments');
  const args = row.args.map((raw: unknown): DispatchPayload => {
    const payload = object(raw);
    exactFields(payload, ['metadata', ...(Object.hasOwn(payload, 'data') ? ['data'] : [])]);
    return {
      metadata: Object.fromEntries(
        Object.entries(object(payload.metadata)).map(([key, bytes]) => [key, payloadBytes(bytes)]),
      ),
      ...(payload.data === undefined ? {} : { data: payloadBytes(payload.data) }),
    };
  });
  const name = text(row.name);
  return row.operation === 'update'
    ? { operation: 'update', name, args, updateId: text(row.updateId) }
    : { operation: 'signal', name, args };
}

function payloadBytes(value: unknown) {
  requireContract(
    typeof value === 'string' && Buffer.from(value, 'base64').toString('base64') === value,
    'task-dispatch-command-payload',
  );
  return value;
}

export function readDispatchArguments(args: DispatchPayload[]) {
  return args.map((arg) =>
    defaultPayloadConverter.fromPayload({
      metadata: Object.fromEntries(
        Object.entries(arg.metadata).map(([field, bytes]) => [field, Buffer.from(bytes, 'base64')]),
      ),
      ...(arg.data === undefined ? {} : { data: Buffer.from(arg.data, 'base64') }),
    }),
  );
}

const failures = new DefaultFailureConverter();

export function rejectedDispatchCommand(error: unknown): TaskDispatchCommandResult {
  if (error instanceof WorkflowUpdateRPCTimeoutOrCancelledError)
    return { status: 'timeout', message: error.message };
  if (!(error instanceof WorkflowUpdateFailedError)) throw error;
  const cause = error.cause;
  return {
    status: 'failed',
    message: error.message,
    ...(cause === undefined
      ? {}
      : {
          failure: JSON.stringify(
            failures.errorToFailure(cause, defaultPayloadConverter),
            (_key: string, value: unknown) =>
              value instanceof Uint8Array
                ? { bytes: Buffer.from(value).toString('base64') }
                : value,
          ),
        }),
  };
}

export function checkDispatchCommandResult(result: TaskDispatchCommandResult, runId: string) {
  if (result.status === 'timeout')
    throw new WorkflowUpdateRPCTimeoutOrCancelledError(result.message);
  if (result.status === 'failed') {
    const failure =
      result.failure === undefined
        ? undefined
        : (JSON.parse(result.failure, (_key: string, value: unknown) => {
            if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
              const row = object(value);
              if (row.type === 'Buffer' && Array.isArray(row.data))
                return Buffer.from(row.data as number[]);
              if (Object.keys(row).length === 1 && typeof row.bytes === 'string')
                return Buffer.from(row.bytes, 'base64');
            }
            return value;
          }) as ProtoFailure);
    throw new WorkflowUpdateFailedError(
      result.message,
      failure === undefined ? undefined : failures.failureToError(failure, defaultPayloadConverter),
    );
  }
  requireContract(
    result.status === 'accepted' && result.runId === runId,
    'task-dispatch-command-receipt',
  );
}
