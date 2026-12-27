/**
 * Offline v2 coverage for first wrap, rotation, creation guidance and
 * sender verification. The keychain is mocked; keys and records are real.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { private_, type HyperCLI } from '@hypercli.com/sdk';
import * as privateKeys from '../src/commands/private.js';
import {
  PrivateChatLane,
  ensurePrivateCustody,
  PrivateNotAdmittedError,
  sessionUuidBytes,
} from '../src/core/private-sessions.js';
import { conversationGoal } from '../src/core/goals.js';
import { createOutput } from '../src/core/output.js';
import type { CommandContext } from '../src/core/types.js';
import { audit } from './private-audit.js';

let home: string;
const custodyPath = () => join(home, 'private-keys.json');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hyper-private-keys-v2-'));
  vi.stubEnv('HYPER_HOME', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const SESSION = '11111111-1111-4111-8111-111111111111';
const missing = { sessionId: SESSION, state: 'key_missing', epoch: 1, enc_v: 2, stanzas: [] };

function keychainMock(bag: unknown, rows: object[]) {
  return {
    auditView: vi.fn(async () => audit(rows)),
    getKeybag: vi.fn(async () => bag),
    putKeybag: vi.fn(async (_id: string, epoch: number, _body: unknown) => ({ stored: true, epoch })),
    register: vi.fn(async () => ({ key_set_id: '77777777-7777-4777-8777-777777777777', generation: 1, p0: false, p0_generation: 0, superseded: [] })),
    revoke: vi.fn(),
  };
}

function makeCtx(keychain: unknown): CommandContext {
  const client = { keychain } as unknown as HyperCLI;
  return { client: async () => client, output: createOutput('json'), format: 'json' as const };
}

const peerId = 'abcdefab-1234-4567-89ab-abcdefabcdef';

describe('recipient selection before custody or client access', () => {
  for (const verb of ['wrap-first', 'rotate']) {
    it.each([
      { ids: ['short'], error: '--recipient requires a full UUID' },
      { ids: [peerId, peerId], error: 'duplicate --recipient' },
      { ids: [peerId, peerId.toUpperCase()], error: 'duplicate --recipient' },
    ])(`${verb} rejects $ids`, async ({ ids, error }) => {
      const ctx = makeCtx({});
      const client = vi.spyOn(ctx, 'client');
      await expect(privateKeys.run(ctx, [verb, '--session', SESSION, '--yes',
        ...ids.flatMap(id => ['--recipient', id])])).rejects.toThrow(error);
      expect(client).not.toHaveBeenCalled();
    });
  }

  it.each(['admit', 'heal'])('%s rejects an unused --recipient', async verb => {
    const ctx = makeCtx({});
    const client = vi.spyOn(ctx, 'client');
    await expect(privateKeys.run(ctx, [verb, '--session', SESSION, '--recipient', peerId,
      ...(verb === 'admit' ? ['--key-set', peerId] : [])])).rejects.toThrow("Unknown option '--recipient'");
    expect(client).not.toHaveBeenCalled();
  });
});

describe('the wrap-first verb (the first wrap under B11\'s bootstrap allowance)', () => {
  it.each([false, true])('self-wraps and normalizes explicit targets (include peer: %s)', async includePeer => {
    const { custody } = ensurePrivateCustody(custodyPath());
    const peer = private_.keySetPublic(private_.generateKeySet());
    const rows = [{ ...custody.public, key_set_id: '77777777-7777-4777-8777-777777777777', revoked_at: null },
      { ...peer, key_set_id: peerId, revoked_at: null }];
    const keychain = keychainMock(missing, rows);
    keychain.putKeybag.mockImplementation(async (sessionId, epoch, body) => {
      const write = body as { stanzas: private_.Stanza[] };
      keychain.getKeybag.mockResolvedValue({ sessionId, epoch, ...write,
        stanzas: write.stanzas.map(s => ({ ...s, wrapped_at: 1 })) });
      return { stored: true, epoch };
    });
    const ctx = makeCtx(keychain);
    const result = vi.spyOn(ctx.output, 'result').mockImplementation(() => {});
    await privateKeys.run(ctx, ['wrap-first', '--session', SESSION, '--yes',
      ...(includePeer ? ['--recipient', peerId.toUpperCase()] : [])]);
    expect(keychain.putKeybag).toHaveBeenCalledTimes(1);
    expect(keychain.getKeybag).toHaveBeenCalledTimes(2);
    const [calledSession, epoch, body] = keychain.putKeybag.mock.calls[0] as [string, number, Record<string, unknown>];
    expect(calledSession).toBe(SESSION);
    expect(epoch).toBe(1);
    expect(body.enc_v).toBe(2);
    expect(typeof body.enc_pk).toBe('string');
    // The self-wrap: a stanza addressed to this custody's wrap_kid.
    const stanzas = body.stanzas as Array<{ recipient_kid: string }>;
    expect(stanzas.map(s => s.recipient_kid)).toEqual(includePeer
      ? [custody.public.wrap_kid, peer.wrap_kid] : [custody.public.wrap_kid]);
    expect(result).toHaveBeenCalledWith({ session_id: SESSION, epoch, enc_pk: body.enc_pk,
      key_set_ids: includePeer ? [peerId] : [], stored: true },
      `First-wrapped session ${SESSION} at epoch ${epoch}: the epoch public key is ${body.enc_pk}`);
    // And the minted pk is the pair of the wrapped sk: the CLI confirms
    // the pk↔sk check before reporting success.
    const pk = private_.b64decode(body.enc_pk as string);
    const stanza = stanzas.find(row => row.recipient_kid === custody.public.wrap_kid) as private_.Stanza;
    const uuid = sessionUuidBytes(SESSION);
    const sk = private_.unwrapSessionKey(stanza, custody.keySet, uuid, 1);
    expect(private_.epochPkOf(sk)).toEqual(pk);
  });

  it('rejects explicit self before writing the implicit self stanza', async () => {
    const { custody } = ensurePrivateCustody(custodyPath());
    const keychain = keychainMock(missing, [{ ...custody.public, key_set_id: peerId, revoked_at: null }]);
    await expect(privateKeys.run(makeCtx(keychain), ['wrap-first', '--session', SESSION, '--yes',
      '--recipient', peerId])).rejects.toThrow(/own key set/);
    expect(keychain.putKeybag).not.toHaveBeenCalled();
  });

  it.each([{ stored: false, epoch: 1 }, { stored: true, epoch: 2 }])('rejects receipt %j before refetch', async receipt => {
    const { custody } = ensurePrivateCustody(custodyPath());
    const keychain = keychainMock(missing, [{ ...custody.public, revoked_at: null }]);
    keychain.putKeybag.mockResolvedValueOnce(receipt);
    const ctx = makeCtx(keychain);
    const result = vi.spyOn(ctx.output, 'result');
    await expect(privateKeys.run(ctx, ['wrap-first', '--session', SESSION, '--yes'])).rejects.toThrow('did not confirm');
    expect(keychain.putKeybag).toHaveBeenCalledTimes(1);
    expect(keychain.getKeybag).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveBeenCalled();
  });

  it.each([
    { sessionId: 'other' }, { epoch: 0 }, { epoch: 2 ** 32 }, { epoch: '1' },
    { enc_v: undefined }, { state: undefined }, { state: 'unknown' },
    { stanzas: undefined }, { enc_pk: 'unexpected' },
  ])('does not bootstrap from %j', async patch => {
    const { custody } = ensurePrivateCustody(custodyPath());
    const keychain = keychainMock({ ...missing, ...patch }, [{ ...custody.public, revoked_at: null }]);
    await expect(privateKeys.run(makeCtx(keychain), ['wrap-first', '--session', SESSION, '--yes'])).rejects.toThrow();
    expect(keychain.putKeybag).not.toHaveBeenCalled();
  });

  it.each(['absent', 'revoked', 'sig_pk', 'wrap_pk'])('requires matching active custody: %s', async fault => {
    const { custody } = ensurePrivateCustody(custodyPath());
    const row = { ...custody.public, revoked_at: fault === 'revoked' ? '2026-01-01' : null };
    if (fault === 'sig_pk' || fault === 'wrap_pk') row[fault] = 'different';
    const keychain = keychainMock(missing, fault === 'absent' ? [] : [row]);
    await expect(privateKeys.run(makeCtx(keychain), ['wrap-first', '--session', SESSION, '--yes'])).rejects.toThrow();
    expect(keychain.putKeybag).not.toHaveBeenCalled();
  });

  it('does not claim success when the refetch is still missing', async () => {
    const { custody } = ensurePrivateCustody(custodyPath());
    const keychain = keychainMock(missing, [{ ...custody.public, revoked_at: null }]);
    await expect(privateKeys.run(makeCtx(keychain), ['wrap-first', '--session', SESSION, '--yes'])).rejects.toThrow();
    expect(keychain.putKeybag).toHaveBeenCalledTimes(1);
    expect(keychain.getKeybag).toHaveBeenCalledTimes(2);
  });

  it('refuses loudly over a non-empty current-epoch bag', async () => {
    const { custody } = ensurePrivateCustody(custodyPath());
    const other = private_.generateKeySet();
    const otherPublic = private_.keySetPublic(other);
    const uuid = sessionUuidBytes(SESSION);
    const sk = crypto.getRandomValues(new Uint8Array(32));
    const own = private_.wrapSessionKey(custody.keySet, custody.public.sig_kid, custody.public, uuid, 1, sk, 1);
    const rows = [
      { ...custody.public, key_set_id: '77777777-7777-4777-8777-777777777777', revoked_at: null },
      { ...otherPublic, key_set_id: '88888888-8888-4888-8888-888888888888', revoked_at: null },
    ];
    const keychain = keychainMock({ sessionId: SESSION, epoch: 1, enc_v: 2,
      enc_pk: private_.b64encode(private_.epochPkOf(sk)), stanzas: [own] }, rows);
    const ctx = makeCtx(keychain);
    await expect(privateKeys.run(ctx, ['wrap-first', '--session', SESSION, '--yes']))
      .rejects.toThrow(/current stanza|non-empty|refuses/i);
    expect(keychain.putKeybag).not.toHaveBeenCalled();
  });
});

describe('rotate', () => {
  it('mints the next-epoch keypair and uploads its pk with the re-key', async () => {
    const { custody } = ensurePrivateCustody(custodyPath());
    const uuid = sessionUuidBytes(SESSION);
    const key = private_.mintEpochKey();
    const own = private_.wrapSessionKey(custody.keySet, custody.public.sig_kid, custody.public, uuid, 1, key.sk, 1);
    const rows = [{ ...custody.public, key_set_id: '77777777-7777-4777-8777-777777777777', revoked_at: null }];
    const keychain = keychainMock({ sessionId: SESSION, epoch: 1, enc_v: 2, enc_pk: private_.b64encode(key.pk), stanzas: [own] }, rows);
    const ctx = makeCtx(keychain);
    await expect(privateKeys.run(ctx, [
      'rotate', '--session', SESSION, '--recipient', '77777777-7777-4777-8777-777777777777', '--yes',
    ])).resolves.not.toThrow();
    const [, epoch, body] = keychain.putKeybag.mock.calls[0] as [string, number, Record<string, unknown>];
    expect(epoch).toBe(2);
    expect(body.enc_v).toBe(2);
    expect(typeof body.enc_pk).toBe('string');
  });
});

describe('admission guidance', () => {
  it('explains when a creator can self-admit', () => {
    expect(PrivateNotAdmittedError, 'the honest not-admitted state still exists').toBeDefined();
    const message = new PrivateNotAdmittedError('no stanza for this key').message;
    expect(message).not.toContain('never admits itself');
    expect(message).toMatch(/create|creation|first/i);
  });
});

it('checks the exact signed private objective before sending a resume', async () => {
  const { custody } = ensurePrivateCustody(custodyPath());
  const rows = [{ ...custody.public, key_set_id: peerId, kind: 'cli', label: 'local', revoked_at: null }];
  const key = private_.mintEpochKey();
  const stanza = private_.wrapSessionKey(custody.keySet, custody.public.sig_kid, custody.public,
    sessionUuidBytes(SESSION), 1, key.sk, 1_700_000_000);
  const lane = PrivateChatLane.open(SESSION, custody, {
    sessionId: SESSION, epoch: 1, enc_v: 2, enc_pk: private_.b64encode(key.pk), stanzas: [stanza],
  }, rows);
  const goal = lane.sealGoal('ship', 0);
  const state = { sessionId: SESSION, goal, goalActive: false, private: true, stale: false, canEdit: true };
  const getSessionGoal = vi.fn().mockResolvedValue(state);
  const setSessionGoal = vi.fn().mockResolvedValue({ ...state, goalActive: true });
  const client = { sessions: { getSessionGoal, setSessionGoal } } as unknown as HyperCLI;
  for (const invalid of [{ ...goal, leg: { ...goal.leg, epoch: 2 } }, lane.sealPrompt('ship', 1)]) {
    getSessionGoal.mockResolvedValueOnce({ ...state, goal: invalid });
    await expect(conversationGoal(client, SESSION, { action: 'resume' }, lane)).rejects.toThrow();
    expect(setSessionGoal).not.toHaveBeenCalled();
  }
  const result = await conversationGoal(client, SESSION, { action: 'resume' }, lane);
  expect(setSessionGoal).toHaveBeenCalledWith(SESSION, goal, true, state);
  expect(result.payload).toEqual({ session_id: SESSION, goal: 'ship', status: 'active' });
});

describe('sender verification against the served roster', () => {
  it('resolves kid→row for signed rows and renders the reserved stream unsigned', async () => {
    const { custody } = ensurePrivateCustody(custodyPath());
    const rows = [{ ...custody.public, key_set_id: '77777777-7777-4777-8777-777777777777', kind: 'cli', label: 'laptop', revoked_at: null }];
    const uuid = sessionUuidBytes(SESSION);
    const key = private_.mintEpochKey();
    const stanza = private_.wrapSessionKey(custody.keySet, custody.public.sig_kid, custody.public,
      uuid, 1, key.sk, 1_700_000_000);
    const bag = { sessionId: SESSION, epoch: 1, enc_v: 2, enc_pk: private_.b64encode(key.pk), stanzas: [stanza] };
    const lane = PrivateChatLane.open(SESSION, custody, bag, rows);
    const codec = private_.getCodec(2);
    const sealed = codec.seal({ sk: key.sk, pk: key.pk }, {
      sessionUuid: uuid, wireSessionId: SESSION, epoch: 1,
      senderKid: custody.public.sig_kid, idx: 0,
      recordClass: private_.RecordClass.AgentUpdate,
      identity: { kind: 'agent_message_chunk' },
      signature: { kind: 'signed', sigSk: custody.keySet.sig_sk },
    }, new TextEncoder().encode(JSON.stringify({ sessionUpdate: 'agent_message_chunk', content: [] })));
    const opened = lane.decryptUpdate(sealed.leg, { enc: sealed.ciphertext, sessionUpdate: 'agent_message_chunk' });
    // The signed row surfaces the RESOLVED device (kid→row: kind, label),
    // never a bare kid.
    expect(opened.signed).toBe(true);
    expect(opened.sender).toEqual({ kind: 'cli', label: 'laptop', revoked: false });
    const update = { enc: sealed.ciphertext, sessionUpdate: 'agent_message_chunk' };
    expect(() => lane.decryptUpdate(sealed.leg, update)).toThrow();
    const delta = (epoch: number, idx: number, kind = 'agent_message_chunk') => codec.seal(key, {
      sessionUuid: uuid, wireSessionId: SESSION, epoch, senderKid: custody.public.sig_kid, idx,
      recordClass: private_.RecordClass.AgentUpdate, identity: { kind: 'agent_message_chunk' },
      signature: { kind: 'unsigned' },
    }, new TextEncoder().encode(JSON.stringify({ sessionUpdate: kind })));
    const read = (item: ReturnType<typeof delta>) => lane.decryptUpdate(item.leg, { ...update, enc: item.ciphertext });
    expect(() => read(delta(2, 1))).toThrow();
    expect(() => read(delta(1, 1, 'tool_call'))).toThrow();
    const next = delta(1, 1);
    expect(() => read({ ...next, ciphertext: 'AA' })).toThrow();
    expect(read(next).signed).toBe(false);
    expect(read(delta(1, 3)).gapped).toBe(true);
    // The Backend's reserved stream (a non-kid sender name) opens as an
    // unsigned row — never rendered as a verified sender.
    const reserved = codec.seal({ sk: key.sk, pk: key.pk }, {
      sessionUuid: uuid, wireSessionId: SESSION, epoch: 1,
      senderKid: 'backend0', idx: 1,
      recordClass: private_.RecordClass.AgentUpdate,
      identity: { kind: 'agent_message_chunk' },
      signature: { kind: 'unsigned' },
    }, new TextEncoder().encode(JSON.stringify({ sessionUpdate: 'agent_message_chunk', content: [] })));
    const backendRow = lane.decryptUpdate(reserved.leg, { enc: reserved.ciphertext, sessionUpdate: 'agent_message_chunk' });
    expect(backendRow.signed).toBe(false);
    expect(backendRow.sender).toBeUndefined();
  });

  it('never gates the Ed25519 check on current admission, and renders the honest states', async () => {
    // The consensus ruling: the signature check IS the verification;
    // admission is a RENDERING annotation (revocation deletes the
    // stanzas, so at-the-time admission is not reconstructible for
    // since-revoked senders by construction).
    const { custody } = ensurePrivateCustody(custodyPath());
    const holder = { ...custody.public, revoked_at: null };
    const sender = private_.generateKeySet();
    const senderPublic = private_.keySetPublic(sender);
    const uuid = sessionUuidBytes(SESSION);
    const key = private_.mintEpochKey();
    const stanza = private_.wrapSessionKey(custody.keySet, custody.public.sig_kid, custody.public,
      uuid, 1, key.sk, 1_700_000_000);
    const bag = { sessionId: SESSION, epoch: 1, enc_v: 2, enc_pk: private_.b64encode(key.pk), stanzas: [stanza] };
    const codec = private_.getCodec(2);
    const sealed = codec.seal({ sk: key.sk, pk: key.pk }, {
      sessionUuid: uuid, wireSessionId: SESSION, epoch: 1,
      senderKid: senderPublic.sig_kid, idx: 0,
      recordClass: private_.RecordClass.AgentUpdate,
      identity: { kind: 'agent_message_chunk' },
      signature: { kind: 'signed', sigSk: sender.sig_sk },
    }, new TextEncoder().encode(JSON.stringify({ sessionUpdate: 'agent_message_chunk', content: [] })));

    // A since-REVOKED signer: the row serves (revoked rows retain their
    // public halves read-only), the kid recheck holds, the signature
    // VERIFIES (never gated on current admission), and the rendering
    // says "signed by a since-revoked key".
    const revokedRow = { ...senderPublic, key_set_id: '77777777-7777-4777-8777-777777777777',
      kind: 'cli', label: 'old laptop', revoked_at: '2026-12-01T00:00:00Z' };
    const revokedLane = PrivateChatLane.open(SESSION, custody, bag, [holder, revokedRow]);
    const verified = revokedLane.decryptUpdate(sealed.leg, { enc: sealed.ciphertext, sessionUpdate: 'agent_message_chunk' });
    expect(verified.signed).toBe(true);
    expect(verified.sender).toEqual({ kind: 'cli', label: 'old laptop', revoked: true });

    // An UNRESOLVABLE kid fails LOUD — "unverified, unknown signer" —
    // never a silent skip (it is the forgery signal the feature exists
    // to surface).
    const strangerLane = PrivateChatLane.open(SESSION, custody, bag, [holder]);
    const stranger = strangerLane.decryptUpdate(sealed.leg, { enc: sealed.ciphertext, sessionUpdate: 'agent_message_chunk' });
    expect(stranger.signed).toBe(false);
    expect(stranger.unresolved).toBe(true);

    // A kid whose declared row does not recompute from the served pk
    // (the valid() discipline: never trust a row's declared kid) is
    // untrusted, never rendered as the named device.
    const mismatchedRow = { ...senderPublic, key_set_id: '88888888-8888-4888-8888-888888888888',
      kind: 'cli', label: 'impostor', revoked_at: null, sig_pk: private_.b64encode(crypto.getRandomValues(new Uint8Array(32))) };
    const mismatchLane = PrivateChatLane.open(SESSION, custody, bag, [holder, mismatchedRow]);
    const mismatched = mismatchLane.decryptUpdate(sealed.leg, { enc: sealed.ciphertext, sessionUpdate: 'agent_message_chunk' });
    expect(mismatched.signed).toBe(false);
    expect(mismatched.unresolved).toBe(true);
  });
});
