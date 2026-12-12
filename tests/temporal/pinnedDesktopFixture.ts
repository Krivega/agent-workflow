import { statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { digest } from '../../src/adapters/artifacts/files.js';

function identity(path: string) {
  const { uid, dev: device, ino: inode } = statSync(path);
  return { path, uid, device, inode };
}

export const line = (row: unknown) => JSON.stringify(row) + '\n';

export function pinnedDesktopHeader(threadId: string, sessionWorkspace: string) {
  return {
    type: 'session_meta',
    payload: {
      id: threadId,
      session_id: threadId,
      cwd: sessionWorkspace,
      source: 'vscode',
      cli_version: '0.173.0-alpha.4.1',
      originator: 'Codex Desktop',
      thread_source: 'user',
    },
  };
}

export function desktopPin(
  owner: string,
  threadId: string,
  transcript: string,
  header: unknown,
  sessionWorkspace: string,
  turnWorkspace: string,
) {
  return {
    schemaVersion: 1 as const,
    owner,
    threadId,
    headerSha256: digest(line(header)),
    journal: identity(transcript),
    sessionWorkspace: identity(sessionWorkspace),
    turnWorkspace: identity(turnWorkspace),
  };
}

export function desktopTurn(
  threadId: string,
  turnId: string,
  turnWorkspace: string,
  message: string,
) {
  const messageId = randomUUID();
  const started = {
    type: 'event_msg',
    payload: {
      type: 'task_started',
      turn_id: turnId,
      root_turn_id: turnId,
      turn_attribution: {
        turn_id: turnId,
        root_turn_id: turnId,
        turn_trigger: 'composer',
        parent_turn_id: null,
        initiating_agent_path: null,
      },
    },
  };
  const context = {
    type: 'turn_context',
    payload: { turn_id: turnId, root_turn_id: turnId, cwd: turnWorkspace },
  };
  const user = {
    type: 'response_item',
    metadata: {
      client_authored: false,
      retained_source: {
        id: { message_id: 'msg_' + messageId, turn_id: turnId, role: 'user' },
        revision: 'retained_' + messageId,
        complete: true,
      },
    },
    payload: {
      type: 'message',
      id: 'msg_' + messageId,
      role: 'user',
      content: [{ type: 'input_text', text: message }],
      internal_chat_message_metadata_passthrough: {
        turn_id: turnId,
        create_time: 1,
        content_item_kinds: ['user.text'],
        content_item_metadata: [{ provenance: { type: 'user' } }],
      },
    },
  };
  const delivery = {
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      thread_id: threadId,
      turn_id: turnId,
      item: {
        type: 'UserMessage',
        id: randomUUID(),
        client_id: randomUUID(),
        content: [{ type: 'text', text: message, text_elements: [] }],
      },
    },
  };
  return { started, context, user, delivery };
}
