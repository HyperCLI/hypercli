import { describe, expect, it, vi } from 'vitest';
import { KeychainAPI } from '../src/keychain.js';
import { keySetPublic, popMessage, signProofOfPossession, verifyStrict, b64decode, generateKeySet } from '../src/private/index.js';
import type { HTTPClient } from '../src/http.js';

function httpMock(handlers: Partial<Record<'get' | 'post' | 'put', ReturnType<typeof vi.fn>>>): HTTPClient {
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
    applicant_wrap_kid: 'wrap-kid-1', sas_digits: '0123456789012345',
    created_at: '2026-12-01T00:00:00Z', consumed_at: '2026-12-01T01:00:00Z' }],
};

describe('Keychain SDK', () => {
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
    expect(view.generations[0].generation).toBe(1);
    expect(view.pairing_admissions[0].consumed_at).toBe('2026-12-01T01:00:00Z');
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
        sessionId: '66666666-6666-4666-8666-666666666666', epoch: 1, enc_v: 1,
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

  it('serves the honest key_missing bag without raising', async () => {
    const get = vi.fn().mockResolvedValue({
      sessionId: '66666666-6666-4666-8666-666666666666', epoch: 1,
      state: 'key_missing', enc_v: 1, stanzas: [],
    });
    const api = new KeychainAPI(httpMock({ get }));

    const bag = await api.getKeybag('66666666-6666-4666-8666-666666666666');

    expect(bag).toEqual({
      sessionId: '66666666-6666-4666-8666-666666666666', epoch: 1,
      state: 'key_missing', enc_v: 1, stanzas: [],
    });
    expect(get).toHaveBeenCalledWith('/sessions/66666666-6666-4666-8666-666666666666/keybag');
  });

  it('reads the current bag with the seven-field stanzas', async () => {
    const get = vi.fn().mockResolvedValue({
      sessionId: '66666666-6666-4666-8666-666666666666', epoch: 3, enc_v: 1,
      stanzas: [{
        recipient_kid: 'wrap-kid-1', kem: 'x25519', enc: 'e', ct: 'c',
        wrapped_by: 'sig-kid-0', wrapped_at: 1700000000, sig: 's',
      }],
    });
    const api = new KeychainAPI(httpMock({ get }));

    const bag = await api.getKeybag('66666666-6666-4666-8666-666666666666');

    expect(bag.epoch).toBe(3);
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
