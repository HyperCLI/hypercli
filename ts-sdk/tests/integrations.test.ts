import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { deriveIntegrationsApiBase, IntegrationsAPI, type ConnectionInfo } from '../src/integrations.js';

const CONTRACT = JSON.parse(readFileSync(new URL('../../tests/fixtures/integrations-connection-metadata.json', import.meta.url), 'utf8'));

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.HYPER_INTEGRATIONS_API_BASE;
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('deriveIntegrationsApiBase', () => {
  it('derives the prod integrations base from the default agents base', () => {
    delete process.env.HYPER_INTEGRATIONS_API_BASE;
    expect(deriveIntegrationsApiBase('https://api.hypercli.com/agents')).toBe(
      'https://api.hypercli.com/integrations',
    );
  });

  it('strips the /agents suffix from an agents base', () => {
    expect(deriveIntegrationsApiBase('https://api.agents.dev.hypercli.com/agents')).toBe(
      'https://api.agents.dev.hypercli.com/integrations',
    );
    expect(deriveIntegrationsApiBase('https://api.dev.hypercli.com/agents/')).toBe(
      'https://api.dev.hypercli.com/integrations',
    );
  });

  it('ignores a stale namespace env override in favor of the supplied agents base', () => {
    process.env.HYPER_INTEGRATIONS_API_BASE = 'http://localhost:9000/integrations';
    expect(deriveIntegrationsApiBase('https://selected.example/agents')).toBe(
      'https://selected.example/integrations',
    );
  });
});

describe('IntegrationsAPI', () => {
  it('uses optional connection selectors without stealing provider query parameters', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    await api.proxy('notion', '/v1/search?connection_id=provider-param', {
      connectionId: 'owned-connection', headers: { 'Notion-Version': '2022-06-28' },
    });
    expect(fetchMock.mock.calls[0][0]).toContain('?connection_id=provider-param');
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      Authorization: 'Bearer key', 'X-HyperCLI-Connection-Id': 'owned-connection', 'Nango-Proxy-Notion-Version': '2022-06-28',
    });
    await api.disconnect('notion', 'owned/connection');
    expect(fetchMock.mock.calls[1][0]).toContain('/connections/notion?connection_id=owned%2Fconnection');
  });

  it('returns native multi-field credentials and imports without provider adapters', async () => {
    const native = { type: 'OAUTH1', oauth_token: 'synthetic', oauth_token_secret: 'synthetic' };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ provider: 'fourth', connection_id: 'c1', credentials: native, stack: 'dev' }))
      .mockResolvedValueOnce(jsonResponse({ connection: { connection_id: 'c2', enabled: true } }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    expect((await api.credentials('fourth', 'c1')).credentials).toEqual(native);
    expect(fetchMock.mock.calls[0][0]).toContain('/credentials/fourth?connection_id=c1');
    expect((await api.importConnection('fourth', native, { connectionConfig: { tenant: 'example' } })).id).toBe('c2');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ credentials: native, connection_config: { tenant: 'example' } });
  });

  it('preserves multiple connections and non-JSON proxy responses', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ connections: { fourth: { connected: true, connection: null,
        connections: [{ connection_id: 'c1', enabled: true }, { connection_id: 'c2', enabled: false }] } } }))
      .mockResolvedValueOnce(new Response('plain text', { headers: { 'Content-Type': 'text/plain' } }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    const rows = await api.listConnections();
    expect(rows[0].connection).toBeNull();
    expect(rows[0].connections?.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(await api.proxy('fourth', 'text')).toBe('plain text');
  });

  it('setConnectionLabel PATCHes the pencil name; null clears it', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({ provider: 'notion', label: 'work' }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });

    fetchMock.mockResolvedValueOnce(jsonResponse({ provider: 'notion', label: 'work' }));
    await api.setConnectionLabel('notion', 'work', 'c1');
    expect(fetchMock.mock.calls[0][1].method).toBe('PATCH');
    expect(fetchMock.mock.calls[0][0]).toContain('/connections/notion?connection_id=c1');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ label: 'work' });

    fetchMock.mockResolvedValueOnce(jsonResponse({ provider: 'notion', label: null }));
    await api.setConnectionLabel('notion', null, 'c1');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ label: null });
  });

  it('keeps legacy fixtures compatible without treating missing tags as an empty map', async () => {
    const row: ConnectionInfo = { id: 'c1', errors: [], hyperEnabled: true, label: null, createdAt: null };
    expect(row.tags).toBeUndefined();
    expect(row.updatedAt).toBeUndefined();
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ connections: { 'password': {
      connected: true, backend_available: true,
      connections: [{ connection_id: 'c1', label: 'Legacy', enabled: true }],
    } } }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    await expect(api.searchConnections('password', undefined, { tags: { environment: 'prod' } }))
      .rejects.toMatchObject({ statusCode: 503 });
  });

  it('requires an API key', () => {
    expect(() => new IntegrationsAPI('', { apiBase: 'http://x' })).toThrow('API key required');
  });

  it('mintToken posts with bearer auth and maps snake_case fields', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        provider: 'github',
        access_token: 'gho_secret',
        expires_at: '2026-10-01T00:00:00Z',
        stack: 'prod',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    const token = await api.mintToken('github');

    expect(fetchMock.mock.calls[0][0]).toBe('http://integrations.test/integrations/token/github');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({
        Authorization: 'Bearer key',
        'Content-Type': 'application/json',
      }),
    });
    expect(token).toEqual({
      provider: 'github',
      accessToken: 'gho_secret',
      expiresAt: '2026-10-01T00:00:00Z',
      stack: 'prod',
    });
  });

  it('proxy passes method, encoded path, and query params through', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    const result = await api.proxy('github', 'repos/octocat/Hello-World/issues', {
      method: 'post',
      body: { title: 'hi' },
      query: { state: 'open' },
    });

    expect(result).toEqual({ ok: true });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://integrations.test/integrations/proxy/github/repos/octocat/Hello-World/issues?state=open',
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ title: 'hi' }),
    });
  });

  it('listConnections normalizes the keyed connections map', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        connections: {
          github: {
            name: 'github',
            provider_id: 'github',
            display_name: 'GitHub',
            auth: 'oauth2',
            modes: ['token', 'proxy'],
            backend: 'nango',
            icon_url: '/integrations/icons/github.svg',
            connected: true,
            backend_available: true,
            connection: { connection_id: 'conn_1', created_at: '2026-09-01T00:00:00Z', enabled: false },
          },
          slack: {
            name: 'slack',
            provider_id: 'slack',
            display_name: 'Slack',
            auth: 'oauth2',
            modes: [],
            backend: 'relay',
            icon_url: '/integrations/icons/slack.svg',
            connected: false,
            backend_available: false,
          },
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    const connections = await api.listConnections();

    expect(fetchMock.mock.calls[0][0]).toBe('http://integrations.test/integrations/connections');
    expect(connections).toHaveLength(2);
    expect(connections[0]).toMatchObject({
      name: 'github',
      displayName: 'GitHub',
      modes: ['token', 'proxy'],
      connected: true,
      backendAvailable: true,
      connection: { id: 'conn_1', hyperEnabled: false, createdAt: '2026-09-01T00:00:00Z' },
    });
    expect(connections[1]).toMatchObject({
      name: 'slack',
      backend: 'relay',
      connected: false,
      backendAvailable: false,
      connection: null,
    });
  });

  it('surfaces relay 400 detail verbatim as APIError', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ detail: 'Slack is managed by the HyperCLI Slack relay' }, 400),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    await expect(api.disconnect('slack')).rejects.toMatchObject({
      statusCode: 400,
      detail: 'Slack is managed by the HyperCLI Slack relay',
    });
  });

  it('imports and searches metadata without exposing unexpected credential fields', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ connection: {
        connection_id: 'c1', label: 'Work mail', tags: { service: 'mail', environment: 'work' },
        enabled: true, password: 'synthetic-canary',
      } }))
      .mockResolvedValueOnce(jsonResponse({ connections: { 'password': {
        connected: true, backend_available: true, modes: ['credentials'], connections: [
          { connection_id: 'c1', label: 'Work mail', tags: { environment: 'work', service: 'mail' }, enabled: true },
          { connection_id: 'c2', label: 'Other', tags: { environment: 'prod', service: 'mail' }, enabled: true },
        ],
      } } }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });

    const created = await api.importConnection('password', { type: 'BASIC', username: '', password: 'synthetic-canary' }, {
      label: 'Work mail', tags: { service: 'mail', environment: 'work' },
    });
    expect(created).toEqual({ id: 'c1', errors: [], hyperEnabled: true, label: 'Work mail', tags: { environment: 'work', service: 'mail' }, createdAt: null });
    expect(JSON.stringify(created)).not.toContain('synthetic-canary');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ label: 'Work mail', tags: { environment: 'work', service: 'mail' } });

    const rows = await api.searchConnections('password', 'work', { tags: { environment: 'work' } });
    expect(rows.map((row) => row.id)).toEqual(['c1']);
    expect(fetchMock.mock.calls[1][0]).toContain('provider=password');
    expect(fetchMock.mock.calls[1][0]).toContain('query=work');
    expect(fetchMock.mock.calls[1][0]).toContain('tag=environment%3Dwork');
  });

  it('replaces and clears tags through the generic update route', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({ provider: 'password', tags: {} }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    await api.updateConnection('password', 'c1', { tags: { environment: 'prod' } });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ tags: { environment: 'prod' } });
    await api.updateConnection('password', 'c1', { tags: {} });
    expect(fetchMock.mock.calls[1][0]).toContain('/connections/password?connection_id=c1');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ tags: {} });
    await expect(api.updateConnection('password', 'c1', { tags: { nested: { no: true } as unknown as string } })).rejects.toThrow('Invalid connection tags');
    await expect(api.updateConnection('password', 'c1', { tags: new Map([['environment', 'prod']]) as unknown as Record<string, string> })).rejects.toThrow('Invalid connection tags');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('normalizes legacy whitespace fallback without narrowing authoritative Unicode matches', async () => {
    const legacyResponse = () => jsonResponse({ connections: { 'password': {
      connected: true, backend_available: true,
      connections: [{ connection_id: 'c1', label: 'Work router', tags: { locale: 'Straße' }, enabled: true }],
    } } });
    const fetchMock = vi.fn()
      .mockImplementationOnce(legacyResponse)
      .mockImplementationOnce(legacyResponse)
      .mockResolvedValueOnce(jsonResponse({ connections: { 'password': {
        connected: true, backend_available: true, filters_applied: true,
        connections: [{ connection_id: 'c1', label: 'Work router', tags: { locale: 'Straße' }, enabled: true }],
      } } }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    expect((await api.searchConnections('password', ' work ')).map((row) => row.id)).toEqual(['c1']);
    expect((await api.resolveConnection('password', ' Work router ')).id).toBe('c1');
    expect((await api.searchConnections('password', 'STRASSE')).map((row) => row.id)).toEqual(['c1']);
  });

  it('accepts the shared non-BMP 256-code-point boundary', async () => {
    const value = CONTRACT.non_bmp_boundary.character.repeat(CONTRACT.non_bmp_boundary.count);
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({ provider: 'password', tags: { emoji: value } }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    await api.updateConnection('password', 'c1', { tags: { emoji: value } });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).tags.emoji).toBe(value);
  });

  it('matches the shared backend/SDK metadata contract fixture', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ connections: { 'password': {
      connected: true, backend_available: true, connections: [CONTRACT.public_summary],
    } } }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    const [entry] = await api.listConnections({ provider: CONTRACT.provider.name });
    expect(entry.connections?.[0]).toEqual(CONTRACT.sdk_connection);
    expect(JSON.stringify(entry)).not.toContain('synthetic-fixture-password');
    for (const invalid of CONTRACT.invalid_tags) {
      await expect(api.updateConnection('password', 'c1', { tags: invalid.value })).rejects.toThrow('Invalid connection tags');
    }
  });

  it('carries updatedAt only for a row the facade stamped', async () => {
    const unstamped = { connection_id: 'old', enabled: true };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ connections: { 'password': {
      connected: true, backend_available: true,
      connections: [unstamped, { ...unstamped, connection_id: 'new', updated_at: '2026-12-10T08:00:00.000Z' }],
    } } }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    const [entry] = await api.listConnections({ provider: 'password' });
    const [oldRow, stamped] = entry.connections ?? [];
    // A row with no stamp has no key: not in the object, not in its JSON.
    expect(oldRow).not.toHaveProperty('updatedAt');
    expect(JSON.stringify(oldRow)).not.toContain('updatedAt');
    expect(stamped.updatedAt).toBe('2026-12-10T08:00:00.000Z');
  });

  it('never chooses arbitrarily among duplicate exact labels', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ connections: { 'password': {
      connected: true, backend_available: true, connections: [
        { connection_id: 'c1', label: 'Duplicate', tags: {} },
        { connection_id: 'c2', label: 'Duplicate', tags: {} },
      ],
    } } }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new IntegrationsAPI('key', { apiBase: 'http://integrations.test/integrations' });
    await expect(api.resolveConnection('password', 'Duplicate')).rejects.toMatchObject({ statusCode: 409 });
  });
});
