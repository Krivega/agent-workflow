import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { exactFields, identifier, object, requireContract, text } from '../../contracts/project.js';
import type { NativeTaskIssuer, NativeTaskRow } from './nativeTaskSource.js';

const invalid = 'task-prepared-desktop-pin';
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

function reference(value: unknown, prefix: string) {
  return (
    typeof value === 'string' && value.startsWith(prefix) && uuid.test(value.slice(prefix.length))
  );
}

function location(value: unknown) {
  const row = object(value);
  exactFields(row, ['path', 'uid', 'device', 'inode']);
  const path = text(row.path);
  requireContract(isAbsolute(path) && resolve(path) === path, invalid);
  const number = (field: unknown) => {
    requireContract(
      typeof field === 'number' && Number.isSafeInteger(field) && field >= 0,
      invalid,
    );
    return field;
  };
  return { path, uid: number(row.uid), device: number(row.device), inode: number(row.inode) };
}

export function preparedDesktopPin(value: unknown, issuer: NativeTaskIssuer) {
  const row = object(value);
  exactFields(row, [
    'schemaVersion',
    'owner',
    'threadId',
    'headerSha256',
    'journal',
    'sessionWorkspace',
    'turnWorkspace',
  ]);
  const pin = {
    schemaVersion: 1,
    owner: identifier(row.owner),
    threadId: identifier(row.threadId),
    headerSha256: text(row.headerSha256),
    journal: location(row.journal),
    sessionWorkspace: location(row.sessionWorkspace),
    turnWorkspace: location(row.turnWorkspace),
  };
  requireContract(
    row.schemaVersion === 1 &&
      /^[a-f0-9]{64}$/u.test(pin.headerSha256) &&
      issuer.owner === pin.owner &&
      issuer.threadId === pin.threadId &&
      issuer.chatWorkspace === pin.sessionWorkspace.path &&
      pin.turnWorkspace.path !== pin.sessionWorkspace.path,
    invalid,
  );
  function checkLocations(transcript: string) {
    requireContract(transcript === pin.journal.path, invalid);
    for (const entry of [pin.sessionWorkspace, pin.turnWorkspace, pin.journal]) {
      const stat = lstatSync(entry.path, { bigint: true });
      requireContract(
        realpathSync(entry.path) === entry.path &&
          (entry === pin.journal ? stat.isFile() : stat.isDirectory()) &&
          stat.uid === BigInt(entry.uid) &&
          stat.dev === BigInt(entry.device) &&
          stat.ino === BigInt(entry.inode),
        invalid,
      );
    }
  }
  checkLocations(pin.journal.path);
  return { pin, checkLocations };
}

export function pinnedDesktopSession(session: Record<string, unknown>) {
  return (
    session.cli_version === '0.173.0-alpha.4.1' &&
    session.source === 'vscode' &&
    session.originator === 'Codex Desktop' &&
    session.thread_source === 'user' &&
    !Object.hasOwn(session, 'forked_from_id') &&
    !Object.hasOwn(session, 'parent_thread_id')
  );
}

export function checkPinnedUser(record: Record<string, unknown>, turn: string) {
  const metadata = object(record.metadata);
  const retained = object(metadata.retained_source);
  const id = object(retained.id);
  requireContract(
    metadata.client_authored === false &&
      retained.complete === true &&
      id.turn_id === turn &&
      id.role === 'user' &&
      object(record.payload).id === id.message_id &&
      reference(id.message_id, 'msg_') &&
      reference(retained.revision, 'retained_'),
    'task-native-primary-user',
  );
}

export function checkPinnedTurn(
  rows: NativeTaskRow[],
  index: number,
  turnId: string,
  historical: boolean,
) {
  const prior = rows.slice(0, index).reverse();
  const started = prior.find(
    ({ record }) => record.type === 'event_msg' && object(record.payload).type === 'task_started',
  );
  requireContract(
    started &&
      object(started.record.payload).turn_id === turnId &&
      prior.some(
        ({ record }) => record.type === 'turn_context' && object(record.payload).turn_id === turnId,
      ),
    'task-native-turn',
  );
  const events = rows.flatMap(({ record }, at) => {
    if (record.type !== 'event_msg') return [];
    const payload = object(record.payload);
    return payload.turn_id === turnId ? [{ payload, at }] : [];
  });
  const starts = events.filter(({ payload }) => payload.type === 'task_started');
  requireContract(starts.length === 1 && starts[0]!.at < index, 'task-native-turn');
  const start = starts[0]!.payload;
  const actor = object(start.turn_attribution);
  requireContract(
    start.root_turn_id === turnId &&
      actor.turn_id === turnId &&
      actor.root_turn_id === turnId &&
      actor.turn_trigger === 'composer' &&
      actor.parent_turn_id === null &&
      actor.initiating_agent_path === null &&
      !events.some(
        ({ payload, at }) =>
          (payload.type === 'task_complete' || payload.type === 'turn_aborted') &&
          (!historical || at < index),
      ),
    'task-native-root-turn',
  );
}

export function checkPinnedReceipt(
  rows: NativeTaskRow[],
  receipt: NativeTaskRow,
  end: number,
  index: number,
) {
  const item = object(object(receipt.record.payload).item);
  requireContract(
    end === index + 2 &&
      reference(item.id, '') &&
      reference(item.client_id, '') &&
      item.id !== item.client_id &&
      !rows.some((row) => {
        if (row === receipt || row.record.type !== 'event_msg') return false;
        const payload = object(row.record.payload);
        if (payload.type !== 'item_completed') return false;
        const other = object(payload.item);
        return (
          other.type === 'UserMessage' &&
          (other.id === item.id || other.client_id === item.client_id)
        );
      }),
    'task-native-user-delivery',
  );
}
