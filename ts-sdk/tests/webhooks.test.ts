import { afterEach, describe, expect, it, vi } from 'vitest';
import { APIError } from '../src/errors.js';
import { WebhooksAPI } from '../src/webhooks.js';
import type { Webhook } from '../src/index.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const makeApi = (agentsApiBase = 'http://agents.test/agents', key = 'key'): WebhooksAPI =>
  new WebhooksAPI(key, { agentsApiBase });

describe('Webhooks SDK', () => {
  it('requires an API key', () => {
    expect(() => new WebhooksAPI('')).toThrow('API key required for webhooks');
  });

  describe('list', () => {
    it('lists the deployment collection and maps the registration array', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        json([
          {
            id: 'wh-1',
            agent_id: 'agent-1',
            kind: 'trigger',
            state: 'active',
            url: 'https://api.unit.test/agents/webhooks/wh-1',
            created_at: '2026-12-01T00:00:00Z',
            updated_at: '2026-12-01T00:00:00Z',
          },
          {
            id: 'wh-2',
            agent_id: 'agent-2',
            kind: 'chat',
            provider: 'telegram',
            label: 'ops chat',
            state: 'revoked',
          },
        ]),
      );
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      const webhooks: Webhook[] = await api.list('agent-1');

      expect(fetchMock.mock.calls[0][0]).toBe('http://agents.test/agents/deployments/agent-1/webhooks');
      expect(fetchMock.mock.calls[0][1]).toMatchObject({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer key' }),
      });
      expect(webhooks).toEqual([
        {
          id: 'wh-1',
          agentId: 'agent-1',
          kind: 'trigger',
          provider: null,
          label: null,
          state: 'active',
          url: 'https://api.unit.test/agents/webhooks/wh-1',
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-01T00:00:00Z',
        },
        {
          id: 'wh-2',
          agentId: 'agent-2',
          kind: 'chat',
          provider: 'telegram',
          label: 'ops chat',
          state: 'revoked',
          url: null,
          createdAt: null,
          updatedAt: null,
        },
      ]);
    });

    it('encodes the deployment reference in the route', async () => {
      const fetchMock = vi.fn().mockResolvedValue(json([]));
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      await api.list('agent/1 #');

      expect(fetchMock.mock.calls[0][0]).toBe('http://agents.test/agents/deployments/agent%2F1%20%23/webhooks');
    });

    it('reads the camelCase twins of snake-case wire fields', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        json([
          {
            id: 'wh-1',
            agentId: 'agent-1',
            kind: 'trigger',
            state: 'active',
            createdAt: '2026-12-11T10:00:00Z',
            updatedAt: '2026-12-11T11:00:00Z',
          },
        ]),
      );
      vi.stubGlobal('fetch', fetchMock);

      const [webhook] = await makeApi().list('agent-1');

      expect(webhook).toMatchObject({
        agentId: 'agent-1',
        createdAt: '2026-12-11T10:00:00Z',
        updatedAt: '2026-12-11T11:00:00Z',
      });
    });

    it('prefers the snake_case spelling when both casings appear', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        json([
          {
            id: 'wh-1',
            agent_id: 'agent-1',
            agentId: 'agent-9',
            kind: 'trigger',
            state: 'active',
            created_at: '2026-12-01T00:00:00Z',
            createdAt: '2026-12-11T10:00:00Z',
            updated_at: '2026-12-02T00:00:00Z',
            updatedAt: '2026-12-11T11:00:00Z',
          },
        ]),
      );
      vi.stubGlobal('fetch', fetchMock);

      const [webhook] = await makeApi().list('agent-1');

      expect(webhook.agentId).toBe('agent-1');
      expect(webhook.createdAt).toBe('2026-12-01T00:00:00Z');
      expect(webhook.updatedAt).toBe('2026-12-02T00:00:00Z');
    });

    it('requires a non-empty agentId before any request', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      await expect(api.list(undefined as never)).rejects.toThrow('agentId is required');
      await expect(api.list('')).rejects.toThrow('agentId is required');
      await expect(api.list('   ')).rejects.toThrow('agentId is required');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('list metadata carries no secret even if a payload echoes one', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        json([{ id: 'wh-1', agent_id: 'agent-1', kind: 'trigger', secret: 'whsec-leak' }]),
      );
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      const webhooks = await api.list('agent-1');

      expect(webhooks[0].id).toBe('wh-1');
      expect((webhooks[0] as { secret?: unknown }).secret).toBeUndefined();
      expect(JSON.stringify(webhooks[0])).not.toContain('whsec-leak');
    });

    it('accepts a wrapped webhooks list payload', async () => {
      const fetchMock = vi.fn().mockResolvedValue(json({ webhooks: [] }));
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      await expect(api.list('agent-1')).resolves.toEqual([]);
    });

    it('rejects a malformed list payload instead of returning an empty list', async () => {
      const fetchMock = vi.fn().mockResolvedValue(json({ items: [] }));
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      await expect(api.list('agent-1')).rejects.toThrow('Webhooks response must be an array.');
    });

    it('surfaces a 404 as an APIError', async () => {
      const fetchMock = vi.fn().mockResolvedValue(json({ detail: 'Agent not found' }, 404));
      vi.stubGlobal('fetch', fetchMock);

      const err = await makeApi().list('missing').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(APIError);
      expect(err).toMatchObject({
        statusCode: 404,
        detail: 'Agent not found',
      });
    });
  });

  describe('register', () => {
    it('posts to the deployment webhooks route and passes the display-once secret through', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        json(
          {
            id: 'wh-1',
            agent_id: 'agent-1',
            kind: 'trigger',
            state: 'active',
            url: 'https://api.unit.test/agents/webhooks/wh-1',
            secret: 'whsec-once',
            created_at: '2026-12-01T00:00:00Z',
          },
          201,
        ),
      );
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      const registration = await api.register({ agentId: 'agent-1', kind: 'trigger' });

      expect(fetchMock.mock.calls[0][0]).toBe('http://agents.test/agents/deployments/agent-1/webhooks');
      expect(fetchMock.mock.calls[0][1]).toMatchObject({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer key' }),
        body: JSON.stringify({ kind: 'trigger' }),
      });
      expect(registration).toMatchObject({
        id: 'wh-1',
        agentId: 'agent-1',
        state: 'active',
        url: 'https://api.unit.test/agents/webhooks/wh-1',
        secret: 'whsec-once',
      });
      expect(registration.secret).toBe('whsec-once');
    });

    it('sends chat provider kinds, label, and a caller secret', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        json({ id: 'wh-telegram', kind: { provider: 'telegram' }, secret: 'whsec-once', state: 'active' }, 201),
      );
      vi.stubGlobal('fetch', fetchMock);

      // Bare origin without /agents is canon-normalized through resolveAgentsApiBase.
      const api = makeApi('http://agents.test', 'owner-key');
      const registration = await api.register({
        agentId: 'agent-1',
        kind: { provider: 'telegram' },
        label: 'ops chat',
        secret: 'whsec-mine',
      });

      expect(fetchMock.mock.calls[0][0]).toBe('http://agents.test/agents/deployments/agent-1/webhooks');
      expect(fetchMock.mock.calls[0][1]).toMatchObject({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer owner-key' }),
        body: JSON.stringify({ kind: { provider: 'telegram' }, label: 'ops chat', secret: 'whsec-mine' }),
      });
      // Service-side kind mapping tolerates the echoed chat-provider object.
      expect(registration.kind).toBe('chat');
      expect(registration.secret).toBe('whsec-once');
    });

    it('encodes agent references in the route', async () => {
      const fetchMock = vi.fn().mockResolvedValue(json({ id: 'wh-1', secret: 's', state: 'active' }, 201));
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      await api.register({ agentId: 'agent/1 #', kind: 'trigger' });

      expect(fetchMock.mock.calls[0][0]).toBe('http://agents.test/agents/deployments/agent%2F1%20%23/webhooks');
    });

    it('surfaces a 409 conflict response as an APIError', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        json({ detail: 'agent already has an active telegram webhook' }, 409),
      );
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      await expect(
        api.register({ agentId: 'agent-1', kind: { provider: 'telegram' } }),
      ).rejects.toMatchObject({
        statusCode: 409,
        detail: 'agent already has an active telegram webhook',
      });
    });

    it('requires a non-empty agentId before any request', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      await expect(api.register({ agentId: '', kind: 'trigger' })).rejects.toThrow('agentId is required');
      await expect(api.register({ agentId: '   ', kind: 'trigger' })).rejects.toThrow('agentId is required');
      await expect(api.register({ agentId: undefined as never, kind: 'trigger' })).rejects.toThrow('agentId is required');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('validates the kind before any request', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      await expect(api.register({ agentId: 'agent-1', kind: 'cron' as never })).rejects.toThrow(
        'webhook kind must be "trigger" or a { provider } chat object',
      );
      await expect(api.register({ agentId: 'agent-1', kind: { provider: '' } })).rejects.toThrow(
        'webhook kind must be "trigger" or a { provider } chat object',
      );
      await expect(api.register({ agentId: 'agent-1', kind: 'trigger', secret: '' })).rejects.toThrow(
        'webhook secret must be a non-empty string',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('revoke', () => {
    it('deletes the webhook via the deployment item route and resolves on 204', async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      await expect(api.revoke('agent-1', 'wh-1')).resolves.toBeUndefined();

      expect(fetchMock.mock.calls[0][0]).toBe('http://agents.test/agents/deployments/agent-1/webhooks/wh-1');
      expect(fetchMock.mock.calls[0][1]).toMatchObject({
        method: 'DELETE',
        headers: expect.objectContaining({ Authorization: 'Bearer key' }),
      });
    });

    it('encodes the deployment and webhook references', async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      await api.revoke('agent/1 #', 'wh/1');

      expect(fetchMock.mock.calls[0][0]).toBe('http://agents.test/agents/deployments/agent%2F1%20%23/webhooks/wh%2F1');
    });

    it('requires agentId and webhookId before any request', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      await expect(api.revoke('', 'wh-1')).rejects.toThrow('agentId is required');
      await expect(api.revoke('   ', 'wh-1')).rejects.toThrow('agentId is required');
      await expect(api.revoke('agent-1', '')).rejects.toThrow('webhookId is required');
      await expect(api.revoke(undefined as never, 'wh-1')).rejects.toThrow('agentId is required');
      await expect(api.revoke('agent-1', undefined as never)).rejects.toThrow('webhookId is required');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('surfaces a 404 as an APIError', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        json({ detail: 'webhook not found' }, 404),
      );
      vi.stubGlobal('fetch', fetchMock);

      const api = makeApi();
      await expect(api.revoke('agent-1', 'missing')).rejects.toMatchObject({
        statusCode: 404,
        detail: 'webhook not found',
      });
    });
  });
});
