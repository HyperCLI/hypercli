import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createConnection, type AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { expect, it, vi } from 'vitest';
import { BrowserHostRuntime } from '../src/browser.js';
import { HostRuntime } from '../src/hosts.js';

const now = Math.floor(Date.now() / 1000);
const claims = { op: 'connect', port: 5173, sub: `agent:${randomUUID()}`, jti: randomUUID(), exp: now + 300 };
const header = { alg: 'HS256', typ: 'JWT' };
const signature = Buffer.alloc(32).toString('base64url');
const encode = (text: string) => Buffer.from(text).toString('base64url');
function compact(payload: object = claims, metadata: object = header) {
  return `${encode(JSON.stringify(metadata))}.${encode(JSON.stringify(payload))}.${signature}`;
}
const secret = compact();
const request = { host: 'desk', port: 5173, targetSessionId: randomUUID(), requestId: randomUUID() };
const exposure = randomUUID();
const approved = { type: 'choice', choice: 'approved', request_id: request.requestId, exposure, approval: secret, ttl_ms: 5000 };

async function relay(reply = approved as Record<string, unknown>, rejectClaim = false) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const hellos: Array<{ url: string; fields: Record<string, unknown> }> = [];
  const commands: string[] = [];
  server.on('connection', (ws, upgrade) => {
    ws.once('message', data => {
      const fields = JSON.parse(data.toString());
      hellos.push({ url: upgrade.url ?? '', fields });
      if (fields.type === 'ask') ws.send(JSON.stringify(reply));
      else if (fields.ticket) {
        ws.send('ready');
        ws.on('message', (bytes, binary) => ws.send(bytes, { binary }));
      } else {
        ws.send(JSON.stringify(rejectClaim ? { type: 'unavailable' } : { type: 'approved', operation: fields.operation }));
        ws.on('message', bytes => {
          const cmd = JSON.parse(bytes.toString());
          commands.push(cmd.type);
          if (cmd.type === 'open') ws.send(JSON.stringify({ ...cmd, ticket: 'stream-ticket' }));
        });
      }
    });
  });
  return { hellos, commands, options: { baseUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`,
    bearer: 'key', proof: 'runtime-proof' }, close: async () => {
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

it.each(['browser', 'node'])('%s waits for approval and claims once; streams use runtime credentials only', async kind => {
  const fixture = await relay();
  const runtime = kind === 'browser' ? new BrowserHostRuntime(fixture.options) : new HostRuntime(fixture.options);
  try {
    const choice = await runtime.requestConnect(request);
    expect(choice).toEqual({ choice: 'approved', requestId: request.requestId, exposure });
    if (choice.choice !== 'approved') throw new Error('Expected approval');
    expect(fixture.hellos).toHaveLength(1);
    const copy = { ...choice };
    await expect(runtime.connectApproved(copy)).rejects.toThrow('unavailable');
    const payload = new Uint8Array([0, 255, 42]);
    if (runtime instanceof BrowserHostRuntime) {
      const stream = await runtime.connectApproved(choice);
      try {
        stream.write(payload); stream.end();
        expect(await stream.read()).toEqual(payload);
        expect(await stream.read()).toBeNull();
        expect(fixture.commands).toEqual(['open']);
      } finally { stream.close(); }
    } else {
      const forward = await runtime.connectApproved(choice);
      try {
        const socket = createConnection(Number(forward.address.split(':')[1]), '127.0.0.1');
        socket.end(payload);
        const reply: Buffer[] = [];
        for await (const bytes of socket) reply.push(bytes);
        expect(Buffer.concat(reply)).toEqual(Buffer.from(payload));
        expect(fixture.commands).toEqual(['ready', 'open']);
      } finally { await forward.close(); }
    }
    await expect(runtime.connectApproved(choice)).rejects.toThrow('unavailable');
    expect(fixture.hellos).toEqual([
      { url: '/ws/hosts/control', fields: { type: 'ask', name: 'desk', session_id: request.targetSessionId,
        request_id: request.requestId, operation: { kind: 'connect', port: 5173 }, role: 'runtime', bearer: 'key', proof: 'runtime-proof' } },
      { url: `/ws/hosts/control?token=${secret}`, fields: { name: 'desk', exposure, request_id: expect.any(String),
        operation: { kind: 'connect', port: 5173 }, role: 'runtime', bearer: 'key', proof: 'runtime-proof' } },
      { url: '/ws/hosts/streams', fields: { ticket: 'stream-ticket', role: 'runtime', bearer: 'key', proof: 'runtime-proof' } },
    ]);
    expect(fixture.hellos[1].fields.request_id).not.toEqual(request.requestId);
  } finally { await fixture.close(); }
});

it('does not redial after claim rejection, even for concurrent consumers', async () => {
  const fixture = await relay(approved, true);
  try {
    const runtime = new HostRuntime(fixture.options);
    const choice = await runtime.requestConnect(request);
    if (choice.choice !== 'approved') throw new Error('Expected approval');
    await Promise.all([0, 1].map(() => expect(runtime.connectApproved(choice)).rejects.toThrow('unavailable')));
    expect(fixture.hellos).toHaveLength(2);
  } finally { await fixture.close(); }
});

it.each(['declined', 'expired', 'unavailable'])('returns a redacted %s without consuming', async choice => {
  const fixture = await relay({ ...approved, choice });
  try {
    expect(await new BrowserHostRuntime(fixture.options).requestConnect(request)).toEqual({ choice, requestId: request.requestId });
    expect(fixture.hellos).toHaveLength(1);
  } finally { await fixture.close(); }
});

it.each([{ request_id: randomUUID() }, { approval: null }, { ttl_ms: 0 }])('rejects invalid approval metadata', async invalid => {
  const fixture = await relay({ ...approved, ...invalid });
  try { await expect(new HostRuntime(fixture.options).requestConnect(request)).rejects.toThrow(/^(Unexpected host choice|Invalid host approval)$/); }
  finally { await fixture.close(); }
});

it('expired receipts cannot initiate a claim', async () => {
  const fixture = await relay({ ...approved, ttl_ms: 1 });
  try {
    const runtime = new BrowserHostRuntime(fixture.options);
    const choice = await runtime.requestConnect(request);
    if (choice.choice !== 'approved') throw new Error('Expected approval');
    await new Promise(resolve => setTimeout(resolve, 10));
    await expect(runtime.connectApproved(choice)).rejects.toThrow('unavailable');
    expect(fixture.hellos).toHaveLength(1);
  } finally { await fixture.close(); }
});

it.each([
  ['broad API key', 'hyper_api_runtime'],
  ['too long', 'a'.repeat(1025)],
  ['extra segment', `${secret}.x`],
  ['wrong algorithm', compact(claims, { alg: 'none' })],
  ['unexpected header', compact(claims, { ...header, kid: 'another credential' })],
  ['truncated signature', secret.slice(0, -1)],
  ['noncanonical signature', secret.slice(0, -1) + 'B'],
  ['padded encoding', secret + '='],
  ['wrong target', compact({ ...claims, port: 80 })],
  ['wrong operation', compact({ ...claims, op: 'exec' })],
  ['wrong subject', compact({ ...claims, sub: randomUUID() })],
  ['wrong nonce', compact({ ...claims, jti: 'nonce' })],
  ['extra claim', compact({ ...claims, aud: 'other' })],
  ['duplicate claim', `${encode(JSON.stringify(header))}.${encode(`{"op":"exec",${JSON.stringify(claims).slice(1)}`)}.${signature}`],
  ['expired JWT', compact({ ...claims, exp: now })],
  ['unbounded JWT', compact({ ...claims, exp: now + 3600 })],
])('rejects %s before issuing a receipt or dialing a claim', async (_label, token) => {
  const fixture = await relay({ ...approved, approval: token });
  try {
    for (const Runtime of [BrowserHostRuntime, HostRuntime]) {
      await expect(new Runtime(fixture.options).requestConnect(request)).rejects.toThrow(/^Invalid host approval$/);
    }
    expect(fixture.hellos.map(({ url }) => url)).toEqual(['/ws/hosts/control', '/ws/hosts/control']);
  } finally { await fixture.close(); }
});

it('checks JWT expiry again before constructing the claim URL', async () => {
  const fixture = await relay();
  try {
    const runtime = new BrowserHostRuntime(fixture.options);
    const receipt = await runtime.requestConnect(request);
    if (receipt.choice !== 'approved') throw new Error('Expected approval');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(claims.exp * 1000);
    try { await expect(runtime.connectApproved(receipt)).rejects.toThrow('unavailable'); }
    finally { clock.mockRestore(); }
    expect(fixture.hellos).toHaveLength(1);
  } finally { await fixture.close(); }
});
