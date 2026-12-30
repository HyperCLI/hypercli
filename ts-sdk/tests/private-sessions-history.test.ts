import { expect, it } from 'vitest';
import * as p from '../src/private/index.js';
import type { AcpSessionMessagePage } from '../src/sessions.js';

const sessionId = '11111111-2222-3333-4444-555555555555';
const sessionUuid = p.hexToBytes(sessionId.replaceAll('-', ''));
const holder = p.generateKeySet();
const host = p.generateKeySet();
const owner = p.keySetPublic(holder);
const runner = p.keySetPublic(host);
const key = p.mintEpochKey();
const stanza = p.wrapSessionKey(holder, owner.sig_kid, owner, sessionUuid, 2, key.sk, 1);
const prompt = [{ type: 'text', text: 'request' }];
const visible = { sessionUpdate: 'agent_message_chunk', messageId: 'm', agentId: 'agent' };
const final = { ...visible, content: { type: 'text', text: 'answer' } };

function row(kind: 'user' | 'final' | 'delta' | 'backend', seq: number, content?: unknown) {
  const user = kind === 'user';
  const { leg, ciphertext } = p.getCodec(2).seal(key, {
    sessionUuid, wireSessionId: sessionId, epoch: 2, idx: seq,
    senderKid: user ? owner.sig_kid : kind === 'backend' ? 'backend0' : runner.sig_kid,
    recordClass: user ? p.RecordClass.UserTurn : p.RecordClass.AgentUpdate,
    identity: user ? {} : { kind: visible.sessionUpdate, messageId: 'm', agentId: 'agent' },
    signature: kind === 'delta' || kind === 'backend' ? { kind: 'unsigned' }
      : { kind: 'signed', sigSk: (user ? holder : host).sig_sk },
  }, new TextEncoder().encode(JSON.stringify(content ?? (user ? prompt : final))));
  const _meta = { [p.LEG_META_KEY]: leg };
  const acp = user ? { type: 'user_message', _meta, params: { sessionId, _meta, prompt: [{ type: 'text', text: ciphertext }] } }
    : { type: 'session/update', _meta, params: { sessionId, update: { ...visible, enc: ciphertext } } };
  return { seq, sessionId, role: user ? 'user' : 'assistant', acp, stopReason: null, deliveredAt: null,
    createdAt: null, completedAt: null, participantKind: null, participantId: null } satisfies AcpSessionMessagePage['items'][number];
}

function fixture() {
  const page = { items: [row('backend', 3), row('final', 2), row('user', 1)],
    headSeq: 7, nextCursor: 'opaque+/=', hasMore: true, importOutcome: null };
  const context = { sessionId, holder, pins: p.newView(), roster: [owner, runner].map(k => ({ ...k, kind: k === runner ? 'runner' : 'cli', revoked_at: null as string | null })),
    bag: { sessionId, enc_v: 2 as const, epoch: 2, enc_pk: p.b64encode(key.pk), stanzas: [{ ...stanza }] } };
  return { page, context };
}

it('verifies standalone signed attachments without reusing native message identity', () => {
  const { page, context } = fixture();
  const content = { id: 'pub', nativeSessionId: 'native', file: { type: 'resource_link' as const,
    uri: 'file:///workspace/.outbox/report.pdf', name: 'report.pdf', mimeType: 'application/pdf',
    size: 33, sha256: 'a'.repeat(64) } };
  const event = p.sealAttachment(key, host, sessionId, 'agent', 2, 4, content);
  const read = (acp: object) => p.openHistoryPage({ ...page, items: [
    { ...page.items[1], participantId: 'agent', acp: { type: 'attachment', ...acp } },
  ] }, context);
  expect(read(event).items[0].privateContent).toEqual({ signature: 'verified', content });
  for (const field of ['id', 'type', 'nativeSessionId', 'agentId', 'sessionId', 'file', 'messageId', 'enc']) {
    expect(() => read({ ...event, [field]: 'other' })).toThrow();
  }
  expect(() => read(content)).toThrow();
  expect(() => read(p.sealAttachment(key, holder, sessionId, 'agent', 2, 5, content))).toThrow('host signer');
  expect(() => read({ ...event, _meta: { [p.LEG_META_KEY]: { ...event._meta[p.LEG_META_KEY], sender: 'backend0' } } })).toThrow();
});

it('binds historical agent signatures to one participant and never accepts their wraps', () => {
  const { context, page } = fixture();
  const agentId = crypto.randomUUID();
  const agent = { ...context.roster[1], kind: 'agent', agent_id: agentId, runner_id: null, p0: false };
  context.roster[1] = agent;
  expect(() => p.openHistoryPage(page, context)).toThrow();
  const { leg, ciphertext } = p.getCodec(2).seal(key, {
    sessionUuid, wireSessionId: sessionId, epoch: 2, idx: 6, senderKid: runner.sig_kid,
    recordClass: p.RecordClass.AgentUpdate, identity: { kind: visible.sessionUpdate, messageId: 'm', agentId },
    signature: { kind: 'signed', sigSk: host.sig_sk },
  }, new TextEncoder().encode(JSON.stringify({ ...final, agentId })));
  const read = (participantId: string) => p.openHistoryPage({ ...page, items: [{ ...page.items[1],
    participantId, acp: { type: 'session/update', _meta: { [p.LEG_META_KEY]: leg },
      params: { sessionId, update: { ...visible, agentId, enc: ciphertext } } } }] }, context);
  expect(read(agentId).items[0].privateContent?.signature).toBe('verified');
  expect(() => read(sessionId)).toThrow();
  expect(() => read(crypto.randomUUID())).toThrow();
  const content = { id: 'pub', nativeSessionId: 'native', file: { type: 'resource_link' as const,
    uri: 'file:///workspace/.outbox/report.pdf', name: 'report.pdf', mimeType: 'application/pdf',
    size: 33, sha256: 'a'.repeat(64) } };
  const event = p.sealAttachment(key, host, sessionId, agentId, 2, 4, content);
  expect(p.openAttachment(event, key, context).signature).toBe('verified');
  agent.revoked_at = '2026-01-01T00:00:00Z';
  expect(read(agentId).items[0].privateContent?.signature).toBe('verified-revoked');
  expect(p.openAttachment(event, key, context).signature).toBe('verified-revoked');
  agent.agent_id = crypto.randomUUID();
  expect(() => p.openAttachment(event, key, context)).toThrow();
  agent.revoked_at = null;
  context.bag.stanzas = [p.wrapSessionKey(host, runner.sig_kid, owner, sessionUuid, 2, key.sk, 1)];
  p.addMember(context.pins, runner.sig_kid);
  expect(() => p.openCurrentEpochKey(context)).toThrow();
});

it('opens only the authenticated current stanza with the supplied effective pins', () => {
  const { context } = fixture();
  context.bag.stanzas = [p.wrapSessionKey(host, runner.sig_kid, owner, sessionUuid, 2, key.sk, 1)];
  expect(() => p.openCurrentEpochKey(context)).toThrow('outside the pinned view');
  p.addMember(context.pins, runner.sig_kid);
  expect(p.openCurrentEpochKey(context)).toEqual(key);
  context.bag.stanzas[0].sig = '';
  expect(() => p.openCurrentEpochKey(context)).toThrow('Invalid private session stanza');
});

it('opens a current page without changing ACP, order, metadata or the caller’s page', () => {
  const { page, context } = fixture();
  const before = structuredClone(page);
  const opened = p.openHistoryPage(page, context);
  expect(opened).toMatchObject(before);
  expect(page).toEqual(before);
  expect(opened.items.map(r => r.privateContent)).toEqual([
    { signature: 'unsigned', content: final }, { signature: 'verified', content: final },
    { signature: 'verified', content: prompt },
  ]);
  context.roster[1].revoked_at = '2026-01-01T00:00:00Z';
  expect(p.openHistoryPage(page, context).items[1].privateContent?.signature).toBe('verified-revoked');
});

it('allows only a bare activity timestamp on unsealed session info', () => {
  const { page, context } = fixture();
  const stamp = '2026-01-02T03:04:05.321+01:00';
  const open = (fields: Record<string, unknown>) => {
    const update = { sessionUpdate: 'session_info_update', ...fields };
    const acp = { type: 'session/update', params: { sessionId, update } };
    return p.openHistoryPage({ ...page, items: [{ ...page.items[0], acp }] }, context);
  };
  expect(open({ updatedAt: stamp }).items[0].privateContent).toBeUndefined();
  for (const fields of [
    { _meta: { vendor: 'private' } }, { updatedAt: stamp, future: 'private' },
    { updatedAt: stamp, title: null }, { updatedAt: '2026-02-29T03:04:05Z' },
    { updatedAt: 'private' }, { updatedAt: null }, {},
  ]) expect(() => open(fields)).toThrow('Missing private message leg');
});

it('keeps unsealed bookkeeping separate from authenticated content', () => {
  const { page, context } = fixture();
  const acp = { type: 'session/update', params: { sessionId, update: { sessionUpdate: 'current_mode_update' } } };
  const book = { ...page.items[0], acp };
  expect(p.openHistoryPage({ ...page, items: [book] }, context).items).toEqual([book]);
});

it.each(['unknown', 'substitution', 'revoked holder', 'wrong wrap kid', 'invalid stanza', 'missing stanza', 'untrusted wrapper',
  'wrong epoch key', 'foreign session', 'wrong wire id', 'delta', 'changed identity', 'inner mismatch',
  'stripped', 'prompt mismatch', 'extra field', 'old epoch', 'duplicate seq', 'position', 'nonce'])(
  'refuses the whole private page: %s', fault => {
    const { page, context } = fixture();
    const { bag, roster } = context;
    const frame = page.items[1].acp;
    const leg = frame._meta[p.LEG_META_KEY];
    switch (fault) {
      case 'unknown': roster.pop(); break;
      case 'substitution': roster[1].sig_pk = owner.sig_pk; break;
      case 'revoked holder': roster[0].revoked_at = '2026-01-01'; break;
      case 'wrong wrap kid': roster[1].wrap_kid = owner.wrap_kid; break;
      case 'invalid stanza': bag.stanzas[0].sig = ''; break;
      case 'missing stanza': bag.stanzas = []; break;
      case 'untrusted wrapper': bag.stanzas = [p.wrapSessionKey(host, runner.sig_kid, owner, sessionUuid, 2, key.sk, 1)]; break;
      case 'wrong epoch key': bag.enc_pk = p.b64encode(p.mintEpochKey().pk); break;
      case 'foreign session': page.items[1].sessionId = 'other'; break;
      case 'wrong wire id': frame.params.sessionId = 'other'; break;
      case 'delta': page.items[1] = row('delta', 2); break;
      case 'changed identity': frame.params.update!.messageId = 'other'; break;
      case 'inner mismatch': page.items[1] = row('final', 2, { ...final, messageId: 'other' }); break;
      case 'stripped': Reflect.deleteProperty(frame, '_meta'); break;
      case 'prompt mismatch': page.items[2].acp.params._meta = frame._meta; break;
      case 'extra field': Object.assign(leg, { extra: 1 }); break;
      case 'old epoch': leg.epoch = 1; break;
      case 'duplicate seq': page.items[1].seq = 3; break;
      case 'position': page.items.push({ ...row('final', 2), seq: 4 }); break;
      case 'nonce': {
        const other = row('final', 4);
        other.acp._meta[p.LEG_META_KEY].n = leg.n;
        page.items.push(other);
      }
    }
    expect(() => p.openHistoryPage(page, context)).toThrow(/private|keybag|session|stanza|signer/i);
    expect(page.items[0]).not.toHaveProperty('privateContent');
  });

it('bounds the current bag epoch to a positive signed database integer', () => {
  const { context } = fixture();
  const open = (epoch: number) => {
    context.bag.epoch = epoch;
    context.bag.stanzas = [p.wrapSessionKey(holder, owner.sig_kid, owner, sessionUuid, epoch, key.sk, 1)];
    p.openCurrentEpochKey(context);
  };
  expect(() => open(2147483647)).not.toThrow();
  expect(() => open(2147483648)).toThrow('keybag unavailable');
});
