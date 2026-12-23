import type { KeychainKeybag } from '../keychain.js';
import type { AcpSessionMessage, AcpSessionMessagePage } from '../sessions.js';
import { b64decode, hexToBytes } from './b64.js';
import { confirmEpochKey, UnrecognizedWrapError, unwrapSessionKey, verifyStanza } from './bag.js';
import { keySetPublic, validatePublicKeySet, type KeySetPrivate, type KeySetPublic } from './keys.js';
import { LEG_META_KEY, RecordClass, type IdentityHalf, type LegRecord } from './leg.js';
import { getCodec, type EpochKey } from './record.js';
import { accepts, type PinnedView } from './view.js';

type Signer = KeySetPublic & { revoked_at: string | null };
export interface HistoryContext {
  sessionId: string;
  holder: KeySetPrivate;
  pins: PinnedView;
  bag: KeychainKeybag;
  /** Retained /keys rows, including revoked signers outside the current bag. */
  roster: readonly Signer[];
}

export interface PrivateContent {
  signature: 'verified' | 'verified-revoked' | 'unsigned';
  content: unknown[] | Record<string, unknown>;
}
export interface HistoryPage extends AcpSessionMessagePage {
  items: (AcpSessionMessage & { privateContent?: PrivateContent })[];
}

type ObjectRow = Record<string, unknown>;
function object(value: unknown): value is ObjectRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A missing legacy session marker must not hide an encrypted frame. */
export function hasPrivateCarriage(frame: ObjectRow): boolean {
  const params = object(frame.params) ? frame.params : {};
  return (object(frame._meta) && LEG_META_KEY in frame._meta) ||
    (object(params._meta) && LEG_META_KEY in params._meta) ||
    (object(params.update) && 'enc' in params.update);
}

function signer(roster: readonly Signer[], kid: string): Signer {
  const matches = roster.filter(row => row.sig_kid === kid);
  if (matches.length !== 1) throw new Error('Unknown or ambiguous private signer');
  const row = matches[0];
  let kids: [string, string];
  try {
    kids = validatePublicKeySet(row.sig_pk, row.wrap_pk);
  } catch {
    throw new Error('Invalid private signer public keys');
  }
  if (kids[0] !== kid || kids[1] !== row.wrap_kid ||
      (row.revoked_at !== null && (typeof row.revoked_at !== 'string' || !row.revoked_at))) {
    throw new Error('Inconsistent private signer');
  }
  return row;
}

/** Authenticate the holder, stanza, wrapper and epoch key before reading or
 * rewrapping. Pass the effective pins from resolvePairingTrust. */
export function openCurrentEpochKey({ sessionId, bag, holder, pins, roster }: HistoryContext): EpochKey {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(sessionId)) {
    throw new Error('Invalid private session ID');
  }
  const uuid = hexToBytes(sessionId.replaceAll('-', ''));
  if (bag.sessionId !== sessionId || bag.enc_v !== 2 || !Number.isInteger(bag.epoch) ||
      bag.epoch < 1 || bag.epoch > 0xffffffff || bag.state !== undefined || !bag.enc_pk) {
    throw new Error('Current private session keybag unavailable');
  }
  const local = keySetPublic(holder);
  const registered = signer(roster, local.sig_kid);
  const own = bag.stanzas.filter(row => row.recipient_kid === local.wrap_kid);
  if (registered.revoked_at !== null || registered.sig_pk !== local.sig_pk ||
      registered.wrap_pk !== local.wrap_pk || own.length !== 1) {
    throw new Error('No current session access for this device');
  }
  const stanza = own[0];
  if (stanza.wrapped_by !== local.sig_kid && !accepts(pins, stanza.wrapped_by)) {
    throw new UnrecognizedWrapError('Private stanza signer is outside the pinned view');
  }
  const wrapper = signer(roster, stanza.wrapped_by);
  let sk: Uint8Array | undefined;
  try {
    verifyStanza(b64decode(wrapper.sig_pk), uuid, bag.epoch, b64decode(local.wrap_kid), stanza);
    sk = unwrapSessionKey(stanza, holder, uuid, bag.epoch);
    const pk = b64decode(bag.enc_pk);
    confirmEpochKey(sk, pk);
    return { sk, pk };
  } catch {
    sk?.fill(0);
    throw new UnrecognizedWrapError('Invalid private session stanza or epoch public key');
  }
}

function legRecord(value: unknown): LegRecord {
  if (!object(value) || Object.keys(value).length !== 5 || value.v !== 2 ||
      typeof value.epoch !== 'number' || typeof value.sender !== 'string' ||
      typeof value.idx !== 'number' || !Number.isSafeInteger(value.idx) || value.idx < 0 ||
      typeof value.n !== 'string') throw new Error('Invalid private message leg');
  return { v: 2, epoch: value.epoch, sender: value.sender, idx: value.idx, n: value.n };
}

function identity(update: ObjectRow): IdentityHalf {
  const result: IdentityHalf = {};
  for (const field of ['sessionUpdate', 'messageId', 'toolCallId', 'compactionId', 'agentId'] as const) {
    const value = update[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') throw new Error('Invalid private update identity');
    result[field === 'sessionUpdate' ? 'kind' : field] = value;
  }
  return result;
}

function openFrame(frame: ObjectRow, leg: LegRecord, key: EpochKey, sessionUuid: Uint8Array,
                   { sessionId, roster }: HistoryContext): PrivateContent {
  const params = frame.params;
  const invalid = new Error('Private message could not be authenticated');
  if (!object(params) || params.sessionId !== sessionId) throw invalid;
  const user = frame.type === 'user_message';
  let encoded: unknown;
  let visible: IdentityHalf = {};
  if (user) {
    const prompt = params.prompt;
    if (!object(params._meta) || JSON.stringify(legRecord(params._meta[LEG_META_KEY])) !== JSON.stringify(leg) ||
        'blocks' in frame || 'text' in frame || !Array.isArray(prompt) || prompt.length !== 1 ||
        !object(prompt[0]) || prompt[0].type !== 'text') throw invalid;
    encoded = prompt[0].text;
  } else {
    if (frame.type !== 'session/update' || !object(params.update)) throw invalid;
    visible = identity(params.update);
    encoded = params.update.enc;
  }
  if (typeof encoded !== 'string') throw invalid;
  // Only the reserved backend stream is unsigned. Never retry a final as a live delta.
  const author = !user && leg.sender === 'backend0' ? undefined : signer(roster, leg.sender);
  try {
    const opened = getCodec(2).open(key, {
      sessionUuid, wireSessionId: sessionId, leg, identity: visible,
      recordClass: user ? RecordClass.UserTurn : RecordClass.AgentUpdate,
    }, b64decode(encoded), author && b64decode(author.sig_pk));
    const content: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(opened.plaintext));
    const signature = !author ? 'unsigned' : author.revoked_at === null ? 'verified' : 'verified-revoked';
    if (user) {
      if (!Array.isArray(content)) throw invalid;
      return { signature, content };
    }
    if (!object(content) || JSON.stringify(identity(content)) !== JSON.stringify(visible)) throw invalid;
    return { signature, content };
  } catch {
    throw invalid;
  }
}

/** Authenticate one complete current-epoch page. No network, pin updates or cross-page state. */
export function openHistoryPage(page: AcpSessionMessagePage, context: HistoryContext): HistoryPage {
  const key = openCurrentEpochKey(context);
  const uuid = hexToBytes(context.sessionId.replaceAll('-', ''));
  const sequences = new Set<number>();
  const positions = new Set<string>();
  const nonces = new Set<string>();
  try {
    const items = page.items.map(row => {
      if (row.sessionId !== context.sessionId || sequences.has(row.seq)) {
        throw new Error('Invalid session message identity or duplicate sequence');
      }
      sequences.add(row.seq);
      const frame = row.acp;
      if (!object(frame._meta) || !(LEG_META_KEY in frame._meta)) {
        const update = object(frame.params) && object(frame.params.update) ? frame.params.update : {};
        const bookkeeping = update.sessionUpdate === 'config_option_update' ||
          update.sessionUpdate === 'current_mode_update' ||
          (update.sessionUpdate === 'session_info_update' && update.title == null);
        if (hasPrivateCarriage(frame) || frame.type === 'user_message' ||
            (frame.type === 'session/update' && !bookkeeping)) throw new Error('Missing private message leg');
        return row;
      }
      const leg = legRecord(frame._meta[LEG_META_KEY]);
      if (leg.epoch !== context.bag.epoch) throw new Error('The current keybag cannot open this message epoch');
      const position = `${leg.sender}:${leg.idx}`;
      const nonce = `${leg.sender}:${leg.n}`;
      if (positions.has(position) || nonces.has(nonce)) throw new Error('Repeated private message position or nonce');
      positions.add(position);
      nonces.add(nonce);
      return { ...row, privateContent: openFrame(frame, leg, key, uuid, context) };
    });
    return { ...page, items };
  } finally {
    key.sk.fill(0);
  }
}
