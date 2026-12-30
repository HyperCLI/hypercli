import { describe, expect, it, vi } from 'vitest';
import { KeychainAPI } from '../src/keychain.js';
import { APIError } from '../src/errors.js';
import { keySetPublic, popMessage, signProofOfPossession, verifyStrict, b64decode, generateKeySet } from '../src/private/index.js';
import type { HTTPClient } from '../src/http.js';
import * as sdk from '../src/index.js';
import * as browser from '../src/browser.js';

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

describe('signed pairing discovery', () => {
  const p = sdk.private_;
  const account = crypto.randomUUID();
  const uid = AUDIT.generations[0].uid;
  const signer = generateKeySet();
  const a = { ...AUDIT.key_sets[0], ...keySetPublic(signer), generation_uid: uid };
  const b = { ...a, ...keySetPublic(generateKeySet()), key_set_id: crypto.randomUUID() };
  const other = { ...a, ...keySetPublic(generateKeySet()), key_set_id: crypto.randomUUID() };
  const pairing_id = 'aaaaaaaa-bbbb-8088-8ddd-eeeeeeeeeeee';
  const sas_digits = '83DCH5N9';
  const message = p.concat(new TextEncoder().encode('hypercli/pairing/v1'),
    p.hexToBytes(pairing_id.replaceAll('-', '')), new TextEncoder().encode(sas_digits),
    b64decode(b.sig_pk), b64decode(b.wrap_pk));
  const approval = { ...AUDIT.pairing_admissions[0], pairing_id, sas_digits, admitter_sig_kid: a.sig_kid,
    applicant_sig_kid: b.sig_kid, applicant_wrap_kid: b.wrap_kid, applicant_sig_pk: b.sig_pk,
    applicant_wrap_pk: b.wrap_pk, admission_sig: p.b64encode(p.sign(signer.sig_sk, message)) };
  const view = { ...AUDIT, account, key_sets: [a, b, other], pairing_admissions: [approval] };
  it('first use accepts pristine history or the exact active holder only', () => {
    const empty = { ...view, key_sets: [], pairing_admissions: [] };
    expect(p.firstUse({ ...empty, generations: [] })).toBeUndefined();
    expect(p.firstUse(empty, a)).toBeUndefined();
    const agent = { ...a, kind: 'agent', agent_id: crypto.randomUUID() };
    expect(p.firstUse({ ...empty, key_sets: [agent] })).toBeUndefined();
    const snapshot = { ...empty, key_sets: [agent] };
    expect(p.agentRecipient(snapshot, agent.agent_id, agent.wrap_kid)).toBe(agent);
    expect(() => p.agentRecipient(snapshot, crypto.randomUUID(), agent.wrap_kid)).toThrow();
    expect(() => p.agentRecipient(snapshot, agent.agent_id, b.wrap_kid)).toThrow();
    expect(() => p.agentRecipient({ ...snapshot, key_sets: [agent, agent] }, agent.agent_id, agent.wrap_kid)).toThrow();
    expect(() => p.resolvePairingTrust(snapshot, { local: agent })).toThrow();
    expect(() => p.firstUse({ ...empty, key_sets: [{ ...agent, agent_id: null }] })).toThrow();
    const [anchor] = view.generations;
    for (const generations of [[anchor, anchor], [{ ...anchor, generation: 2 }],
      [{ ...anchor, invalidated_at: anchor.created_at }]]) {
      expect(() => p.firstUse({ ...empty, generations })).toThrow();
    }
    for (const kind of ['app', 'cli']) {
      const holder = { ...b, kind, label: 'hosted' };
      expect(p.firstUse({ ...view, key_sets: [a, holder] }, b)).toEqual(holder);
    }
    expect(() => p.firstUse(view)).toThrow();
    for (const change of [{ revoked_at: a.created_at }, { generation_uid: crypto.randomUUID() },
      { kind: 'runner' }, { wrap_pk: b.wrap_pk }, { p0: true }]) {
      expect(() => p.firstUse({ ...view, key_sets: [{ ...a, ...change }] }, a)).toThrow();
    }
  });
  it('first use requires a matching account, generation and identity after success or conflict', async () => {
    const before = { ...view, key_sets: [], pairing_admissions: [] };
    const options = { ...keySetPublic(signer), kind: 'cli' as const, label: 'holder',
      admission_sig: signProofOfPossession(signer) };
    for (const conflict of [false, true]) {
      for (const after of [view, { ...view, key_sets: [b] }, { ...view, account: crypto.randomUUID() },
        { ...view, generations: [{ ...view.generations[0], uid: crypto.randomUUID() }] }]) {
        const post = conflict ? vi.fn().mockRejectedValue(new APIError(409, 'changed')) :
          vi.fn().mockResolvedValue({ key_set_id: a.key_set_id, generation: 1, p0: false, p0_generation: 0, superseded: [] });
        const api = new KeychainAPI(httpMock({ get: vi.fn().mockResolvedValue(after), post }));
        const result = p.registerInitial(api, before, options);
        if (after === view) await expect(result).resolves.toMatchObject(view);
        else await expect(result).rejects.toThrow();
        expect(post).toHaveBeenCalledWith('/keys/register', { ...options, first_use: true },
          expect.objectContaining({ singleTransmission: true }));
        expect(post).toHaveBeenCalledTimes(1);
      }
    }
  });
  it('exposes identical verification and authenticated discovery through both entrypoints', async () => {
    const client = new browser.BrowserHyperCLI({ apiUrl: 'https://example.test', token: 'fixture' });
    expect(client.keychain).toBeInstanceOf(KeychainAPI);
    expect(browser.verifyAdmission).toBe(sdk.verifyAdmission);
    expect(browser.resolvePairingTrust).toBe(p.resolvePairingTrust);
    const api = new KeychainAPI(httpMock({ get: vi.fn().mockResolvedValue(view) }));
    expect(await api.auditView({ pairing: true })).toMatchObject(view);
    expect(browser.verifyAdmission(approval, a)).toBe(true);
  });
  it('preserves nullable historical evidence and refuses unsupported signer algorithms', async () => {
    const historical = { ...approval, applicant_sig_pk: null, applicant_wrap_pk: null, admission_sig: null };
    const get = vi.fn().mockResolvedValue({ ...view, pairing_admissions: [historical] });
    const snapshot = await new KeychainAPI(httpMock({ get })).auditView({ pairing: true });
    expect(snapshot.pairing_admissions).toEqual([historical]);
    expect(p.resolvePairingTrust(snapshot, { local: a }).evidence[0].disposition).toBe('missing');
    expect(p.verifyAdmission(approval, { ...a, sig_alg: 'unsupported' })).toBe(false);
    expect(p.verifyAdmission(approval, { ...a, wrap_alg: 'unsupported' })).toBe(false);
  });
  it('rejects ambiguity across repeated consumed approvals for the same applicant', () => {
    const second = { ...approval, pairing_id: crypto.randomUUID() };
    const result = p.resolvePairingTrust({ ...view, pairing_admissions: [approval, second] }, { local: b });
    expect(result.pins.members.size).toBe(0);
  });
  it.each([[a, b], [b, a]])('recovers only the direct peer without changing saved pins', (local, peer) => {
    const pins = p.newView();
    const trust = p.resolvePairingTrust(view, { local, pins, account, generationUid: uid });
    expect(trust.pins.members).toEqual(new Set([peer.sig_kid]));
    expect(trust.evidence[0]).toMatchObject({ pairing_id, disposition: 'verified', peer });
    expect(pins.members.size).toBe(0);
    expect(p.resolvePairingTrust(view, { local: other }).pins.members.size).toBe(0);
  });
  it.each([
    { admission_sig: signProofOfPossession(signer) }, { admission_sig: approval.admission_sig + '=' },
    { sas_digits: '83DC-H5N9' }, { sas_digits: '83dch5n9' }, { sas_digits: '83DCH5N8' },
    { pairing_id: crypto.randomUUID() }, { applicant_sig_pk: other.sig_pk }, { applicant_wrap_pk: other.wrap_pk },
    { applicant_sig_kid: other.sig_kid }, { applicant_wrap_kid: other.wrap_kid }, { admitter_sig_kid: other.sig_kid },
  ])('refuses changed signed evidence %j', change => {
    expect(p.verifyAdmission({ ...approval, ...change }, a)).toBe(false);
  });
  it.each([
    '2028-02-29T23:59:59.123456Z',
    '2028-02-29T23:59:59.123456-05:00',
    '2028-03-01T00:00:00+05:30',
  ])('accepts a signed approval consumed at %s', consumed_at => {
    const result = p.resolvePairingTrust({ ...view, pairing_admissions: [{ ...approval, consumed_at }] }, { local: a });
    expect(result.evidence[0].disposition).toBe('verified');
    expect(result.pins.members).toEqual(new Set([b.sig_kid]));
  });
  it.each([
    ['missing', { admission_sig: null }], ['pending', { consumed_at: null }],
    ['invalid', { consumed_at: '2026-02-30T00:00:00Z' }],
    ['invalid', { consumed_at: '2027-02-29T12:00:00+01:00' }],
    ['invalid', { consumed_at: '2026-12-01T24:00:00Z' }],
    ['invalid', { consumed_at: '2026-12-01T01:00:00.123456' }],
    ['invalid', { consumed_at: 'yesterday' }], ['invalid', { admission_sig: 'bad' }],
  ] as const)('reports %s evidence without granting trust for %j', (disposition, change) => {
    const result = p.resolvePairingTrust({ ...view, pairing_admissions: [{ ...approval, ...change }] }, { local: a });
    expect(result.evidence[0].disposition).toBe(disposition);
    expect(result.pins.members.size).toBe(0);
  });
  it.each([
    { key_sets: [a] }, { key_sets: [a, b, b] }, { key_sets: [a, { ...b, revoked_at: b.created_at }] },
    { key_sets: [a, { ...b, generation_uid: crypto.randomUUID() }] },
    { key_sets: [a, { ...b, sig_alg: 'unsupported' }] }, { key_sets: [a, { ...b, kind: 'runner' }] },
    { pairing_admissions: [approval, approval] },
  ])('requires one live matching registration and admission (%#)', change => {
    expect(p.resolvePairingTrust({ ...view, ...change }, { local: a }).pins.members.size).toBe(0);
  });
  it('rejects account, generation and recovery regressions', () => {
    for (const mismatch of [{ account: crypto.randomUUID() }, { generationUid: crypto.randomUUID() },
      { pins: { ...p.newView(), p0_generation: 2 } }]) {
      expect(() => p.resolvePairingTrust(view, { local: a, ...mismatch })).toThrow();
    }
    expect(() => p.resolvePairingTrust({ ...view, generations: [] }, { local: a })).toThrow();
  });
  it('refuses malformed device roles and absent consumption instead of inferring a valid record', async () => {
    for (const patch of [{ p0: 'false' }, { runner_id: 0 }, { runner_id: '' }]) {
      const get = vi.fn().mockResolvedValue({ ...view, key_sets: [a, { ...b, ...patch }] });
      await expect(new KeychainAPI(httpMock({ get })).auditView({ pairing: true })).rejects.toThrow();
    }
    const get = vi.fn().mockResolvedValue({ ...view, pairing_admissions: [{ ...approval, consumed_at: undefined }] });
    await expect(new KeychainAPI(httpMock({ get })).auditView({ pairing: true })).rejects.toThrow();
  });
});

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
  describe('account keychain replacement', () => {
    const uid = 'aaaaaaaa-bbbb-4087-8ddd-eeeeeeeeeeee';
    const set = generateKeySet();
    const body = { expected_generation_uid: uid, label: 'laptop',
      ...keySetPublic(set), admission_sig: signProofOfPossession(set) };
    const receipt = { key_set_id: 'bbbbbbbb-cccc-4088-8ddd-eeeeeeeeeeee',
      invalidated_generation: 3, generation: 4 };

    it('sends only public registration material and the expected generation once', async () => {
      const post = vi.fn().mockResolvedValue(receipt);
      const input = { ...body, sig_sk: 'never transmit', wrap_sk: 'never transmit' };
      expect(await new KeychainAPI(httpMock({ post })).replace(input)).toEqual(receipt);
      expect(post.mock.calls).toEqual([['/keys/replace', body,
        expect.objectContaining({ singleTransmission: true, trace: false })]]);
    });

    it.each([null, {}, { ...receipt, generation: 3 }, { ...receipt, key_set_id: '' },
      { ...receipt, invalidated_generation: 0 }])('refuses an invalid replacement receipt %j', async value => {
      const post = vi.fn().mockResolvedValue(value);
      await expect(new KeychainAPI(httpMock({ post })).replace(body)).rejects.toThrow();
      expect(post).toHaveBeenCalledTimes(1);
    });
  });

  describe('dismissing an automatic pairing request', () => {
    const runner = 'aaaaaaaa-bbbb-8087-8ddd-eeeeeeeeeeee';
    const cli = 'bbbbbbbb-cccc-8088-8ddd-eeeeeeeeeeee';

    it.each([runner, cli])('sends only the ID once for %s', async id => {
      const { signal } = new AbortController();
      const post = vi.fn().mockResolvedValue({ pairing_id: id });
      const api = new KeychainAPI(httpMock({ post }));
      expect(await api.dismissPairingIntent(id, { signal })).toStrictEqual({ pairing_id: id });
      expect(post.mock.calls).toEqual([
        [`/keys/pairing/${id}/dismiss`, undefined, { singleTransmission: true, trace: false, signal }],
      ]);
    });

    it('rejects invalid IDs before sending and never infers success from errors or mismatched receipts', async () => {
      const error = new Error('lost receipt');
      const post = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce({}).mockResolvedValueOnce({ pairing_id: cli });
      const api = new KeychainAPI(httpMock({ post }));
      for (const id of [runner.replace('8087', '4087'), `${cli}/cancel`]) {
        await expect(api.dismissPairingIntent(id)).rejects.toThrow();
      }
      expect(post).not.toHaveBeenCalled();
      await expect(api.dismissPairingIntent(runner)).rejects.toBe(error);
      await expect(api.dismissPairingIntent(runner)).rejects.toThrow();
      await expect(api.dismissPairingIntent(runner)).rejects.toThrow();
      expect(post).toHaveBeenCalledTimes(3);
    });
  });

  describe('cancelling an automatic pairing response', () => {
    const runner = 'aaaaaaaa-bbbb-8087-8ddd-eeeeeeeeeeee';
    const cli = 'bbbbbbbb-cccc-8088-8ddd-eeeeeeeeeeee';
    const material = (byte: number) => Buffer.alloc(32, byte).toString('base64url');
    const reply = {
      applicant: { public: material(1), commitment: material(2), key_set: keySetPublic(generateKeySet()) },
      response: { public: material(3), commitment: material(4) },
    };

    it.each([runner, cli])('cancels only the exact answered exchange for %s in one untraced POST', async id => {
      const { signal } = new AbortController();
      const post = vi.fn().mockResolvedValue({ pairing_id: id });
      const get = vi.fn();
      const api = new KeychainAPI(httpMock({ get, post }));
      const receipt: { pairing_id: string } = await api.cancelPairingResponse(id, structuredClone(reply), { signal });
      expect(receipt).toStrictEqual({ pairing_id: id });
      expect(post.mock.calls).toEqual([
        [`/keys/pairing/${id}/cancel`, reply, expect.objectContaining({ singleTransmission: true, trace: false })],
      ]);
      expect(post.mock.calls[0][2].signal).toBe(signal);
      expect(get).not.toHaveBeenCalled();
    });

    it.each(['aaaaaaaa-bbbb-4087-8ddd-eeeeeeeeeeee', `${runner}/response`])(
      'rejects a non-automatic or malformed ID before posting: %s', async id => {
        const post = vi.fn();
        const api = new KeychainAPI(httpMock({ post }));
        await expect(api.cancelPairingResponse(id, reply)).rejects.toThrow();
        expect(post).not.toHaveBeenCalled();
      },
    );

    it.each([{}, { pairing_id: cli }])('refuses an unconfirmed cancellation receipt %j', async receipt => {
      const post = vi.fn().mockResolvedValue(receipt);
      const api = new KeychainAPI(httpMock({ post }));
      await expect(api.cancelPairingResponse(runner, reply)).rejects.toThrow();
      expect(post).toHaveBeenCalledTimes(1);
    });

    it('propagates an in-flight abort without starting another operation', async () => {
      const controller = new AbortController();
      const reason = new globalThis.DOMException('Cancelled by caller', 'AbortError');
      const post = vi.fn(async (_path, _body, options) => {
        controller.abort(reason);
        options.signal.throwIfAborted();
        return { pairing_id: cli };
      });
      const get = vi.fn();
      const api = new KeychainAPI(httpMock({ get, post }));
      await expect(api.cancelPairingResponse(cli, reply, { signal: controller.signal })).rejects.toBe(reason);
      expect(post).toHaveBeenCalledTimes(1);
      expect(get).not.toHaveBeenCalled();
    });

    it.each([
      new APIError(404, 'Pairing request absent or expired'),
      new APIError(409, 'Pairing admission already recorded'),
      new APIError(409, 'Pairing request changed'),
      new APIError(409, 'Pairing response unavailable or changed'),
      new Error('Connection lost before receipt'),
    ])('surfaces $message without retrying or inferring cancellation', async error => {
      const post = vi.fn().mockRejectedValue(error);
      const get = vi.fn();
      const api = new KeychainAPI(httpMock({ get, post }));
      await expect(api.cancelPairingResponse(runner, reply)).rejects.toBe(error);
      expect(post).toHaveBeenCalledTimes(1);
      expect(get).not.toHaveBeenCalled();
    });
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

  describe('GET /keys during pairing', () => {
    const empty = {
      key_sets: [], generations: [], pairing_admissions: [], pairing_intents: [],
      session_inventories: [], heal_intents: [],
    };

    it('preserves empty collections when there are no registrations or requests', async () => {
      const get = vi.fn().mockResolvedValue(structuredClone(empty));
      const api = new KeychainAPI(httpMock({ get }));
      await expect(api.auditView({ pairing: true })).resolves.toStrictEqual(empty);
      expect(get).toHaveBeenCalledWith('/keys', undefined, expect.objectContaining({ trace: false, cache: 'no-store' }));
    });

    it.each(Object.keys(empty))('rejects a present non-array %s instead of reporting no rows', async field => {
      const get = vi.fn().mockResolvedValue({ ...empty, [field]: {} });
      await expect(new KeychainAPI(httpMock({ get })).auditView({ pairing: true })).rejects.toThrow();
    });

    describe.each([undefined, { pairing: true } as const])('intent discovery with options %j', options => {
      const times = {
        created_at: '2026-12-04T10:00:00.123456+05:30',
        announced_at: '2026-12-04T04:31:00Z',
        expires_at: '2026-12-04T04:41:00.654321+00:00',
      };
      const heal = {
        session_id: '66666666-6666-4666-8666-666666666666', asker_sig_kid: 'sig-kid-1', ...times,
      };
      const exchange_line = { public: 'public', commitment: 'commitment', key_set: keySetPublic(generateKeySet()) };
      const legacy = { pairing_id: 'aaaaaaaa-bbbb-8088-8ddd-eeeeeeeeeeee', label: null,
        exchange_line, expires_at: times.expires_at };
      const pairing = { ...legacy, ...times };
      const read = (body: unknown) => new KeychainAPI(httpMock({
        get: vi.fn().mockResolvedValue(JSON.parse(JSON.stringify(body))),
      })).auditView(options);

      it('preserves both requests verbatim and accepts older registries with only pairing expiry', async () => {
        const current = { ...empty, heal_intents: [heal], pairing_intents: [pairing] };
        await expect(read(current)).resolves.toStrictEqual(current);
        const older = { ...AUDIT, pairing_intents: [legacy] };
        await expect(read(older)).resolves.toStrictEqual(older);
        const naive = { ...AUDIT, pairing_intents: [{ ...legacy, expires_at: '2026-12-04T04:41:00.654321' }] };
        await expect(read(naive)).resolves.toStrictEqual(naive);
      });

      for (const [collection, valid] of [['heal_intents', heal], ['pairing_intents', pairing]] as const) {
        it.each([[null], [false], ['ask'], [[]]])(`rejects ${collection} containing %j`, async bad => {
          await expect(read({ ...empty, [collection]: [bad] })).rejects.toThrow();
        });

        it(`rejects the whole ${collection} list when a later row is malformed`, async () => {
          await expect(read({ ...empty, [collection]: [valid, null] })).rejects.toThrow();
        });

        const required = collection === 'heal_intents' ? Object.keys(heal) : ['pairing_id', 'exchange_line', 'expires_at'];
        it.each(required)(`rejects missing or mistyped ${collection}.%s`, async field => {
          for (const value of [undefined, 42, ' ']) {
            await expect(read({ ...empty, [collection]: [{ ...valid, [field]: value }] })).rejects.toThrow();
          }
        });

        it.each(Object.keys(times))(`rejects malformed present ${collection}.%s`, async field => {
          for (const value of [null, false, {}, [], '', 'yesterday', '2026-02-30T12:00:00Z', '2026-12-04']) {
            await expect(read({ ...empty, [collection]: [{ ...valid, [field]: value }] })).rejects.toThrow();
          }
        });
      }

      it('rejects invalid pairing labels and incomplete exchange fields', async () => {
        for (const patch of [{ label: false }, { exchange_line: {} }, { exchange_line: { ...exchange_line, public: 1 } },
          { exchange_line: { ...exchange_line, key_set: { ...exchange_line.key_set, sig_kid: null } } }]) {
          await expect(read({ ...empty, pairing_intents: [{ ...pairing, ...patch }] })).rejects.toThrow();
        }
      });
    });

    it('keeps the original creation, latest announcement and expiry of CLI and Runner requests', async () => {
      const pairing_intents = [
        {
          pairing_id: 'aaaaaaaa-bbbb-8088-8ddd-eeeeeeeeeeee', label: null,
          exchange_line: { public: 'cli-public', commitment: 'cli-commitment', key_set: keySetPublic(generateKeySet()) },
          created_at: '2026-12-04T10:00:00Z', announced_at: '2026-12-04T10:02:00Z',
          expires_at: '2026-12-04T10:12:00Z',
        },
        {
          pairing_id: 'bbbbbbbb-cccc-8087-8ddd-eeeeeeeeeeee', label: 'workstation',
          exchange_line: { public: 'runner-public', commitment: 'runner-commitment', key_set: keySetPublic(generateKeySet()) },
          created_at: '2026-12-04T10:01:00.123456+00:00', announced_at: '2026-12-04T10:03:00.123456+00:00',
          expires_at: '2026-12-04T10:13:00.123456+00:00',
        },
      ];
      const get = vi.fn().mockResolvedValue({ ...empty, ...AUDIT, pairing_intents: structuredClone(pairing_intents) });
      const view = await new KeychainAPI(httpMock({ get })).auditView({ pairing: true });
      expect(view.pairing_intents).toStrictEqual(pairing_intents);
    });

    it('distinguishes recorded and consumed approvals from session membership and explicit heal requests', async () => {
      const [cli, revoked] = AUDIT.key_sets;
      const runner = {
        ...cli, key_set_id: '55555555-5555-4555-8555-555555555555', kind: 'runner', label: 'worker',
        runner_id: '99999999-9999-4999-8999-999999999999',
        sig_kid: 'sig-kid-3', wrap_kid: 'wrap-kid-3', sig_pk: 'sig-pk-3', wrap_pk: 'wrap-pk-3',
        created_at: '2026-12-04T09:00:00Z',
      };
      const session_id = '66666666-6666-4666-8666-666666666666';
      const current = { sig_kid: cli.sig_kid, wrap_kid: cli.wrap_kid, kind: cli.kind, label: cli.label,
        state: 'admitted', stanza_epochs: [1, 2] };
      const previous = { sig_kid: runner.sig_kid, wrap_kid: runner.wrap_kid, kind: runner.kind, label: runner.label,
        state: 'stanza_missing', stanza_epochs: [1] };
      const retained = { sig_kid: revoked.sig_kid, wrap_kid: revoked.wrap_kid, kind: revoked.kind, label: revoked.label,
        state: 'revoked', stanza_epochs: [1] };
      const audit = {
        key_sets: [cli, revoked, runner], generations: AUDIT.generations,
        pairing_admissions: [
          { pairing_id: 'aaaaaaaa-bbbb-8087-8ddd-eeeeeeeeeeee', admitter_sig_kid: cli.sig_kid,
            applicant_sig_kid: runner.sig_kid, applicant_wrap_kid: runner.wrap_kid, sas_digits: '83DCH5N9',
            created_at: '2026-12-04T08:59:00Z', consumed_at: runner.created_at },
          { pairing_id: 'bbbbbbbb-cccc-8088-8ddd-eeeeeeeeeeee', admitter_sig_kid: cli.sig_kid,
            applicant_sig_kid: 'sig-kid-4', applicant_wrap_kid: 'wrap-kid-4', sas_digits: '74DFH5N9',
            created_at: '2026-12-04T10:01:00Z', consumed_at: null },
        ],
        pairing_intents: [],
        session_inventories: [
          { session_id, epoch: 2, members: [current, retained, previous] },
          // A removed recipient has no row here. A missing stanza alone is not a heal request.
          { session_id: '77777777-7777-4777-8777-777777777777', epoch: 2, members: [current, previous] },
        ],
        heal_intents: [{ session_id, asker_sig_kid: runner.sig_kid, created_at: '2026-12-04T09:30:00Z',
          announced_at: '2026-12-04T10:00:00Z', expires_at: '2026-12-05T10:00:00Z' }],
      };
      const get = vi.fn().mockResolvedValue(structuredClone(audit));
      const view = await new KeychainAPI(httpMock({ get })).auditView({ pairing: true });
      expect(view).toStrictEqual(audit);
    });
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

it('bounds served keybag epochs to a positive signed database integer', () => {
  const validate = (epoch: number) => KeychainAPI.validateKeybagEnvelope('sid', {
    sessionId: 'sid', epoch, enc_v: 2, state: 'key_missing', stanzas: [],
  });
  expect(() => validate(2147483647)).not.toThrow();
  expect(() => validate(2147483648)).toThrow(/epoch/);
});
