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
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { describe, expect, it } from 'vitest';
import { private_ } from '@hypercli.com/sdk';

const { b64decode, b64encode, getCodec, keySetPublic, RecordClass, wrapDek, hexToBytes } = private_;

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
const DEK = hexToBytes('a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf');

const cliKeys = { sig_sk: CLI_SEED, wrap_sk: CLI_WRAP_SEED };
const wrapperKeys = { sig_sk: WRAPPER_SEED, wrap_sk: WRAPPER_WRAP_SEED };
const cliPublic = keySetPublic(cliKeys);
const wrapperPublic = keySetPublic(wrapperKeys);

function stanzaForCli() {
  return wrapDek(wrapperKeys, wrapperPublic.sig_kid, cliPublic, SESSION_UUID, 1, DEK, 1_700_000_000);
}

const codec = getCodec(1);

function sealChunk(text: string, idx: number) {
  return codec.seal(DEK, {
    sessionUuid: SESSION_UUID, wireSessionId: SID, epoch: 1,
    senderKid: wrapperPublic.sig_kid, idx, recordClass: RecordClass.AgentUpdate,
    identity: { kind: 'agent_message_chunk' },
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
}

async function exercise(args: string[], mode: 'admitted' | 'key-missing' | 'stanza-missing' | 'no-custody' | 'resume' = 'admitted'): Promise<Exercise> {
  const home = await mkdtemp(join(tmpdir(), 'hyper-chat-private-'));
  const frames: any[] = [];
  const requests: string[] = [];
  const prompts: any[] = [];
  let keybagRequests = 0;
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
    if (req.url === `/agents/sessions/${SID}/keybag`) {
      keybagRequests += 1;
      if (mode === 'key-missing') {
        res.end(JSON.stringify({ sessionId: SID, epoch: 1, state: 'key_missing', enc_v: 1, stanzas: [] }));
        return;
      }
      if (mode === 'stanza-missing') {
        const stanza = wrapDek(wrapperKeys, wrapperPublic.sig_kid, wrapperPublic, SESSION_UUID, 2, DEK, 1_700_000_000);
        res.end(JSON.stringify({ sessionId: SID, epoch: 2, enc_v: 1, stanzas: [stanza] }));
        return;
      }
      const stanza = stanzaForCli();
      res.end(JSON.stringify({ sessionId: SID, epoch: 1, enc_v: 1, stanzas: [stanza] }));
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
        const sealed = sealChunk('Secret reply', 1);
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
    return { code, signal: signal ?? null, stdout, stderr, frames: prompts, requests, keybagRequests };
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
    expect(payload.session_id).toBe(SID);

    // The prompt frame: one ciphertext block + the five-field leg record,
    // never plaintext.
    expect(run.frames).toHaveLength(1);
    const prompt = run.frames[0];
    const leg = prompt.params._meta[LEG_META_KEY];
    expect(Object.keys(leg).sort()).toEqual(['epoch', 'idx', 'n', 'sender', 'v']);
    expect(leg.v).toBe(1);
    expect(leg.epoch).toBe(1);
    expect(leg.sender).toBe(cliPublic.sig_kid);
    expect(leg.idx).toBe(0);
    expect(typeof leg.n).toBe('string');
    expect(prompt.params.prompt).toEqual([{ type: 'text', text: expect.stringMatching(/^[A-Za-z0-9_-]{16,}$/) }]);
    expect(JSON.stringify(prompt)).not.toContain('hello private');

    // The ciphertext opens under the CLI's unwrapped DEK with the exact AAD
    // inputs (the platform session id both as UUID and wire id).
    const opened = codec.open(DEK, {
      sessionUuid: SESSION_UUID, wireSessionId: SID, leg,
      recordClass: RecordClass.UserTurn, identity: {},
    }, b64decode(prompt.params.prompt[0].text));
    expect(JSON.parse(new TextDecoder().decode(opened))).toEqual([{ type: 'text', text: 'hello private' }]);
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

  it('refuses the turn honestly when the key is not admitted (key_missing)', async () => {
    const run = await exercise([], 'key-missing');
    expect(run.code, run.stderr).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('registered but not admitted');
    expect(run.stderr).toContain('the session has no keybag yet');
    // Nothing was ever sent: no plaintext, no sealed prompt.
    expect(run.frames).toHaveLength(0);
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
    expect(run.stderr).toContain('no private-keys custody');
    expect(run.stderr).toContain('hyper private-keys register');
    expect(run.frames).toHaveLength(0);
  });
});
