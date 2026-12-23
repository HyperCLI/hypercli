/**
 * Tests for `hyper private register` (087): the CLI-home custody
 * ($HYPER_HOME/private-keys.json, 0600), the kind='cli' registration with a
 * verifiable proof of possession, and the honest non-admitted state.
 *
 * Mock seam: CommandContext.client is an injectable lazy factory whose
 * keychain.register is a vi.fn — nothing touches the network.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APIError, private_, type HyperCLI, type KeychainRegisterOptions, type KeychainRegisterResult } from '@hypercli.com/sdk';
import * as privateKeys from '../src/commands/private.js';
import { CliError } from '../src/core/errors.js';
import { createOutput } from '../src/core/output.js';
import * as sessions from '../src/core/private-sessions.js';
import type { CommandContext } from '../src/core/types.js';
import { account, approval, audit } from './private-audit.js';

const { ensurePrivateCustody, sessionUuidBytes } = sessions;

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

describe('automatic enrollment', () => {
  const expires_at = new Date(Date.now() + 600000).toISOString();
  const events = () => stdout().trim().split('\n').map(line => JSON.parse(line));
  const cli = (keychain: object, ...args: string[]) => privateKeys.run({
    ...makeCtx(vi.fn()).ctx, client: async () => ({ keychain } as unknown as HyperCLI),
  }, [...args, '--json']);

  it.each(['8087', '8088'])('dismisses %s by ID once without local custody', async profile => {
    const pairing_id = `aaaaaaaa-bbbb-${profile}-8ddd-eeeeeeeeeeee`;
    const dismissPairingIntent = vi.fn().mockResolvedValue({ pairing_id });
    await cli({ dismissPairingIntent }, 'dismiss', pairing_id.toUpperCase());
    expect(dismissPairingIntent.mock.calls).toEqual([[pairing_id]]);
    expect(events()).toEqual([{ event: 'pairing_dismissed', pairing_id }]);
    expect(existsSync(custodyPath())).toBe(false);
  });

  it('refuses invalid dismissal selectors and reports an uncertain write without retrying', async () => {
    const id = 'aaaaaaaa-bbbb-8087-8ddd-eeeeeeeeeeee';
    const dismissPairingIntent = vi.fn().mockRejectedValue(new Error('sensitive body'));
    for (const args of [[], [id, id], [id.replace('8087', '4087')], ['invalid']]) {
      await expect(cli({ dismissPairingIntent }, 'dismiss', ...args)).rejects.toThrow();
    }
    expect(dismissPairingIntent).not.toHaveBeenCalled();
    await expect(cli({ dismissPairingIntent }, 'dismiss', id)).rejects.toThrow(/unconfirmed/i);
    expect(dismissPairingIntent).toHaveBeenCalledOnce();
    expect(stdout()).toBe('');
    expect(existsSync(custodyPath())).toBe(false);
  });

  it.each(['cli', 'app', 'pristine', 'reset during pairing', 'unconsumed', 'account', 'unsigned', 'foreign', 'generation',
    'write failed', 'custody changed', 'recovery changed'])('pins only the verified approving identity: %s', async mode => {
    if (['write failed', 'custody changed', 'recovery changed'].includes(mode)) {
      const local = sessions.pairingCustody(true);
      vi.spyOn(sessions, 'pairingCustody').mockImplementationOnce(() => ({ ...local, pin() {
        if (mode === 'custody changed') writeFileSync(local.path, '{}');
        throw new Error('simulated private write error');
      } }));
    }
    const side = private_.pairingSide();
    const signingKey = private_.generateKeySet();
    const signer = { ...private_.keySetPublic(signingKey), kind: mode === 'app' ? 'app' : 'cli',
      revoked_at: null, key_set_id: account, runner_id: null, p0: false };
    let pairing_id: string, code: string, applicant: private_.KeySetPublic, label: string;
    let polls = 0, registered = false;
    const keychain = {
      auditView: async () => {
        if (!registered && ['pristine', 'reset during pairing'].includes(mode)) return { ...audit([]), generations: [] };
        if (!registered) return audit([signer]);
        const row = approval(signingKey, applicant, pairing_id, private_.sasDigits(code));
        if (mode === 'unsigned') Object.assign(row, { admission_sig: null });
        if (mode === 'unconsumed') Object.assign(row, { consumed_at: null });
        const keys = [signer, { ...applicant, key_set_id: REGISTER_OK.key_set_id, label }];
        const view = audit(mode === 'recovery changed' ? [...keys,
          { ...private_.keySetPublic(private_.generateKeySet()), kind: 'recovery', p0: true, p0_generation: 1 }] : keys, [row]);
        if (mode === 'foreign') view.account = crypto.randomUUID();
        if (mode === 'reset during pairing') view.generations[0].generation = 2;
        if (mode === 'generation') {
          view.generations[0].uid = crypto.randomUUID();
          for (const key of view.key_sets) key.generation_uid = view.generations[0].uid;
        }
        return view;
      },
      announcePairing: async (body: any) => {
        expect(Object.keys(body).sort()).toEqual(['exchange_line', 'label', 'pairing_id']);
        ({ pairing_id, label } = body);
        expect(pairing_id.split('-')[2]).toBe('8088');
        applicant = body.exchange_line.key_set;
        code = private_.ceremonySas(side, true, sessionUuidBytes(pairing_id), JSON.stringify(body.exchange_line));
        return { pairing_id, refreshed: false, expires_at };
      },
      pairingStatus: async () => ++polls === 1
        ? { pairing_id, account, applicant, response: JSON.parse(private_.exchangeLine(side)) }
        : { pairing_id, account: mode === 'account' ? REGISTER_OK.key_set_id : account, applicant,
            sas_digits: private_.sasDigits(code), runner_id: null, consumed: false },
      register: vi.fn(async (body: any) => {
        expect(body).toEqual({ ...applicant, label, kind: 'cli', pairing_id,
          admission_sig: private_.signProofOfPossession(ensurePrivateCustody(custodyPath()).custody.keySet) });
        registered = true;
        return mode === 'reset during pairing' ? { ...REGISTER_OK, generation: 2 } : REGISTER_OK;
      }),
    };
    const result = cli(keychain, 'pair');
    if (mode === 'write failed') {
      await result;
      expect(events().at(-1)).toEqual({ event: 'cli_paired', key_set_id: REGISTER_OK.key_set_id });
      expect(JSON.parse(readFileSync(custodyPath(), 'utf8')).view.members).toEqual([]);
      expect(stderr()).toContain('could not save');
      expect(stderr()).not.toContain('simulated');
      return;
    }
    if (!['cli', 'app', 'pristine'].includes(mode)) {
      await expect(result).rejects.toThrow();
      expect(registered).toBe(mode !== 'account');
      expect(stdout()).not.toContain('cli_paired');
      if (mode !== 'custody changed') expect(JSON.parse(readFileSync(custodyPath(), 'utf8')).view.members).toEqual([]);
    } else {
      await result;
      expect(events()).toEqual([{ event: 'pairing_pending', pairing_id: pairing_id! },
        { event: 'pairing_code', code: code! }, { event: 'cli_paired', key_set_id: REGISTER_OK.key_set_id }]);
      expect(JSON.parse(readFileSync(custodyPath(), 'utf8')).view.members).toEqual([signer.sig_kid]);
    }
    expect(stderr()).toBe('');
  }, 10000);

  it('lists only automatic requests without reading or minting custody', async () => {
    const ids = ['8087','8088','4000'].map(tag => `aaaaaaaa-bbbb-${tag}-8ddd-eeeeeeeeeeee`);
    const pairing_intents = ids.map(pairing_id => ({ pairing_id, label: 'device', expires_at }));
    await cli({ auditView: async () => ({ ...audit([]), pairing_intents }) }, 'requests');
    expect(JSON.parse(stdout()).map((r: any) => r.pairing_id)).toEqual(ids.slice(0, 2));
    expect(existsSync(custodyPath())).toBe(false);
  });

  it.each(['8087', '8088', 'wrong', 'changed', 'first', 'app', 'missing', 'answered'])('approves only after terminal comparison: %s', async mode => {
    let owner = ['first', 'missing', 'answered'].includes(mode) ? undefined : ensurePrivateCustody(custodyPath()).custody;
    const pairing_id = `aaaaaaaa-bbbb-${mode === '8087' ? '8087' : '8088'}-8ddd-eeeeeeeeeeee`;
    const applicant = private_.keySetPublic(private_.generateKeySet());
    const side = private_.pairingSide();
    const exchange_line = JSON.parse(private_.exchangeLine(side, applicant));
    const intent = { pairing_id, exchange_line, expires_at, label: 'applicant' };
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
    const descriptor = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    let response: any = null, code = '';
    const keychain = {
      auditView: async () => ({ ...audit(owner ? [{ ...owner.public, kind: mode === 'app' ? 'app' : 'cli', key_set_id: account }]
        : mode === 'missing' ? [applicant] : []), pairing_intents: [intent] }),
      register: vi.fn(async (options: any) => {
        expect(mode).toBe('first');
        owner = sessions.readCustody(custodyPath());
        expect(options).toMatchObject({ first_use: true, kind: 'cli', ...owner.public });
        return { ...REGISTER_OK, key_set_id: account };
      }),
      pairingStatus: async () => ({ account: response && mode === 'changed' ? REGISTER_OK.key_set_id : account,
        pairing_id, applicant, response: mode === 'answered' ? {} : response }),
      replyToPairing: async (id: string, body: any) => {
        expect(owner).toBeDefined();
        expect(id).toBe(pairing_id);
        expect(body.applicant).toEqual(exchange_line);
        response = body.response;
        code = private_.ceremonySas(side, false, sessionUuidBytes(id), JSON.stringify(response));
        setImmediate(() => input.write((mode === 'wrong' ? 'invalid' : code) + '\n'));
        return { pairing_id };
      },
      recordPairing: vi.fn(async () => ({ pairing_id, consumed: false })),
    };
    Object.defineProperty(process, 'stdin', { configurable: true, value: input });
    try {
      const result = cli(keychain, 'approve', pairing_id);
      if (mode === 'missing' || mode === 'answered') {
        await expect(result).rejects.toThrow();
        expect(existsSync(custodyPath())).toBe(false);
        expect(response).toBeNull();
        return;
      }
      if (mode === 'wrong' || mode === 'changed') {
        await expect(result).rejects.toThrow();
        expect(keychain.recordPairing).not.toHaveBeenCalled();
      } else {
        await result;
        expect(events()).toEqual([{ event: 'awaiting_pin', pairing_id },
          { event: 'pairing_approved', pairing_id, consumed: false }]);
        const message = private_.admissionMessage(sessionUuidBytes(pairing_id), private_.sasDigits(code),
          private_.b64decode(applicant.sig_pk), private_.b64decode(applicant.wrap_pk));
        expect(keychain.recordPairing).toHaveBeenCalledWith({ pairing_id, applicant, sas_code: code,
          admitter_sig_kid: owner!.public.sig_kid, admission_sig: private_.b64encode(private_.sign(owner!.keySet.sig_sk, message)) });
      }
      expect(code).not.toBe('');
      expect(stdout() + stderr()).not.toContain(code);
    } finally {
      Object.defineProperty(process, 'stdin', descriptor);
    }
  });
});

describe('private account and session operations', () => {
  const session = '11111111-1111-4111-8111-111111111111';
  const ownerId = REGISTER_OK.key_set_id;
  const otherId = 'abcd2222-2222-4222-8222-222222222222';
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
      auditView: vi.fn(async () => audit(rows)),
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

  it.each(['incoming', 'outgoing', 'missing', 'changed', 'pending', 'revoked'])(
    'checks the current foreign wrapper before rotation with empty pins: %s', async mode => {
      const { run, custody, other, applicant, sk, bag, keychain, rows } = fixture();
      bag.stanzas = [private_.wrapSessionKey(other, applicant.sig_kid, custody.public, uuid, 1, sk, 1)];
      const row = mode === 'incoming' ? approval(other, custody.public) : approval(custody.keySet, applicant);
      if (mode === 'changed') row.admission_sig = private_.signProofOfPossession(other);
      if (mode === 'pending') Object.assign(row, { consumed_at: null });
      if (mode === 'revoked') Object.assign(rows[1], { revoked_at: '2026-01-03T00:00:00Z' });
      keychain.auditView.mockResolvedValue(audit(rows, mode === 'missing' ? [] : [row]));
      const result = run('rotate', '--session', session, '--recipient', ownerId, '--yes');
      if (mode === 'incoming' || mode === 'outgoing') {
        await result;
        expect(keychain.putKeybag.mock.calls[0][2].stanzas.map(s => s.recipient_kid)).toEqual([custody.public.wrap_kid]);
      } else {
        await expect(result).rejects.toThrow('outside the pinned view');
        expect(keychain.putKeybag).not.toHaveBeenCalled();
      }
      expect(keychain.requestHeal).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(custodyPath(), 'utf8')).view.members).toEqual([]);
    });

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

  it.each([true, false])('opens an offline bag (legacy missing ID: %s) and reports only the confirmed public key and epoch', async legacy => {
    const { run, bag } = fixture();
    if (legacy) Reflect.deleteProperty(bag, 'sessionId');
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

  describe.each(['open', 'admit', 'rotate'])('%s current bag', verb => {
    it.each([{ sessionId: otherId }, { epoch: '1' }, { epoch: 2 ** 32 + 1 },
      { state: 'key_missing' }, { state: 'unknown' }, { enc_v: undefined }])('refuses %j before writing', async patch => {
      const { run, bag, keychain } = fixture();
      Object.assign(bag, patch);
      const args = verb === 'admit' ? ['--key-set', otherId] : ['--recipient', ownerId, '--yes'];
      await expect(verb === 'open'
        ? run(verb, '--session', session.replaceAll('-', ''), '--bag', JSON.stringify(bag))
        : run(verb, '--session', session, ...args)).rejects.toThrow();
      expect(keychain.putKeybag).not.toHaveBeenCalled();
      expect(stdout()).toBe('');
    });
  });

  it.each([false, true])('adds only the selected wrap, preserving the epoch and key (explicit --yes: %s)', async explicit => {
    const { run, keychain, other, sk, custody, applicant } = fixture();
    await run('admit', '--session', session, '--key-set', otherId.toUpperCase(), ...(explicit ? ['--yes'] : []));
    expect(JSON.parse(stdout())).toEqual({ session_id: session, epoch: 1, key_set_ids: [otherId], stored: true });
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
    await run('rotate', '--session', session, '--recipient', ownerId, '--recipient', otherId.toUpperCase(), '--yes');
    const [sid, epoch, body] = keychain.putKeybag.mock.calls[0];
    expect(JSON.parse(stdout())).toEqual({ session_id: session, epoch: 2, enc_pk: body.enc_pk,
      key_set_ids: [ownerId, otherId], stored: true });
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

  it.each(['admit', 'rotate'])('%s requires a stored receipt for the exact epoch', async verb => {
    const { run, keychain } = fixture();
    const epoch = verb === 'rotate' ? 2 : 1;
    const args = verb === 'rotate' ? ['--recipient', ownerId, '--yes'] : ['--key-set', otherId];
    keychain.putKeybag.mockResolvedValueOnce({ stored: false, epoch })
      .mockResolvedValueOnce({ stored: true, epoch: epoch + 1 });
    for (const count of [1, 2]) {
      await expect(run(verb, '--session', session, ...args)).rejects.toThrow('did not confirm');
      expect(keychain.putKeybag).toHaveBeenCalledTimes(count);
      expect(stdout() + stderr()).toBe('');
    }
  });

  it('does not report success or print payloads when the registry refuses a write', async () => {
    const { run, keychain } = fixture();
    keychain.putKeybag.mockResolvedValueOnce({ stored: false, epoch: 1 })
      .mockRejectedValueOnce(new APIError(409, 'sensitive body'));
    const admit = () => run('admit', '--session', session, '--key-set', otherId);
    await expect(admit()).rejects.toThrow('did not confirm');
    await expect(admit()).rejects.toThrow(/^private admit failed \(HTTP 409\)$/);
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

describe('hyper private register', () => {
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
