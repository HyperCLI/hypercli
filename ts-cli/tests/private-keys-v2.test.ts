/**
 * The v2 red batch for `hyper private-keys` (RED on the current code):
 * the CLI becomes a FULL member — the wrap-first verb (mint the
 * per-(session,epoch) keypair on key_missing, upload the epoch pk, wrap
 * the session sk for self), the creation-capable copy (the "CLI never
 * admits itself" era ends: a capable creator self-admits at creation),
 * and the rotate/upload port (every new-epoch write carries the pk).
 *
 * Mock seam: the same vi.fn keychain the account suite uses — nothing
 * touches the network.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { private_, type HyperCLI } from '@hypercli.com/sdk';
import * as privateKeys from '../src/commands/private-keys.js';
import {
  PrivateChatLane,
  ensurePrivateCustody,
  PrivateNotAdmittedError,
  sessionUuidBytes,
} from '../src/core/private-sessions.js';
import { createOutput } from '../src/core/output.js';
import type { CommandContext } from '../src/core/types.js';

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

function keychainMock(bag: unknown, rows: unknown[]) {
  return {
    auditView: vi.fn(async () => ({ key_sets: rows })),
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

describe('the wrap-first verb (the first wrap under B11\'s bootstrap allowance)', () => {
  it('mints the epoch keypair, uploads the pk, and self-wraps in one flow', async () => {
    const { custody } = ensurePrivateCustody(custodyPath());
    const rows = [{ ...custody.public, key_set_id: '77777777-7777-4777-8777-777777777777', revoked_at: null }];
    const keychain = keychainMock({ sessionId: SESSION, state: 'key_missing', epoch: 1 }, rows);
    const ctx = makeCtx(keychain);
    const run = (...args: string[]) => privateKeys.run(ctx, args);

    await expect(run('wrap-first', '--session', SESSION, '--yes')).resolves.not.toThrow();
    expect(keychain.putKeybag).toHaveBeenCalledTimes(1);
    const [calledSession, epoch, body] = keychain.putKeybag.mock.calls[0] as [string, number, Record<string, unknown>];
    expect(calledSession).toBe(SESSION);
    expect(epoch).toBe(1);
    expect(body.enc_v).toBe(2);
    expect(typeof body.enc_pk).toBe('string');
    // The self-wrap: a stanza addressed to this custody's wrap_kid.
    const stanzas = body.stanzas as Array<{ recipient_kid: string }>;
    expect(stanzas.some(stanza => stanza.recipient_kid === custody.public.wrap_kid)).toBe(true);
    // And the minted pk is the pair of the wrapped sk: the CLI confirms
    // the pk↔sk check before reporting success.
    const pk = private_.b64decode(body.enc_pk as string);
    const stanza = stanzas.find(row => row.recipient_kid === custody.public.wrap_kid) as private_.Stanza;
    const uuid = sessionUuidBytes(SESSION);
    const sk = private_.unwrapSessionKey(stanza, custody.keySet, uuid, 1);
    expect(private_.epochPkOf(sk)).toEqual(pk);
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
    const keychain = keychainMock({ sessionId: SESSION, epoch: 1, enc_v: 2, stanzas: [own] }, rows);
    const ctx = makeCtx(keychain);
    await expect(privateKeys.run(ctx, ['wrap-first', '--session', SESSION, '--yes']))
      .rejects.toThrow(/current stanza|non-empty|refuses/i);
    expect(keychain.putKeybag).not.toHaveBeenCalled();
  });
});

describe('the rotate port', () => {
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

describe('the creation-capable copy', () => {
  it('ends the "CLI never admits itself" era', () => {
    expect(PrivateNotAdmittedError, 'the honest not-admitted state still exists').toBeDefined();
    const message = new PrivateNotAdmittedError('no stanza for this key').message;
    expect(message).not.toContain('never admits itself');
    expect(message).toMatch(/create|creation|first/i);
  });
});

describe('the verify lane surfaces the resolved sender (the signature-resolution ruling)', () => {
  // The v2 lane shape: PrivateChatLane.open(sessionId, custody, bag,
  // roster) — the roster (the audit view's rows) is the sender-resolution
  // lane the signed rows verify against. On the current code the factory
  // takes three arguments and the v2 record codecs do not exist: that
  // missing-API failure is the legitimate red shape for this block.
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
    const uuid = sessionUuidBytes(SESSION);
    const key = private_.mintEpochKey();
    const stanza = private_.wrapSessionKey(custody.keySet, custody.public.sig_kid, custody.public,
      uuid, 1, key.sk, 1_700_000_000);
    const bag = { sessionId: SESSION, epoch: 1, enc_v: 2, enc_pk: private_.b64encode(key.pk), stanzas: [stanza] };
    const codec = private_.getCodec(2);
    const sealed = codec.seal({ sk: key.sk, pk: key.pk }, {
      sessionUuid: uuid, wireSessionId: SESSION, epoch: 1,
      senderKid: custody.public.sig_kid, idx: 0,
      recordClass: private_.RecordClass.AgentUpdate,
      identity: { kind: 'agent_message_chunk' },
      signature: { kind: 'signed', sigSk: custody.keySet.sig_sk },
    }, new TextEncoder().encode(JSON.stringify({ sessionUpdate: 'agent_message_chunk', content: [] })));

    // A since-REVOKED signer: the row serves (revoked rows retain their
    // public halves read-only), the kid recheck holds, the signature
    // VERIFIES (never gated on current admission), and the rendering
    // says "signed by a since-revoked key".
    const revokedRow = { ...custody.public, key_set_id: '77777777-7777-4777-8777-777777777777',
      kind: 'cli', label: 'old laptop', revoked_at: '2026-12-01T00:00:00Z' };
    const revokedLane = PrivateChatLane.open(SESSION, custody, bag, [revokedRow]);
    const verified = revokedLane.decryptUpdate(sealed.leg, { enc: sealed.ciphertext, sessionUpdate: 'agent_message_chunk' });
    expect(verified.signed).toBe(true);
    expect(verified.sender).toEqual({ kind: 'cli', label: 'old laptop', revoked: true });

    // An UNRESOLVABLE kid fails LOUD — "unverified, unknown signer" —
    // never a silent skip (it is the forgery signal the feature exists
    // to surface).
    const strangerLane = PrivateChatLane.open(SESSION, custody, bag, []);
    const stranger = strangerLane.decryptUpdate(sealed.leg, { enc: sealed.ciphertext, sessionUpdate: 'agent_message_chunk' });
    expect(stranger.signed).toBe(false);
    expect(stranger.unresolved).toBe(true);

    // A kid whose declared row does not recompute from the served pk
    // (the valid() discipline: never trust a row's declared kid) is
    // untrusted, never rendered as the named device.
    const mismatchedRow = { ...custody.public, key_set_id: '88888888-8888-4888-8888-888888888888',
      kind: 'cli', label: 'impostor', revoked_at: null, sig_pk: private_.b64encode(crypto.getRandomValues(new Uint8Array(32))) };
    const mismatchLane = PrivateChatLane.open(SESSION, custody, bag, [mismatchedRow]);
    const mismatched = mismatchLane.decryptUpdate(sealed.leg, { enc: sealed.ciphertext, sessionUpdate: 'agent_message_chunk' });
    expect(mismatched.signed).toBe(false);
    expect(mismatched.unresolved).toBe(true);
  });
});
