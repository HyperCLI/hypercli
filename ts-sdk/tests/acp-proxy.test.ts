import { describe, it, expect, afterEach } from 'vitest';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent, Deployments } from '../src/agents.js';
import type { HTTPClient } from '../src/http.js';
import {
  ACP_PROXY_UNKNOWN_SESSION_CLOSE_CODE,
  CodingAgentAcpClient,
} from '../src/acp.js';

const AGENT_ID = 'c0ffee00-0000-4000-8000-00000000000a';
const BACKEND_SESSION_ID = '7e57c0de-0000-4000-8000-00000000000b';

interface WireFrame {
  type?: string;
  text?: string;
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * Server-side stand-in for the backend /ws/acp session proxy
 * (sessions/README §14) with just enough of the wire contract to exercise
 * create-or-attach:
 * - an attach whose session_id is not `knownSessionId` closes with 4404 —
 *   the proxy's unknown-session rejection, terminal for the client;
 * - session/new answers with the BACKEND session id (never the pod-side id),
 *   matching the proxy's record-minted response;
 * - session/prompt echoes one update chunk then resolves end_turn;
 * - session/resume attaches without history; platform history uses REST.
 */
class FakeAcpProxy {
  public readonly upgrades: IncomingMessage[] = [];
  public readonly frames: WireFrame[] = [];
  public promptCalls = 0;
  private wss: WebSocketServer | null = null;

  async start(): Promise<this> {
    this.wss = new WebSocketServer({ port: 0 });
    const wss = this.wss;
    wss.on('connection', (socket: WsSocket, request: IncomingMessage) => {
      const url = new URL(request.url ?? '', 'http://127.0.0.1');
      const sessionId = url.searchParams.get('session_id');
      if (sessionId !== null && sessionId !== BACKEND_SESSION_ID) {
        socket.close(ACP_PROXY_UNKNOWN_SESSION_CLOSE_CODE, `Unknown ACP session ${sessionId}`);
        this.upgrades.push(request);
        return;
      }
      this.upgrades.push(request);
      socket.on('message', (data: Buffer) => this.handle(socket, JSON.parse(data.toString()) as WireFrame));
    });
    await new Promise<void>((resolve) => wss.once('listening', resolve));
    return this;
  }

  private handle(socket: WsSocket, frame: WireFrame): void {
    this.frames.push(frame);
    if (frame.method === undefined || frame.id === undefined) return;
    const reply = (result: unknown) => socket.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
    switch (frame.method) {
      case 'initialize':
        reply({
          protocolVersion: 1,
          agentInfo: { name: 'fake-acp-proxy', version: '1.0.0' },
          agentCapabilities: {},
        });
        return;
      case 'session/new':
        reply({ sessionId: BACKEND_SESSION_ID });
        return;
      case 'session/list':
        reply({ sessions: [{ sessionId: BACKEND_SESSION_ID, cwd: '/original/workspace' }] });
        return;
      case 'session/resume': {
        const sessionId = (frame.params as { sessionId: string }).sessionId;
        if (sessionId !== BACKEND_SESSION_ID) {
          socket.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32602, message: 'Unknown session' } }));
          return;
        }
        reply({});
        return;
      }
      case 'session/prompt': {
        this.promptCalls += 1;
        const sessionId = (frame.params as { sessionId: string }).sessionId;
        this.update(socket, sessionId, 'chunk');
        reply({ stopReason: 'end_turn' });
        return;
      }
      default:
        socket.send(JSON.stringify({
          jsonrpc: '2.0',
          id: frame.id,
          error: { code: -32601, message: `Method not found: ${frame.method}` },
        }));
    }
  }

  private update(socket: WsSocket, sessionId: string, text: string): void {
    socket.send(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      },
    }));
  }

  get port(): number {
    if (!this.wss) throw new Error('proxy not started');
    return (this.wss.address() as AddressInfo).port;
  }

  upgradeUrls(): URL[] {
    return this.upgrades.map((request) => new URL(request.url ?? '', 'http://127.0.0.1'));
  }

  framesFor(method: string): WireFrame[] {
    return this.frames.filter((frame) => frame.method === method);
  }

  async close(): Promise<void> {
    const wss = this.wss;
    this.wss = null;
    if (!wss) return;
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
}

function acpAgent(proxy: FakeAcpProxy): Agent {
  const deployments = new Deployments(
    { base: 'https://product.example.test/prefix/', credential: 'product-key', get: async (path: string) => {
      if (path.endsWith('/setup')) return { session_id: decodeURIComponent(path.split('/')[2]), agent_id: AGENT_ID, setup: null };
      expect(path).toBe(`/deployments/${AGENT_ID}/runtime-paths`);
      return { cwd: '/runtime/workspace' };
    } } as unknown as HTTPClient,
    'hyper_api_test',
    `http://127.0.0.1:${proxy.port}`,
  );
  const agent = Agent.fromDict({
    id: AGENT_ID,
    user_id: 'user-1',
    state: 'RUNNING',
    runtime: 'opencode',
  });
  agent._deployments = deployments;
  return agent;
}

const proxies: FakeAcpProxy[] = [];
const clients: CodingAgentAcpClient[] = [];

async function startProxy(): Promise<FakeAcpProxy> {
  const proxy = await new FakeAcpProxy().start();
  proxies.push(proxy);
  return proxy;
}

function track<T extends CodingAgentAcpClient>(client: T): T {
  clients.push(client);
  return client;
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const proxy of proxies.splice(0)) await proxy.close();
});

describe('acpConnect proxy transport (sessions/README §14 seam)', () => {
  it('sends caller additions verbatim on new, reuses them on resume, and defaults to no list without credential diagnostics', async () => {
    const proxy = await startProxy();
    const diagnostics: unknown[] = [];
    const additions = [{ name: 'external', type: 'http' as const, url: 'https://external.example.test/mcp', headers: [{ name: 'Authorization', value: 'Bearer external-key' }] }];
    const client = track(await acpAgent(proxy).acpConnect({ mcpServers: additions, onDiagnostic: event => diagnostics.push(event) }));
    const { sessionId } = await client.newSession();
    const expected = [structuredClone(additions[0])];
    additions[0].headers[0].value = 'mutated';
    await client.resumeSession(sessionId);
    expect(proxy.framesFor('session/new')[0].params?.mcpServers).toEqual(expected);
    expect(proxy.framesFor('session/resume')[0].params?.mcpServers).toEqual(expected);
    expect(JSON.stringify(diagnostics)).not.toMatch(/product-key|external-key|hyper_api_test/);
    // Explicit low-level setup remains an escape hatch, not another composition layer.
    await client.resumeSession(sessionId, { mcpServers: [] });
    expect(proxy.framesFor('session/resume').at(-1)?.params?.mcpServers).toEqual([]);
  });

  it('create without explicit additions sends no composed list: the host hydrates the session MCP set', async () => {
    const proxy = await startProxy();
    const client = track(await acpAgent(proxy).acpConnect());
    await client.newSession();
    expect(proxy.framesFor('session/new')[0].params?.mcpServers).toEqual([]);
  });

  it('create: a session-less dial dials /ws/acp without session_id and session/new mints the backend session id', async () => {
    const proxy = await startProxy();
    const client = track(await acpAgent(proxy).acpConnect());

    const url = proxy.upgradeUrls()[0];
    expect(url.pathname).toBe('/ws/acp');
    expect(url.searchParams.get('agent_id')).toBe(AGENT_ID);
    expect(url.searchParams.get('token')).toBe('hyper_api_test');
    expect(url.searchParams.has('session_id')).toBe(false);

    const created = await client.newSession();
    // The proxy's session/new answers with its own backend session record id.
    expect(created.sessionId).toBe(BACKEND_SESSION_ID);
    expect(client.sessionIds).toEqual([BACKEND_SESSION_ID]);
    const accepted = await client.prompt(BACKEND_SESSION_ID, [{ type: 'text', text: 'hi' }]);
    expect(accepted).toEqual({ stopReason: 'end_turn' });
    expect(proxy.promptCalls).toBe(1);
    // Prompts address the backend session id verbatim (no client-side remap).
    expect((proxy.framesFor('session/prompt')[0].params as { sessionId: string }).sessionId).toBe(BACKEND_SESSION_ID);
  });

  it('attach: a provided sessionId uses standard resume, not a private dial prerequisite', async () => {
    const proxy = await startProxy();
    const updates: string[] = [];
    const client = track(await acpAgent(proxy).acpConnect({
      sessionId: BACKEND_SESSION_ID,
      onUpdate: (notification) => {
        const update = notification.update as { sessionUpdate?: string; content?: { text?: string } };
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.text) {
          updates.push(update.content.text);
        }
      },
    }));

    const url = proxy.upgradeUrls()[0];
    expect(url.pathname).toBe('/ws/acp');
    expect(url.searchParams.has('session_id')).toBe(false);
    expect(proxy.framesFor('session/resume')[0].params).toMatchObject({ sessionId: BACKEND_SESSION_ID });

    // Reattachment never requests native history.
    await client.resumeSession(BACKEND_SESSION_ID);
    expect(updates).toEqual([]);
    expect(proxy.framesFor('session/load')).toHaveLength(0);
    expect(proxy.framesFor('session/resume').at(-1)?.params).toEqual({ sessionId: BACKEND_SESSION_ID, cwd: '/original/workspace', mcpServers: [] });
  });

  it('attach: an unknown standard session/resume fails without redial', async () => {
    const proxy = await startProxy();
    const error = await acpAgent(proxy)
      .acpConnect({ sessionId: 'not-a-real-session', cwd: '/original/workspace' })
      .then(
        () => null,
        (err: unknown) => err,
      );
    expect(error).toMatchObject({ code: -32602 });
    expect(proxy.upgrades).toHaveLength(1);
  });

  it("transport 'direct' stays the agent-keyed /ws bridge and never carries session_id", async () => {
    const proxy = await startProxy();
    const client = track(await acpAgent(proxy).acpConnect({ transport: 'direct' }));

    const url = proxy.upgradeUrls()[0];
    expect(url.pathname).toBe('/ws');
    expect(url.searchParams.get('agent_id')).toBe(AGENT_ID);
    expect(url.searchParams.has('session_id')).toBe(false);
    expect(client.negotiatedProtocolVersion).toBe(1);
  });

  it("transport 'direct' + sessionId throws without dialing", async () => {
    const proxy = await startProxy();
    await expect(
      acpAgent(proxy).acpConnect({ transport: 'direct', sessionId: BACKEND_SESSION_ID }),
    ).rejects.toThrow(/proxy-transport/);
    expect(proxy.upgrades).toHaveLength(0);
  });

  it('acpConnect({ token }) dials with the credential override, not the API key', async () => {
    const proxy = await startProxy();
    track(await acpAgent(proxy).acpConnect({ token: 'override-credential' }));

    const url = proxy.upgradeUrls()[0];
    expect(url.pathname).toBe('/ws/acp');
    expect(url.searchParams.get('agent_id')).toBe(AGENT_ID);
    expect(url.searchParams.get('token')).toBe('override-credential');
  });

  it('newSession({ firstMessage }) sends product sessionOpening immediately before session/new without altering ACP params', async () => {
    const proxy = await startProxy();
    const client = track(await acpAgent(proxy).acpConnect());
    const verbatim = '  \tOpen verbatim\r\n  ';

    await client.newSession({ cwd: '/a', firstMessage: verbatim });
    await client.newSession({ cwd: '/b' });
    await client.newSession({ cwd: '/c', firstMessage: '' });

    const afterInit = proxy.frames.filter((f) => f.method !== 'initialize');
    expect(afterInit).toEqual([
      { type: 'sessionOpening', text: verbatim },
      expect.objectContaining({ jsonrpc: '2.0', method: 'session/new', params: { cwd: '/a', mcpServers: [] } }),
      expect.objectContaining({ jsonrpc: '2.0', method: 'session/new', params: { cwd: '/b', mcpServers: [] } }),
      { type: 'sessionOpening', text: '' },
      expect.objectContaining({ jsonrpc: '2.0', method: 'session/new', params: { cwd: '/c', mcpServers: [] } }),
    ]);
  });

  it('concurrent newSession calls on one connection keep each sessionOpening paired with its exact session/new', async () => {
    const proxy = await startProxy();
    const client = track(await acpAgent(proxy).acpConnect());

    await Promise.all([
      client.newSession({ cwd: '/one', firstMessage: '  first\n' }),
      client.newSession({ cwd: '/two' }),
      client.newSession({ cwd: '/three', firstMessage: '   ' }),
    ]);

    const afterInit = proxy.frames.filter((f) => f.method !== 'initialize');
    expect(afterInit).toHaveLength(5);
    expect(afterInit[0]).toEqual({ type: 'sessionOpening', text: '  first\n' });
    expect(afterInit[1].method).toBe('session/new');
    expect(afterInit[1].params).toEqual({ cwd: '/one', mcpServers: [] });
    expect(afterInit[2].method).toBe('session/new');
    expect(afterInit[2].params).toEqual({ cwd: '/two', mcpServers: [] });
    expect(afterInit[3]).toEqual({ type: 'sessionOpening', text: '   ' });
    expect(afterInit[4].method).toBe('session/new');
    expect(afterInit[4].params).toEqual({ cwd: '/three', mcpServers: [] });
  });

  it("newSession({ firstMessage }) fails closed on transport 'direct' without sending any frame", async () => {
    const proxy = await startProxy();
    const client = track(await acpAgent(proxy).acpConnect({ transport: 'direct' }));
    await expect(client.newSession({ cwd: '/a', firstMessage: 'hi' })).rejects.toThrow(/proxy transport/);
    expect(proxy.frames.filter((f) => f.method !== 'initialize')).toEqual([]);
  });
});
