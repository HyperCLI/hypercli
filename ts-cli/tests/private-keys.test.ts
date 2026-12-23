/**
 * Tests for `hyper private-keys register` (087): the CLI-home custody
 * ($HYPER_HOME/private-keys.json, 0600), the kind='cli' registration with a
 * verifiable proof of possession, and the honest non-admitted state.
 *
 * Mock seam: CommandContext.client is an injectable lazy factory whose
 * keychain.register is a vi.fn — nothing touches the network.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APIError, private_, type HyperCLI, type KeychainRegisterOptions, type KeychainRegisterResult } from '@hypercli.com/sdk';
import * as privateKeys from '../src/commands/private-keys.js';
import { CliError } from '../src/core/errors.js';
import { createOutput } from '../src/core/output.js';
import { ensurePrivateCustody, sessionUuidBytes } from '../src/core/private-sessions.js';
import type { CommandContext } from '../src/core/types.js';

let stdoutChunks: string[];
let stderrChunks: string[];
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let home: string;

const stdout = () => stdoutChunks.join('');
const stderr = () => stderrChunks.join('');
const custodyPath = () => join(home, 'private-keys.json');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hyper-private-keys-'));
  vi.stubEnv('HYPER_HOME', home);
  stdoutChunks = [];
  stderrChunks = [];
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof stdoutSpy;
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof stderrSpy;
});

afterEach(() => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function makeCtx(register: ReturnType<typeof vi.fn>): { ctx: CommandContext; clientFactory: ReturnType<typeof vi.fn> } {
  const client = { keychain: { register } } as unknown as HyperCLI;
  const clientFactory = vi.fn(async () => client);
  return { ctx: { client: clientFactory, output: createOutput('json'), format: 'json' as const }, clientFactory };
}

const REGISTER_OK: KeychainRegisterResult = {
  key_set_id: '77777777-7777-4777-8777-777777777777',
  generation: 1,
  p0: false,
  p0_generation: 0,
  superseded: [],
};

describe('private-keys account and session operations', () => {
  const session = '11111111-1111-4111-8111-111111111111';
  const ownerId = REGISTER_OK.key_set_id;
  const otherId = '22222222-2222-4222-8222-222222222222';
  const uuid = sessionUuidBytes(session);

  function fixture() {
    const { custody } = ensurePrivateCustody(custodyPath());
    const other = private_.generateKeySet();
    const applicant = private_.keySetPublic(other);
    const rows = [
      { ...custody.public, key_set_id: ownerId, revoked_at: null },
      { ...applicant, key_set_id: otherId, revoked_at: null },
    ];
    const epochKey = private_.mintEpochKey();
    const sk = epochKey.sk;
    const own = private_.wrapSessionKey(custody.keySet, custody.public.sig_kid, custody.public, uuid, 1, sk, 1);
    const bag = { sessionId: session, epoch: 1, enc_v: 2,
                  enc_pk: private_.b64encode(epochKey.pk), stanzas: [own] };
    const keychain = {
      auditView: vi.fn(async () => ({ key_sets: rows })),
      getKeybag: vi.fn(async () => bag),
      putKeybag: vi.fn(async (_id: string, epoch: number, _body: { stanzas: Omit<private_.Stanza, 'wrapped_at'>[] }) => ({ stored: true, epoch })),
      recordPairing: vi.fn(async () => ({ pairing_id: session, consumed: false })),
      requestHeal: vi.fn(async () => ({ session_id: session, asker_sig_kid: custody.public.sig_kid, refreshed: false })),
      revoke: vi.fn(),
    };
    const ctx = makeCtx(vi.fn()).ctx;
    ctx.client = async () => ({ keychain } as unknown as HyperCLI);
    const run = (...args: string[]) => privateKeys.run(ctx, args);
    return { ctx, run, custody, other, applicant, sk, bag, keychain, rows };
  }

  it('records only the confirmed signed pairing file and keeps the ceremony out of output', async () => {
    const { run, applicant, custody, keychain } = fixture();
    const file = join(home, 'admission.json');
    const body = { pairing_id: session, applicant, admitter_sig_kid: custody.public.sig_kid,
      admission_sig: 'signature', sas_code: 'ABCD-1234' };
    writeFileSync(file, JSON.stringify(body));
    await expect(run('authorize', '--file', file)).rejects.toThrow('--yes');
    writeFileSync(file, JSON.stringify({ ...body, applicant: { ...applicant, sig_sk: 'secret' } }));
    await expect(run('authorize', '--file', file, '--yes')).rejects.toThrow('signed pairing');
    expect(keychain.recordPairing).not.toHaveBeenCalled();
    writeFileSync(file, JSON.stringify(body));
    await run('authorize', '--file', file, '--yes');
    expect(keychain.recordPairing).toHaveBeenCalledWith(body);
    expect(JSON.parse(stdout())).toEqual({ pairing_id: session, consumed: false });
  });

  it('reports a consumed pairing without directing the user to register again', async () => {
    const { ctx, applicant, custody, keychain } = fixture();
    const file = join(home, 'admission.json');
    writeFileSync(file, JSON.stringify({ pairing_id: session, applicant, admitter_sig_kid: custody.public.sig_kid,
      admission_sig: 'signature', sas_code: 'ABCD-1234' }));
    keychain.recordPairing.mockResolvedValueOnce({ pairing_id: session, consumed: true });
    await privateKeys.run({ ...ctx, output: createOutput('table'), format: 'table' }, ['authorize', '--file', file, '--yes']);
    expect(stdout()).toContain('already consumed');
    expect(stdout()).not.toMatch(/register/i);
  });

  it('opens a supplied bag and reports only the confirmed public key and epoch', async () => {
    const { run, bag } = fixture();
    await run('open', '--session', session.replaceAll('-', ''), '--bag', JSON.stringify(bag));
    expect(JSON.parse(stdout())).toEqual({ epoch: 1, enc_pk: bag.enc_pk });
  });

  describe.each(['open', 'admit', 'rotate'])('%s epoch confirmation', verb => {
    it.each(['missing', 'empty', 'padded', 'short', 'mismatch', 'non-string'])('rejects a %s public key before output or write', async fault => {
      const { run, bag, keychain } = fixture();
      const invalid: Record<string, unknown> = {
        missing: undefined, empty: '', padded: `${bag.enc_pk}=`, short: 'AQ',
        mismatch: private_.b64encode(private_.mintEpochKey().pk), 'non-string': [bag.enc_pk],
      };
      Object.assign(bag, { enc_pk: invalid[fault] });
      const args = verb === 'open' ? ['--session', session.replaceAll('-', ''), '--bag', JSON.stringify(bag)]
        : verb === 'admit' ? ['--session', session, '--key-set', otherId]
        : ['--session', session, '--recipient', ownerId, '--yes'];
      await expect(run(verb, ...args)).rejects.toThrow();
      expect(keychain.putKeybag).not.toHaveBeenCalled();
      expect(stdout()).toBe('');
    });
  });

  describe.each(['admit', 'rotate'])('%s current bag', verb => {
    it.each([{ sessionId: otherId }, { epoch: '1' }, { epoch: 2 ** 32 + 1 },
      { state: 'key_missing' }, { state: 'unknown' }, { enc_v: undefined }])('refuses %j before writing', async patch => {
      const { run, bag, keychain } = fixture();
      Object.assign(bag, patch);
      const args = verb === 'admit' ? ['--key-set', otherId] : ['--recipient', ownerId, '--yes'];
      await expect(run(verb, '--session', session, ...args)).rejects.toThrow();
      expect(keychain.putKeybag).not.toHaveBeenCalled();
      expect(stdout()).toBe('');
    });
  });

  it.each([false, true])('adds only the selected wrap, preserving the epoch and key (explicit --yes: %s)', async explicit => {
    const { run, keychain, other, sk, custody, applicant } = fixture();
    await run('admit', '--session', session, '--key-set', otherId, ...(explicit ? ['--yes'] : []));
    expect(keychain.putKeybag).toHaveBeenCalledTimes(1);
    const [sid, epoch, body] = keychain.putKeybag.mock.calls[0];
    expect([sid, epoch, body.stanzas.length]).toEqual([session, 1, 1]);
    expect(body).not.toHaveProperty('enc_pk');
    expect(body.stanzas[0]).not.toHaveProperty('wrapped_at');
    const stanza = { ...body.stanzas[0], wrapped_at: 1 };
    private_.verifyStanza(private_.b64decode(custody.public.sig_pk), uuid, epoch, private_.b64decode(applicant.wrap_kid), stanza);
    expect(private_.unwrapSessionKey(stanza, other, uuid, epoch)).toEqual(sk);
    expect(stdout()).not.toContain(stanza.ct);
    expect(stdout()).not.toContain(private_.b64encode(sk));
  });

  it('rotates to a fresh epoch keypair for exactly the selected holders', async () => {
    const { run, keychain, custody, sk, bag, other, applicant } = fixture();
    bag.stanzas.push(private_.wrapSessionKey(custody.keySet, custody.public.sig_kid, applicant, uuid, 1, sk, 1));
    await run('rotate', '--session', session, '--recipient', ownerId, '--recipient', otherId, '--yes');
    const [sid, epoch, body] = keychain.putKeybag.mock.calls[0];
    expect([sid, epoch, body.stanzas.length]).toEqual([session, 2, 2]);
    expect(typeof body.enc_pk).toBe('string');
    const opened = body.stanzas.map((s: private_.Stanza, i: number) =>
      private_.unwrapSessionKey({ ...s, wrapped_at: 1 } as private_.Stanza, [custody.keySet, other][i], uuid, epoch));
    expect(opened[0]).not.toEqual(sk);
    expect(opened[1]).toEqual(opened[0]);
    // The uploaded pk is the pair of the wrapped sk (the pk<->sk check).
    expect(private_.epochPkOf(opened[0])).toEqual(private_.b64decode(body.enc_pk));
    expect(stdout()).not.toContain(private_.b64encode(opened[0]));
  });

  it('refuses missing, duplicate, implicit, revoked and unconfirmed targets before writing', async () => {
    const { run, keychain, bag, rows } = fixture();
    await expect(run('rotate', '--session', session, '--recipient', ownerId)).rejects.toThrow('--yes');
    await expect(run('rotate', '--session', session, '--yes')).rejects.toThrow('--recipient');
    await expect(run('admit', '--session', session, '--key-set', ownerId, '--key-set', otherId)).rejects.toThrow('only once');
    await expect(run('rotate', '--session', session, '--recipient', otherId, '--yes')).rejects.toThrow('own');
    await expect(run('rotate', '--session', session, '--recipient', ownerId, '--recipient', ownerId, '--yes')).rejects.toThrow('duplicate');
    await expect(run('admit', '--session', session, '--key-set', ownerId)).rejects.toThrow('already');
    await expect(run('admit', '--session', session, '--key-set', session)).rejects.toThrow('active');
    Object.assign(rows[1], { revoked_at: '2026-03-01' });
    await expect(run('admit', '--session', session, '--key-set', otherId)).rejects.toThrow('active');
    bag.stanzas = [];
    await expect(run('admit', '--session', session, '--key-set', ownerId)).rejects.toThrow('current');
    expect(keychain.putKeybag).not.toHaveBeenCalled();
  });

  it('does not report success or print payloads when the registry refuses a write', async () => {
    const { run, keychain } = fixture();
    keychain.putKeybag.mockResolvedValueOnce({ stored: false, epoch: 1 })
      .mockRejectedValueOnce(new APIError(409, 'sensitive body'));
    const admit = () => run('admit', '--session', session, '--key-set', otherId);
    await expect(admit()).rejects.toThrow('did not confirm');
    await expect(admit()).rejects.toThrow(/^private-keys admit failed \(HTTP 409\)$/);
    expect(stdout() + stderr()).toBe('');
  });

  it('requests a heal as the local device and revokes only by confirmed exact ID', async () => {
    const { run, keychain, custody } = fixture();
    await run('heal', '--session', session);
    expect(keychain.requestHeal).toHaveBeenCalledWith(session, custody.public.sig_kid);
    await expect(run('revoke', '--key-set', otherId)).rejects.toThrow('--yes');
    await expect(run('revoke', '--key-set', 'prefix', '--yes')).rejects.toThrow('UUID');
    expect(keychain.revoke).not.toHaveBeenCalled();
    await run('revoke', '--key-set', otherId, '--yes');
    expect(keychain.revoke).toHaveBeenCalledWith(otherId);
    expect(keychain.putKeybag).not.toHaveBeenCalled();
  });
});

describe('hyper private-keys register', () => {
  it('mints the CLI-home custody (0600) and registers kind=cli with a verifiable PoP', async () => {
    const register = vi.fn(async () => structuredClone(REGISTER_OK));
    const { ctx } = makeCtx(register);

    await privateKeys.run(ctx, ['register', '--label', 'laptop']);

    // The custody file: $HYPER_HOME/private-keys.json, mode 0600, the pinned shape.
    expect(existsSync(custodyPath())).toBe(true);
    const record = JSON.parse(readFileSync(custodyPath(), 'utf8')) as {
      version: number; sig_sk: string; wrap_sk: string; public: { sig_kid: string; sig_pk: string; wrap_kid: string; wrap_pk: string };
    };
    expect(record.version).toBe(1);
    expect((statSync(custodyPath()).mode & 0o777)).toBe(0o600);

    expect(register).toHaveBeenCalledTimes(1);
    const body = register.mock.calls[0][0] as KeychainRegisterOptions;
    expect(body.kind).toBe('cli');
    expect(body.label).toBe('laptop');
    expect(body.sig_kid).toBe(record.public.sig_kid);
    expect(body.wrap_kid).toBe(record.public.wrap_kid);
    // The PoP opens under the registered sig_pk (the backend's verify path).
    const message = private_.popMessage(private_.b64decode(body.sig_pk), private_.b64decode(body.wrap_pk));
    expect(private_.verifyStrict(private_.b64decode(body.sig_pk), private_.b64decode(body.admission_sig), message)).toBe(true);

    // The honest state: registered is NOT admitted.
    const payload = JSON.parse(stdout()) as { registered: boolean; admitted: boolean; key_set_id: string };
    expect(payload.registered).toBe(true);
    expect(payload.admitted).toBe(false);
    expect(payload.key_set_id).toBe(REGISTER_OK.key_set_id);
  });

  it('reuses the existing custody instead of re-minting', async () => {
    const keySet = private_.generateKeySet();
    const existing = {
      version: 1,
      sig_sk: private_.b64encode(keySet.sig_sk),
      wrap_sk: private_.b64encode(keySet.wrap_sk),
      view: { members: [], p0_generation: 0 },
      public: private_.keySetPublic(keySet),
    };
    writeFileSync(custodyPath(), JSON.stringify(existing, null, 2) + '\n', { mode: 0o600 });

    const register = vi.fn(async () => structuredClone(REGISTER_OK));
    const { ctx } = makeCtx(register);
    await privateKeys.run(ctx, ['register']);

    expect(stderr()).not.toContain('minted key set');
    const body = register.mock.calls[0][0] as KeychainRegisterOptions;
    expect(body.sig_kid).toBe(existing.public.sig_kid);
  });

  it('surfaces a refused registration as a CliError without hiding the status', async () => {
    const register = vi.fn(async () => {
      throw new APIError(409, 'Key set already registered');
    });
    const { ctx } = makeCtx(register);

    await expect(privateKeys.run(ctx, ['register'])).rejects.toBeInstanceOf(CliError);
    // The custody still exists (0600) — a refused registration is not a
    // lifecycle event for the local material.
    expect(existsSync(custodyPath())).toBe(true);
  });

  it('rejects a malformed --pairing-id before any request', async () => {
    const register = vi.fn();
    const { ctx, clientFactory } = makeCtx(register);
    await expect(privateKeys.run(ctx, ['register', '--pairing-id', 'not-a-uuid']))
      .rejects.toThrow('--pairing-id must be a UUID');
    expect(clientFactory).not.toHaveBeenCalled();
  });
});
