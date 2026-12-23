import { describe, expect, it, vi } from 'vitest';
import { KeychainAPI } from '../src/keychain.js';
import { keySetPublic, popMessage, signProofOfPossession, verifyStrict, b64decode, generateKeySet } from '../src/private/index.js';
import type { HTTPClient } from '../src/http.js';

function httpMock(handlers: Partial<Record<'get' | 'post' | 'put' | 'delete', ReturnType<typeof vi.fn>>>): HTTPClient {
  return { ...handlers } as unknown as HTTPClient;
}

const AUDIT = {
  key_sets: [
    {
      key_set_id: '11111111-1111-4111-8111-111111111111',
      kind: 'cli',
      label: 'laptop',
      sig_kid: 'sig-kid-1', wrap_kid: 'wrap-kid-1',
      sig_pk: 'sig-pk-1', wrap_pk: 'wrap-pk-1',
      runner_id: null,
      created_at: '2026-12-01T00:00:00Z',
      revoked_at: null,
      p0: false, p0_generation: 0,
    },
    {
      key_set_id: '22222222-2222-4222-8222-222222222222',
      kind: 'app',
      label: 'hosted',
      sig_kid: 'sig-kid-2', wrap_kid: 'wrap-kid-2',
      sig_pk: 'sig-pk-2', wrap_pk: 'wrap-pk-2',
      runner_id: null,
      created_at: '2026-12-02T00:00:00Z',
      revoked_at: '2026-12-03T00:00:00Z',
      p0: false, p0_generation: 0,
    },
  ],
  generations: [{ generation: 1, uid: '33333333-3333-4333-8333-333333333333',
    created_at: '2026-12-01T00:00:00Z', invalidated_at: null }],
  pairing_admissions: [{ pairing_id: '44444444-4444-4444-8444-444444444444',
    admitter_sig_kid: 'sig-kid-0', applicant_sig_kid: 'sig-kid-1',
    applicant_wrap_kid: 'wrap-kid-1', sas_digits: '83DCH5N9',
    created_at: '2026-12-01T00:00:00Z', consumed_at: '2026-12-01T01:00:00Z' }],
};

describe('Keychain SDK', () => {
  it('uses the strict announcement and exact account exchange without tracing or replay', async () => {
    const pairing_id = 'aaaaaaaa-bbbb-8088-8ddd-eeeeeeeeeeee';
    const exchange_line = { public: 'public', commitment: 'commitment', key_set: keySetPublic(generateKeySet()) };
    const response = { public: 'reply', commitment: 'commitment' };
    const expires_at = new Date(Date.now() + 600000).toISOString();
    const intent = { pairing_id, exchange_line, label: 'device', expires_at };
    const status = { pairing_id, applicant: exchange_line.key_set, account: AUDIT.generations[0].uid, response };
    const get = vi.fn().mockResolvedValueOnce({ ...AUDIT, pairing_intents: [intent] }).mockResolvedValueOnce(status);
    const post = vi.fn().mockResolvedValueOnce({ pairing_id, refreshed: false, expires_at }).mockResolvedValueOnce({ pairing_id });
    const api = new KeychainAPI(httpMock({ get, post }));
    const announcement = { pairing_id, exchange_line, label: 'device' };
    await api.announcePairing(announcement);
    expect((await api.auditView()).pairing_intents).toEqual([intent]);
    await api.replyToPairing(pairing_id, { applicant: exchange_line, response });
    expect(await api.pairingStatus(pairing_id)).toEqual(status);
    const safe = expect.objectContaining({ trace: false, singleTransmission: true });
    expect(post.mock.calls).toEqual([
      ['/keys/pairing/intent', announcement, safe],
      [`/keys/pairing/${pairing_id}/response`, { applicant: exchange_line, response }, safe],
    ]);
    expect(get.mock.calls[1][0]).toBe(`/keys/pairing/${pairing_id}/response`);
  });
  it('asks for a heal for exactly one session and signing identity', async () => {
    const receipt = { session_id: 'sid', asker_sig_kid: 'kid', refreshed: false, expires_at: '2026-03-03T00:00:00Z' };
    const post = vi.fn().mockResolvedValueOnce(receipt).mockResolvedValueOnce({ ...receipt, session_id: 'other' });
    const api = new KeychainAPI(httpMock({ post }));
    await expect(api.requestHeal('sid', 'kid')).resolves.toEqual(receipt);
    expect(post).toHaveBeenCalledWith('/sessions/sid/keybag/heal', { asker_sig_kid: 'kid' });
    await expect(api.requestHeal('sid', 'kid')).rejects.toThrow('did not confirm');
  });

  it('registers a key set over POST /keys/register with the exact body', async () => {
    const post = vi.fn().mockResolvedValue({
      key_set_id: '55555555-5555-4555-8555-555555555555', generation: 2,
      p0: false, p0_generation: 0, superseded: [],
    });
    const api = new KeychainAPI(httpMock({ post }));

    const result = await api.register({
      kind: 'cli', label: 'laptop',
      sig_kid: 'sig-kid-1', sig_pk: 'sig-pk-1',
      wrap_kid: 'wrap-kid-1', wrap_pk: 'wrap-pk-1',
      admission_sig: 'pop-sig',
    });

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]).toEqual(['/keys/register', {
      kind: 'cli', label: 'laptop',
      sig_kid: 'sig-kid-1', sig_pk: 'sig-pk-1',
      wrap_kid: 'wrap-kid-1', wrap_pk: 'wrap-pk-1',
      admission_sig: 'pop-sig',
    }]);
    expect(result).toEqual({
      key_set_id: '55555555-5555-4555-8555-555555555555', generation: 2,
      p0: false, p0_generation: 0, superseded: [],
    });
  });

  it('passes pairing_id and runner_id through when supplied', async () => {
    const post = vi.fn().mockResolvedValue({
      key_set_id: 'id', generation: 1, p0: false, p0_generation: 0, superseded: [],
    });
    const api = new KeychainAPI(httpMock({ post }));

    await api.register({
      kind: 'cli', label: 'l', sig_kid: 's', sig_pk: 'sp',
      wrap_kid: 'w', wrap_pk: 'wp', admission_sig: 'sig',
      pairing_id: '44444444-4444-4444-8444-444444444444',
      runner_id: '99999999-9999-4999-8999-999999999999',
    });

    expect(post.mock.calls[0][1]).toEqual({
      kind: 'cli', label: 'l', sig_kid: 's', sig_pk: 'sp',
      wrap_kid: 'w', wrap_pk: 'wp', admission_sig: 'sig',
      pairing_id: '44444444-4444-4444-8444-444444444444',
      runner_id: '99999999-9999-4999-8999-999999999999',
    });
  });

  it('reads the audit view with the public halves', async () => {
    const get = vi.fn().mockResolvedValue(structuredClone(AUDIT));
    const api = new KeychainAPI(httpMock({ get }));

    const view = await api.auditView();

    expect(get).toHaveBeenCalledWith('/keys');
    expect(view.key_sets).toHaveLength(2);
    expect(view.key_sets[0]).toEqual(AUDIT.key_sets[0]);
    expect(view.key_sets[0].sig_pk).toBe('sig-pk-1');
    expect(view.key_sets[0].wrap_pk).toBe('wrap-pk-1');
    expect(view.key_sets[1].revoked_at).toBe('2026-12-03T00:00:00Z');
    expect(view.generations).toEqual(AUDIT.generations);
    expect(view.pairing_admissions[0].consumed_at).toBe('2026-12-01T01:00:00Z');
  });

  it('preserves the invalidation timestamp of a past generation', async () => {
    const invalidated_at = '2026-12-03T00:00:00Z';
    const generations = [{ ...AUDIT.generations[0], invalidated_at }];
    const get = vi.fn().mockResolvedValue({ ...AUDIT, generations });
    expect((await new KeychainAPI(httpMock({ get })).auditView()).generations).toEqual(generations);
  });

  it.each([[undefined], [false], [0], [{}], [[]]])('rejects invalid generation status %j', async invalidated_at => {
    const generations = [{ ...AUDIT.generations[0], invalidated_at }];
    const get = vi.fn().mockResolvedValue(JSON.parse(JSON.stringify({ ...AUDIT, generations })));
    await expect(new KeychainAPI(httpMock({ get })).auditView()).rejects.toThrow('Invalid generation invalidation status.');
  });

  it('derives pending admissions from the audit view (active rows only)', async () => {
    const get = vi.fn().mockResolvedValue(structuredClone(AUDIT));
    const api = new KeychainAPI(httpMock({ get }));

    const pending = await api.pendingAdmissions();

    expect(pending).toEqual([{
      key_set_id: '11111111-1111-4111-8111-111111111111',
      kind: 'cli', label: 'laptop',
      sig_kid: 'sig-kid-1', sig_pk: 'sig-pk-1',
      wrap_kid: 'wrap-kid-1', wrap_pk: 'wrap-pk-1',
    }]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/keys');
  });

  it('subtracts bag-holding keys when a session is named — derived, two reads, no queue', async () => {
    const get = vi.fn()
      .mockResolvedValueOnce(structuredClone(AUDIT))
      .mockResolvedValueOnce({
        sessionId: '66666666-6666-4666-8666-666666666666', epoch: 1, enc_v: 2,
        enc_pk: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc',
        stanzas: [{
          recipient_kid: 'wrap-kid-1', kem: 'x25519', enc: 'e', ct: 'c',
          wrapped_by: 'sig-kid-0', wrapped_at: 1700000000, sig: 's',
        }],
      });
    const api = new KeychainAPI(httpMock({ get }));

    const pending = await api.pendingAdmissions({ sessionId: '66666666-6666-4666-8666-666666666666' });

    // wrap-kid-1 holds a stanza; only the revoked row remains excluded and
    // nothing is pending: the derived view is empty, never a stored queue.
    expect(pending).toEqual([]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenNthCalledWith(2, '/sessions/66666666-6666-4666-8666-666666666666/keybag');
  });

  describe('after revocation of the last session recipient', () => {
    const sessionId = '66666666-6666-4666-8666-666666666666';
    const epoch = { sessionId, epoch: 3, enc_v: 2, stanzas: [] };
    const bag = { ...epoch, enc_pk: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc' };

    it('preserves the existing epoch and public key without a key_missing marker', async () => {
      const get = vi.fn().mockResolvedValue({ ...bag, signers: [] });
      await expect(new KeychainAPI(httpMock({ get })).getKeybag(sessionId)).resolves.toStrictEqual(bag);
    });

    it('lists every active registration without a stanza as pending', async () => {
      const get = vi.fn().mockResolvedValueOnce(structuredClone(AUDIT)).mockResolvedValueOnce(bag);
      const api = new KeychainAPI(httpMock({ get }));
      const pending = await api.pendingAdmissions({ sessionId });
      expect(pending.map(key => key.key_set_id)).toEqual([AUDIT.key_sets[0].key_set_id]);
    });

    it.each([epoch, { ...epoch, enc_pk: '' }, { ...epoch, enc_pk: null }, { ...bag, state: 'unknown' }])(
      'rejects an empty bag with invalid epoch evidence: %j', async data => {
        const get = vi.fn().mockResolvedValue(data);
        await expect(new KeychainAPI(httpMock({ get })).getKeybag(sessionId)).rejects.toThrow(/keybag/i);
      },
    );
  });

  it.each([
    { sessionId: 'other' }, { sessionId: undefined }, { epoch: 0 }, { epoch: -1 },
    { epoch: 1.5 }, { epoch: '1' }, { epoch: 2 ** 32 }, { enc_v: 1 }, { enc_v: undefined },
    { state: 'unknown' }, { state: null }, { state: undefined }, { stanzas: {} },
    { stanzas: undefined }, { stanzas: [null] }, { enc_pk: null }, { enc_pk: 'unexpected' },
  ])('rejects invalid keybag evidence before normalization: %j', async patch => {
    const sessionId = '66666666-6666-4666-8666-666666666666';
    const get = vi.fn().mockResolvedValue({
      sessionId, epoch: 1, state: 'key_missing', enc_v: 2, stanzas: [], ...patch,
    });
    await expect(new KeychainAPI(httpMock({ get })).getKeybag(sessionId)).rejects.toThrow(/keybag/i);
  });

  it.each([undefined, false, 0])('does not normalize invalid revocation evidence %s into active registration', async revoked_at => {
    const get = vi.fn().mockResolvedValue({ key_sets: [{ ...AUDIT.key_sets[0], revoked_at }] });
    await expect(new KeychainAPI(httpMock({ get })).auditView()).rejects.toThrow(/revocation/i);
  });

  it('serves the honest key_missing bag without raising', async () => {
    const get = vi.fn().mockResolvedValue({
      sessionId: '66666666-6666-4666-8666-666666666666', epoch: 1,
      state: 'key_missing', enc_v: 2, stanzas: [],
    });
    const api = new KeychainAPI(httpMock({ get }));

    const bag = await api.getKeybag('66666666-6666-4666-8666-666666666666');

    expect(bag).toEqual({
      sessionId: '66666666-6666-4666-8666-666666666666', epoch: 1,
      state: 'key_missing', enc_v: 2, stanzas: [],
    });
    expect(get).toHaveBeenCalledWith('/sessions/66666666-6666-4666-8666-666666666666/keybag');
  });

  it('reads the served v2 epoch public key beside the seven-field stanzas', async () => {
    const enc_pk = 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc';
    const get = vi.fn().mockResolvedValue({
      sessionId: '66666666-6666-4666-8666-666666666666', epoch: 3, enc_v: 2, enc_pk,
      stanzas: [{
        recipient_kid: 'wrap-kid-1', kem: 'x25519', enc: 'e', ct: 'c',
        wrapped_by: 'sig-kid-0', wrapped_at: 1700000000, sig: 's',
      }],
    });
    const api = new KeychainAPI(httpMock({ get }));

    const bag = await api.getKeybag('66666666-6666-4666-8666-666666666666');

    expect(bag.epoch).toBe(3);
    expect(bag.enc_pk).toBe(enc_pk);
    expect(bag.state).toBeUndefined();
    expect(bag.stanzas).toEqual([{
      recipient_kid: 'wrap-kid-1', kem: 'x25519', enc: 'e', ct: 'c',
      wrapped_by: 'sig-kid-0', wrapped_at: 1700000000, sig: 's',
    }]);
  });

  it('writes the bag over PUT /sessions/{id}/keybag/{epoch}', async () => {
    const put = vi.fn().mockResolvedValue({ stored: true, epoch: 4 });
    const api = new KeychainAPI(httpMock({ put }));

    const result = await api.putKeybag('66666666-6666-4666-8666-666666666666', 4, {
      stanzas: [{
        recipient_kid: 'wrap-kid-1', kem: 'x25519', enc: 'e', ct: 'c',
        wrapped_by: 'sig-kid-0', sig: 's',
      }],
    });

    expect(put).toHaveBeenCalledWith('/sessions/66666666-6666-4666-8666-666666666666/keybag/4', {
      stanzas: [{
        recipient_kid: 'wrap-kid-1', kem: 'x25519', enc: 'e', ct: 'c',
        wrapped_by: 'sig-kid-0', sig: 's',
      }],
    });
    expect(result).toEqual({ stored: true, epoch: 4 });
  });

  it('carries enc_v on the bag write when given', async () => {
    const put = vi.fn().mockResolvedValue({ stored: true, epoch: 1 });
    const api = new KeychainAPI(httpMock({ put }));

    await api.putKeybag('sid', 1, { enc_v: 1, stanzas: [] });

    expect(put.mock.calls[0][1]).toEqual({ enc_v: 1, stanzas: [] });
  });

  it('requires the registry to acknowledge the written epoch', async () => {
    const put = vi.fn().mockResolvedValueOnce({ stored: true }).mockResolvedValueOnce({ stored: true, epoch: 1 });
    const api = new KeychainAPI(httpMock({ put }));
    await expect(api.putKeybag('sid', 2, { stanzas: [] })).rejects.toThrow('requested epoch');
    await expect(api.putKeybag('sid', 2, { stanzas: [] })).rejects.toThrow('requested epoch');
  });
});

describe('the keychain registry mutations', () => {
  const ADMISSION = {
    pairing_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    sas_code: '4812 0938 7741 2205',
    admitter_sig_kid: 'sig-kid-0',
    applicant: {
      sig_kid: 'sig-kid-9', sig_pk: 'sig-pk-9',
      wrap_kid: 'wrap-kid-9', wrap_pk: 'wrap-pk-9',
    },
    admission_sig: 'admission-sig',
  };

  it('revokes a key set over DELETE /keys/{key_set_id}', async () => {
    const del = vi.fn().mockResolvedValue({ revoked: true });
    const api = new KeychainAPI(httpMock({ delete: del }));

    await expect(api.revoke('ks-1')).resolves.toBeUndefined();

    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0]).toEqual(['/keys/ks-1']);
  });

  it('accepts the registry’s idempotent already-revoked receipt', async () => {
    const del = vi.fn().mockResolvedValue({ revoked: true, already: true });
    const api = new KeychainAPI(httpMock({ delete: del }));

    await expect(api.revoke('ks-1')).resolves.toBeUndefined();
  });

  it('refuses a revocation receipt the registry did not confirm', async () => {
    const del = vi.fn().mockResolvedValue({ revoked: false });
    const api = new KeychainAPI(httpMock({ delete: del }));

    await expect(api.revoke('ks-1')).rejects.toThrow('did not confirm this revocation');
  });

  it('resets the keychain over POST /keys/reset and returns the generation bump', async () => {
    const post = vi.fn().mockResolvedValue({
      reset: true, invalidated_generation: 2, next_generation: 3,
    });
    const api = new KeychainAPI(httpMock({ post }));

    const result = await api.reset();

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]).toEqual(['/keys/reset', {}]);
    expect(result).toEqual({ reset: true, invalidated_generation: 2, next_generation: 3 });
  });

  it('refuses a reset receipt the registry did not confirm', async () => {
    const post = vi.fn().mockResolvedValue({
      reset: false, invalidated_generation: 0, next_generation: 0,
    });
    const api = new KeychainAPI(httpMock({ post }));

    await expect(api.reset()).rejects.toThrow('did not confirm the reset');
  });

  it('refuses a reset receipt whose generations are not numbers', async () => {
    const post = vi.fn().mockResolvedValue({
      reset: true, invalidated_generation: 'two', next_generation: 3,
    });
    const api = new KeychainAPI(httpMock({ post }));

    await expect(api.reset()).rejects.toThrow('did not confirm the reset');
  });

  it('records the pairing admission verbatim over POST /keys/pairing', async () => {
    const post = vi.fn().mockResolvedValue({ pairing_id: ADMISSION.pairing_id, consumed: false });
    const api = new KeychainAPI(httpMock({ post }));

    const receipt = await api.recordPairing(ADMISSION);

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]).toEqual(['/keys/pairing', ADMISSION,
      expect.objectContaining({ trace: false, singleTransmission: true })]);
    expect(receipt).toEqual({ pairing_id: ADMISSION.pairing_id, consumed: false });
  });

  it.each([{}, { consumed: null }, { consumed: 0 }, { consumed: 'false' }])(
    'rejects a pairing receipt without a boolean consumption state: %j', async fields => {
      const post = vi.fn().mockResolvedValue({ pairing_id: ADMISSION.pairing_id, ...fields });
      await expect(new KeychainAPI(httpMock({ post })).recordPairing(ADMISSION)).rejects.toThrow('consumed');
    },
  );

  it('preserves a consumed pairing receipt', async () => {
    const receipt = { pairing_id: ADMISSION.pairing_id, consumed: true };
    const post = vi.fn().mockResolvedValue(receipt);
    await expect(new KeychainAPI(httpMock({ post })).recordPairing(ADMISSION)).resolves.toEqual(receipt);
  });

  it('matches the registry’s canonical pairing id case-insensitively', async () => {
    const post = vi.fn().mockResolvedValue({ pairing_id: ADMISSION.pairing_id, consumed: false });
    const api = new KeychainAPI(httpMock({ post }));

    await expect(api.recordPairing({
      ...ADMISSION, pairing_id: ADMISSION.pairing_id.toUpperCase(),
    })).resolves.toEqual({ pairing_id: ADMISSION.pairing_id, consumed: false });
  });

  it('refuses a pairing receipt that does not confirm the posted pairing id', async () => {
    const post = vi.fn().mockResolvedValue({
      pairing_id: '00000000-0000-0000-0000-000000000000', consumed: false,
    });
    const api = new KeychainAPI(httpMock({ post }));

    await expect(api.recordPairing(ADMISSION)).rejects.toThrow('did not confirm this pairing id');
  });
});

describe('the registration proof of possession', () => {
  it('signs the canonical self-binding message with the sig half', () => {
    const keySet = generateKeySet();
    const publicHalf = keySetPublic(keySet);
    const admissionSig = signProofOfPossession(keySet);

    const message = popMessage(b64decode(publicHalf.sig_pk), b64decode(publicHalf.wrap_pk));
    expect(new TextDecoder().decode(message.subarray(0, 15))).toBe('hypercli/pop/v1');
    expect(message.subarray(15)).toEqual(new Uint8Array([...b64decode(publicHalf.sig_pk), ...b64decode(publicHalf.wrap_pk)]));
    // The backend's verify path: the registered sig_pk opens the signature.
    expect(verifyStrict(b64decode(publicHalf.sig_pk), b64decode(admissionSig), message)).toBe(true);
  });
});
