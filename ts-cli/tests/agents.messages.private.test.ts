import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { private_ as p } from '@hypercli.com/sdk';
import { approval, audit } from './private-audit.js';

const id = '11111111-2222-3333-4444-555555555555';
const sessionUuid = p.hexToBytes(id.replaceAll('-', ''));
const holder = p.generateKeySet();
const wrapper = p.generateKeySet();
const host = p.generateKeySet();
const owner = p.keySetPublic(holder);
const writer = p.keySetPublic(wrapper);
const runner = p.keySetPublic(host);
const key = p.mintEpochKey();
const stanza = p.wrapSessionKey(wrapper, writer.sig_kid, owner, sessionUuid, 2, key.sk, 1);
const visible = { sessionUpdate: 'agent_message_chunk', messageId: 'm' };
const answer = { ...visible, content: { type: 'text', text: 'signed answer' } };
const prompt = [{ type: 'text', text: 'question' }];

function message(kind: 'user' | 'host' | 'backend' | 'delta', seq: number, epoch = 2) {
  const user = kind === 'user';
  const sealed = p.getCodec(2).seal(key, {
    wireSessionId: id, sessionUuid, epoch, idx: seq,
    senderKid: user ? owner.sig_kid : kind === 'backend' ? 'backend0' : runner.sig_kid,
    recordClass: user ? p.RecordClass.UserTurn : p.RecordClass.AgentUpdate,
    identity: user ? {} : { kind: visible.sessionUpdate, messageId: 'm' },
    signature: kind === 'backend' || kind === 'delta' ? { kind: 'unsigned' }
      : { kind: 'signed', sigSk: (user ? holder : host).sig_sk },
  }, new TextEncoder().encode(JSON.stringify(user ? prompt : answer)));
  const _meta = { [p.LEG_META_KEY]: sealed.leg };
  const acp = user ? { type: 'user_message', _meta, params: { sessionId: id, _meta,
    prompt: [{ type: 'text', text: sealed.ciphertext }] } }
    : { type: 'session/update', _meta, params: { sessionId: id, update: { ...visible, enc: sealed.ciphertext } } };
  return { seq: String(seq), session_id: id, role: user ? 'user' : 'assistant', acp };
}

async function exercise(mode: string) {
  const home = await mkdtemp(join(tmpdir(), 'hyper-history-'));
  const file = join(home, 'private-keys.json');
  const custody = JSON.stringify({ version: 1, sig_sk: p.b64encode(holder.sig_sk), wrap_sk: p.b64encode(holder.wrap_sk),
    view: { members: ['untrusted', 'incoming', 'outgoing'].includes(mode) ? [] : [writer.sig_kid], p0_generation: 0 }, public: owner });
  const items = [message('backend', 3), message(mode === 'delta' ? 'delta' : 'host', 2, mode === 'mixed' ? 1 : 2),
    message('user', 1)];
  if (mode === 'stripped') Reflect.deleteProperty(items[1].acp, '_meta');
  const calls: string[] = [];
  const path = `/agents/sessions/${id}`;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    calls.push(`${req.method} ${url.pathname}`);
    res.setHeader('content-type', 'application/json');
    if (url.pathname === path) return res.end(JSON.stringify({ id, private: mode !== 'legacy', participants: [] }));
    if (url.pathname === `${path}/messages` && url.searchParams.get('cursor') === 'older+/=' &&
        url.searchParams.get('limit') === '3') {
      return res.end(JSON.stringify({ items, head_seq: 9, next_cursor: 'more+/=', has_more: true }));
    }
    if (url.pathname === `${path}/keybag`) return res.end(JSON.stringify({
      sessionId: id, epoch: 2, enc_v: 2, enc_pk: p.b64encode(key.pk), stanzas: mode === 'missing' ? [] : [stanza],
    }));
    if (url.pathname === '/agents/keys') return res.end(JSON.stringify(audit(
      (mode === 'unknown' ? [owner, writer] : [owner, writer, runner]).map((k, i) => ({
        ...k, kind: i === 2 ? 'runner' : 'cli', label: 'device',
        revoked_at: mode === 'revoked' && i === 2 ? '2026-01-01T00:00:00Z' : null,
      })),
      mode === 'incoming' ? [approval(wrapper, owner)] : mode === 'outgoing' ? [approval(holder, writer)] : [],
    )));
    res.writeHead(404).end('{}');
  });
  try {
    if (mode !== 'no custody') await writeFile(file, custody, { mode: 0o600 });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing local server');
    const base = `http://127.0.0.1:${address.port}`;
    const result = await new Promise<{ code: number | string; stdout: string; stderr: string }>(resolve => {
      execFile(process.execPath, ['--import', 'tsx', 'src/index.ts', 'agents', 'messages', id,
        '--cursor', 'older+/=', '--limit', '3', '--json'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)), timeout: 15000,
        env: { ...process.env, HYPER_HOME: home, HYPER_API_KEY: 'test-only', HYPER_API_BASE: base, HYPER_AGENTS_API_BASE: base },
      }, (err, stdout, stderr) => resolve({ code: err ? err.code ?? 'failed' : 0, stdout, stderr }));
    });
    expect(await readdir(home)).toEqual(mode === 'no custody' ? [] : ['private-keys.json']);
    if (mode !== 'no custody') expect(await readFile(file, 'utf8')).toBe(custody);
    expect(calls.every(call => call.startsWith('GET '))).toBe(true);
    return { ...result, items, calls };
  } finally {
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}

it.each(['signed', 'revoked', 'legacy', 'incoming', 'outgoing'])('agents messages opens %s history through the SDK', async mode => {
  const out = await exercise(mode);
  expect(out.code, out.stderr).toBe(0);
  const page = JSON.parse(out.stdout);
  expect(page).toMatchObject({ nextCursor: 'more+/=', hasMore: true, headSeq: 9 });
  expect(page.items.map((row: any) => row.acp)).toEqual(out.items.map(row => row.acp));
  expect(page.items.map((row: any) => row.privateContent)).toEqual([
    { signature: 'unsigned', content: answer },
    { signature: mode === 'revoked' ? 'verified-revoked' : 'verified', content: answer },
    { signature: 'verified', content: prompt },
  ]);
  expect(out.calls).toContain('GET /agents/keys');
  expect(out.calls.filter(call => call.includes('/keybag'))).toEqual([`GET /agents/sessions/${id}/keybag`]);
}, 20000);

it.each(['delta', 'unknown', 'mixed', 'stripped', 'missing', 'untrusted', 'no custody'])(
  'agents messages refuses %s without printing any portion of the page', async mode => {
    const out = await exercise(mode);
    expect(out.code, out.stderr).toBe(1);
    expect(out.stdout).toBe('');
    expect(out.stderr).not.toContain('signed answer');
    expect(out.calls.some(call => call.includes('/keybag/'))).toBe(false);
  }, 20000);
