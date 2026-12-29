import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { HTTPClient } from '../src/http.js';
import { SessionsAPI } from '../src/sessions.js';
export const servers: WebSocketServer[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const server of servers.splice(0)) {
    server.clients.forEach(client => client.terminate());
    server.close();
  }
});

export type Frame = { type: string; requestId: string; op: string; body?: Record<string, unknown> };
export function result({ requestId, op }: Frame, data: unknown, status = 200) {
  return JSON.stringify({ type: 'roomResult', requestId, op, status, data });
}

export async function fixture(respond: (ws: WebSocket, frame: Frame) => void, version: unknown = 1, observe = false, commandsOnly = false) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  const fetch = vi.fn().mockRejectedValue(new Error('unexpected HTTP'));
  vi.stubGlobal('fetch', fetch);
  const http = new HTTPClient('http://127.0.0.1/agents', 'fixture');
  const api = new SessionsAPI(commandsOnly ? { base: http.base, credential: http.credential, get: http.get.bind(http) } : http, `ws://127.0.0.1:${address.port}/ws`);
  const frames: Frame[] = [];
  const connections = vi.fn();
  server.on('connection', (ws, req) => {
    connections();
    const url = new URL(req.url ?? '', 'http://localhost');
    expect(url.pathname).toBe('/ws');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      token: 'fixture', mode: 'observe', ...(!observe && { roomCommands: '1' }),
    });
    ws.send(JSON.stringify({ type: 'ready', ...(!observe && { roomCommands: version }) }));
    ws.on('message', raw => {
      const frame = JSON.parse(String(raw));
      frames.push(frame);
      respond(ws, frame);
    });
  });
  return { api, fetch, frames, connections };
}

/** Exercise the real transport without supplying any HTTP mutation methods. */
export async function roomPeer(reply: (op: string, params: Record<string, unknown>) => unknown) {
  const { api } = await fixture(async (ws, frame) => {
    const { type, requestId, op, ...params } = frame;
    expect(type).toBe('roomCommand');
    expect(requestId).toBeTruthy();
    const data = await reply(op, params);
    const created = ['createRoom', 'createRoomSession', 'createRoomMessage'].includes(op);
    ws.send(result(frame, data === undefined ? { detail: 'Denied' } : data, data === undefined ? 403 : created ? 201 : 200));
  }, 1, false, true);
  return api;
}
