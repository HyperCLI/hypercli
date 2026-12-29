import { roomPeer } from './room-peer.js';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { HyperCLI, APIError, goalChange, parseGoalCommand, type AcpSessionRecord } from '../src/index.js';
import { SessionsAPI, artifactRevisionFromSessionEvent, type AcpSessionState, type ArtifactResolutionRequest, type SessionDiscoveryStatus, type SessionImportOutcome, type SessionMessageEvent } from '../src/sessions.js';
import { Deployments } from '../src/agents.js';
import { HTTPClient } from '../src/http.js';
import { WebSocketServer } from 'ws';
import { once } from 'node:events';
import { createServer } from 'node:http';
import fixture from '../../rs-sdk/tests/fixtures/talk-wire.json';
import artifacts from '../../rs-sdk/tests/fixtures/session-artifacts.json';
import context from '../../rs-sdk/tests/fixtures/session-context.json';
import invalidActivityTimes from '../../rs-sdk/tests/fixtures/room-activity-invalid-timestamps.json';
import { talkReceiptFromMessage } from '../src/sessions.js';

describe('authenticated session context', () => {
  it('decodes shared parent and selected persona DTOs', async () => {
    const get = vi.fn().mockResolvedValueOnce(context.persona);
    const client = new SessionsAPI({ get });
    const rooms = await roomPeer(() => context.roomPrompt);
    expect(await rooms.getRoomPrompt(context.sessionId)).toBe(context.roomPrompt.prompt);
    expect(await client.getSessionPersona(context.sessionId)).toMatchObject({
      personaId: 'reviewer', source: 'persona', soul: context.persona.soul, user: context.persona.user.profile,
    });
    expect('getFirstHumanMessage' in client).toBe(false);
  });

  it('reads only the authenticated participant projection by exact session ID', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const client = new SessionsAPI(new HTTPClient(base, 'session-token'), `ws://127.0.0.1:${address.port}/ws`);
    server.on('connection', (ws, req) => {
      expect(new URL(req.url ?? '', 'http://localhost').searchParams.get('token')).toBe('session-token');
      ws.send(JSON.stringify({ type: 'ready', roomCommands: 1 }));
      ws.on('message', data => {
        const { type, requestId, op, sessionId } = JSON.parse(String(data));
        expect({ type, op, sessionId }).toEqual({ type: 'roomCommand', op: 'getRoomParticipants', sessionId: id });
        ws.send(JSON.stringify({ type: 'roomResult', requestId, op, status: 200, data: context.roster }));
      });
    });
    try {
      expect(await client.getRoomParticipants(id.toUpperCase())).toEqual(context.roster);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      client.closeRoomCommands();
      server.close();
    }
  });

  it('rejects invalid IDs, malformed participants and denied reads without falling back', async () => {
    const get = vi.fn();
    const client = await roomPeer(get);
    await expect(client.getRoomParticipants('..')).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
    const owner = context.roster.participants[0];
    for (const data of [null, {}, { roomUrl: '', participants: [] }, { roomUrl: 'room', participants: null },
      ...[{ role: 'agent' }, { kind: 'other' }, { handle: '' }, { name: null }, { id: 2 }].map(fields =>
        ({ roomUrl: 'room', participants: [owner, { ...owner, ...fields }] }))]) {
      get.mockResolvedValueOnce(data);
      await expect(client.getRoomParticipants(id)).rejects.toThrow(TypeError);
    }
    await expect(client.getRoomParticipants(id)).rejects.toMatchObject({ statusCode: 403 });
  });
  const id = '0bdf514d-bbf1-4a2d-adfc-f50ca3c8ac92';
  const base = 'https://example.test/agents';
  const api = new SessionsAPI(new HTTPClient(base, 'session-token'));
  const agent = '11111111-1111-4111-8111-111111111111';
  const persona = { agent_id: agent, user: { id: 'owner', profile: ' user ' }, soul: '', persona: null };
  afterEach(() => vi.unstubAllGlobals());

  it('uses the exact session and preserves empty and raw Markdown', async () => {
    const text = '  調査\r\n  ';
    const replies = [persona];
    const command = vi.fn().mockResolvedValueOnce({ prompt: '' }).mockResolvedValueOnce({ prompt: text })
      .mockResolvedValueOnce({ session_id: id, agent_id: agent, setup: null });
    const rooms = await roomPeer(command);
    const fetch = vi.fn(async () => new Response(JSON.stringify(replies.shift())));
    vi.stubGlobal('fetch', fetch);
    expect(await rooms.getRoomPrompt(id)).toBe('');
    expect(await rooms.getRoomPrompt(id)).toBe(text);
    expect((await rooms.getSetup(id, agent, true)).setup).toBeNull();
    expect(command.mock.calls).toEqual([
      ['getRoomPrompt', { sessionId: id }], ['getRoomPrompt', { sessionId: id }],
      ['getRoomSetup', { sessionId: id, query: { agent_id: agent } }],
    ]);
    expect(await api.getSessionPersona(id)).toMatchObject({ agentId: agent, user: ' user ', soul: '', source: 'canonical' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(`${base}/sessions/${id}/persona`, expect.objectContaining({
      method: 'GET', headers: expect.objectContaining({ Authorization: 'Bearer session-token' }),
    }));
  });

  it('refuses malformed or denied context without fallback', async () => {
    const get = vi.fn();
    const client = new SessionsAPI({ get });
    await expect(client.getRoomPrompt('..')).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
    // The malformed-resolution case: a present soul that is neither a string
    // nor null (null itself is the valid never-authored resolution now).
    get.mockResolvedValueOnce({ ...persona, soul: 4 });
    const rooms = await roomPeer(vi.fn().mockResolvedValueOnce({ prompt: null }));
    await expect(rooms.getRoomPrompt(id)).rejects.toThrow(TypeError);
    await expect(rooms.getSetup(id, agent, true)).rejects.toMatchObject({ statusCode: 403 });
    await expect(client.getSessionPersona(id)).rejects.toThrow();
    get.mockRejectedValueOnce(new APIError(403, 'denied'));
    await expect(client.getSessionPersona(id)).rejects.toMatchObject({ statusCode: 403 });
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('canonical messages-page validation over HTTP', () => {
  afterEach(() => vi.unstubAllGlobals());
  const row = { session_id: 's', seq: 1, role: 'assistant', acp: { content: { type: 'text', text: 'retained' } } };
  const empty = { items: [], has_more: false, next_cursor: null };
  it('only reads an exact same-session first-party artifact reference with current credentials', async () => {
    const base = 'https://example.test/agents';
    const id = '0bdf514d-bbf1-4a2d-adfc-f50ca3c8ac92';
    const uri = `${base}/sessions/s/artifacts/${id}/revisions/1`;
    const revision = {sessionId: 's', artifactId: id, rev: 1, artifact: {v: 1, data: {}}, provenance: [], uri};
    const fetch = vi.fn(async () => new Response(JSON.stringify(revision)));
    vi.stubGlobal('fetch', fetch);
    const api = new SessionsAPI(new HTTPClient(base, 'session-token'));
    for (const foreign of [uri.replace('example.test', 'other.test'), uri.replace('/s/', '/other/'),
      uri.replace('example.test', 'user@example.test'), `${uri}?token=bad`, `${uri}#fragment`]) {
      expect(await api.readArtifactReference('s', foreign)).toBeNull();
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(await api.readArtifactReference('s', `Published\n${uri}`)).toEqual(revision);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(uri, expect.objectContaining({
      method: 'GET', headers: expect.objectContaining({ Authorization: 'Bearer session-token' }),
    }));
  });
  const malformed = [null, {}, [], { items: [] }, { ...empty, items: null }, { ...empty, items: {} },
    { ...empty, has_more: null }, { ...empty, has_more: 'false' }, { ...empty, has_more: 0 },
    { ...empty, next_cursor: 3 }, { ...empty, next_cursor: {} },
    { items: [], has_more: true }, { ...empty, has_more: true }, { ...empty, has_more: true, next_cursor: '' },
    ...[null, {}, { ...row, session_id: '' }, { ...row, session_id: 1 }, { ...row, seq: 'invalid' },
      { ...row, seq: 0 }, { ...row, seq: 1.5 }, { ...row, role: 'unknown' }, { ...row, acp: [] },
      { ...row, acp: null }, { ...row, message_id: 4 }].map(item => ({ ...empty, items: [item] })),
    { items: [], hasMore: 'false', nextCursor: null }, { items: [], hasMore: true, nextCursor: '' },
  ];

  it.each(malformed.map(payload => [payload]))('rejects malformed initial HTTP 200 page: %j', async payload => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(payload))));
    const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'test'));
    await expect(api.getMessages('s')).rejects.toThrow(TypeError);
  });

  it.each(malformed.map(payload => [payload]))('rejects malformed later HTTP 200 page without completing history: %j', async payload => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [row], has_more: true, next_cursor: 'older' })))
      .mockResolvedValueOnce(new Response(JSON.stringify(payload)));
    vi.stubGlobal('fetch', fetch);
    const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'test'));
    const first = await api.getMessages('s');
    expect(first.items).toHaveLength(1);
    expect(first.hasMore).toBe(true);
    await expect(api.getMessages('s', { cursor: first.nextCursor })).rejects.toThrow(TypeError);
    expect(fetch.mock.calls[1][0]).toContain('cursor=older');
  });

  it.each([empty, { items: [], has_more: false }, { items: [], hasMore: false, nextCursor: null }])(
    'preserves genuine empty history and default nullable head: %j', async payload => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(payload))));
      const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'test'));
      expect(await api.getMessages('s')).toMatchObject({ items: [], hasMore: false, nextCursor: null, headSeq: null });
    });

  it('retains camel-case row/page aliases and complete ACP content', async () => {
    const payload = { items: [{ sessionId: 's', messageId: 'm', seq: 1, role: 'assistant', acp: row.acp }],
      hasMore: true, nextCursor: 'older', headSeq: null };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(payload))));
    const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'test'));
    expect(await api.getMessages('s')).toMatchObject({ items: [payload.items[0]], hasMore: true, nextCursor: 'older', headSeq: null });
  });
});

describe('product artifact polls', () => {
  it('shares interaction, ordering and refusal contracts with Rust and Python', async () => {
    const wire = artifacts.revision;
    const {sessionId, artifactId, rev} = wire;
    const get = vi.fn().mockResolvedValue(wire);
    const post = vi.fn().mockResolvedValue(wire);
    const api = new SessionsAPI({get, post, base: artifacts.base});
    expect((await api.readArtifactReference(sessionId, wire.uri))?.receipt?.optionIds).toEqual(artifacts.canonical);
    for (const [cases, supported] of [[artifacts.supported, true], [artifacts.inert, false]] as const) {
      for (const interaction of cases) {
        get.mockResolvedValueOnce({...wire, artifact: {...wire.artifact, interaction}});
        const read = await api.artifactRevision(sessionId, artifactId, rev);
        expect(read.artifact.interaction).toEqual(supported ? interaction : undefined);
      }
    }
    for (const frame of [artifacts.expired, artifacts.privateRefusal]) {
      const event = artifactEvent();
      event.message.acp = frame;
      expect(artifactRevisionFromSessionEvent(event)).toBeNull();
    }
    for (const invalid of artifacts.invalid) {
      await expect(api.resolveArtifact(sessionId, artifactId, {v: 1, rev, requestId: 'bad', ...invalid} as never)).rejects.toThrow();
    }
    expect(post).not.toHaveBeenCalled();
    for (const body of artifacts.requests) {
      expect(await api.resolveArtifact(sessionId, artifactId, body as ArtifactResolutionRequest)).toEqual(wire);
      expect(post).toHaveBeenLastCalledWith(`/sessions/${sessionId}/artifacts/${artifactId}/resolutions`, body);
    }
    for (const status of Object.values(artifacts.refusals)) {
      post.mockRejectedValueOnce(new APIError(status, 'refused'));
      await expect(api.resolveArtifact(sessionId, artifactId, artifacts.requests[0] as ArtifactResolutionRequest))
        .rejects.toMatchObject({statusCode: status});
    }
  });
  afterEach(() => vi.unstubAllGlobals());

  const artifactId = '0bdf514d-bbf1-4a2d-adfc-f50ca3c8ac92';
  const baseRevision = {
    sessionId: 's', artifactId, rev: 1,
    uri: `https://example.test/agents/sessions/s/artifacts/${artifactId}/revisions/1`,
    artifact: { v: 1, title: 'Forecast assumption', data: { Collected: 0.5 } },
    provenance: [],
  };
  const artifactEvent = (revision: unknown = baseRevision): SessionMessageEvent => ({
    type: 'sessionMessage', sessionId: 's',
    message: {
      sessionId: 's', seq: 1, role: 'assistant', acp: { type: 'artifact', revision },
      stopReason: null, createdAt: null, deliveredAt: null, completedAt: null,
      participantKind: 'agent', participantId: 'atlas',
    },
  });

  it('narrows an exact committed artifact publication without changing its revision', () => {
    const revision = {
      ...baseRevision,
      artifact: {
        v: 1, title: 'Host connect request',
        data: { type: 'hypercli.host-request', requestId: 'request-observer', host: { handle: 'mbp' }, operation: { kind: 'connect', port: 9222 } },
      },
    };
    expect(artifactRevisionFromSessionEvent(artifactEvent(revision))).toEqual(revision);
  });

  it('withholds unsupported interaction controls from an observed artifact', () => {
    const event = artifactEvent({
      ...baseRevision,
      artifact: { v: 1, data: {}, interaction: { kind: 'vote', options: [] } },
    });
    expect(artifactRevisionFromSessionEvent(event)?.artifact).not.toHaveProperty('interaction');
  });

  it('rejects non-artifacts and malformed or mismatched artifact identities', () => {
    const nonArtifact = artifactEvent();
    nonArtifact.message.acp = { type: 'artifact_resolution' };
    expect(artifactRevisionFromSessionEvent(nonArtifact)).toBeNull();

    const foreignEvent = artifactEvent();
    foreignEvent.sessionId = 'other';
    expect(artifactRevisionFromSessionEvent(foreignEvent)).toBeNull();
    const foreignRow = artifactEvent();
    foreignRow.message.sessionId = 'other';
    expect(artifactRevisionFromSessionEvent(foreignRow)).toBeNull();

    for (const revision of [
      { ...baseRevision, sessionId: 'other' },
      { ...baseRevision, artifactId: '' },
      { ...baseRevision, rev: 0 },
      { ...baseRevision, rev: 1.5 },
      { ...baseRevision, artifact: { v: 2, data: {} } },
      { ...baseRevision, artifact: { v: 1, data: null } },
      { ...baseRevision, artifact: { v: 1, data: [] } },
    ]) expect(artifactRevisionFromSessionEvent(artifactEvent(revision))).toBeNull();
  });

  it('reads a closed reply interaction without discarding other display and host fields', async () => {
    const wire = {
      ...baseRevision,
      artifact: {
        ...baseRevision.artifact,
        interaction: {
          kind: 'reply',
          options: [
            { id: 'exclude', label: 'Exclude overdue invoices' },
            { id: 'half', label: 'Assume 50% collected' },
          ],
        },
        futureDisplay: ['retained'],
      },
      decision: 'pending',
      expiresAt: '2026-12-02T12:00:00Z',
      futureHostState: { retained: true },
    };
    const get = vi.fn().mockResolvedValue(wire);
    const api = new SessionsAPI({ get });

    const revision = await api.artifactRevision('s', artifactId, 1);

    expect(get).toHaveBeenCalledExactlyOnceWith(`/sessions/s/artifacts/${artifactId}/revisions/1`);
    expect(revision).toEqual(wire);
    expect(revision.artifact.interaction).toEqual(wire.artifact.interaction);
    expect(revision.decision).toBe('pending');
    expect(revision.expiresAt).toBe(wire.expiresAt);
  });

  it('reads closed multi-select and projects its receipt in authored order without discarding other fields', async () => {
    const wire = {
      ...baseRevision,
      artifact: {
        ...baseRevision.artifact,
        interaction: {
          kind: 'multi-select',
          options: [{ id: 'status', label: 'Current status' }, { id: 'risks', label: 'Open risks' }, { id: 'next', label: 'Next steps' }],
        },
        futureDisplay: ['retained'],
      },
      decision: 'answered',
      receipt: { requestId: 'multi-1', optionIds: ['next', 'status'], actorId: 'user-7', resolvedAt: 'now', futureReceipt: true },
      futureHostState: { retained: true },
    };
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValue(wire) });

    const revision = await api.artifactRevision('s', artifactId, 1);
    expect(revision.artifact).toEqual(wire.artifact);
    expect(revision.receipt?.optionIds).toEqual(['status', 'next']);
    expect(revision.receipt).toHaveProperty('futureReceipt', true);
    expect(revision).toHaveProperty('futureHostState', wire.futureHostState);
    expect(artifactRevisionFromSessionEvent(artifactEvent(wire))?.receipt?.optionIds).toEqual(['status', 'next']);
  });

  it('reads closed text interactions and durable text receipts', async () => {
    const wire = {
      ...baseRevision,
      artifact: {
        ...baseRevision.artifact,
        interaction: { kind: 'text', label: 'Anything else?', maxLength: 240, placeholder: 'Add context' },
      },
      decision: 'answered',
      receipt: { requestId: 'text-1', text: 'Trimmed note', actorId: 'user-7', resolvedAt: 'now' },
    };
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValue(wire) });
    expect(await api.artifactRevision('s', artifactId, 1)).toEqual(wire);
    expect(artifactRevisionFromSessionEvent(artifactEvent(wire))).toEqual(wire);
  });

  it.each([
    { interaction: { kind: 'vote', options: [{ id: 'half', label: 'Assume 50% collected' }] } },
    { interaction: { kind: 'reply', options: [] } },
    { interaction: { kind: 'reply', options: [{ id: 'half', label: 'One' }, { id: 'half', label: 'Two' }] } },
    { interaction: { kind: 'reply', options: [{ id: 'half', label: '   ' }] } },
    { interaction: { kind: 'multi-select', options: [] } },
    { interaction: { kind: 'multi-select', options: [{ id: 'same', label: 'One' }, { id: 'same', label: 'Two' }] } },
    { interaction: { kind: 'multi-select', options: [{ id: ' ', label: 'Blank' }] } },
    { interaction: { kind: 'text', label: ' ' } },
    { interaction: { kind: 'text', label: 'Note', maxLength: 0 } },
    { interaction: { kind: 'text', label: 'Note', maxLength: 241 } },
    { interaction: { kind: 'text', label: 'Note', maxLength: undefined } },
    { interaction: { kind: 'text', label: 'Note', placeholder: undefined } },
    { interaction: { kind: 'reply', options: [{ id: 'half', label: 'One' }], futureField: true } },
    { interaction: { kind: 'reply', options: [{ id: 'half', label: 'One', futureOption: true }] } },
    { interaction: { kind: 'reply', options: [{ id: ' ', label: 'Blank ID' }] } },
    { interaction: { kind: 'reply', options: [{ id: '\ud800', label: 'Invalid Unicode' }] } },
    { interaction: { kind: 'multi-select', options: [{ id: 'status', label: 'Status' }], grant: true } },
    { interaction: { kind: 'multi-select', options: [{ id: 'status', label: 'Status', token: true }] } },
    { interaction: { kind: 'multi-select', options: [{ id: 'status', label: '\ud800' }] } },
    { interaction: { kind: 'text', label: 'Note', callback: 'native' } },
    { interaction: { kind: 'text', label: 'Note', futureField: true } },
    { interaction: { kind: 'text', label: '\ud800' } },
    { v: 2, interaction: { kind: 'reply', options: [{ id: 'half', label: 'Assume 50% collected' }] } },
  ])('withholds unsupported interaction controls without rejecting the read: %j', async patch => {
    const wire = {
      ...baseRevision,
      artifact: { ...baseRevision.artifact, ...patch, futureDisplay: ['retained'] },
      decision: 'pending', futureHostState: { retained: true },
    };
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValue(wire) });

    const revision = await api.artifactRevision('s', artifactId, 1);

    expect(revision.artifact).not.toHaveProperty('interaction');
    expect(revision.artifact).toMatchObject({ futureDisplay: ['retained'] });
    expect(revision).toMatchObject({ decision: 'pending', futureHostState: { retained: true } });
  });

  it('applies the same interaction gate to retained product history', async () => {
    const revision = {
      ...baseRevision,
      artifact: {
        ...baseRevision.artifact,
        interaction: { kind: 'vote', options: [{ id: 'half', label: 'Assume 50% collected' }] },
        futureDisplay: ['retained'],
      },
      decision: 'pending', futureHostState: { retained: true },
    };
    const acp = { type: 'artifact', revision, futureFrame: { retained: true } };
    const get = vi.fn().mockResolvedValue({
      items: [{ session_id: 's', seq: 1, role: 'assistant', acp }],
      has_more: false, next_cursor: null,
    });
    const api = new SessionsAPI({ get });

    const page = await api.getMessages('s');

    expect(page.items[0].acp).not.toHaveProperty('revision.artifact.interaction');
    expect(page.items[0].acp).toMatchObject({
      type: 'artifact', futureFrame: { retained: true },
      revision: { decision: 'pending', futureHostState: { retained: true }, artifact: { futureDisplay: ['retained'] } },
    });
  });

  it.each(['answered', 'dismissed', 'expired'] as const)('reads the attributed %s receipt', async decision => {
    const receipt = {
      requestId: 'click-21',
      ...(decision === 'answered' ? { optionId: 'half' } : {}),
      actorId: 'user-7',
      resolvedAt: '2026-12-02T11:59:00Z',
    };
    const wire = { ...baseRevision, decision, receipt };
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValue(wire) });

    const revision = await api.artifactRevision('s', artifactId, 1);

    expect(revision).toEqual(wire);
    expect(revision.receipt).toEqual(receipt);
  });

  it('rejects both a foreign-session reference and a wrong-session read DTO', async () => {
    const uri = baseRevision.uri;
    const get = vi.fn().mockResolvedValue({ ...baseRevision, sessionId: 'other' });
    const api = new SessionsAPI({ get, base: 'https://example.test/agents' });

    expect(await api.readArtifactReference('s', uri.replace('/sessions/s/', '/sessions/other/'))).toBeNull();
    expect(get).not.toHaveBeenCalled();
    expect(await api.readArtifactReference('s', `Published\n${uri}`)).toBeNull();
    expect(get).toHaveBeenCalledExactlyOnceWith(`/sessions/s/artifacts/${artifactId}/revisions/1`);
  });

  it.each([
    { intent: 'choose', optionId: 'half' },
    { intent: 'dismiss' },
  ] as const)('posts only the exact $intent body to the encoded session and artifact path', async selection => {
    const sessionId = 'session/odd id?#%';
    const artifactPathId = 'artifact/odd id?#%';
    const request: ArtifactResolutionRequest = { v: 1, rev: 1, requestId: 'click/21', ...selection };
    const wire = {
      sessionId, artifactId: artifactPathId, rev: 1,
      uri: 'https://example.test/agents/sessions/session%2Fodd%20id%3F%23%25/artifacts/artifact%2Fodd%20id%3F%23%25/revisions/1',
      artifact: {
        v: 1, data: {},
        interaction: { kind: 'reply', options: [{ id: 'half', label: 'Assume 50% collected' }] },
      },
      provenance: [],
      decision: selection.intent === 'choose' ? 'answered' : 'dismissed',
      receipt: {
        requestId: request.requestId,
        ...(selection.intent === 'choose' ? { optionId: selection.optionId } : {}),
        actorId: 'user-7', resolvedAt: '2026-12-02T12:00:00Z',
      },
    };
    const fetch = vi.fn(async () => new Response(JSON.stringify(wire)));
    vi.stubGlobal('fetch', fetch);
    const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'human-token'));

    expect(await api.resolveArtifact(sessionId, artifactPathId, request)).toEqual(wire);

    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://example.test/agents/sessions/session%2Fodd%20id%3F%23%25/artifacts/artifact%2Fodd%20id%3F%23%25/resolutions',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer human-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('preserves a 128-code-point request ID and an exact nonblank single option ID', async () => {
    const request: ArtifactResolutionRequest = {
      v: 1, rev: 1, requestId: '😀'.repeat(128), intent: 'choose', optionId: '  offered  ',
    };
    const wire = {
      ...baseRevision,
      artifact: { v: 1 as const, data: {}, interaction: { kind: 'reply' as const, options: [{ id: '  offered  ', label: 'Offered' }] } },
      decision: 'answered' as const,
      receipt: { requestId: request.requestId, optionId: request.optionId, actorId: 'user-7', resolvedAt: 'now' },
    };
    const post = vi.fn().mockResolvedValue(wire);
    const api = new SessionsAPI({ get: vi.fn(), post });

    expect([...request.requestId]).toHaveLength(128);
    expect(await api.resolveArtifact('s', artifactId, request)).toEqual(wire);
    expect(post).toHaveBeenCalledExactlyOnceWith(`/sessions/s/artifacts/${artifactId}/resolutions`, request);
  });

  it('posts exact multi-select IDs and returns the noncanonical POST receipt unmodified for app confirmation', async () => {
    const sessionId = 'session/odd id?#%';
    const artifactPathId = 'artifact/odd id?#%';
    const request: ArtifactResolutionRequest = { v: 1, rev: 1, requestId: 'multi/21', intent: 'choose', optionIds: ['next', 'status'] };
    const wire = {
      sessionId, artifactId: artifactPathId, rev: 1,
      uri: 'https://example.test/revisions/1',
      artifact: {
        v: 1, data: {},
        interaction: { kind: 'multi-select', options: [{ id: 'status', label: 'Status' }, { id: 'risks', label: 'Risks' }, { id: 'next', label: 'Next' }] },
      },
      provenance: [], decision: 'answered',
      receipt: { requestId: request.requestId, optionIds: ['next', 'status'], actorId: 'user-7', resolvedAt: 'now' },
    };
    const fetch = vi.fn(async () => new Response(JSON.stringify(wire)));
    vi.stubGlobal('fetch', fetch);
    const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'human-token'));

    const resolved = await api.resolveArtifact(sessionId, artifactPathId, request);
    expect(resolved.receipt?.optionIds).toEqual(['next', 'status']);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://example.test/agents/sessions/session%2Fodd%20id%3F%23%25/artifacts/artifact%2Fodd%20id%3F%23%25/resolutions',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(request) }),
    );
    expect(resolved.receipt).not.toHaveProperty('optionId');
    expect(resolved.receipt).not.toHaveProperty('text');
  });

  it('trims a text answer, supports 240 Unicode code points, and sends no choice fields', async () => {
    const text = `  ${'😀'.repeat(240)}  `;
    const trimmed = text.trim();
    const request: ArtifactResolutionRequest = { v: 1, rev: 1, requestId: 'text/21', intent: 'answer', text };
    const wire = {
      sessionId: 's', artifactId, rev: 1, uri: 'https://example.test/revisions/1',
      artifact: { v: 1, data: {}, interaction: { kind: 'text', label: 'Anything else?', maxLength: 240 } },
      provenance: [], decision: 'answered',
      receipt: { requestId: request.requestId, text: trimmed, actorId: 'user-7', resolvedAt: 'now' },
    };
    const fetch = vi.fn(async () => new Response(JSON.stringify(wire)));
    vi.stubGlobal('fetch', fetch);
    const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'human-token'));

    expect(await api.resolveArtifact('s', artifactId, request)).toEqual(wire);
    expect([...trimmed]).toHaveLength(240);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `https://example.test/agents/sessions/s/artifacts/${artifactId}/resolutions`,
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ ...request, text: trimmed }) }),
    );
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string);
    expect(body).not.toHaveProperty('optionId');
    expect(body).not.toHaveProperty('optionIds');
  });

  it.each([400, 401, 403, 404, 409, 410])('propagates resolution HTTP %s errors', async status => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ detail: 'Resolution refused' }), { status }));
    vi.stubGlobal('fetch', fetch);
    const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'human-token'));
    const pending = api.resolveArtifact('s', artifactId, { v: 1, rev: 1, requestId: 'click-21', intent: 'dismiss' });

    await expect(pending).rejects.toBeInstanceOf(APIError);
    await expect(pending).rejects.toMatchObject({ statusCode: status, message: expect.stringContaining('Resolution refused') });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed or non-product resolution fields before posting', async () => {
    const post = vi.fn();
    const api = new SessionsAPI({ get: vi.fn(), post });
    const choose = { v: 1, rev: 1, requestId: 'click-21', intent: 'choose', optionId: 'half' };
    const malformed = [
      null,
      { ...choose, optionId: undefined },
      { ...choose, optionId: '' },
      { ...choose, intent: 'dismiss' },
      { ...choose, intent: 'dismiss', optionId: undefined },
      { ...choose, actorId: 'invented-user' },
      { ...choose, callback: 'native-permission' },
      { ...choose, v: 2 },
      { ...choose, rev: 0 },
      { ...choose, rev: 1.5 },
      { ...choose, requestId: '' },
      { ...choose, requestId: '   ' },
      { ...choose, requestId: '😀'.repeat(129) },
      { ...choose, requestId: '\ud800' },
      { ...choose, optionId: ' ' },
      { ...choose, optionId: '\ud800' },
      { ...choose, intent: 'approve' },
    ];

    for (const body of malformed) {
      await expect(api.resolveArtifact('s', artifactId, body as never)).rejects.toThrow('Invalid artifact resolution');
    }
    expect(post).not.toHaveBeenCalled();
  });

  it('rejects malformed multi-select and text answers before posting', async () => {
    const post = vi.fn();
    const api = new SessionsAPI({ get: vi.fn(), post });
    const choose = { v: 1, rev: 1, requestId: 'multi-1', intent: 'choose' };
    const answer = { v: 1, rev: 1, requestId: 'text-1', intent: 'answer' };
    const dismiss = { v: 1, rev: 1, requestId: 'dismiss-1', intent: 'dismiss' };
    const malformed = [
      { ...choose, optionIds: [] },
      { ...choose, optionIds: ['same', 'same'] },
      { ...choose, optionIds: [' '] },
      { ...choose, optionIds: ['valid', 1] },
      { ...choose, optionIds: ['\ud800'] },
      { ...choose, optionId: 'one', optionIds: ['two'] },
      { ...choose, optionIds: ['one'], text: 'not-a-choice' },
      { ...choose, optionIds: ['one'], optionId: undefined },
      { ...answer, text: '   ' },
      { ...answer, text: '😀'.repeat(241) },
      { ...answer, text: '\ud800' },
      { ...answer, text: 'ok', optionId: undefined },
      { ...answer, text: 'ok', optionIds: ['one'] },
      { ...dismiss, optionIds: undefined },
      { ...dismiss, text: undefined },
      { ...dismiss, optionId: 'one' },
    ];

    for (const body of malformed) {
      await expect(api.resolveArtifact('s', artifactId, body as never)).rejects.toThrow('Invalid artifact resolution');
    }
    expect(post).not.toHaveBeenCalled();
  });

  it('retains the existing read-only client error', async () => {
    const api = new SessionsAPI({ get: vi.fn() });
    await expect(api.resolveArtifact('s', artifactId, {
      v: 1, rev: 1, requestId: 'click-21', intent: 'choose', optionId: 'half',
    })).rejects.toThrow('Artifact resolution requires a writable HTTP client');
  });
});

describe('session observer loopback', () => {
  const row = { session_id: 's', seq: 1, role: 'assistant', message_id: 'm',
    acp: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
    stop_reason: null, participant_kind: 'agent', participant_id: 'a' };

  async function server() {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(wss, 'listening');
    const address = wss.address() as { port: number };
    const api = new SessionsAPI(new HTTPClient(`http://127.0.0.1:${address.port}/agents`, 'existing credential'));
    return { wss, api, close: async () => {
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
    } };
  }

  it('retries transport-open timeout before any ready/ACK exchange', async () => {
    const originalSetTimeout = globalThis.setTimeout;
    let expireFirstOpen: (() => void) | undefined;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) => {
      const handle = originalSetTimeout(callback, ms, ...args);
      if (ms === 10_000 && !expireFirstOpen) {
        expireFirstOpen = () => { clearTimeout(handle); callback(...args); };
      }
      return handle;
    });
    const http = createServer();
    const wss = new WebSocketServer({ noServer: true });
    const sockets = new Set<import('node:net').Socket>();
    const controller = new AbortController();
    let attempts = 0;
    http.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    http.on('upgrade', (request, socket, head) => {
      if (++attempts === 1) {
        // Expire only the deliberately stalled handshake after TCP acceptance.
        // Successful retries retain their real deadline under CI contention.
        expireFirstOpen!();
        return;
      }
      wss.handleUpgrade(request, socket, head, ws => {
        ws.send(JSON.stringify({ type: 'ready' }));
        ws.on('message', raw => {
          const frame = JSON.parse(String(raw));
          ws.send(JSON.stringify({ ...frame, type: 'sessionSubscribed' }));
        });
      });
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const { port } = http.address() as { port: number };
    const api = new SessionsAPI(new HTTPClient(`http://127.0.0.1:${port}/agents`, 'test'));
    try {
      await api.subscribe('s', () => {}, { signal: controller.signal, onReady: () => controller.abort() });
      expect(attempts).toBe(2);
    } finally {
      controller.abort(); timer.mockRestore();
      for (const socket of sockets) socket.destroy();
      wss.close();
      await new Promise<void>(resolve => http.close(() => resolve()));
    }
  });

  it('confines permission responses to the negotiated observer and withdraws by invocation', async () => {
    const { wss, api, close } = await server();
    const stop = new AbortController();
    const commands: Record<string, unknown>[] = [];
    wss.on('connection', ws => {
      ws.send(JSON.stringify({ type: 'ready' }));
      ws.on('message', bytes => {
        const cmd = JSON.parse(String(bytes));
        commands.push(cmd);
        if (cmd.type === 'sessionSubscribe') {
          ws.send(JSON.stringify({ ...cmd, type: 'sessionSubscribed' }));
          ws.send(JSON.stringify({ type: 'roomPermissionRequest', sessionId: 's', requestId: cmd.requestId,
            agentId: 'a', permissionId: 'call', toolCallId: 't', title: 'Review',
            options: [{ kind: 'allow_once', name: 'OK', optionId: 'yes' }] }));
        } else if (cmd.type === 'roomPermissionResponse') {
          ws.send(JSON.stringify({ ...cmd, type: 'roomPermissionWithdrawn' }));
        }
      });
    });
    try {
      await api.subscribe('s', () => { throw new Error('permission entered history'); }, {
        signal: stop.signal,
        onRoomPermission: request => {
          if (request?.type === 'roomPermissionRequest') request.respond('yes');
          if (request?.type === 'roomPermissionWithdrawn') stop.abort();
        },
      });
      expect(commands[0].roomPermissions).toBe(true);
      expect(commands[1]).toEqual({ type: 'roomPermissionResponse', sessionId: 's',
        requestId: commands[0].requestId, permissionId: 'call', optionId: 'yes' });
    } finally { stop.abort(); await close(); }
  });

  it('keeps indented and embedded slash commands as ordinary user text', () => {
    expect(parseGoalCommand('  /goal Check 文  \n')).toBeUndefined();
    expect(parseGoalCommand('text /stop')).toBeUndefined();
    expect(parseGoalCommand('/goal Check 文  \n')).toEqual({ action: 'set', objective: 'Check 文' });
  });

  it('recognizes whole OpenCode controls without rewriting other objectives', () => {
    for (const [argument, action] of [
      ['Clear', 'clear'], ['"clear"', 'clear'], ['PAUSE', 'pause'], ["' pause '", 'pause'],
      ['“ REsUmE ”', 'resume'], ['‘clear’', 'clear'], ['""', 'show'], ['“  ”', 'show'],
    ]) {
      expect(parseGoalCommand('/goal ' + argument)).toEqual({ action });
    }
    for (const objective of ['clear later', '"Clear the deck"', '“clear’', '"\'pause\'"', 'PAUSE\nthen ship', 'stop']) {
      expect(parseGoalCommand('/goal ' + objective)).toEqual({ action: 'set', objective });
    }
    expect(parseGoalCommand('"/goal clear"')).toBeUndefined();
    expect(parseGoalCommand('/STOP')).toBeUndefined();
  });

  it('requires a current private verification before resume and leaves pause and clear available', async () => {
    const goal = { leg: { v: 2 as const, epoch: 1, sender: 'kid', n: 'nonce', idx: 1 }, ciphertext: 'record' };
    const state = { sessionId: 's', goal, goalActive: false, canEdit: true, private: true, stale: false };
    const resume = { action: 'resume' } as const;
    const verify = vi.fn().mockRejectedValueOnce(new Error('invalid')).mockResolvedValue('work');
    await expect(goalChange(state, resume, vi.fn())).rejects.toThrow();
    await expect(goalChange(state, resume, vi.fn(), verify)).rejects.toThrow('invalid');
    await expect(goalChange(state, resume, vi.fn(), verify)).resolves.toEqual({ goal, active: true });
    expect(verify).toHaveBeenCalledWith(goal);
    await expect(goalChange(state, { action: 'pause' }, vi.fn())).resolves.toEqual({ goal, active: false });
    await expect(goalChange(state, { action: 'clear' }, vi.fn())).resolves.toEqual({ goal: null, active: false });
  });

  it('reads and writes the conversation objective separately from history', async () => {
    const state = { sessionId: 's', goal: 'build', goalActive: true, canEdit: true, private: false, stale: false };
    const get = vi.fn().mockResolvedValue(state);
    const put = vi.fn().mockResolvedValue({ ...state, goal: null, goalActive: false });
    const api = new SessionsAPI({ get, put });
    expect(await api.getSessionGoal('s')).toEqual(state);
    expect(get).toHaveBeenCalledWith('/sessions/s/goal');
    expect((await api.setSessionGoal('s', null)).goal).toBeNull();
    expect(put).toHaveBeenCalledWith('/sessions/s/goal', { goal: null, goal_active: false });
    await api.setSessionGoal('s', null, false, state);
    expect(put).toHaveBeenLastCalledWith('/sessions/s/goal', {
      goal: null, goal_active: false, expected: { goal: 'build', goal_active: true },
    });
    await expect(api.setSessionGoal('other', null, false, state)).rejects.toThrow();
  });

  it.each([true, false])('delivers only negotiated same-session goals (enabled %s)', async enabled => {
    const { wss, api, close } = await server();
    const stop = new AbortController();
    const events: unknown[] = [];
    const state = { sessionId: 's', goal: 'build', goalActive: true, canEdit: true, private: false, stale: false };
    wss.on('connection', ws => {
      ws.send(JSON.stringify({ type: 'ready' }));
      ws.on('message', bytes => {
        const cmd = JSON.parse(String(bytes));
        if (cmd.type !== 'sessionSubscribe' || !cmd.sessionGoal) return;
        for (const frame of [{ ...cmd, type: 'sessionSubscribed', sessionGoal: enabled },
          { type: 'sessionGoal', ...state, sessionId: 'other' }, { type: 'sessionGoal', ...state },
          { type: 'sessionMessage', sessionId: 's', message: row }]) ws.send(JSON.stringify(frame));
      });
    });
    try {
      await api.subscribe('s', () => stop.abort(), {
        signal: stop.signal, onGoal: event => { events.push(event); },
      });
      expect(events).toEqual(enabled ? [state] : []);
    } finally { stop.abort(); await close(); }
  });

  it.each([true, false])('receives only negotiated, correlated recent Room activity (enabled %s)', async enabled => {
    const { wss, api, close } = await server();
    const stop = new AbortController();
    const events: unknown[] = [];
    const decision = { kind: 'decision', seq: 3, agentId: 'a', createdAt: '2026-12-01T10:00:00Z',
      choice: 'answer_now', score: 0.4, margin: 0.02, mode: 'shadow', reason: 'score',
      hold: true, firstMessageArmed: false, disposition: 'proceed' };
    const turn = { kind: 'turn', seq: 5, agentId: 'a', createdAt: '2026-12-01T10:01:00.123456+00:00' };
    const notice = { kind: 'compaction', agentId: 'a', createdAt: turn.createdAt,
      occurrenceId: 'a304c400-e0ee-4622-bbb7-0b2172580055', status: 'completed' };
    const messages: number[] = [];
    let requested;
    wss.on('connection', ws => {
      ws.send(JSON.stringify({ type: 'ready' }));
      ws.on('message', bytes => {
        const cmd = JSON.parse(String(bytes));
        if (cmd.type !== 'sessionSubscribe') return;
        requested = cmd;
        const activity = { type: 'roomRecentActivity', sessionId: 's', requestId: cmd.requestId, event: decision };
        for (const frame of [{ type: 'sessionSubscribed', sessionId: 's', requestId: cmd.requestId, roomRecentActivity: enabled },
          { ...activity, requestId: 'wrong' }, { ...activity, sessionId: 'wrong' },
          { ...activity, event: { ...decision, score: -3 } }, { ...activity, event: { ...decision, choice: 'free text' } },
          ...invalidActivityTimes.flatMap(createdAt => [
            { ...activity, event: { ...decision, createdAt, mode: 'enforce', disposition: 'held' } },
            { ...activity, event: { ...turn, createdAt } },
          ]),
          { ...activity, event: { ...notice, summary: 'private' } },
          { ...activity, event: { ...notice, status: 'unknown' } },
          { ...activity, event: { ...notice, occurrenceId: 'not-an-id' } },
          activity, { ...activity, event: notice }, { ...activity, event: turn },
          { type: 'sessionMessage', sessionId: 's', message: row }]) {
          ws.send(JSON.stringify(frame));
        }
      });
    });
    try {
      await api.subscribe('s', event => { messages.push(event.message.seq); stop.abort(); }, {
        signal: stop.signal, onRoomRecentActivity: event => events.push(event),
      });
      expect(messages).toEqual([row.seq]);
      expect(requested).toEqual({ type: 'sessionSubscribe', sessionId: 's', requestId: '1', roomRecentActivity: true });
      expect(events).toEqual(enabled ? [decision, notice, turn, null] : []);
    } finally { stop.abort(); await close(); }
  });

  it('negotiates typing and expires a snapshot even when the terminal hint is lost', async () => {
    const { wss, api, close } = await server();
    const stop = new AbortController();
    const commands: Record<string, unknown>[] = [];
    wss.on('connection', ws => {
      ws.send(JSON.stringify({ type: 'ready' }));
      ws.on('message', bytes => {
        const command = JSON.parse(String(bytes));
        commands.push(command);
        if (command.type === 'sessionSubscribe') ws.send(JSON.stringify({ ...command, type: 'sessionSubscribed' }));
        if (command.type === 'roomTyping') ws.send(JSON.stringify({ type: 'roomActivity', sessionId: 's',
          actors: [{ kind: 'agent', id: 'atlas', expiresInMs: 50 }] }));
      });
    });
    const snapshots: unknown[] = [];
    const startedAt = performance.now();
    let clock = startedAt;
    const clockSpy = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    try {
      await api.subscribe('s', () => { throw new Error('activity entered canonical history'); }, {
        signal: stop.signal, onTypingChannel: send => send?.(true), onRoomActivity: actors => {
          snapshots.push(actors);
          if (actors.length) clock = startedAt + 51;
          else stop.abort();
        },
      });
      expect(commands[0].roomActivity).toBe(true);
      expect(commands[1]).toEqual({ type: 'roomTyping', sessionId: 's', requestId: commands[0].requestId, active: true });
      expect(snapshots.slice(0, 2)).toEqual([[{ kind: 'agent', id: 'atlas' }], []]);
    } finally {
      try { stop.abort(); await close(); }
      finally { clockSpy.mockRestore(); }
    }
  });

  it('drops invalid optional snapshots while retaining good activity and canonical delivery', async () => {
    const { wss, api, close } = await server();
    const stop = new AbortController();
    const snapshots: unknown[] = [];
    wss.on('connection', ws => {
      ws.send(JSON.stringify({ type: 'ready' }));
      ws.on('message', bytes => {
        const cmd = JSON.parse(String(bytes));
        if (cmd.type !== 'sessionSubscribe') return;
        const activity = { type: 'roomActivity', sessionId: 's', actors: [{ kind: 'agent', id: 'a', expiresInMs: 60000 }] };
        for (const frame of [{ ...cmd, type: 'sessionSubscribed' }, activity, { ...activity, actors: [null] },
          { ...activity, sessionId: 'other', actors: [] }, { type: 'sessionMessage', sessionId: 's', message: row }]) {
          ws.send(JSON.stringify(frame));
        }
      });
    });
    try {
      await api.subscribe('s', event => {
        expect(event.message.seq).toBe(1);
        expect(snapshots).toEqual([[{ kind: 'agent', id: 'a' }]]);
        stop.abort();
      }, { signal: stop.signal, onRoomActivity: actors => snapshots.push(actors) });
      expect(stop.signal.aborted).toBe(true);
    } finally { stop.abort(); await close(); }
  });

  it('delivers only exact valid session activity and preserves canonical messages', async () => {
    const { wss, api, close } = await server();
    const stop = new AbortController();
    const activities: unknown[] = [];
    const fingerprint = 'a'.repeat(40);
    wss.on('connection', ws => {
      ws.send(JSON.stringify({ type: 'ready' }));
      ws.on('message', bytes => {
        const command = JSON.parse(String(bytes));
        if (command.type !== 'sessionSubscribe') return;
        ws.send(JSON.stringify({ ...command, type: 'sessionSubscribed' }));
        for (const frame of [
          { type: 'sessionSnapshot', sessionId: 's', fingerprint },
          { type: 'sessionSnapshot', sessionId: 'other', fingerprint },
          { type: 'sessionSnapshot', sessionId: 's' },
          { type: 'sessionSnapshot', sessionId: 's', fingerprint: 'not-a-fingerprint' },
          { type: 'sessionSnapshot', sessionId: 's', fingerprint: null },
          { type: 'sessionSnapshot', sessionId: 's', fingerprint },
          { type: 'sessionMessage', sessionId: 's', message: row },
        ]) ws.send(JSON.stringify(frame));
      });
    });
    try {
      await api.subscribe('s', () => stop.abort(), {
        signal: stop.signal,
        onSessionActivity: activity => { activities.push(activity); },
      });
      expect(activities).toEqual([
        { type: 'sessionSnapshot', sessionId: 's', fingerprint },
        { type: 'sessionSnapshot', sessionId: 's', fingerprint: null },
        { type: 'sessionSnapshot', sessionId: 's', fingerprint },
      ]);
      expect(stop.signal.aborted).toBe(true);
    } finally { stop.abort(); await close(); }
  });

  it.each(['ready', 'ack'])('treats a missing %s frame after opening as terminal', async phase => {
    const originalSetTimeout = globalThis.setTimeout;
    // Shorten only the acknowledgement deadline, which the SDK arms once the
    // upgrade succeeds. The transport-open deadline reconnects by design, so it
    // keeps its real length: a slow upgrade must not race it into a retry.
    let upgraded = false;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) =>
      originalSetTimeout(callback, ms === 10_000 && upgraded ? 20 : ms, ...args));
    const { wss, api, close } = await server();
    let connections = 0;
    const ready = vi.fn();
    wss.on('connection', ws => {
      upgraded = true;
      connections++;
      if (phase === 'ack') ws.send(JSON.stringify({ type: 'ready' }));
    });
    try {
      await expect(api.subscribe('s', () => {}, { onReady: ready })).rejects.toThrow('acknowledgement timed out');
      expect(connections).toBe(1);
      expect(ready).not.toHaveBeenCalled();
    } finally { timer.mockRestore(); await close(); }
  });

  it.each([
    ['AABBCCDD-1234-5678-9ABC-0123456789AB', 'aabbccdd-1234-5678-9abc-0123456789ab'],
    ['AABBCCDD123456789ABC0123456789AB', 'aabbccdd-1234-5678-9abc-0123456789ab'],
    ['room-1', 'room-1'],
  ])('uses canonical identity for reference %s', async (reference, canonical) => {
    const { wss, api, close } = await server();
    const controller = new AbortController();
    const sent: Record<string, unknown>[] = [];
    const received: unknown[] = [];
    wss.on('connection', ws => {
      ws.send(JSON.stringify({ type: 'ready' }));
      ws.on('message', raw => {
        const frame = JSON.parse(String(raw));
        sent.push(frame);
        if (frame.type !== 'sessionSubscribe') return;
        ws.send(JSON.stringify({ ...frame, type: 'sessionSubscribed' }));
        ws.send(JSON.stringify({ type: 'sessionMessage', sessionId: canonical, message: { ...row, session_id: canonical } }));
      });
    });
    try {
      await api.subscribe(reference, event => { received.push(event); controller.abort(); }, { signal: controller.signal });
      expect(sent[0]).toMatchObject({ type: 'sessionSubscribe', sessionId: canonical });
      expect(received).toEqual([expect.objectContaining({ sessionId: canonical,
        message: expect.objectContaining({ sessionId: canonical, messageId: 'm' }) })]);
    } finally { controller.abort(); await close(); }
  });

  it('authenticates, waits for ACK, maps canonical messages, resubscribes and aborts', async () => {
    const { wss, api, close } = await server();
    const controller = new AbortController();
    const ready = vi.fn();
    let connections = 0;
    const frames: string[] = [];
    const events: unknown[] = [];
    wss.on('connection', (ws, request) => {
      connections++;
      const url = new URL(request.url ?? '', 'http://local');
      expect(url.pathname).toBe('/ws');
      expect(url.searchParams.get('mode')).toBe('observe');
      expect(url.searchParams.get('token')).toBe('existing credential');
      ws.send(JSON.stringify({ type: 'ready' }));
      ws.on('message', raw => {
        const frame = JSON.parse(String(raw));
        frames.push(frame.type);
        if (frame.type !== 'sessionSubscribe') return;
        expect(ready).toHaveBeenCalledTimes(connections - 1);
        expect(frame.sessionId).toBe('s');
        expect(typeof frame.requestId).toBe('string');
        ws.send(JSON.stringify({ ...frame, type: 'sessionSubscribed' }));
        ws.send(JSON.stringify({ type: 'sessionMessage', sessionId: 's', message: row }));
        if (connections === 1) ws.close();
      });
    });
    try {
      await api.subscribe('s', event => {
        events.push(event);
        if (events.length === 2) controller.abort();
      }, { signal: controller.signal, onReady: ready });
      expect(connections).toBe(2);
      expect(ready).toHaveBeenCalledTimes(2);
      expect(events[0]).toMatchObject({ type: 'sessionMessage', sessionId: 's',
        message: { sessionId: 's', messageId: 'm', seq: 1, acp: row.acp, participantId: 'a' } });
      expect(frames.filter(type => type === 'sessionSubscribe')).toHaveLength(2);
      expect(frames.every(type => ['sessionSubscribe', 'sessionUnsubscribe'].includes(type))).toBe(true);
    } finally { controller.abort(); await close(); }
  });

  it.each(['product','roomOwner','roomMember'] as const)('recovers only projected receipt identity: %s', async key => {
    const { wss, api, close } = await server();
    const stop = new AbortController();
    wss.on('connection', ws => {
      ws.send(JSON.stringify({type:'ready'}));
      ws.on('message', raw => {
        const request = JSON.parse(String(raw));
        if (request.type !== 'sessionSubscribe') return;
        ws.send(JSON.stringify({...request, type:'sessionSubscribed'}));
        ws.send(JSON.stringify(fixture[key]));
      });
    });
    try {
      await api.subscribe(fixture[key].sessionId, ({ message }) => {
        const outcome = fixture.events.find(f => f.event === 'talk.outcome')!;
        const expected = key === 'product' ? { streamId: outcome.streamId, seq: outcome.seq,
          cause: outcome.cause, messageId: outcome.messageId, committedSeq: outcome.committedSeq } : key === 'roomOwner' ?
          { streamId:'s', seq:3, cause:'app_explicit_end', messageId:'s', committedSeq:19 } : null;
        expect(talkReceiptFromMessage(message)).toEqual(expected);
        expect(talkReceiptFromMessage({...message, messageId:'other'})).toBeNull();
        stop.abort();
      }, {signal:stop.signal});
    } finally { stop.abort(); await close(); }
  });

  it('narrows a committed artifact delivered by the existing subscription', async () => {
    const { wss, api, close } = await server();
    const stop = new AbortController();
    const revision = {
      sessionId: 's', artifactId: 'artifact-observer', rev: 1, uri: 'https://example.test/revision', provenance: [],
      artifact: { v: 1, data: { type: 'hypercli.host-request', requestId: 'request-observer', host: { handle: 'mbp' }, operation: { kind: 'connect', port: 9222 } } },
    };
    const observed: unknown[] = [];
    wss.on('connection', ws => {
      ws.send(JSON.stringify({ type: 'ready' }));
      ws.on('message', raw => {
        const frame = JSON.parse(String(raw));
        if (frame.type !== 'sessionSubscribe') return;
        ws.send(JSON.stringify({ ...frame, type: 'sessionSubscribed' }));
        ws.send(JSON.stringify({ type: 'sessionMessage', sessionId: 's', message: {
          session_id: 's', seq: 1, role: 'assistant', participant_id: 'atlas', participant_kind: 'agent',
          acp: { type: 'artifact', revision },
        } }));
      });
    });
    try {
      await api.subscribe('s', event => {
        observed.push(artifactRevisionFromSessionEvent(event));
        stop.abort();
      }, { signal: stop.signal });
      expect(observed).toEqual([revision]);
    } finally { stop.abort(); await close(); }
  });

  it.each(['denied', 'foreign', 'wrong-ack', 'callback'])('fails honestly without reconnecting: %s', async mode => {
    const { wss, api, close } = await server();
    let connections = 0;
    const ready = vi.fn();
    const handler = vi.fn(() => { if (mode === 'callback') throw new Error('callback failed'); });
    wss.on('connection', ws => {
      connections++;
      ws.send(JSON.stringify({ type: 'ready' }));
      ws.on('message', raw => {
        const frame = JSON.parse(String(raw));
        if (mode === 'denied') ws.send(JSON.stringify({ ...frame, type: 'sessionSubscriptionError', message: 'forbidden' }));
        else {
          ws.send(JSON.stringify({ ...frame, type: 'sessionSubscribed', requestId: mode === 'wrong-ack' ? 'wrong' : frame.requestId }));
          ws.send(JSON.stringify({ type: 'sessionMessage', sessionId: 's', message: { ...row, session_id: mode === 'foreign' ? 'other' : 's' } }));
        }
      });
    });
    try {
      await expect(api.subscribe('s', handler, { onReady: ready })).rejects.toThrow();
      expect(connections).toBe(1);
      if (mode === 'denied' || mode === 'wrong-ack') expect(ready).not.toHaveBeenCalled();
      if (mode === 'foreign') expect(handler).not.toHaveBeenCalled();
    } finally { await close(); }
  });

  it('stops reconnect backoff on abort', async () => {
    const { wss, api, close } = await server();
    const controller = new AbortController();
    let connections = 0;
    wss.on('connection', ws => { connections++; ws.close(); setTimeout(() => controller.abort(), 20); });
    try {
      await api.subscribe('s', () => {}, { signal: controller.signal });
      expect(connections).toBe(1);
    } finally { controller.abort(); await close(); }
  });

  it('reports an HTTP authorization refusal without retrying', async () => {
    let attempts = 0;
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1',
      verifyClient: (_info, done) => { attempts++; done(false, 403, 'Forbidden'); } });
    await once(wss, 'listening');
    const { port } = wss.address() as { port: number };
    const api = new SessionsAPI(new HTTPClient(`http://127.0.0.1:${port}/agents`, 'test'));
    try {
      await expect(api.subscribe('s', () => {})).rejects.toThrow('authorization failed (403)');
      expect(attempts).toBe(1);
    } finally { await new Promise<void>(resolve => wss.close(() => resolve())); }
  });

  it('aborts while waiting for the initial ready frame', async () => {
    const { wss, api, close } = await server();
    const controller = new AbortController();
    const ready = vi.fn();
    wss.on('connection', () => controller.abort());
    try {
      await api.subscribe('s', () => {}, { signal: controller.signal, onReady: ready });
      expect(ready).not.toHaveBeenCalled();
    } finally { controller.abort(); await close(); }
  });
});

describe('client session metadata', () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([{}, { meta: {} }, { meta: { resolved: ['a'], remove: null } },
    { title: null, mode: 'auto' as const, meta: { nested: { x: null } } }])(
    'preserves update omission and explicit values over HTTP: %j', async patch => {
      const row = { id: 's/id', meta: { resolved: ['a'], nested: { x: null } }, mode: 'auto' };
      const fetch = vi.fn().mockImplementation(async (url: string) => new Response(
        JSON.stringify(url.endsWith('/sessions') ? { items: [row] } : row), { status: 200 }));
      vi.stubGlobal('fetch', fetch);
      const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'caller-key'));
      const updated = await api.updateSession('s/id', patch);
      expect(fetch).toHaveBeenNthCalledWith(1, 'https://example.test/agents/sessions/s%2Fid', {
        method: 'POST', headers: { Authorization: 'Bearer caller-key', 'Content-Type': 'application/json' },
        body: JSON.stringify(patch), signal: expect.any(AbortSignal),
      });
      expect(updated.meta).toEqual(row.meta);
      expect((await api.getSession('s/id')).meta).toEqual(row.meta);
      expect((await api.listSessions()).items[0].meta).toEqual(row.meta);
    });
  it('defaults old-server metadata and propagates update errors', async () => {
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValue({ id: 'old' }),
      post: vi.fn().mockRejectedValue(new Error('422 rejected')) });
    expect((await api.getSession('old')).meta).toEqual({});
    await expect(api.updateSession('old', { meta: {} })).rejects.toThrow('422 rejected');
  });
});

describe('stored session setup', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('uses the authenticated agents API for both session and deployment helpers', async () => {
    const payload = { session_id: 's', agent_id: 'agent', setup: null };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(payload), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const deployments = new Deployments(new HTTPClient('https://product.example.test', 'product-key'),
      'agents-key', 'https://agents.example.test/agents');
    expect(await deployments.sessionSetup('s', 'agent')).toEqual(payload);
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://agents.example.test/agents/sessions/s/setup?agent_id=agent', {
      method: 'GET', headers: { Authorization: 'Bearer agents-key', 'Content-Type': 'application/json' },
      body: undefined, signal: expect.any(AbortSignal),
    });
  });
  it.each([null, { cwd: '/original', mcpServers: [] }])('reads scoped setup without losing null: %j', async setup => {
    const payload = { session_id: 'session/id', agent_id: 'agent', setup };
    const get = vi.fn().mockResolvedValue(payload);
    expect(await new SessionsAPI({ get }).getSetup('session/id', 'agent')).toEqual(payload);
    expect(get).toHaveBeenCalledExactlyOnceWith('/sessions/session%2Fid/setup', { agent_id: 'agent' });
  });
  it('defaults omitted MCP servers on retained resume setup without changing the response', async () => {
    const payload = { session_id: 's', agent_id: 'agent', setup: { cwd: '/original', additionalDirectories: ['/other'] } };
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValue(payload) });
    expect((await api.getSetup('s', 'agent')).setup).toEqual({ ...payload.setup, mcpServers: [] });
    expect(payload.setup).not.toHaveProperty('mcpServers');
  });
  it.each([null, {}, { session_id: 'other', agent_id: 'agent', setup: null },
    { session_id: 's', agent_id: 'other', setup: null },
    ...[undefined, {}, [], { cwd: '/a', mcpServers: {} }, { cwd: 1, mcpServers: [] }, { cwd: '/a', mcpServers: null }]
      .map(setup => ({ session_id: 's', agent_id: 'agent', setup }))])('rejects malformed or mismatched setup: %j', async payload => {
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValue(payload) });
    await expect(api.getSetup('s', 'agent')).rejects.toThrow('Invalid session setup response');
  });
});

describe('external session references', () => {
  it.each(['  opaque:Thread/%2f?x=A+B#片  ', '', null, undefined])(
    'retains %j independently of source in list and detail', async externalUrl => {
      const row = { id: 's', source: 'future-source',
        ...(externalUrl !== undefined ? { external_url: externalUrl } : {}) };
      const get = vi.fn().mockResolvedValueOnce({ items: [row], has_more: false }).mockResolvedValueOnce(row);
      const api = new SessionsAPI({ get });
      const catalog = (await api.listSessions()).items[0];
      const detail = await api.getSession('s');
      for (const record of [catalog, detail]) {
        expect(record.externalUrl).toBe(externalUrl ?? null);
        expect(record.source).toBe('future-source');
      }
    });
});

describe('durable session import evidence', () => {
  it.each(['retained', 'empty', 'filtered', 'unsupported', 'malformed', 'failed'] as const)(
    'preserves %s even on an empty messages page', async (status) => {
      const outcome: SessionImportOutcome = {
        status, protocol_version: 1, generation: 3, recorded_at: '2026-10-06T12:00:00Z',
        observed_updates: 5, valid_updates: 2, filtered_updates: 1,
        invalid_updates: 1, foreign_updates: 2, retained_rows: 1,
      };
      const get = vi.fn().mockResolvedValue({ id: 's', import_outcome: outcome,
        items: [{ id: 's', import_outcome: outcome }], has_more: false });
      const api = new SessionsAPI({ get });
      expect((await api.getSession('s')).importOutcome).toEqual(outcome);
      expect((await api.listSessions()).items[0].importOutcome).toEqual(outcome);
      get.mockResolvedValue({ items: [], has_more: false, import_outcome: outcome });
      const page = await api.getMessages('s', { cursor: 'older' });
      expect(page.items).toEqual([]);
      expect(page.importOutcome).toEqual(outcome);
    });
  it('keeps absent evidence unknown for old servers and live sessions', async () => {
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValue({ id: 's', items: [], has_more: false }) });
    expect((await api.getSession('s')).importOutcome).toBeNull();
    expect((await api.getMessages('s')).importOutcome).toBeNull();
  });
});

describe('product session mode', () => {
  it('reads the exact owner policy and sends one grant, binding and revision over WS', async () => {
    const agent = '3f6c9a20-1b4d-4e5f-8a7c-2d0e9f1b3a45';
    const grant = '8d1f2b34-56a7-48b9-9c01-d23e4f5a6b7c';
    const row = (mode: string, revision: number) => ({ id: context.sessionId, mode: null,
      participants: [{ kind: 'agent', participant_id: agent, internal_session_id: 'n',
        room_permission: { mode, grant_id: grant, revision } }] });
    const reply = vi.fn().mockResolvedValueOnce(row('ask', 2)).mockResolvedValueOnce(row('none', 3));
    const api = await roomPeer(reply);
    const leg = (await api.getRoomSessionDetail(context.sessionId)).participants[0];
    if (!leg.roomPermission) throw new Error('Expected a Room permission for the owner');
    expect(leg.roomPermission).toEqual({ mode: 'ask', revision: 2, grantId: grant });
    await api.setRoomPermission(context.sessionId, agent, 'n', leg.roomPermission, 'none');
    expect(reply).toHaveBeenLastCalledWith('setRoomPermission', { sessionId: context.sessionId, body: {
      mode: 'none', agent_id: agent, native_session_id: 'n', grant_id: grant, expected_revision: 2,
    } });
  });

  it('preserves each public method’s read-only client error', async () => {
    const get = vi.fn();
    const api = new SessionsAPI({ get });
    await expect(api.setMode('s', 'auto')).rejects.toThrow('Session mode updates require a writable HTTP client');
    await expect(api.updateSession('s', { mode: 'auto' })).rejects.toThrow('Session updates require a writable HTTP client');
    expect(get).not.toHaveBeenCalled();
  });

  it.each(['ask', 'auto', 'none'] as const)('posts and reads persisted %s', async mode => {
    const row = { id: 'session/id', summary_text: 'Title', mode };
    const post = vi.fn().mockResolvedValue(row);
    const get = vi.fn().mockResolvedValue(row);
    const api = new SessionsAPI({ get, post });
    expect(await api.setMode(row.id, mode)).toMatchObject({ id: row.id, summaryText: 'Title', mode });
    expect(post).toHaveBeenCalledExactlyOnceWith('/sessions/session%2Fid', { mode });
    expect((await api.getSession(row.id)).mode).toBe(mode);
    expect(get).toHaveBeenCalledExactlyOnceWith('/sessions/session%2Fid');
  });

  it('aborts a pending mode update when its signal fires', async () => {
    const fetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => new Promise((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    }));
    vi.stubGlobal('fetch', fetch);
    try {
      const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'caller-key'));
      const controller = new AbortController();
      const pending = api.setMode('s', 'auto', { signal: controller.signal });
      controller.abort(new Error('interrupted'));
      await expect(pending).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('propagates offline errors while allowing persisted mode readback', async () => {
    const error = new Error('503 runtime offline');
    const post = vi.fn().mockRejectedValue(error);
    const api = new SessionsAPI({ post, get: vi.fn().mockResolvedValue({ id: 's', mode: 'auto' }) });
    await expect(api.setMode('s', 'auto')).rejects.toBe(error);
    expect((await api.getSession('s')).mode).toBe('auto');
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('native session discovery REST', () => {
  it.each(['pending', 'running', 'complete', 'error', 'unsupported'] as const)('preserves %s independently of catalog rows', async (status) => {
    const payload: SessionDiscoveryStatus = {
      status, error_code: status === 'error' ? 'discovery_failed' : null,
      discovered_count: status === 'complete' ? 0 : null,
      queued_count: 0, importing_count: 0, last_attempt_at: null, last_completed_at: null,
    };
    const http = { get: vi.fn().mockResolvedValue(payload), post: vi.fn().mockResolvedValue(payload) };
    const api = new SessionsAPI(http);
    expect(await api.getDiscoveryStatus('agent/id')).toEqual(payload);
    expect(http.get).toHaveBeenCalledWith('/sessions/discovery', { agent_id: 'agent/id' });
    expect(await api.requestDiscovery('agent/id')).toEqual(payload);
    expect(http.post).toHaveBeenCalledWith('/sessions/discovery?agent_id=agent%2Fid');
  });

  it('propagates denied/unavailable responses rather than creating empty success', async () => {
    const http = { get: vi.fn().mockRejectedValue(new Error('403')), post: vi.fn().mockRejectedValue(new Error('503')) };
    const api = new SessionsAPI(http);
    await expect(api.getDiscoveryStatus('agent')).rejects.toThrow('403');
    await expect(api.requestDiscovery('agent')).rejects.toThrow('503');
  });
});

/**
 * §15 REST read surface (sessions/README §15). These fixtures mirror the
 * landed backend contract — `agents/backend/agents/session_routes.py`
 * `SessionListPage` / `SessionMessagePage` (`{ items, next_cursor, has_more }`
 * envelopes, snake_case fields, UUID ids, participants embedded on session rows) —
 * and pin the client half of it: paths, opaque-cursor pagination args, LIMIT
 * N+1 has_more sentinel.
 */

function fakeHttp(payload: unknown) {
  return { get: vi.fn(async () => payload) };
}

const SESSION_ID = 'b7a3d1e2-4f50-4c6a-9d2b-8c1f0a5e6d7b';
const AGENT_ID = '3f6c9a20-1b4d-4e5f-8a7c-2d0e9f1b3a45';
const USER_ID = '81c2f4e6-7a8b-49c0-b1d2-3e4f5a6b7c8d';

const sessionRow = {
  id: SESSION_ID,
  summary_text: 'investigate flaky vitest run',
  summary_keywords: ['vitest', 'flake'],
  created_at: '2026-09-25T12:00:00+00:00',
  updated_at: '2026-09-26T08:30:00+00:00',
  participants: [
    {
      kind: 'agent',
      participant_id: AGENT_ID,
      internal_session_id: 'claude-session-9f2e',
      cursor_pos: 14,
    },
    {
      kind: 'user',
      participant_id: USER_ID,
      internal_session_id: null,
      cursor_pos: 14,
    },
  ],
};

const messageRow = {
  session_id: SESSION_ID,
  seq: 42,
  role: 'assistant',
  participant_kind: 'agent',
  participant_id: AGENT_ID,
  acp: { stopReason: 'end_turn', text: 'done' },
  stop_reason: 'end_turn',
  created_at: '2026-09-26T08:30:00+00:00',
  delivered_at: '2026-09-26T08:30:05+00:00',
  completed_at: '2026-09-26T08:30:07+00:00',
};

describe('session detail HTTP contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([null, 'slack', 'future-client'])('hydrates all metadata with source %s using caller auth', async (source) => {
    const row = { ...sessionRow, source };
    const fetch = vi.fn(async (url: string) => new Response(JSON.stringify(
      url.endsWith('/sessions') ? { items: [row], has_more: false } : row,
    ), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const client = new HyperCLI({ apiKey: 'caller-key', apiUrl: 'https://example.com' });

    const detail: AcpSessionState = await client.sessions.getSession(SESSION_ID);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`https://example.com/agents/sessions/${SESSION_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer caller-key', 'Content-Type': 'application/json' },
      body: undefined,
      signal: expect.any(AbortSignal),
    });
    const record: AcpSessionRecord = {
      meta: {},
      importOutcome: null,
      externalUrl: null,
      id: SESSION_ID, source,
      summaryText: sessionRow.summary_text, summaryKeywords: sessionRow.summary_keywords,
      createdAt: sessionRow.created_at, updatedAt: sessionRow.updated_at,
      participants: [
        { kind: 'agent', participantId: AGENT_ID, internalSessionId: 'claude-session-9f2e', cursorPos: 14, nativeConfig: null },
        { kind: 'user', participantId: USER_ID, internalSessionId: null, cursorPos: 14, nativeConfig: null },
      ],
      private: false,
      privacyKnown: false,
    };
    // sessionRow carries no state fields, like a pre-state backend: absent means empty.
    expect(detail).toEqual({ ...record, lastMessageId: null, messageCount: 0, headSeq: 0, receipts: [], agentState: null });
    // The catalog read never carries state fields; only the detail read does.
    expect((await client.sessions.listSessions()).items[0]).toEqual(record);
  });

  it('parses the agent leg native_config and defaults absent or null evidence', async () => {
    const native = {
      configOptions: [{ id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'first' }],
      modes: null,
    };
    const leg = sessionRow.participants[0] as Record<string, unknown>;
    const withConfig = { ...sessionRow, participants: [{ ...leg, native_config: native }, sessionRow.participants[1]] };
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValueOnce(withConfig).mockResolvedValueOnce(sessionRow) });
    expect((await api.getSession(SESSION_ID)).participants[0].nativeConfig).toEqual(native);
    // Absent (older backend) is null, never a silent absence of the evidence.
    expect((await api.getSession(SESSION_ID)).participants[0].nativeConfig).toBeNull();
    const api2 = new SessionsAPI({ get: vi.fn().mockResolvedValueOnce(
      { ...sessionRow, participants: [{ ...leg, native_config: 'garbage' }] }) });
    await expect(api2.getSession(SESSION_ID)).rejects.toThrow(TypeError);
  });

  it('encodes the supplied platform ID without resolving runtime IDs and preserves null metadata', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      id: SESSION_ID, source: null, summary_text: null, summary_keywords: null,
      created_at: sessionRow.created_at, updated_at: sessionRow.updated_at, participants: [],
    })));
    vi.stubGlobal('fetch', fetch);
    const client = new HyperCLI({ apiKey: 'caller-key', apiUrl: 'https://example.com' });
    const detail = await client.sessions.getSession('platform/odd id?#%');
    expect(fetch.mock.calls[0][0]).toBe('https://example.com/agents/sessions/platform%2Fodd%20id%3F%23%25');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(detail).toEqual({
      meta: {},
      importOutcome: null,
      externalUrl: null,
      id: SESSION_ID, source: null, summaryText: null, summaryKeywords: [],
      createdAt: sessionRow.created_at, updatedAt: sessionRow.updated_at, participants: [],
      lastMessageId: null, messageCount: 0, headSeq: 0, receipts: [], agentState: null,
      private: false,
      privacyKnown: false,
    });
  });

  it('hydrates the state fields when the backend serves them', async () => {
    const receipt = {
      message_id: 'm-user-3', role: 'user',
      created_at: '2026-09-26T08:30:00+00:00', delivered_at: '2026-09-26T08:30:05+00:00',
      completed_at: null,
    };
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValue({ ...sessionRow,
      last_message_id: 'm-agent-7', message_count: 7, head_seq: 64, receipts: [receipt] }) });
    const detail: AcpSessionState = await api.getSession(SESSION_ID);
    expect(detail.lastMessageId).toBe('m-agent-7');
    expect(detail.messageCount).toBe(7);
    expect(detail.headSeq).toBe(64);
    expect(detail.receipts).toEqual([{ messageId: 'm-user-3', role: 'user', participantId: null,
      createdAt: receipt.created_at, deliveredAt: receipt.delivered_at, completedAt: null }]);
  });

  it.each(['live', 'archived', 'deleted'] as const)('hydrates agent connection state %s computed per request', async (agentState) => {
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValue({ ...sessionRow, agent_state: agentState }) });
    expect((await api.getSession(SESSION_ID)).agentState).toBe(agentState);
  });

  it('preserves receipt author scope in snake/camel case and leaves missing scope unknown', async () => {
    const api = new SessionsAPI(fakeHttp({ ...sessionRow, receipts: [
      { message_id: 'same-native-id', role: 'user', participant_id: AGENT_ID, completed_at: 'agent-complete' },
      { messageId: 'same-native-id', role: 'user', participantId: USER_ID, completedAt: null },
      { message_id: 'same-native-id', role: 'user' },
    ] }));
    expect((await api.getSession(SESSION_ID)).receipts.map(r => [r.messageId, r.role, r.participantId, r.completedAt]))
      .toEqual([
        ['same-native-id', 'user', AGENT_ID, 'agent-complete'],
        ['same-native-id', 'user', USER_ID, null],
        ['same-native-id', 'user', null, null],
      ]);
  });

  it.each(['draining', null])('defaults unknown or absent agent state %s to null', async (agentState) => {
    const wire = agentState === null ? { ...sessionRow } : { ...sessionRow, agent_state: agentState };
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValue(wire) });
    expect((await api.getSession(SESSION_ID)).agentState).toBeNull();
  });

  it.each([401, 403, 404, 422])('propagates HTTP %s without ACP fallback', async (status) => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ detail: 'Denied or invalid session' }), { status }));
    vi.stubGlobal('fetch', fetch);
    const client = new HyperCLI({ apiKey: 'caller-key', apiUrl: 'https://example.com' });
    const result = client.sessions.getSession(SESSION_ID);
    await expect(result).rejects.toBeInstanceOf(APIError);
    await expect(result).rejects.toMatchObject({ statusCode: status, message: expect.stringContaining('Denied or invalid session') });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('transcript search and window reads', () => {
  const hitRow = {
    session_id: SESSION_ID, seq: 42, role: 'assistant', message_id: 'agent-msg-7',
    excerpt: 'the flaky vitest run', score: null, agent_id: AGENT_ID, title: 'Stored label',
  };

  it('searches transcripts globally with the opaque page envelope', async () => {
    const http = fakeHttp({ items: [hitRow], next_cursor: 'k1', has_more: true });
    const api = new SessionsAPI(http as never);

    const page = await api.searchTranscript('flaky & run?', { cursor: 'cur/+=', limit: 25 });

    expect(http.get).toHaveBeenCalledWith('/sessions/search', { q: 'flaky & run?', cursor: 'cur/+=', limit: 25 });
    expect(page).toEqual({
      items: [{
        sessionId: SESSION_ID, seq: 42, role: 'assistant',
        messageId: 'agent-msg-7', excerpt: 'the flaky vitest run', score: null,
        agentId: AGENT_ID, title: 'Stored label',
      }],
      nextCursor: 'k1',
      hasMore: true,
    });
  });

  it('scopes a transcript search to one session and omits absent options', async () => {
    const http = fakeHttp({ items: [], next_cursor: null, has_more: false });
    const api = new SessionsAPI(http as never);

    const page = await api.searchTranscript('needle', { sessionId: 'sess/1' });

    expect(http.get).toHaveBeenCalledWith('/sessions/search', { q: 'needle', session_id: 'sess/1' });
    expect(page).toEqual({ items: [], nextCursor: null, hasMore: false });
  });

  it('tolerates pre-navigation-metadata transcript responses', async () => {
    const { agent_id, title, ...legacy } = hitRow;
    const http = fakeHttp({ items: [legacy], next_cursor: null, has_more: false });
    const page = await new SessionsAPI(http as never).searchTranscript('flaky');
    expect(page.items[0]).toMatchObject({ sessionId: SESSION_ID, agentId: null, title: null });
    expect(http.get).toHaveBeenCalledTimes(1);
  });

  it('fetches an ascending window around a focus seq', async () => {
    const http = fakeHttp({ session_id: 'sess/1', focus_seq: 10, items: [messageRow] });
    const api = new SessionsAPI(http as never);

    const window = await api.getMessagesAround('sess/1', 10, { radius: 5 });

    expect(http.get).toHaveBeenCalledWith('/sessions/sess%2F1/messages/around', { seq: 10, radius: 5 });
    expect(window.sessionId).toBe('sess/1');
    expect(window.focusSeq).toBe(10);
    expect(window.items[0].seq).toBe(42);
    expect(window.items[0].participantId).toBe(AGENT_ID);
  });

  it('hits the real agents gateway base with the bearer key', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ items: [], has_more: false }))));
    const client = new HyperCLI({ apiKey: 'caller-key', apiUrl: 'https://example.com' });
    const page = await client.sessions.searchTranscript('rollback');
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://example.com/agents/sessions/search?q=rollback',
      expect.objectContaining({ method: 'GET', headers: { Authorization: 'Bearer caller-key', 'Content-Type': 'application/json' } }),
    );
    expect(page.items).toEqual([]);
  });
});

describe('SessionsAPI (§15)', () => {
  it('returns one coherent canonical page without rewriting native identity or complete tool fields', async () => {
    const output = 'large output '.repeat(10000);
    const acp = { type: 'session/update', protocolVersion: 1, params: { sessionId: 'native-session', update: {
      sessionUpdate: 'tool_call_update', toolCallId: 'native-tool', content: [], rawOutput: output,
    } } };
    const http = fakeHttp({ items: [
      { ...messageRow, seq: '43', message_id: 'platform-tool', acp },
      { ...messageRow, seq: 42, message_id: 'platform-tool', acp: { type: 'session/update', protocolVersion: 1,
        params: { update: { sessionUpdate: 'tool_call', toolCallId: 'native-tool', title: 'Read' } } } },
    ], next_cursor: 'opaque+/older=', has_more: true });
    const api = new SessionsAPI(http as never);
    const page = await api.getMessages('session');
    expect(http.get).toHaveBeenCalledWith('/sessions/session/messages', { limit: 20 });
    expect(page.nextCursor).toBe('opaque+/older='); expect(page.hasMore).toBe(true);
    expect(page.items.map(row => row.seq)).toEqual([43, 42]);
    expect(page.items[0].messageId).toBe('platform-tool');
    expect(page.items[0].acp).toBe(acp);
    expect(page.items[0].participantId).toBe(AGENT_ID);
    expect(page.items[0].acp).toEqual(acp);
    await api.getMessages('session', { cursor: page.nextCursor, limit: 1 });
    expect(http.get).toHaveBeenLastCalledWith('/sessions/session/messages', { cursor: 'opaque+/older=', limit: 1 });
  });
  it.each([
    [{ head_seq: 64 }, 64], [{ headSeq: 65 }, 65], [{}, null],
  ])('preserves the page receipt snapshot head without inferring it from row seq (%j)', async (fields, expected) => {
    const api = new SessionsAPI(fakeHttp({ ...fields, items: [messageRow], has_more: false }));
    const page = await api.getMessages(SESSION_ID);
    expect(page.headSeq).toBe(expected);
    expect(page.items[0].seq).toBe(messageRow.seq);
  });

  it.each([undefined, null, 'slack', 'future-client'])('decodes nullable open-ended source %s', async (source) => {
    const http = fakeHttp({ items: [{ ...sessionRow, source }], has_more: false });
    const page = await new SessionsAPI(http as never).listSessions();
    expect(page.items[0].source).toBe(source ?? null);
    expect(page.items[0].summaryText).toBe(sessionRow.summary_text);
  });
  it('lists the session catalog against /sessions with cursor+limit and parses the items envelope', async () => {
    const http = fakeHttp({ items: [sessionRow], next_cursor: 'cur-2', has_more: true });
    const api = new SessionsAPI(http as never);

    const page = await api.listSessions({ cursor: 'cur-1', limit: 25 });

    expect(http.get).toHaveBeenCalledWith('/sessions', { cursor: 'cur-1', limit: 25 });
    expect(page.nextCursor).toBe('cur-2');
    expect(page.hasMore).toBe(true);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toEqual({
      meta: {},
      importOutcome: null,
      externalUrl: null,
      id: SESSION_ID,
      source: null,
      createdAt: '2026-09-25T12:00:00+00:00',
      updatedAt: '2026-09-26T08:30:00+00:00',
      summaryText: 'investigate flaky vitest run',
      summaryKeywords: ['vitest', 'flake'],
      participants: [
        {
          kind: 'agent',
          participantId: AGENT_ID,
          internalSessionId: 'claude-session-9f2e',
          cursorPos: 14,
          nativeConfig: null,
        },
        {
          kind: 'user',
          participantId: USER_ID,
          internalSessionId: null,
          cursorPos: 14,
          nativeConfig: null,
        },
      ],
      private: false,
      privacyKnown: false,
    });
  });

  it('carries the private marker through catalog and detail; absent means false', async () => {
    const http = fakeHttp({ items: [{ ...sessionRow, private: true }, sessionRow], has_more: false });
    const api = new SessionsAPI(http as never);

    const page = await api.listSessions();

    expect(page.items[0].private).toBe(true);
    expect(page.items[0].privacyKnown).toBe(true);
    expect(page.items[1].privacyKnown).toBe(false);
    // An older Backend without the field hydrates as false, never undefined.
    expect(page.items[1].private).toBe(false);
    const detailApi = new SessionsAPI({ get: vi.fn().mockResolvedValue({ ...sessionRow, private: true }) });
    expect((await detailApi.getSession(SESSION_ID)).private).toBe(true);
  });

  it('omits cursor/limit params when not given (first page)', async () => {
    const http = fakeHttp({ items: [], next_cursor: null, has_more: false });
    const api = new SessionsAPI(http as never);

    const page = await api.listSessions();

    expect(http.get).toHaveBeenCalledWith('/sessions', {});
    expect(page).toEqual({ items: [], nextCursor: null, hasMore: false });
  });

  it('pages a session’s history via GET /sessions/{id}/messages with the opaque cursor', async () => {
    const http = fakeHttp({ items: [{ ...messageRow, message_id: 'platform-run' }], next_cursor: 'sess-1:41', has_more: true });
    const api = new SessionsAPI(http as never);

    const page = await api.getMessages('sess-1', { cursor: 'sess-1:50', limit: 50 });

    expect(http.get).toHaveBeenCalledWith('/sessions/sess-1/messages', { cursor: 'sess-1:50', limit: 50 });
    expect(page.nextCursor).toBe('sess-1:41');
    expect(page.hasMore).toBe(true);
    expect(page.items[0]).toEqual({
      messageId: 'platform-run',
      sessionId: SESSION_ID,
      seq: 42,
      role: 'assistant',
      acp: { stopReason: 'end_turn', text: 'done' },
      stopReason: 'end_turn',
      createdAt: '2026-09-26T08:30:00+00:00',
      deliveredAt: '2026-09-26T08:30:05+00:00',
      completedAt: '2026-09-26T08:30:07+00:00',
      participantKind: 'agent',
      participantId: AGENT_ID,
    });
  });

  it('leaves deliveredAt null until delivery is durable', async () => {
    const http = fakeHttp({ items: [{ ...messageRow, delivered_at: null }], next_cursor: null, has_more: false });
    const api = new SessionsAPI(http as never);

    const page = await api.getMessages('sess-1');

    expect(page.items[0].deliveredAt).toBeNull();
  });

  it('leaves completedAt null until the covering turn commits', async () => {
    const http = fakeHttp({ items: [{ ...messageRow, delivered_at: null, completed_at: null }], next_cursor: null, has_more: false });
    const api = new SessionsAPI(http as never);

    const page = await api.getMessages('sess-1');

    expect(page.items[0].completedAt).toBeNull();
    expect(page.items[0].deliveredAt).toBeNull();
  });

  it('decodes completed_at when only that receipt exists', async () => {
    const http = fakeHttp({ items: [{ ...messageRow, delivered_at: null }], next_cursor: null, has_more: false });
    const api = new SessionsAPI(http as never);

    const page = await api.getMessages('sess-1');

    expect(page.items[0].completedAt).toBe('2026-09-26T08:30:07+00:00');
  });

  it('url-encodes the session id', async () => {
    const http = fakeHttp({ items: [], has_more: false });
    const api = new SessionsAPI(http as never);

    await api.getMessages('sess/odd id');

    expect(http.get).toHaveBeenCalledWith('/sessions/sess%2Fodd%20id/messages', { limit: 20 });
  });

  it('tolerates camelCase wire keys inside rows', async () => {
    const http = fakeHttp({
      items: [
        {
          id: 's',
          summaryText: 't',
          summaryKeywords: 'oops-not-an-array',
          participants: [{ kind: 'agent', participantId: 'p', cursorPos: 3 }],
        },
      ],
      nextCursor: 'c',
      hasMore: false,
    });
    const api = new SessionsAPI(http as never);

    const page = await api.listSessions();

    expect(page.nextCursor).toBe('c');
    expect(page.items[0].summaryText).toBe('t');
    expect(page.items[0].summaryKeywords).toEqual([]);
    expect(page.items[0].participants).toEqual([
      {
        kind: 'agent',
        participantId: 'p',
        internalSessionId: null,
        cursorPos: 3,
        nativeConfig: null,
      },
    ]);
  });
});
