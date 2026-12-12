import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  type BigIntStats,
} from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  TaskStartConsent,
  TaskStartPrincipalBinding,
} from '../../contracts/taskStartAdmission.js';
import type { ArtifactRef, TemplateApprovalAuthority } from '../../contracts/preparation.js';
import { exactFields, identifier, object, requireContract, text } from '../../contracts/project.js';
import { controlRef } from '../../policy/readerControl.js';
import { taskStartConsentText } from '../../policy/taskStartAdmission.js';
import { digest } from '../artifacts/files.js';
import type { artifactStore } from '../artifacts/files.js';
import {
  comparisonDesktopHistory,
  hasNativeDesktopInboundDelivery,
  isTaskStartDesktopRoot,
  isNativeDesktopUser166,
  nativeDesktopCommandTurn,
} from './nativeDesktopUser.js';
import {
  preparedDesktopPin,
  pinnedDesktopSession,
  checkPinnedUser,
  checkPinnedTurn,
  checkPinnedReceipt,
} from './preparedDesktopPin.js';

export interface NativeTaskIssuer {
  sessionsRoot: string;
  chatWorkspace: string;
  threadId: string;
  owner: string;
}
export interface NativeTaskPrimarySource {
  transcript: string;
  turnId: string;
  user: { line: number; sha256: string };
}
export interface NativeTaskRow {
  raw: string;
  ref: { locator: string; hash: string };
  record: Record<string, unknown>;
}

function journalSnapshot(stat: BigIntStats) {
  return [
    stat.dev,
    stat.ino,
    stat.uid,
    stat.mode,
    stat.nlink,
    stat.size,
    stat.mtimeNs,
    stat.ctimeNs,
  ];
}

/** Reads actual private Desktop records; a historical proof grants no new action. */
export function nativeTaskSource(
  store: ReturnType<typeof artifactStore>,
  issuer: NativeTaskIssuer,
) {
  return taskSource(store, issuer);
}

function taskSource(
  store: ReturnType<typeof artifactStore>,
  issuer: NativeTaskIssuer,
  prepared?: ReturnType<typeof preparedDesktopPin>,
) {
  const turnRoot = prepared?.pin.turnWorkspace.path;
  const sessionsRoot = realpathSync(issuer.sessionsRoot),
    workspace = realpathSync(issuer.chatWorkspace),
    threadId = identifier(issuer.threadId),
    owner = identifier(issuer.owner);
  function assertCurrentHost() {
    requireContract(
      process.env.CODEX_THREAD_ID === threadId &&
        realpathSync(process.cwd()) === (turnRoot ?? workspace),
      'task-native-current-host',
    );
  }
  function readActual(transcript: string, prefixRef?: ArtifactRef) {
    requireContract(
      isAbsolute(transcript) &&
        resolve(transcript) === transcript &&
        transcript.startsWith(sessionsRoot + sep) &&
        realpathSync(transcript) === transcript,
      'task-native-private-path',
    );
    prepared?.checkLocations(transcript);
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const file = openSync(transcript, flags);
    let before: BigIntStats, actual: Buffer;
    try {
      before = fstatSync(file, { bigint: true });
      requireContract(
        before.isFile() &&
          before.nlink === 1n &&
          Number(before.uid) === process.getuid?.() &&
          (before.mode & 0o077n) === 0n,
        'task-native-private-file',
      );
      if (prepared) {
        const { uid, device, inode } = prepared.pin.journal;
        requireContract(
          before.uid === BigInt(uid) &&
            before.dev === BigInt(device) &&
            before.ino === BigInt(inode),
          'task-prepared-desktop-pin',
        );
      }
      const snapshot = journalSnapshot(before);
      requireContract(
        isDeepStrictEqual(journalSnapshot(lstatSync(transcript, { bigint: true })), snapshot),
        'task-native-history-changed',
      );
      actual = readFileSync(file);
      requireContract(
        BigInt(actual.length) === before.size &&
          isDeepStrictEqual(journalSnapshot(fstatSync(file, { bigint: true })), snapshot) &&
          isDeepStrictEqual(journalSnapshot(lstatSync(transcript, { bigint: true })), snapshot),
        'task-native-history-changed',
      );
    } finally {
      closeSync(file);
    }
    prepared?.checkLocations(transcript);
    const ref = prefixRef === undefined ? null : controlRef(prefixRef),
      bytes = ref === null ? actual : actual.subarray(0, ref.bytes);
    requireContract(
      ref === null || (bytes.length === ref.bytes && digest(bytes) === ref.sha256),
      'task-native-principal-prefix',
    );
    const body = bytes.toString('utf8');
    requireContract(
      Buffer.from(body).equals(bytes) && body.endsWith('\n'),
      'task-native-history-changed',
    );
    const rows: NativeTaskRow[] = body
      .slice(0, -1)
      .split('\n')
      .map((line, index) => ({
        raw: line + '\n',
        ref: { locator: transcript + '#L' + (index + 1), hash: digest(line + '\n') },
        record: object(JSON.parse(line) as unknown),
      }));
    const sessions = rows.filter((row) => row.record.type === 'session_meta');
    requireContract(sessions.length === 1, 'task-native-session');
    const session = object(sessions[0]!.record.payload);
    requireContract(
      (prepared
        ? rows[0] === sessions[0] &&
          sessions[0]!.ref.hash === prepared.pin.headerSha256 &&
          pinnedDesktopSession(session)
        : isNativeDesktopUser166(session) || isTaskStartDesktopRoot(session)) &&
        session.id === threadId &&
        session.session_id === threadId &&
        session.cwd === workspace,
      'task-native-session',
    );
    const identity = {
      uid: Number(before.uid),
      device: Number(before.dev),
      inode: Number(before.ino),
    };
    const snapshot = {
      bytes: actual.length,
      written: String(before.mtimeNs),
      changed: String(before.ctimeNs),
    };
    return { transcript, bytes, rows, session, identity, snapshot };
  }
  function primary(
    source: NativeTaskPrimarySource,
    prefixRef?: ArtifactRef,
    turnWorkspace = turnRoot ?? workspace,
    recorded = prefixRef !== undefined,
  ) {
    exactFields(object(source), ['transcript', 'turnId', 'user']);
    exactFields(object(source.user), ['line', 'sha256']);
    identifier(source.turnId);
    requireContract(
      Number.isSafeInteger(source.user.line) && source.user.line > 0,
      'task-native-source',
    );
    controlRef({ sha256: source.user.sha256, bytes: 0 });
    const observed = readActual(text(source.transcript), prefixRef),
      index = source.user.line - 1,
      selected = observed.rows[index];
    requireContract(selected?.ref.hash === source.user.sha256, 'task-native-source');
    const requiresRootTurn = prepared !== undefined || isTaskStartDesktopRoot(observed.session);
    const history = requiresRootTurn ? comparisonDesktopHistory(observed.rows) : observed.rows;
    const contexts = history
      .filter((row) => row.record.type === 'turn_context')
      .map((row) => object(row.record.payload));
    requireContract(
      nativeDesktopCommandTurn(contexts, source.turnId, turnWorkspace) &&
        !hasNativeDesktopInboundDelivery(
          observed.rows.map((row) => row.record),
          source.turnId,
        ),
      'task-native-delegated',
    );
    if (requiresRootTurn) {
      const context = contexts.find((row) => row.turn_id === source.turnId)!;
      requireContract(
        context.root_turn_id === source.turnId &&
          (!prepared ||
            (!Object.hasOwn(context, 'parent_thread_id') &&
              !Object.hasOwn(context, 'parent_turn_id'))) &&
          (recorded || contexts.at(-1) === context),
        'task-native-root-turn',
      );
    }
    const p = object(selected.record.payload),
      metadata = object(p.internal_chat_message_metadata_passthrough);
    requireContract(
      selected.record.type === 'response_item' &&
        p.type === 'message' &&
        p.role === 'user' &&
        metadata.turn_id === source.turnId &&
        typeof metadata.create_time === 'number' &&
        Number.isFinite(metadata.create_time) &&
        isDeepStrictEqual(metadata.content_item_kinds, ['user.text']) &&
        isDeepStrictEqual(metadata.content_item_metadata, [{ provenance: { type: 'user' } }]) &&
        Array.isArray(p.content) &&
        p.content.length === 1,
      'task-native-primary-user',
    );
    if (prepared) {
      checkPinnedUser(selected.record, source.turnId);
      checkPinnedTurn(observed.rows, index, source.turnId, recorded);
    }
    const content = object(p.content[0]);
    exactFields(content, ['type', 'text']);
    requireContract(
      content.type === 'input_text' &&
        typeof content.text === 'string' &&
        content.text.trim().length > 0 &&
        !(
          requiresRootTurn &&
          /^<(?:send_user_message_question_reply|external_codex_apps_open_page|skill)>/u.test(
            content.text.trimStart(),
          )
        ),
      'task-native-primary-user',
    );
    let turn = '',
      lastTurn = '',
      latestUser = -1;
    for (const [at, row] of observed.rows.entries()) {
      const value = object(row.record.payload);
      if (row.record.type === 'event_msg' && value.type === 'task_started')
        lastTurn = text(value.turn_id);
      if (at === index) turn = lastTurn;
      if (
        row.record.type === 'response_item' &&
        value.type === 'message' &&
        value.role === 'user'
      ) {
        const metadata = object(
          value.internal_chat_message_metadata_passthrough ?? {},
        ).content_item_metadata;
        if (
          Array.isArray(metadata) &&
          metadata.some((part) => object(object(part).provenance).type === 'user')
        )
          latestUser = at;
      }
    }
    requireContract(turn === source.turnId, 'task-native-turn');
    const delivery = observed.rows.filter((row, at) => {
      if (at <= index || row.record.type !== 'event_msg') return false;
      const value = object(row.record.payload);
      if (
        value.type !== 'item_completed' ||
        value.thread_id !== threadId ||
        value.turn_id !== source.turnId
      )
        return false;
      const item = object(value.item);
      return (
        item.type === 'UserMessage' &&
        isDeepStrictEqual(item.content, [{ type: 'text', text: content.text, text_elements: [] }])
      );
    });
    requireContract(delivery.length === 1, 'task-native-user-delivery');
    const end = observed.rows.indexOf(delivery[0]!) + 1;
    if (prepared) checkPinnedReceipt(observed.rows, delivery[0]!, end, index);
    const prefix = Buffer.from(
      observed.rows
        .slice(0, end)
        .map((row) => row.raw)
        .join(''),
    );
    return { ...observed, selected, index, latestUser, lastTurn, prefix };
  }
  function verifyCurrent(
    binding: TaskStartPrincipalBinding,
    consent?: TaskStartConsent,
    journal?: TemplateApprovalAuthority['journal'],
    turnWorkspace = turnRoot ?? workspace,
  ) {
    requireContract(
      binding.owner === owner && binding.threadId === threadId,
      'task-native-principal-owner',
    );
    const proof = object(
      JSON.parse(store.read(controlRef(binding.proof)).toString('utf8')) as unknown,
    );
    exactFields(proof, [
      'kind',
      'owner',
      'threadId',
      'turnId',
      'source',
      'transcript',
      'user',
      'prefix',
      ...(prepared ? ['pin'] : []),
    ]);
    requireContract(
      (prepared
        ? proof.kind === 'task-prepared-desktop-principal/1' &&
          isDeepStrictEqual(proof.pin, prepared.pin)
        : proof.kind === 'task-native-principal/1') &&
        proof.owner === owner &&
        proof.threadId === threadId &&
        proof.turnId === binding.turnId &&
        isDeepStrictEqual(proof.source, binding.source),
      'task-native-principal-proof',
    );
    const user = object(proof.user);
    exactFields(user, ['line', 'sha256']);
    requireContract(Number.isSafeInteger(user.line) && Number(user.line) > 0, 'task-native-source');
    const source = {
        transcript: text(proof.transcript),
        turnId: binding.turnId,
        user: { line: Number(user.line), sha256: text(user.sha256) },
      },
      observed = prepared
        ? primary(source, undefined, turnWorkspace, true)
        : primary(source, controlRef(proof.prefix), turnWorkspace);
    if (journal !== undefined) {
      requireContract(
        source.transcript === journal.path &&
          sessionsRoot === journal.sessionsRoot &&
          isDeepStrictEqual(observed.identity, {
            uid: journal.uid,
            device: journal.device,
            inode: journal.inode,
          }) &&
          isDeepStrictEqual(
            {
              sha256: digest(observed.bytes.subarray(0, journal.prefix.bytes)),
              bytes: Math.min(observed.bytes.length, journal.prefix.bytes),
            },
            journal.prefix,
          ),
        'task-template-approval-journal',
      );
    }
    requireContract(
      isDeepStrictEqual(observed.selected.ref, binding.source) &&
        isDeepStrictEqual(controlRef(proof.prefix), {
          sha256: digest(observed.prefix),
          bytes: observed.prefix.length,
        }),
      'task-native-principal-prefix',
    );
    if (consent !== undefined) {
      const selected = object(observed.selected.record.payload);
      requireContract(
        consent.workspace === workspace &&
          isDeepStrictEqual(selected.content, [
            { type: 'input_text', text: taskStartConsentText(consent) },
          ]),
        'task-start-consent',
      );
    }
    return source.transcript;
  }
  async function verify(...args: Parameters<typeof verifyCurrent>) {
    verifyCurrent(...args);
  }
  return {
    verifyCurrent,
    issuer: { ...issuer, sessionsRoot, chatWorkspace: workspace, threadId, owner },
    ...(turnRoot !== undefined && { preparedTurnWorkspace: turnRoot }),
    assertCurrentHost,
    readPrimary: (source: NativeTaskPrimarySource, prefix?: ArtifactRef) => primary(source, prefix),
    read: (transcript: string) => readActual(transcript),
    readPrefix: (transcript: string, prefix: ArtifactRef) => readActual(transcript, prefix),
    async issue(source: NativeTaskPrimarySource): Promise<TaskStartPrincipalBinding> {
      const observed = primary(source);
      assertCurrentHost();
      requireContract(
        observed.lastTurn === source.turnId && observed.latestUser === observed.index,
        'task-native-primary-superseded',
      );
      const base = { owner, threadId, turnId: source.turnId, source: observed.selected.ref },
        prefix = { sha256: digest(observed.prefix), bytes: observed.prefix.length },
        proof = store.publish(
          Buffer.from(
            JSON.stringify({
              kind: prepared ? 'task-prepared-desktop-principal/1' : 'task-native-principal/1',
              ...(prepared && { pin: prepared.pin }),
              ...base,
              transcript: source.transcript,
              user: source.user,
              prefix,
            }),
          ),
        );
      // Recheck the real current source after publishing immutable evidence.
      const fresh = primary(source);
      assertCurrentHost();
      requireContract(
        fresh.lastTurn === source.turnId &&
          fresh.latestUser === fresh.index &&
          fresh.prefix.equals(observed.prefix),
        'task-native-primary-superseded',
      );
      return { ...base, proof };
    },
    verify(
      binding: TaskStartPrincipalBinding,
      consent?: TaskStartConsent,
      journal?: TemplateApprovalAuthority['journal'],
    ): Promise<void> {
      return verify(binding, consent, journal);
    },
    forRetainedStart(
      approval: {
        workflowId: string;
        runId: string;
        workspace: string;
        principal: TaskStartPrincipalBinding;
      },
      execution: () => { workflowId: string; runId: string },
    ) {
      return {
        verify(binding: TaskStartPrincipalBinding, consent?: TaskStartConsent) {
          if (consent === undefined && isDeepStrictEqual(binding, approval.principal)) {
            const { workflowId, runId } = execution();
            if (workflowId === approval.workflowId && runId === approval.runId)
              return verify(binding, undefined, undefined, approval.workspace);
          }
          return verify(binding, consent);
        },
      };
    },
  };
}

type NativeSource = ReturnType<typeof nativeTaskSource>;
export interface PinnedPreparedTaskSource {
  inspectPrimary(source: NativeTaskPrimarySource): { source: NativeTaskRow['ref']; turnId: string };
  inspectRecordedPrimary(source: NativeTaskPrimarySource): {
    source: NativeTaskRow['ref'];
    turnId: string;
  };
  issue(source: NativeTaskPrimarySource): Promise<TaskStartPrincipalBinding>;
  verifyPrincipal(binding: TaskStartPrincipalBinding): void;
}

// The public handle cannot act as a general task, template, recovery or revocation authority.
// Only the local prepared chat entry point unwraps its source for a preview or a start.
export type PreparedChatSource = Pick<
  NativeSource,
  'issuer' | 'read' | 'readPrefix' | 'readPrimary' | 'verifyCurrent' | 'preparedTurnWorkspace'
>;
const preparedSources = new WeakMap<PinnedPreparedTaskSource, PreparedChatSource>();

export function pinnedPreparedTaskSource(
  store: ReturnType<typeof artifactStore>,
  issuer: NativeTaskIssuer,
  pin: unknown,
): PinnedPreparedTaskSource {
  const prepared = preparedDesktopPin(pin, issuer);
  const native = taskSource(store, issuer, prepared);
  const handle = Object.freeze({
    inspectPrimary(source: NativeTaskPrimarySource) {
      const observed = native.readPrimary(source);
      native.assertCurrentHost();
      requireContract(
        observed.lastTurn === source.turnId && observed.latestUser === observed.index,
        'task-native-primary-superseded',
      );
      return { source: observed.selected.ref, turnId: source.turnId };
    },
    inspectRecordedPrimary(source: NativeTaskPrimarySource) {
      const { bytes } = native.read(source.transcript);
      const observed = native.readPrimary(source, { bytes: bytes.length, sha256: digest(bytes) });
      return { source: observed.selected.ref, turnId: source.turnId };
    },
    issue: native.issue,
    verifyPrincipal(binding: TaskStartPrincipalBinding) {
      native.verifyCurrent(binding);
    },
  });
  preparedSources.set(handle, {
    issuer: native.issuer,
    preparedTurnWorkspace: prepared.pin.turnWorkspace.path,
    read: native.read,
    readPrefix: native.readPrefix,
    readPrimary(source, prefix) {
      // Historical primary decisions (including revocations) use separate authority.
      requireContract(prefix === undefined, 'task-prepared-desktop-operation');
      return native.readPrimary(source);
    },
    verifyCurrent(binding, consent, journal, turnWorkspace) {
      requireContract(
        consent === undefined && turnWorkspace === undefined,
        'task-prepared-desktop-operation',
      );
      return native.verifyCurrent(binding, undefined, journal);
    },
  });
  return handle;
}

export function preparedChatNativeSource(source: PreparedChatSource | PinnedPreparedTaskSource) {
  if ('inspectPrimary' in source) {
    const native = preparedSources.get(source);
    requireContract(native !== undefined, 'task-prepared-desktop-pin');
    return native;
  }
  return source;
}
