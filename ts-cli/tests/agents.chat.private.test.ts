/**
 * The private chat lane (087) over the real CLI process: a private agent's
 * prompt is sealed with the leg record (never plaintext), legged agent
 * updates decrypt into the reply, the per-session sender idx persists
 * across invocations, `--session` resumes, and the honest non-admitted
 * state refuses the turn without sending anything.
 *
 * Everything is real crypto against seeded keys: the CLI custody, the bag
 * stanza, and the sealed frames — only the ACP peer and the Backend REST
 * surface are mocks.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { describe, expect, it } from 'vitest';
import { private_ } from '@hypercli.com/sdk';
import { approval, audit } from './private-audit.js';

const { b64decode, b64encode, getCodec, keySetPublic, RecordClass, wrapSessionKey, hexToBytes, mintEpochKey } = private_;

const ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SID = '11111111-2222-3333-4444-555555555555';
const SESSION_UUID = hexToBytes('11111111222233334444555555555555'.padEnd(32, '0'));
const LEG_META_KEY = 'com.hypercli/encrypted-leg';
const root = fileURLToPath(new URL('..', import.meta.url));
const CHILD_DEADLINE_MS = 20000;

// Seeded keys: the CLI holder and the bag wrapper (the already-admitted
// writer). Deterministic kids, real Ed25519/X25519 material.
const CLI_SEED = new Uint8Array(32).fill(0x31);
const CLI_WRAP_SEED = new Uint8Array(32).fill(0x32);
const WRAPPER_SEED = new Uint8Array(32).fill(0x41);
const WRAPPER_WRAP_SEED = new Uint8Array(32).fill(0x42);
const EPOCH_KEY = mintEpochKey();

const cliKeys = { sig_sk: CLI_SEED, wrap_sk: CLI_WRAP_SEED };
const wrapperKeys = { sig_sk: WRAPPER_SEED, wrap_sk: WRAPPER_WRAP_SEED };
const cliPublic = keySetPublic(cliKeys);
const wrapperPublic = keySetPublic(wrapperKeys);

function stanzaForCli() {
  return wrapSessionKey(wrapperKeys, wrapperPublic.sig_kid, cliPublic, SESSION_UUID, 1, EPOCH_KEY.sk, 1_700_000_000);
}

const codec = getCodec(2);

function sealChunk(text: string, idx: number, key: private_.EpochKey) {
  return codec.seal(key, {
    sessionUuid: SESSION_UUID, wireSessionId: SID, epoch: 1,
    senderKid: wrapperPublic.sig_kid, idx, recordClass: RecordClass.AgentUpdate,
    identity: { kind: 'agent_message_chunk' },
    signature: { kind: 'unsigned' },
  }, new TextEncoder().encode(JSON.stringify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })));
}

interface Exercise {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  frames: any[];
  requests: string[];
  keybagRequests: number;
  savedSenderState: boolean;
}

async function exercise(args: string[], mode: 'admitted' | 'key-missing' | 'creation' | 'stanza-missing' | 'no-custody' | 'resume' = 'admitted',
                        fault?: 'missing' | 'mismatch' | 'unstored' | 'foreign' | 'changed-key' | 'changed-epoch' | 'wrong-registration' | 'unsigned' | 'pristine' | 'rich-activity'): Promise<Exercise> {
  let registered = false;
  const home = await mkdtemp(join(tmpdir(), 'hyper-chat-private-'));
  const frames: any[] = [];
  const requests: string[] = [];
  const prompts: any[] = [];
  let keybagRequests = 0;
  let firstWrap: { enc_pk: string; stanzas: private_.Stanza[] } | undefined;
  const servedPk = (pk: string) => fault === 'missing' ? undefined
    : fault === 'mismatch' ? b64encode(mintEpochKey().pk) : pk;
  const server = createServer((req, res) => {
    requests.push(req.url!);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === `/agents/deployments/${ID}`) {
      res.end(JSON.stringify({ id: ID, name: 'test', runtime: 'opencode', state: 'RUNNING', private: true }));
      return;
    }
    if (req.url === `/agents/deployments/${ID}/runtime-paths`) {
      res.end(JSON.stringify({ cwd: '/workspace' }));
      return;
    }
    if (req.url === `/agents/sessions/${SID}/setup?agent_id=${ID}`) {
      res.end(JSON.stringify({ session_id: SID, agent_id: ID, setup: { cwd: '/workspace', mcpServers: [] } }));
      return;
    }
    if (req.url === '/agents/keys/register' && fault === 'pristine') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        expect(JSON.parse(body)).toMatchObject({ first_use: true, kind: 'cli', ...cliPublic });
        registered = true;
        res.end(JSON.stringify({ key_set_id: ID, generation: 1, p0: false, p0_generation: 0, superseded: [] }));
      });
      return;
    }
    if (req.url === '/agents/keys') {
      if (fault === 'pristine') {
        res.end(JSON.stringify(audit(registered ? [{ ...cliPublic, key_set_id: ID }] : [])));
        return;
      }
      // The roster: the capable-creator question. A REGISTERED custody is
      // the creator that self-admits at creation; the key-missing refusal
      // mode serves a roster WITHOUT the CLI row (the keyless creator).
      const roster = mode === 'key-missing' ? [] : [
        { ...cliPublic, key_set_id: ID, kind: 'cli', label: 'seeded', revoked_at: null,
          ...(fault === 'wrong-registration' ? { wrap_pk: wrapperPublic.wrap_pk } : {}) },
        { ...wrapperPublic, key_set_id: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', kind: 'cli', label: 'wrapper', revoked_at: null },
      ];
      res.end(JSON.stringify(audit(roster, fault === 'unsigned' ? [] : [approval(cliKeys, wrapperPublic)])));
      return;
    }
    if (req.method === 'PUT' && req.url === `/agents/sessions/${SID}/keybag/1`) {
      // The creation-time self-admission: the registry stores the CLI's
      // first wrap (the minted epoch pk + the self-stanza).
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        firstWrap = { enc_pk: parsed.enc_pk, stanzas: parsed.stanzas.map((s: private_.Stanza) => ({ ...s, wrapped_at: 1 })) };
        res.end(JSON.stringify({ stored: fault !== 'unstored', epoch: 1 }));
      });
      return;
    }
    if (req.url === `/agents/sessions/${SID}/keybag`) {
      keybagRequests += 1;
      if (mode === 'key-missing' || (mode === 'creation' && !firstWrap)) {
        res.end(JSON.stringify({ sessionId: SID, epoch: 1, state: 'key_missing', enc_v: 2, stanzas: [] }));
        return;
      }
      if (firstWrap && (fault === 'changed-key' || fault === 'changed-epoch')) {
        const epoch = fault === 'changed-epoch' ? 2 : 1;
        const key = epoch === 2 ? private_.unwrapSessionKey(firstWrap.stanzas[0], cliKeys, SESSION_UUID, 1) : EPOCH_KEY.sk;
        const stanza = wrapSessionKey(cliKeys, cliPublic.sig_kid, cliPublic, SESSION_UUID, epoch, key, 1);
        res.end(JSON.stringify({ sessionId: SID, epoch, enc_v: 2, enc_pk: b64encode(private_.epochPkOf(key)), stanzas: [stanza] }));
        return;
      }
      if (firstWrap) {
        // The refetch after the self-admission: the stored first wrap.
        res.end(JSON.stringify({ sessionId: fault === 'foreign' ? ID : SID, epoch: 1, enc_v: 2, enc_pk: servedPk(firstWrap.enc_pk),
                                 stanzas: firstWrap.stanzas }));
        return;
      }
      if (mode === 'stanza-missing') {
        const stanza = wrapSessionKey(wrapperKeys, wrapperPublic.sig_kid, wrapperPublic, SESSION_UUID, 2, EPOCH_KEY.sk, 1_700_000_000);
        res.end(JSON.stringify({ sessionId: SID, epoch: 2, enc_v: 2, enc_pk: b64encode(EPOCH_KEY.pk), stanzas: [stanza] }));
        return;
      }
      const stanza = stanzaForCli();
      res.end(JSON.stringify({ sessionId: fault === 'foreign' ? ID : SID, epoch: 1, enc_v: 2, enc_pk: servedPk(b64encode(EPOCH_KEY.pk)), stanzas: [stanza] }));
      return;
    }
    res.end(JSON.stringify({ id: ID, name: 'test', runtime: 'opencode', state: 'RUNNING', private: true }));
  });
  const ws = new WebSocketServer({ server });
  ws.on('connection', (socket) => {
    socket.on('message', data => {
      const frame = JSON.parse(String(data));
      const send = (value: unknown) => socket.send(JSON.stringify(value));
      frames.push(frame);
      const result = (value: unknown) => send({ jsonrpc: '2.0', id: frame.id, result: value });
      if (frame.method === 'initialize') result({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
      if (frame.method === 'session/new') result({ sessionId: SID });
      if (frame.method === 'session/list') result({ sessions: [{ sessionId: SID, cwd: '/workspace' }] });
      if (frame.method === 'session/resume') result({});
      if (frame.method === 'session/prompt') {
        prompts.push(frame);
        const key = firstWrap ? {
          pk: b64decode(firstWrap.enc_pk),
          sk: private_.unwrapSessionKey(firstWrap.stanzas[0], cliKeys, SESSION_UUID, 1),
        } : EPOCH_KEY;
        const sealed = sealChunk('Secret reply', 1, key);
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID,
          update: { sessionUpdate: 'session_info_update', updatedAt: '2026-01-01T00:00:00Z',
            ...(fault === 'rich-activity' ? { _meta: { vendor: 'private marker' } } : {}) } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SID,
          update: { sessionUpdate: 'agent_message_chunk', enc: sealed.ciphertext } },
          _meta: { [LEG_META_KEY]: sealed.leg } });
        result({ stopReason: 'end_turn' });
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  try {
    if (mode !== 'no-custody') {
      // The CLI custody at $HYPER_HOME/private-keys.json: the seeded holder.
      await writeFile(join(home, 'private-keys.json'), JSON.stringify({
        version: 1,
        sig_sk: b64encode(cliKeys.sig_sk),
        wrap_sk: b64encode(cliKeys.wrap_sk),
        view: { members: [], p0_generation: 0 },
        public: cliPublic,
      }, null, 2) + '\n', { mode: 0o600 });
      if (mode === 'resume') {
        // A prior invocation consumed idx 0: the persisted stream position.
        await writeFile(join(home, 'private-sessions.json'), JSON.stringify({
          version: 1, sessions: { [SID]: { epoch: 1, nextIdx: 1 } },
        }, null, 2) + '\n', { mode: 0o600 });
      }
    }
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', 'agents', 'chat', ID, 'hello private', '--json', '--timeout', '15', ...args], {
      cwd: root, env: { ...process.env, HYPER_HOME: home, HYPER_API_KEY: 'test-only',
        HYPER_API_BASE: base, HYPER_AGENTS_API_BASE: base }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout!.on('data', data => { stdout += data; });
    child.stderr!.on('data', data => { stderr += data; });
    const deadline = setTimeout(() => child.kill('SIGKILL'), CHILD_DEADLINE_MS);
    const [code, signal] = await once(child, 'close');
    clearTimeout(deadline);
    return { code, signal: signal ?? null, stdout, stderr, frames: prompts, requests, keybagRequests,
      savedSenderState: existsSync(join(home, 'private-sessions.json')) };
  } finally {
    for (const client of ws.clients) client.terminate();
    await new Promise<void>(resolve => ws.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}

describe('agents chat private lane (087)', { timeout: CHILD_DEADLINE_MS }, () => {
  it('seals the prompt with the leg record and decrypts the legged reply', async () => {
    const run = await exercise([]);
    expect(run.code, run.stderr).toBe(0);
    const payload = JSON.parse(run.stdout);
    expect(payload.reply).toBe('Secret reply');
    expect(payload.signature).toBe('unsigned');
    expect(payload.session_id).toBe(SID);

    // The prompt frame: one ciphertext block + the five-field leg record,
    // never plaintext.
    expect(run.frames).toHaveLength(1);
    const prompt = run.frames[0];
    const leg = prompt.params._meta[LEG_META_KEY];
    expect(Object.keys(leg).sort()).toEqual(['epoch', 'idx', 'n', 'sender', 'v']);
    expect(leg.v).toBe(2);
    expect(leg.epoch).toBe(1);
    expect(leg.sender).toBe(cliPublic.sig_kid);
    expect(leg.idx).toBe(0);
    expect(typeof leg.n).toBe('string');
    expect(prompt.params.prompt).toEqual([{ type: 'text', text: expect.stringMatching(/^[A-Za-z0-9_-]{16,}$/) }]);
    expect(JSON.stringify(prompt)).not.toContain('hello private');

    // The ciphertext opens under the CLI's epoch keypair with the exact AAD
    // inputs (the platform session id both as UUID and wire id) — the
    // SIGNED user turn verifies against the CLI's registered pk.
    const opened = codec.open(EPOCH_KEY, {
      sessionUuid: SESSION_UUID, wireSessionId: SID, leg,
      recordClass: RecordClass.UserTurn, identity: {},
    }, b64decode(prompt.params.prompt[0].text), b64decode(cliPublic.sig_pk));
    expect(opened.signed).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(opened.plaintext))).toEqual([{ type: 'text', text: 'hello private' }]);
    expect(run.keybagRequests).toBe(1);
  });

  it('resumes via --session with the persisted per-session sender idx', async () => {
    // A prior invocation consumed idx 0; the persisted idx must make the
    // resumed turn idx 1 — the receiver's strictly-greater rule.
    const run = await exercise(['--session', SID], 'resume');
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).reply).toBe('Secret reply');
    expect(JSON.parse(run.stdout).session.resumed).toBe(true);
    const leg = run.frames[0].params._meta[LEG_META_KEY];
    expect(leg.idx).toBe(1);
  });

  it('refuses the turn honestly when the creator is keyless (key_missing)', async () => {
    // A registered custody would self-admit at creation (the ruling); the
    // keyless creator — no registry row — keeps the honest deferral and
    // the turn is never sent in plaintext.
    const run = await exercise([], 'key-missing');
    expect(run.code, run.stderr).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('registered but not admitted');
    expect(run.stderr).toContain('the session has no keybag yet');
    // Nothing was ever sent: no plaintext, no sealed prompt.
    expect(run.frames).toHaveLength(0);
  });

  it('registers before first wrap on deliberate creation only', async () => {
    const attached = await exercise(['--session', SID], 'creation', 'pristine');
    expect(attached.requests).not.toContain('/agents/keys/register');
    const fresh = await exercise([], 'creation', 'pristine');
    expect(fresh.code, fresh.stderr).toBe(0);
    expect(fresh.requests).toContain('/agents/keys/register');
    expect(fresh.requests.indexOf('/agents/keys/register')).toBeLessThan(fresh.requests.indexOf(`/agents/sessions/${SID}/keybag/1`));
  });

  it('self-admits at creation when the creator is capable (key_missing + registered)', async () => {
    // The owner's CLI-membership ruling: a registered custody facing
    // key_missing mints the per-(session,epoch) keypair, uploads the
    // epoch pk, self-wraps, and the turn flows — one creation flow, no
    // desktop anywhere.
    const run = await exercise([], 'creation');
    expect(run.code, run.stderr).toBe(0);
    expect(run.keybagRequests).toBe(2);
    expect(run.requests.filter(path => path.endsWith('/keybag/1'))).toHaveLength(1);
    const payload = JSON.parse(run.stdout);
    expect(payload.reply).toBe('Secret reply');
    const prompt = run.frames[0];
    const leg = prompt.params._meta[LEG_META_KEY];
    expect(leg.v).toBe(2);
  });

  it('refuses unsealed rich activity without printing the contents', async () => {
    const run = await exercise([], 'admitted', 'rich-activity');
    expect(run.code).toBe(1);
    expect(run.stderr).toContain('without its leg record');
    expect(run.stdout + run.stderr).not.toContain('private marker');
  });

  it('refuses a roster-only wrapper before sending a prompt', async () => {
    const run = await exercise([], 'admitted', 'unsigned');
    expect(run.code).toBe(1);
    expect(run.stderr).toContain('outside the pinned view');
    expect(run.savedSenderState).toBe(false);
    expect(run.frames).toHaveLength(0);
  });

  it.each(['resume', 'wrong-registration', 'foreign'] as const)('never bootstraps or prompts for %s', async fault => {
    const run = fault === 'resume' ? await exercise(['--session', SID], 'creation')
      : await exercise([], fault === 'foreign' ? 'admitted' : 'creation', fault);
    expect(run.requests.filter(path => path.endsWith('/keybag/1'))).toHaveLength(0);
    expect(run.keybagRequests).toBe(1);
    expect(run.frames).toHaveLength(0);
    expect(run.savedSenderState).toBe(false);
    expect(run.code).toBe(1);
  });

  it.each(['unstored', 'foreign', 'changed-key', 'changed-epoch'] as const)('requires first wrap confirmation: %s', async fault => {
    const run = await exercise([], 'creation', fault);
    expect(run.keybagRequests).toBe(fault === 'unstored' ? 1 : 2);
    expect(run.requests.filter(path => path.endsWith('/keybag/1'))).toHaveLength(1);
    expect(run.frames).toHaveLength(0);
    expect(run.savedSenderState).toBe(false);
    expect(run.stderr).not.toContain('created session key');
    expect(run.code).toBe(1);
  });

  describe.each(['admitted', 'creation'] as const)('%s bag', mode => {
    it.each(['missing', 'mismatch'] as const)('refuses a %s epoch public key before reserving an idx or sending', async fault => {
      const run = await exercise([], mode, fault);
      expect(run.code, run.stderr).toBe(1);
      expect(run.stderr).toMatch(/epoch public key/i);
      expect(run.stderr).not.toContain('created session key');
      expect(run.keybagRequests).toBe(mode === 'creation' ? 2 : 1);
      expect(run.requests.filter(path => path.endsWith('/keybag/1'))).toHaveLength(mode === 'creation' ? 1 : 0);
      expect(run.savedSenderState).toBe(false);
      expect(run.frames).toHaveLength(0);
      expect(run.stdout).toBe('');
    });
  });

  it('sends no resumed prompt when only another device has a current stanza', async () => {
    const run = await exercise(['--session', SID], 'stanza-missing');
    expect(run.code).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('the session keybag holds no stanza for this key');
    expect(run.frames).toHaveLength(0);
  });

  it('refuses the turn honestly with no custody file', async () => {
    const run = await exercise([], 'no-custody');
    expect(run.code, run.stderr).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('no private custody');
    expect(run.stderr).toContain('hyper private create');
    expect(run.frames).toHaveLength(0);
  });
});
