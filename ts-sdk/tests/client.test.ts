import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { BrowserHyperCLI } from '../src/browser.js';
import { HyperCLI } from '../src/client.js';
import { APIError } from '../src/errors.js';

describe('HyperCLI Client', () => {
  const originalHyperApiKey = process.env.HYPER_API_KEY;
  const originalAgentApiKey = process.env.HYPER_AGENTS_API_KEY;
  const originalAgentsApiBaseUrl = process.env.AGENTS_API_BASE_URL;
  const originalAgentsWsUrl = process.env.AGENTS_WS_URL;
  const originalApiBase = process.env.HYPER_API_BASE;
  const originalApiUrl = process.env.HYPERCLI_API_URL;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.HYPER_API_KEY = 'hyper_api_test_key';
    delete process.env.HYPER_AGENTS_API_KEY;
    delete process.env.AGENTS_API_BASE_URL;
    delete process.env.AGENTS_WS_URL;
    delete process.env.HYPER_API_BASE;
    delete process.env.HYPERCLI_API_URL;
  });

  afterEach(() => {
    if (originalHyperApiKey === undefined) delete process.env.HYPER_API_KEY;
    else process.env.HYPER_API_KEY = originalHyperApiKey;

    if (originalAgentApiKey === undefined) delete process.env.HYPER_AGENTS_API_KEY;
    else process.env.HYPER_AGENTS_API_KEY = originalAgentApiKey;

    if (originalAgentsApiBaseUrl === undefined) delete process.env.AGENTS_API_BASE_URL;
    else process.env.AGENTS_API_BASE_URL = originalAgentsApiBaseUrl;

    if (originalAgentsWsUrl === undefined) delete process.env.AGENTS_WS_URL;
    else process.env.AGENTS_WS_URL = originalAgentsWsUrl;

    if (originalApiBase === undefined) delete process.env.HYPER_API_BASE;
    else process.env.HYPER_API_BASE = originalApiBase;

    if (originalApiUrl === undefined) delete process.env.HYPERCLI_API_URL;
    else process.env.HYPERCLI_API_URL = originalApiUrl;

    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('should construct client with env var/config file', () => {
    const client = new HyperCLI();
    expect(client).toBeDefined();
    expect(client.agent).toBeDefined();
    expect(client.jobs).toBeDefined();
    expect(client.billing).toBeDefined();
    expect(client.instances).toBeDefined();
    expect(client.voice).toBeDefined();
    expect(client.personas).toBeDefined();
  });

  it('reads the agent product account view and entitlement instances', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: any) => {
      calls.push(String(url));
      if (String(url).endsWith('/agents/me')) {
        return new Response(JSON.stringify({
          user_id: 'user-1',
          orchestra_user_id: 'orch-1',
          team_id: 'team-1',
          plan_id: 'team',
          auth_type: 'api_key',
          capabilities: ['agents:read'],
          auth_capabilities: ['models:inference', 'agents:none'],
          has_active_subscription: true,
          key_id: 'key-1',
          key_name: 'laptop',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (String(url).endsWith('/agents/entitlements/instances')) {
        return new Response(JSON.stringify({
          items: [{
            id: 'ent-1',
            user_id: 'user-1',
            plan_id: 'team',
            status: 'active',
            tpm_limit: 12000,
            rpm_limit: 60,
            slot_grants: { medium: 2 },
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`unexpected url ${url}`);
    }) as any;

    const client = new HyperCLI({ apiKey: 'hyper_api_test_key', apiUrl: 'https://api.test.hypercli.dev' });

    await expect(client.agentsMe()).resolves.toMatchObject({
      userId: 'user-1',
      orchestraUserId: 'orch-1',
      teamId: 'team-1',
      authCapabilities: ['models:inference', 'agents:none'],
      hasActiveSubscription: true,
      keyName: 'laptop',
    });
    const entitlements = await client.entitlementInstances();
    expect(entitlements).toHaveLength(1);
    expect(entitlements[0]).toMatchObject({ id: 'ent-1', userId: 'user-1', tpmLimit: 12000, slotGrants: { medium: 2 } });
    expect(calls).toEqual([
      'https://api.test.hypercli.dev/agents/me',
      'https://api.test.hypercli.dev/agents/entitlements/instances',
    ]);
  });

  it('should construct client with explicit API key', () => {
    process.env.HYPER_AGENTS_API_KEY = 'hyper_api_agent';
    const client = new HyperCLI({ apiKey: 'hyper_api_explicit_test_key' });
    expect(client).toBeDefined();
    expect((client.deployments as any).agentApiKey).toBe('hyper_api_explicit_test_key');
  });

  it('should throw error with empty API key', () => {
    expect(() => new HyperCLI({ apiKey: '', agentApiKey: '' })).toThrow();
  });

  it('should use product auth for deployments before the managed agent fallback', () => {
    process.env.HYPER_AGENTS_API_KEY = 'hyper_api_agent';
    process.env.HYPER_API_BASE = 'https://api.dev.hypercli.com';

    const client = new HyperCLI();
    expect(client.apiKey).toBe('hyper_api_test_key');
    expect((client.deployments as any).agentApiKey).toBe('hyper_api_test_key');
    expect((client.deployments as any).agentApiBase).toBe('https://api.dev.hypercli.com/agents');
  });

  it('should derive agent endpoints from an explicit product apiUrl', () => {
    const client = new HyperCLI({
      apiKey: 'hyper_api_test_key',
      agentApiKey: 'hyper_api_agent',
      apiUrl: 'https://api.dev.hypercli.com',
    });

    expect((client.deployments as any).agentApiBase).toBe('https://api.dev.hypercli.com/agents');
    expect(client.agent.baseUrl).toBe('https://api.agents.dev.hypercli.com/v1');
  });

  it('should send voice requests through the derived agents API base', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: any) => {
      calls.push(String(url));
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    }) as any;

    const client = new HyperCLI({
      apiKey: 'hyper_api_test_key',
      apiUrl: 'https://api.dev.hypercli.com',
    });

    await expect(client.voice.clone({ text: 'hello', refAudio: new Uint8Array([1]) })).resolves.toEqual(new Uint8Array([1, 2, 3]));
    expect(calls).toEqual(['https://api.dev.hypercli.com/agents/voice/clone']);
  });

  it('should expose HyperAgent from the browser-safe client', () => {
    const client = new BrowserHyperCLI({
      apiUrl: 'https://api.hypercli.com',
      token: 'hyper_api_test_key',
    });

    expect(client.agent).toBeDefined();
    expect(client.agent.apiKey).toBe('hyper_api_test_key');
    expect(client.agent.controlBaseUrl).toBe('https://api.hypercli.com/agents');
    expect(client.agent.baseUrl).toBe('https://api.agents.hypercli.com/v1');
    expect(client).not.toHaveProperty('workspaces');
  });

  it('should fetch compact platform status from /status', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: any) => {
      calls.push(String(url));
      return new Response(JSON.stringify({
        ok: false,
        checked_at: '2026-06-16T10:00:00Z',
        models: { 'qwen3-tts': true },
        clusters: { large: false },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as any;

    const client = new HyperCLI({
      apiKey: 'hyper_api_test_key',
      apiUrl: 'https://api.example.com',
    });

    await expect(client.status()).resolves.toEqual({
      ok: false,
      checkedAt: '2026-06-16T10:00:00Z',
      models: { 'qwen3-tts': true },
      clusters: { large: false },
    });
    expect(calls).toEqual(['https://api.example.com/agents/status']);
  });
});

describe('SkillCatalog.artifact', () => {
  const encoder = new TextEncoder();
  const artifactUrl = (artifact: string) => `https://skills.test/agents/skills/cdp-web-browsing/artifacts/${artifact}`;
  const transportSha = 'a'.repeat(64);
  const originalFetch = globalThis.fetch;
  let requests: string[];
  let reply: () => Response;

  beforeEach(() => {
    requests = [];
    reply = () => new Response('unused');
    globalThis.fetch = vi.fn(async (input: any) => {
      requests.push(String(input));
      return reply();
    }) as any;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const artifact = (name: string, path: string) =>
    new HyperCLI({ apiKey: 'hyper_api_test_key', agentsApiBaseUrl: 'https://skills.test/agents' })
      .skills.artifact(name, path);

  it.each([
    ['a byte-order mark', new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode('#!/usr/bin/env python3\r\nprint(1)\r\n')])],
    ['CRLF line endings', encoder.encode('line one\r\nline two\r\n')],
    ['multi-byte UTF-8', encoder.encode('héllo — 😀\n')],
  ])('returns the raw body with %s intact', async (_, served) => {
    reply = () => new Response(served.slice(), { headers: { 'x-skills-artifact-sha256': transportSha } });

    const result = await artifact('cdp-web-browsing', 'cdp_live.py');

    expect(result).toEqual({ bytes: served, sha256: transportSha });
    expect(result.bytes).toBeInstanceOf(Uint8Array);
    expect(requests).toEqual([artifactUrl('cdp_live.py')]);
    expect(globalThis.fetch).toHaveBeenCalledWith(artifactUrl('cdp_live.py'), expect.objectContaining({
      redirect: 'error',
      headers: expect.objectContaining({ Authorization: 'Bearer hyper_api_test_key' }),
    }));
  });

  it('returns the body even when it is not valid UTF-8', async () => {
    const served = new Uint8Array([0x66, 0x6f, 0x6f, 0xff, 0xfe, 0x00]);
    reply = () => new Response(served.slice());

    expect((await artifact('cdp-web-browsing', 'cdp_live.py')).bytes).toEqual(served);
  });

  it.each(['', '../etc', 'cdp/web', 'a b', 'x'.repeat(65)])(
    'rejects the invalid skill name %j before any fetch', async (name) => {
      await expect(artifact(name, 'cdp_live.py')).rejects.toThrow('Invalid skill name');
      expect(requests).toEqual([]);
    },
  );

  it.each([
    '../cdp_live.py', 'scripts/../../cdp_live.py', 'scripts/..', '/cdp_live.py',
    'scripts//seed.py', 'scripts/', './cdp_live.py', '.', 'a/b/c/../../../x',
  ])('rejects the artifact path %j before any fetch', async (path) => {
    await expect(artifact('cdp-web-browsing', path)).rejects.toThrow('Invalid artifact path');
    expect(requests).toEqual([]);
  });

  it('surfaces an unknown artifact as the backend rejection', async () => {
    reply = () => Response.json(
      { detail: "unknown artifact 'no-such-artifact' for skill 'cdp-web-browsing'" }, { status: 404 });

    const error = await artifact('cdp-web-browsing', 'no-such-artifact').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(APIError);
    expect((error as APIError).statusCode).toBe(404);
    expect((error as Error).message).toContain("unknown artifact 'no-such-artifact'");
    expect(requests).toEqual([artifactUrl('no-such-artifact')]);
  });

  it('passes the transport digest through and nothing else from the headers', async () => {
    reply = () => new Response('print(1)\n', {
      headers: { 'x-skills-artifact-sha256': transportSha, 'x-skills-artifact-bytes': '9', 'x-catalog-status': 'live' },
    });

    const result = await artifact('cdp-web-browsing', 'cdp_live.py');

    expect(result).toEqual({ bytes: encoder.encode('print(1)\n'), sha256: transportSha });
  });

  it('omits sha256 when the backend sends no transport digest', async () => {
    reply = () => new Response('print(1)\n');
    const result = await artifact('cdp-web-browsing', 'cdp_live.py');

    expect(result).toEqual({ bytes: encoder.encode('print(1)\n') });
    expect('sha256' in result).toBe(false);
  });
});

describe('SkillCatalog.list and get metadata', () => {
  const originalFetch = globalThis.fetch;
  let requests: string[];

  beforeEach(() => {
    requests = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const skills = () =>
    new HyperCLI({ apiKey: 'hyper_api_test_key', agentsApiBaseUrl: 'https://skills.test/agents' }).skills;

  it('normalizes legacy defaults and forwards explicit persona filter', async () => {
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith('/skills?persona=atlas')) {
        return Response.json({
          skills: [
            { name: 'hypercli', description: 'Router', commands: ['hyper me'] },
            {
              name: 'atlas-ops',
              description: 'Atlas ops',
              commands: ['hyper agents ls'],
              version: 2,
              firstrun: true,
              related_skills: ['hypercli'],
              persona: 'atlas',
            },
          ],
        });
      }
      if (url.endsWith('/skills/atlas-ops')) {
        return Response.json({
          name: 'atlas-ops',
          description: 'Atlas ops',
          commands: ['hyper agents ls'],
          version: 2,
          firstrun: true,
          related_skills: ['hypercli'],
          persona: 'atlas',
          markdown: '# Atlas ops\n',
        });
      }
      return Response.json({ skills: [{ name: 'hypercli', description: 'Router', commands: [] }] });
    }) as any;

    const general = await skills().list();
    expect(general.skills).toEqual([
      { name: 'hypercli', description: 'Router', commands: [], version: 1, firstrun: false, related_skills: [] },
    ]);
    const scoped = await skills().list({ persona: 'atlas' });
    expect(scoped.skills[1]).toEqual({
      name: 'atlas-ops',
      description: 'Atlas ops',
      commands: ['hyper agents ls'],
      version: 2,
      firstrun: true,
      related_skills: ['hypercli'],
      persona: 'atlas',
    });
    expect('persona' in scoped.skills[0]).toBe(false);
    const doc = await skills().get('atlas-ops');
    expect(doc.persona).toBe('atlas');
    expect(doc.version).toBe(2);
    expect(requests).toEqual([
      'https://skills.test/agents/skills',
      'https://skills.test/agents/skills?persona=atlas',
      'https://skills.test/agents/skills/atlas-ops',
    ]);
  });

  it('rejects invalid persona filter before fetching', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as any;
    await expect(skills().list({ persona: 'Atlas' })).rejects.toMatchObject({ code: 'persona_invalid_id' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
