import { afterEach, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import {
  CodingAgentAcpAttachmentError,
  CodingAgentAcpClient,
  CodingAgentAcpConnectionError,
  CodingAgentAcpRequestError,
  CodingAgentAcpUnavailableError,
  CodingAgentSessionStartupError,
} from '../src/acp.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

/** Raw loopback ACP peer: answers initialize, defers everything else to hooks. */
async function peer(hooks: Record<string, (frame: any, socket: WebSocket) => void>) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  cleanup.push(() => new Promise<void>(resolve => { server.clients.forEach(s => s.terminate()); server.close(() => resolve()); }));
  const sockets: WebSocket[] = [];
  server.on('connection', socket => {
    sockets.push(socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.id === undefined || !frame.method) return;
      if (hooks[frame.method]) { hooks[frame.method](frame, socket); return; }
      socket.send(JSON.stringify({
        jsonrpc: '2.0',
        id: frame.id,
        result: frame.method === 'initialize'
          ? { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'fixture', version: '1' } }
          : frame.method === 'session/new' ? { sessionId: 'session-1' } : { stopReason: 'end_turn' },
      }));
    });
  });
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = await CodingAgentAcpClient.connect({ url, token: 'fixture' });
  cleanup.push(() => client.close());
  return { client, sockets };
}

it('classifies a transport failure after session/prompt as an ambiguous delivery', async () => {
  const f = await peer({
    'session/prompt': (_frame, socket) => socket.terminate(),
  });
  const failure = await f.client.prompt('session-1', 'duplicate me').then(
    () => { throw new Error('expected rejection'); },
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(CodingAgentAcpConnectionError);
  expect((failure as CodingAgentAcpConnectionError).isAmbiguousDelivery()).toBe(true);
  expect((failure as CodingAgentAcpConnectionError).isRetryable()).toBe(false);
  // The original transport error stays attached for diagnostics.
  expect((failure as CodingAgentAcpConnectionError).name).toBe('CodingAgentAcpConnectionError');
});

it('classifies pre-prompt and non-prompt transport failures as retryable', async () => {
  const f = await peer({
    'session/list': (_frame, socket) => socket.terminate(),
  });
  const failure = await f.client.request('session/list', {}).then(
    () => { throw new Error('expected rejection'); },
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(CodingAgentAcpConnectionError);
  expect((failure as CodingAgentAcpConnectionError).isRetryable()).toBe(true);
  expect((failure as CodingAgentAcpConnectionError).isAmbiguousDelivery()).toBe(false);
});

it('classifies a prompt rejected before issuance as pre-prompt and retryable', async () => {
  const f = await peer({});
  f.client.close();
  const failure = await f.client.prompt('session-1', 'x').then(
    () => { throw new Error('expected rejection'); },
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(CodingAgentAcpConnectionError);
  // The client was closed before waitConnected; no session/prompt frame was issued.
  expect((failure as CodingAgentAcpConnectionError).isRetryable()).toBe(true);
  expect((failure as CodingAgentAcpConnectionError).isAmbiguousDelivery()).toBe(false);
});

it('keeps terminal refusals unambiguous and unretryable', async () => {
  const f = await peer({
    'session/prompt': (frame, socket) => socket.send(JSON.stringify({
      jsonrpc: '2.0', id: frame.id, error: { code: -32602, message: 'no such session' },
    })),
  });
  const refusal = await f.client.prompt('session-1', 'x').then(
    () => { throw new Error('expected rejection'); },
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(CodingAgentAcpRequestError);
  expect((refusal as CodingAgentAcpRequestError).isRetryable()).toBe(false);
  expect((refusal as CodingAgentAcpRequestError).isAmbiguousDelivery()).toBe(false);
  expect(new CodingAgentAcpUnavailableError('session/load', 'x').isRetryable()).toBe(false);
  expect(new CodingAgentAcpUnavailableError('session/load', 'x').isAmbiguousDelivery()).toBe(false);
  expect(new CodingAgentSessionStartupError('id', 'refused').isRetryable()).toBe(false);
  expect(new CodingAgentSessionStartupError('id', 'refused').isAmbiguousDelivery()).toBe(false);
});

it('classifies attachment failures as retryable session setup', () => {
  const attachment = new CodingAgentAcpAttachmentError('session-1', 'reattach failed');
  expect(attachment.isRetryable()).toBe(true);
  expect(attachment.isAmbiguousDelivery()).toBe(false);
});

it('keeps options-based construction of connection errors symmetric with the classification', () => {
  const tagged = new CodingAgentAcpConnectionError('dropped', { code: 1006, promptInFlight: true });
  expect(tagged.isAmbiguousDelivery()).toBe(true);
  expect(tagged.isRetryable()).toBe(false);
  const untagged = new CodingAgentAcpConnectionError('dropped', { code: 1006 });
  expect(untagged.isRetryable()).toBe(true);
  expect(untagged.isAmbiguousDelivery()).toBe(false);
  expect(untagged.promptInFlight).toBe(false);
});
