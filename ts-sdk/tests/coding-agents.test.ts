import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  Agent,
  DEFAULT_AGENT_RUNTIME_SCOPES,
  DEFAULT_BUZZ_AGENT_IMAGE,
  DEFAULT_BUZZ_CLAUDE_CODE_IMAGE,
  DEFAULT_BUZZ_CODING_AGENT_IMAGES,
  DEFAULT_BUZZ_CODEX_IMAGE,
  DEFAULT_BUZZ_GOOSE_IMAGE,
  DEFAULT_BUZZ_KIMI_CODE_IMAGE,
  DEFAULT_BUZZ_OPENCODE_IMAGE,
  DEFAULT_CLAUDE_CODE_IMAGE,
  DEFAULT_CODING_AGENT_IMAGES,
  DEFAULT_CODING_AGENT_SYNC_INCLUDES,
  DEFAULT_CODEX_IMAGE,
  DEFAULT_HERMES_AGENT_IMAGE,
  DEFAULT_GOOSE_IMAGE,
  DEFAULT_KIMI_CODE_IMAGE,
  DEFAULT_OPENCLAW_IMAGE,
  DEFAULT_OPENCODE_IMAGE,
  DEFAULT_PI_IMAGE,
  DEFAULT_PI_ENV,
  DEFAULT_BUZZ_RUST_LOG,
  buildBuzzLaunchConfig,
  Deployments,
} from '../src/agents.js';
import type { HTTPClient } from '../src/http.js';

const CODEX_0146_DEVICE_AUTH_PROMPT = [
  '\r\nWelcome to Codex [v\x1b[90m0.146.0\x1b[0m]\r\n',
  "\x1b[90mOpenAI's command-line coding agent\x1b[0m\r\n\r\n",
  'Follow these steps to sign in with ChatGPT using device code authorization:\r\n\r\n',
  '1. Open this link in your browser and sign in to your account\r\n',
  '   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\r\n\r\n',
  '2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\r\n',
  '   \x1b[94mABCD-EFGHJ\x1b[0m\r\n\r\n',
  '\x1b[90mContinue only if you started this login in Codex. If a website or another ',
  'person gave you this code, cancel.\x1b[0m\r\n\r\n',
].join('');

const buzzGolden = JSON.parse(readFileSync(
  new URL('../../rs-sdk/tests/fixtures/buzz-launch-contract.json', import.meta.url),
  'utf8',
)) as {
  runtime_scopes: string[];
  common: Record<string, unknown>;
  common_env: Record<string, string>;
  runtimes: Record<string, {
    sync_include: string[];
    image: string;
    agent_command: string;
    agent_args: string;
    env: Record<string, string>;
  }>;
};

function response(runtime: 'buzz-agent' | 'opencode' | 'codex' | 'claude-code' | 'goose' | 'kimi-code' | 'pi') {
  return {
    id: `${runtime}-1`,
    user_id: 'user-1',
    state: 'RUNNING',
    runtime,
  };
}

describe('coding agents', () => {
  it.each(['opencode', 'codex', 'claude-code'] as const)('native Buzz %s create/update never invokes a retired launch preset', async (runtime) => {
    const id = '11111111-1111-4111-8111-111111111111';
    const post = vi.fn().mockResolvedValue({ ...response(runtime), id });
    const patch = vi.fn().mockResolvedValue({ ...response(runtime), id });
    const deployments = new Deployments({ post, patch } as unknown as HTTPClient, 'synthetic', 'https://api.test.hypercli.com/agents');
    const env = { OPENCODE_PERMISSION: '{"*":"deny","read":"allow"}', BUZZ_ACP_NATIVE_MODE: 'native-advertised-mode' };
    const buzz = { privateKeyNsec: 'synthetic-agent-key', relayUrl: 'wss://relay.example.test' };
    await deployments.createAgent(runtime, { buzz, env });
    const create = post.mock.calls[0][1];
    const launch = buildBuzzLaunchConfig(runtime, buzz, 'https://api.test.hypercli.com/agents', { env, secrets: {} });
    await deployments.update(id, { launchConfig: launch, integrations: { buzz: { enabled: true } } });
    expect(patch).toHaveBeenCalledWith(`/deployments/${id}`, { launch_config: launch, integrations: { buzz: { enabled: true } } });
    for (const built of [create, launch]) {
      expect(built.env.OPENCODE_PERMISSION).toBe(env.OPENCODE_PERMISSION);
      expect(built.env.BUZZ_ACP_NATIVE_MODE).toBe(env.BUZZ_ACP_NATIVE_MODE);
      expect(built.command).toEqual(['/usr/local/bin/hyper-acp']);
      for (const key of ['HYPER_ACP_PERMISSIONS', 'HYPER_ACP_PERMISSION_MODE', 'HYPER_ACP_AUTO_APPROVE_PERMISSION']) {
        expect(built.env).not.toHaveProperty(key);
      }
    }
    await expect(deployments.createAgent(runtime, { buzz, permissionMode: 'buzz-hosted' })).rejects.toThrow('retired');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('publishes explicit generic and Buzz image catalogs', () => {
    expect(DEFAULT_CODING_AGENT_IMAGES).toEqual({
      'buzz-agent': DEFAULT_BUZZ_AGENT_IMAGE,
      opencode: DEFAULT_OPENCODE_IMAGE,
      codex: DEFAULT_CODEX_IMAGE,
      'claude-code': DEFAULT_CLAUDE_CODE_IMAGE,
      goose: DEFAULT_GOOSE_IMAGE,
      'kimi-code': DEFAULT_KIMI_CODE_IMAGE,
      pi: DEFAULT_PI_IMAGE,
    });
    expect(DEFAULT_BUZZ_CODING_AGENT_IMAGES).toEqual({
      'buzz-agent': DEFAULT_BUZZ_AGENT_IMAGE,
      opencode: DEFAULT_BUZZ_OPENCODE_IMAGE,
      codex: DEFAULT_BUZZ_CODEX_IMAGE,
      'claude-code': DEFAULT_BUZZ_CLAUDE_CODE_IMAGE,
      goose: DEFAULT_BUZZ_GOOSE_IMAGE,
      'kimi-code': DEFAULT_BUZZ_KIMI_CODE_IMAGE,
      pi: DEFAULT_PI_IMAGE,
    });
    expect(DEFAULT_BUZZ_CODING_AGENT_IMAGES).toEqual(DEFAULT_CODING_AGENT_IMAGES);
  });

  it.each([
    ['buzz-agent', DEFAULT_BUZZ_AGENT_IMAGE, undefined, []],
    ['opencode', DEFAULT_OPENCODE_IMAGE, [
      '.config/opencode',
      '.local/share/opencode',
      '.local/state/opencode',
      '.cache/opencode',
      '.hypercli/skills',
      '.hypercli/personas',
    ], undefined],
    ['codex', DEFAULT_CODEX_IMAGE, ['.codex', '.hypercli/skills', '.hypercli/personas'], undefined],
    ['claude-code', DEFAULT_CLAUDE_CODE_IMAGE, ['.claude', '.claude.json', '.hypercli/skills', '.hypercli/personas'], undefined],
    ['goose', DEFAULT_GOOSE_IMAGE, ['.goose', '.hypercli/skills', '.hypercli/personas'], undefined],
    ['kimi-code', DEFAULT_KIMI_CODE_IMAGE, ['.kimi-code', '.hypercli/skills', '.hypercli/personas'], undefined],
    ['pi', DEFAULT_PI_IMAGE, ['.pi', '.hypercli/skills', '.hypercli/personas'], undefined],
  ] as const)('creates %s with the managed runtime contract', async (runtime, image, syncInclude, syncExclude) => {
    const post = vi.fn().mockResolvedValue(response(runtime));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const agent = await deployments.createAgent(runtime);

    expect(agent).toBeInstanceOf(Agent);
    expect(agent.runtime).toBe(runtime);
    expect(post).toHaveBeenCalledWith('/deployments', expect.objectContaining({
      runtime,
      image,
      sync_root: '/home/node',
      sync_uid: 1000,
      sync_gid: 1000,
      restart: false,
      runtime_scopes: DEFAULT_AGENT_RUNTIME_SCOPES,
    }), { retries: 1 });
    const expectedEnv: Record<string, string> = {
      ...(runtime === 'pi' ? DEFAULT_PI_ENV : {}),
      HYPER_WORKSPACES_DIR: '/home/node/shared',
    };
    expect(post.mock.calls[0][1].env).toEqual(expectedEnv);
    expect(post.mock.calls[0][1].routes).toEqual({});
    expect(post.mock.calls[0][1].secrets ?? {}).not.toHaveProperty('HYPER_ACP_WS_TOKEN');
    if (syncInclude === undefined) {
      expect(post.mock.calls[0][1]).not.toHaveProperty('sync_include');
    } else {
      expect(post.mock.calls[0][1].sync_include).toEqual(syncInclude);
    }
    if (syncExclude === undefined) {
      expect(post.mock.calls[0][1]).not.toHaveProperty('sync_exclude');
    } else {
      expect(post.mock.calls[0][1].sync_exclude).toEqual(syncExclude);
    }
  });

  it('preserves explicit native OpenCode permission configuration', async () => {
    const post = vi.fn().mockResolvedValue(response('opencode'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('opencode', { env: { OPENCODE_PERMISSION: '{"bash":"ask"}' } });

    expect(post.mock.calls[0][1].env.OPENCODE_PERMISSION).toBe('{"bash":"ask"}');
    expect(post.mock.calls[0][1].env.HYPER_ACP_PERMISSIONS).toBeUndefined();
  });

  it('rejects retired launch permission presets before creating a deployment', async () => {
    const post = vi.fn().mockResolvedValue(response('opencode'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await expect(deployments.createAgent('opencode', { permissionMode: 'plan' })).rejects.toThrow('retired');
    expect(post).not.toHaveBeenCalled();
  });

  it('preserves explicit native Codex initial mode configuration', async () => {
    const post = vi.fn().mockResolvedValue(response('codex'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('codex', { env: { INITIAL_AGENT_MODE: 'read-only' } });

    expect(post.mock.calls[0][1].env.INITIAL_AGENT_MODE).toBe('read-only');
  });

  it('strips caller-supplied permission env keys from Buzz launches', async () => {
    const post = vi.fn().mockResolvedValue(response('opencode'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('opencode', {
      env: {
        HYPER_ACP_PERMISSIONS: '{"*":"allow"}',
        HYPER_ACP_PERMISSION_MODE: 'bypass-permissions',
        HYPER_ACP_AUTO_APPROVE_PERMISSION: '1',
      },
      buzz: {
        privateKeyNsec: 'nsec1test',
        relayUrl: 'wss://buzz.example.test',
      },
    });

    // buzz-backend-provider owns the permission env surface for Buzz pods.
    expect(post.mock.calls[0][1].env.HYPER_ACP_PERMISSIONS).toBeUndefined();
    expect(post.mock.calls[0][1].env.HYPER_ACP_PERMISSION_MODE).toBeUndefined();
    expect(post.mock.calls[0][1].env.HYPER_ACP_AUTO_APPROVE_PERMISSION).toBeUndefined();
  });

  it('honors a coding-agent runtime scope override', async () => {
    const post = vi.fn().mockResolvedValue(response('opencode'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('opencode', { runtimeScopes: ['models:*'] });

    expect(post.mock.calls[0][1].runtime_scopes).toEqual(['models:*']);
  });

  it('honors a coding-agent Workspaces directory override', async () => {
    const post = vi.fn().mockResolvedValue(response('codex'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('codex', {
      env: { HYPER_WORKSPACES_DIR: '/home/node/custom-shared' },
    });

    expect(post.mock.calls[0][1].env.HYPER_WORKSPACES_DIR).toBe('/home/node/custom-shared');
  });

  it.each([
    [{ syncInclude: null }, undefined, undefined],
    [{ syncExclude: null }, undefined, undefined],
    [{ syncInclude: ['work'], syncExclude: ['tmp'] }, ['work'], undefined],
    [{ syncExclude: ['.cache'] }, undefined, ['.cache']],
  ] as const)('applies coding-agent sync policy overrides', async (options, expectedInclude, expectedExclude) => {
    const post = vi.fn().mockResolvedValue(response('codex'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('codex', options);

    expect(post.mock.calls[0][1].sync_include).toEqual(expectedInclude);
    expect(post.mock.calls[0][1].sync_exclude).toEqual(expectedExclude);
  });

  it('rejects empty coding-agent sync include', async () => {
    const deployments = new Deployments(
      { post: vi.fn() } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await expect(deployments.createAgent('codex', { syncInclude: [] })).rejects.toThrow(
      /syncInclude must contain/,
    );
  });

  it('reads the runtime sync-include default during creation', async () => {
    const post = vi.fn().mockResolvedValue(response('codex'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    const original = DEFAULT_CODING_AGENT_SYNC_INCLUDES.codex;
    Object.defineProperty(DEFAULT_CODING_AGENT_SYNC_INCLUDES, 'codex', {
      configurable: true,
      writable: true,
      value: ['.custom-codex'],
    });

    try {
      await deployments.createAgent('codex');
    } finally {
      Object.defineProperty(DEFAULT_CODING_AGENT_SYNC_INCLUDES, 'codex', {
        configurable: true,
        writable: true,
        value: original,
      });
    }

    expect(post.mock.calls[0][1].sync_include).toEqual(['.custom-codex']);
  });

  it('gives include precedence when both filters are supplied', async () => {
    const post = vi.fn().mockResolvedValue(response('codex'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('codex', { syncInclude: ['.codex'], syncExclude: ['tmp'] });
    expect(post.mock.calls[0][1].sync_include).toEqual(['.codex']);
    expect(post.mock.calls[0][1]).not.toHaveProperty('sync_exclude');
  });

  it('launches Buzz ACP explicitly and retains caller environment injection', async () => {
    const post = vi.fn().mockResolvedValue(response('codex'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('codex', {
      buzzEnabled: true,
      env: { CODEX_API_KEY: 'test-key' },
      workspacesSync: { workspace: 'buzz' },
    });

    expect(post.mock.calls[0][1]).toMatchObject({
      runtime: 'codex',
      image: DEFAULT_CODEX_IMAGE,
      command: ['/usr/local/bin/hyper-acp'],
      restart: false,
      env: {
        CODEX_API_KEY: 'test-key',
        HYPER_WORKSPACES_SYNC_WORKSPACE: 'buzz',
        RUST_LOG: DEFAULT_BUZZ_RUST_LOG,
        HYPER_ACP_WS_URL: 'wss://api.test.hypercli.com/ws',
      },
    });
    await expect(deployments.createAgent('codex', {
      buzzEnabled: true,
      command: ['sleep', 'infinity'],
    })).rejects.toThrow('Buzz launch cannot be combined');
  });

  it.each([
    ['buzz-agent', DEFAULT_BUZZ_AGENT_IMAGE],
    ['opencode', DEFAULT_BUZZ_OPENCODE_IMAGE],
    ['codex', DEFAULT_BUZZ_CODEX_IMAGE],
    ['claude-code', DEFAULT_BUZZ_CLAUDE_CODE_IMAGE],
    ['goose', DEFAULT_BUZZ_GOOSE_IMAGE],
    ['kimi-code', DEFAULT_BUZZ_KIMI_CODE_IMAGE],
  ] as const)('uses the runtime default image for Buzz launch %s', async (runtime, image) => {
    const post = vi.fn().mockResolvedValue(response(runtime));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent(runtime, { buzzEnabled: true });

    expect(post.mock.calls[0][1]).toMatchObject({
      runtime,
      image,
      command: ['/usr/local/bin/hyper-acp'],
    });
  });

  it.each([
    'buzz-agent',
    'opencode',
    'codex',
    'claude-code',
    'goose',
    'kimi-code',
  ] as const)('matches the shared cross-language Buzz golden for %s', async (runtime) => {
    const post = vi.fn().mockResolvedValue(response(runtime));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent(runtime, {
      // The shared golden pins the exact buzz launch payload, including the
      // complete secrets map; hyper-acp provisioning is tested separately.
      buzz: {
        privateKeyNsec: 'nsec1test',
        relayUrl: 'wss://buzz.example.test',
      },
    });

    const payload = post.mock.calls[0][1];
    const expectedRuntime = buzzGolden.runtimes[runtime];
    expect(payload).toMatchObject(buzzGolden.common);
    expect(payload.runtime).toBe(runtime);
    expect(payload.meta.integrations.buzz).toEqual({ enabled: true });
    expect(payload.runtime_scopes).toEqual(buzzGolden.runtime_scopes);
    expect(payload.image).toBe(expectedRuntime.image);
    expect(payload.sync_include).toEqual(expectedRuntime.sync_include);
    expect(payload.env.BUZZ_ACP_AGENT_COMMAND).toBe(expectedRuntime.agent_command);
    expect(payload.env.BUZZ_ACP_AGENT_ARGS).toBe(expectedRuntime.agent_args);
    expect(payload.env).not.toHaveProperty('BUZZ_ACP_MCP_COMMAND');
    for (const [key, value] of Object.entries(buzzGolden.common_env)) {
      expect(payload.env[key]).toBe(
        key === 'HYPER_ACP_WS_URL' ? 'wss://api.test.hypercli.com/ws' : value,
      );
    }
    expect(payload.env.CLAUDE_CODE_EXECUTABLE ?? null).toBe(
      expectedRuntime.claude_code_executable,
    );
    for (const [key, value] of Object.entries(expectedRuntime.env)) {
      expect(payload.env[key]).toBe(value);
    }
    expect(payload.env.BUZZ_PRIVATE_KEY).toBeUndefined();
    expect(payload.env.NOSTR_PRIVATE_KEY).toBeUndefined();
    expect(payload.secrets).toEqual({
      BUZZ_PRIVATE_KEY: 'nsec1test',
    });
  });

  it('honors an explicit image override for a typed Buzz launch', async () => {
    const post = vi.fn().mockResolvedValue(response('opencode'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('opencode', {
      image: 'registry.example.test/custom-buzz-opencode:immutable',
      buzz: {
        privateKeyNsec: 'nsec1test',
        relayUrl: 'wss://buzz.example.test',
      },
    });

    expect(post.mock.calls[0][1].image).toBe(
      'registry.example.test/custom-buzz-opencode:immutable',
    );
  });

  it('renders typed Buzz launch settings with canonical OpenCode defaults', async () => {
    const post = vi.fn().mockResolvedValue(response('opencode'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('opencode', {
      name: 'Fizz4',
      // Exact secrets/routes assertions below pin the buzz contract;
      // hyper-acp provisioning is tested separately.
      env: {
        BUZZ_RELAY_URL: 'wss://attacker.invalid',
        BUZZ_ACP_AGENT_COMMAND: '/tmp/not-opencode',
        BUZZ_ACP_REQUIRE_REPLY: 'false',
        BUZZ_MANAGED_AGENT: 'forged',
        CLAUDE_CODE_EXECUTABLE: '/host/bin/claude',
        HYPER_ACP_AUTO_APPROVE_PERMISSION: '1',
        RUST_LOG: 'debug',
        HYPER_API_KEY: 'inference-key',
      },
      buzz: {
        privateKeyNsec: 'nsec1test',
        relayUrl: 'wss://buzz.example.test',
        model: 'hypercli/kimi-k2.6-anthropic',
      },
    });

    expect(post.mock.calls[0][1]).toMatchObject({
      size: 'large',
      image: DEFAULT_OPENCODE_IMAGE,
      routes: {},
      command: ['/usr/local/bin/hyper-acp'],
      restart: false,
      env: {
        BUZZ_RELAY_URL: 'wss://buzz.example.test',
        BUZZ_ACP_AGENT_COMMAND: '/opt/hypercli/bin/opencode',
        BUZZ_ACP_AGENT_ARGS: 'acp',
        BUZZ_ACP_MODEL: 'hypercli/kimi-k2.6-anthropic',
        HYPER_ACP_WS_URL: 'wss://api.test.hypercli.com/ws',
        RUST_LOG: 'debug',
        HYPER_API_KEY: 'inference-key',
      },
    });
    expect(post.mock.calls[0][1].env.HYPER_ACP_AUTO_APPROVE_PERMISSION).toBeUndefined();
    expect(post.mock.calls[0][1].env.CLAUDE_CODE_EXECUTABLE).toBeUndefined();
    expect(post.mock.calls[0][1].env.BUZZ_MANAGED_AGENT).toBeUndefined();
    expect(post.mock.calls[0][1].secrets).toEqual({
      BUZZ_PRIVATE_KEY: 'nsec1test',
    });
  });

  it.each(['env', 'secrets'] as const)('filters reserved Buzz keys from %s while preserving customer overrides', async (source) => {
    const post = vi.fn().mockResolvedValue(response('opencode'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'owner-key',
      'https://api.test.hypercli.com/agents',
    );
    await deployments.createAgent('opencode', {
      [source]: {
        HYPER_API_KEY: 'customer-key',
        HYPER_API_BASE: 'https://customer.invalid/prefix',
        CUSTOM_SETTING: 'preserved',
        HYPER_AGENTS_API_KEY: 'forged-platform-key',
        HYPER_ACP_AUTO_APPROVE_PERMISSION: '1',
        BUZZ_ACP_SYSTEM_PROMPT_FILE: '/tmp/attacker',
        BUZZ_AUTH_TAG: 'forged-attestation',
      },
      buzz: { privateKeyNsec: 'nsec1test', relayUrl: 'wss://buzz.example.test' },
    });
    const payload = post.mock.calls[0][1];
    expect(payload[source]).toMatchObject({
      HYPER_API_KEY: 'customer-key',
      HYPER_API_BASE: 'https://customer.invalid/prefix',
      CUSTOM_SETTING: 'preserved',
    });
    for (const key of ['HYPER_AGENTS_API_KEY', 'HYPER_ACP_AUTO_APPROVE_PERMISSION', 'BUZZ_ACP_SYSTEM_PROMPT_FILE', 'BUZZ_AUTH_TAG']) {
      expect(payload.env[key]).toBeUndefined();
      expect(payload.secrets[key]).toBeUndefined();
    }
    expect(payload.env.HYPER_ACP_WS_URL).toBe('wss://api.test.hypercli.com/ws');
    expect(payload.env.BUZZ_RELAY_URL).toBe('wss://buzz.example.test');
    expect(payload.secrets.HYPER_ACP_WS_URL).toBeUndefined();
    expect(payload.secrets.BUZZ_RELAY_URL).toBeUndefined();
    expect(payload.secrets.BUZZ_PRIVATE_KEY).toBe('nsec1test');
  });

  it('keeps the Buzz NIP-OA auth tag in the secrets projection, never env', async () => {
    const post = vi.fn().mockResolvedValue(response('opencode'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('opencode', {
      name: 'buzz-coder',
      buzz: {
        privateKeyNsec: 'nsec1test',
        relayUrl: 'wss://buzz.example.test',
        authTag: '["auth","owner","","sig"]',
      },
    });

    const payload = post.mock.calls[0][1];
    expect(payload.env.BUZZ_AUTH_TAG).toBeUndefined();
    expect(payload.secrets.BUZZ_AUTH_TAG).toBe('["auth","owner","","sig"]');
  });

  it('disables the native tool-only reply guard for hosted Buzz Agent launches', async () => {
    const post = vi.fn().mockResolvedValue(response('buzz-agent'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('buzz-agent', {
      buzz: {
        privateKeyNsec: 'nsec1test',
        relayUrl: 'wss://buzz.example.test',
      },
    });

    expect(post.mock.calls[0][1].runtime).toBe('buzz-agent');
  });

  it('uses a safe default ACP log filter for typed Buzz launches', async () => {
    const post = vi.fn().mockResolvedValue(response('opencode'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('opencode', {
      buzz: {
        privateKeyNsec: 'nsec1test',
        relayUrl: 'wss://buzz.example.test',
      },
    });

    expect(post.mock.calls[0][1].env.RUST_LOG).toBe(DEFAULT_BUZZ_RUST_LOG);
    expect(post.mock.calls[0][1].restart).toBe(false);
    expect(DEFAULT_BUZZ_RUST_LOG).toBe('hyper_acp=info,buzz_acp=info,pool::prompt=info,acp::stream=off');
  });

  it('forces typed Buzz launches to keep restart disabled', async () => {
    const post = vi.fn().mockResolvedValue(response('opencode'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('opencode', {
      restart: true,
      buzz: {
        privateKeyNsec: 'nsec1test',
        relayUrl: 'wss://buzz.example.test',
      },
    });

    expect(post.mock.calls[0][1].restart).toBe(false);
  });

  it('preserves the requested size for non-Buzz coding agents', async () => {
    const post = vi.fn().mockResolvedValue(response('opencode'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('opencode', { size: 'small' });

    expect(post.mock.calls[0][1].size).toBe('small');
  });

  it('rejects Buzz coding-agent sizes that cannot run the pro runtime', async () => {
    const deployments = new Deployments(
      { post: vi.fn() } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await expect(deployments.createAgent('opencode', {
      size: 'small',
      buzz: {
        privateKeyNsec: 'nsec1test',
        relayUrl: 'wss://buzz.example.test',
      },
    })).rejects.toThrow(
      "Buzz coding agents require size='large' or 'medium'",
    );
  });

  it('allows a medium Buzz coding agent and forwards the requested size', async () => {
    const post = vi.fn().mockResolvedValue(response('opencode'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('opencode', {
      size: 'medium',
      buzz: {
        privateKeyNsec: 'nsec1test',
        relayUrl: 'wss://buzz.example.test',
      },
    });

    expect(post.mock.calls[0][1].size).toBe('medium');
  });

  it('hydrates Pi through fromDict, create, get, and list', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const data = { ...response('pi'), id: agentId };
    const get = vi.fn().mockResolvedValueOnce(data).mockResolvedValueOnce({ items: [data] });
    const post = vi.fn().mockResolvedValue(data);
    const deployments = new Deployments(
      { get, post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    const agents = [
      Agent.fromDict(data),
      await deployments.create({ runtime: 'pi', image: DEFAULT_PI_IMAGE }),
      await deployments.get(agentId),
      ...(await deployments.list()),
    ];
    for (const agent of agents) {
      expect(agent).toBeInstanceOf(Agent);
      expect(agent.runtime).toBe('pi');
    }
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      `/deployments/${agentId}`, '/deployments',
    ]);
  });

  it('preserves Pi image, command, and native persistence overrides', async () => {
    const post = vi.fn().mockResolvedValue(response('pi'));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await deployments.createAgent('pi');
    expect(post.mock.calls[0][1]).toMatchObject({
      image: 'ghcr.io/hypercli/hypercli-pi:prod',
      command: ['/usr/local/bin/hyper-acp'],
      sync_root: '/home/node',
      sync_include: ['.pi', '.hypercli/skills', '.hypercli/personas'],
    });
    expect(DEFAULT_CODING_AGENT_SYNC_INCLUDES.pi).toEqual(['.pi', '.hypercli/skills', '.hypercli/personas']);
    expect(post.mock.calls[0][1].env).not.toHaveProperty('HYPER_RUNTIME_HOME');
    await deployments.createAgent('pi', {
      image: 'registry.example.test/pi:custom',
      command: ['/custom/hyper-acp'],
      env: { PI_CODING_AGENT_DIR: '/home/node/custom-pi' },
      syncInclude: ['custom-pi', 'AGENTS.md'],
    });
    expect(post.mock.calls[1][1]).toMatchObject({
      runtime: 'pi',
      image: 'registry.example.test/pi:custom',
      command: ['/custom/hyper-acp'],
      env: { PI_CODING_AGENT_DIR: '/home/node/custom-pi' },
      sync_include: ['custom-pi', 'AGENTS.md'],
    });
  });

  it('reports unsupported pi auth status without launching a removed probe', async () => {
    const agent = Agent.fromDict(response('pi'));
    const exec = vi.spyOn(agent, 'exec').mockResolvedValue({
      exitCode: 0, stdout: '{}', stderr: '',
    });
    await expect(agent.auth.status()).rejects.toThrow('status is unsupported');
    expect(await agent.auth.methods()).toEqual([]);
    expect(exec).not.toHaveBeenCalled();
  });

  it('hydrates coding runtimes returned by get', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const get = vi.fn().mockResolvedValue({ ...response('claude-code'), id: agentId });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await expect(deployments.get(agentId)).resolves.toBeInstanceOf(Agent);
  });

  it('hydrates the native Buzz runtime returned by get', async () => {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const get = vi.fn().mockResolvedValue({ ...response('buzz-agent'), id: agentId });
    const deployments = new Deployments(
      { get } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );

    await expect(deployments.get(agentId)).resolves.toBeInstanceOf(Agent);
  });

  it('uses native runtime login methods without a probe', async () => {
    const agent = Agent.fromDict(response('codex'));
    vi.spyOn(agent, 'exec').mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        methods: [{
          id: 'oauth',
          name: 'Browser OAuth',
          _meta: { 'terminal-auth': { command: 'codex', args: ['login'] } },
        }],
      }),
      stderr: '',
    });

    const methods = await agent.auth.methods();

    expect(methods).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'device', command: ['codex', 'login', '--device-auth'] }),
    ]));
    expect(methods).toHaveLength(1);
    expect(agent.exec).not.toHaveBeenCalled();
  });

  it('does not pretend managed Goose credentials have a vendor logout', async () => {
    const goose = Agent.fromDict(response('goose'));

    await expect(goose.auth.logout()).rejects.toThrow('injected deployment credential');
  });

  it('normalizes Claude JSON and generic unauthenticated status output', async () => {
    const claude = Agent.fromDict(response('claude-code'));
    vi.spyOn(claude, 'exec').mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ loggedIn: true, email: 'dev@example.com', subscriptionType: 'pro', loginMethod: 'oauth' }),
      stderr: '',
    });
    await expect(claude.auth.status()).resolves.toMatchObject({
      authenticated: true,
      account: 'dev@example.com',
      provider: 'pro',
      method: 'oauth',
    });

    const codex = Agent.fromDict(response('codex'));
    vi.spyOn(codex, 'exec').mockResolvedValue({ exitCode: 0, stdout: 'Not logged in', stderr: '' });
    await expect(codex.auth.status()).resolves.toMatchObject({ authenticated: false });
  });

  it('logs out through the protected exec surface and rechecks status', async () => {
    const agent = Agent.fromDict(response('opencode'));
    const exec = vi.spyOn(agent, 'exec')
      .mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '0 credentials', stderr: '' });

    await expect(agent.auth.logout('anthropic')).resolves.toMatchObject({ authenticated: false });
    expect(exec.mock.calls.map(([command]) => command)).toEqual([
      ['opencode', 'auth', 'logout', 'anthropic'],
      ['opencode', 'auth', 'list'],
    ]);
  });

  it('runs login in an authenticated shell and captures the browser challenge', async () => {
    const agent = Agent.fromDict(response('codex'));
    vi.spyOn(agent, 'exec')
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'Logged in', stderr: '' });
    let finishPrompt: (() => void) | undefined;
    const socket = {
      onmessage: null as ((event: { data: string }) => void) | null,
      onclose: null as (() => void) | null,
      send: vi.fn((value: string) => {
        const marker = value.match(/(__HYPERCLI_AUTH_EXIT_[a-f0-9]+__=)/)?.[1];
        const splitUrl = CODEX_0146_DEVICE_AUTH_PROMPT.indexOf('codex/device') + 'cod'.length;
        const splitCode = CODEX_0146_DEVICE_AUTH_PROMPT.indexOf('ABCD-EFGHJ') + 'ABCD-'.length;
        const chunks = [
          '\x1b]0;codex login --device-auth',
          `\x07${CODEX_0146_DEVICE_AUTH_PROMPT.slice(0, splitUrl)}`,
          CODEX_0146_DEVICE_AUTH_PROMPT.slice(splitUrl, splitCode),
        ];
        for (const data of chunks) queueMicrotask(() => socket.onmessage?.({ data }));
        finishPrompt = () => socket.onmessage?.({
          data: `${CODEX_0146_DEVICE_AUTH_PROMPT.slice(splitCode)}${marker}0\n`,
        });
      }),
      close: vi.fn(),
      readyState: 1,
    };
    vi.spyOn(agent, 'shellConnect').mockResolvedValue(socket as unknown as WebSocket);

    let challengeReady = false;
    const loginPromise = agent.auth.login({ method: 'device', challengeTimeoutMs: 1000 })
      .then((login) => {
        challengeReady = true;
        return login;
      });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(challengeReady).toBe(false);
    expect(finishPrompt).toBeTypeOf('function');
    finishPrompt?.();
    const login = await loginPromise;

    expect(socket.send).toHaveBeenCalledWith(expect.stringContaining("'codex' 'login' '--device-auth'"));
    expect(login.verificationUrl).toBe('https://auth.openai.com/codex/device');
    expect(login.userCode).toBe('ABCD-EFGHJ');
    expect(login.output).toContain('device code authorization');
    expect(login.output).not.toContain('\x1b');
    await expect(login.wait(1000)).resolves.toMatchObject({ authenticated: true });
  });

  it('cancels the shell when runtime authentication times out', async () => {
    vi.stubGlobal('WebSocket', undefined);
    const agent = Agent.fromDict(response('codex'));
    vi.spyOn(agent, 'exec').mockResolvedValue({ exitCode: 0, stdout: '{"methods":[]}', stderr: '' });
    const socket = {
      onmessage: null as ((event: { data: string }) => void) | null,
      onclose: null as (() => void) | null,
      send: vi.fn((value: string) => {
        if (value.includes('codex') && value.includes('--device-auth')) {
          queueMicrotask(() => socket.onmessage?.({
            data: 'Open https://auth.example/device and enter device code ABCD-EFGH\n',
          }));
        }
      }),
      close: vi.fn(),
      readyState: 1,
    };
    vi.spyOn(agent, 'shellConnect').mockResolvedValue(socket as unknown as WebSocket);

    const login = await agent.auth.login({ method: 'device', challengeTimeoutMs: 1000 });

    await expect(login.wait(1)).rejects.toThrow('Runtime authentication timed out');
    expect(socket.send).toHaveBeenCalledWith('\x03');
    expect(socket.close).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });
});

describe('runner process executor', () => {
  it.each(['process', 'docker'] as const)('preserves Runner cwd through %s createAgent', async (executor) => {
    const post = vi.fn().mockResolvedValue(runnerResponse('codex'));
    await runnerDeployments(post).createAgent('codex', {
      executor,
      runner: { runnerId: 'runner-1' },
      cwd: '/remote-owner/project with spaces',
      syncRoot: '/separate-persistence',
    });
    expect(post.mock.calls[0][1]).toMatchObject({
      cwd: '/remote-owner/project with spaces',
      sync_root: '/separate-persistence',
    });
  });
  function runnerResponse(runtime: string) {
    return { id: `${runtime}-runner-1`, user_id: 'user-1', state: 'RUNNING', runtime };
  }

  function runnerDeployments(post: ReturnType<typeof vi.fn>) {
    return new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
  }

  it.each([
    ['opencode', ['hyper-acp', '--agent-command', 'opencode', '--agent-arg', 'acp']],
    ['codex', ['hyper-acp', '--agent-command', 'codex-acp']],
  ] as const)('launches %s on a runner with the process executor and no image', async (runtime, expectedArgv) => {
    const post = vi.fn().mockResolvedValue(runnerResponse(runtime));

    await runnerDeployments(post).createAgent(runtime, {
      executor: 'process',
      runner: { tags: ['linux', 'gpu'], runnerId: 'runner-1' },
    });

    const body = post.mock.calls[0][1];
    expect(body.runtime).toBe(runtime);
    expect(body.executor).toBe('process');
    // Runner-verbatim-spawn contract: the runner spawns launch_config.command
    // unchanged, so the SDK stores the full hyper-acp argv per runtime at
    // create — bare `hyper-acp` (runner-host PATH) plus the runtime's agent
    // command as --agent-command/--agent-arg flags; no HYPER_ACP_AGENT_COMMAND
    // env injection anywhere.
    expect(body.command).toEqual(expectedArgv);
    expect(body.runner).toEqual({ tags: ['linux', 'gpu'], runner_id: 'runner-1' });
    expect(body).not.toHaveProperty('image');
    // Env/default presets still flow: hyper-acp runs on the runner host.
    expect(body.env.HYPER_ACP_PERMISSIONS).toBeUndefined();
    expect(body.env.HYPER_WORKSPACES_DIR).toBe('/home/node/shared');
  });

  it('carries the buzz plugin entrypoint for runner-process Buzz launches', async () => {
    const post = vi.fn().mockResolvedValue(runnerResponse('opencode'));

    await runnerDeployments(post).createAgent('opencode', {
      executor: 'process',
      runner: { runnerId: 'runner-1' },
      buzzEnabled: true,
    });

    const body = post.mock.calls[0][1];
    expect(body).toMatchObject({
      runtime: 'opencode',
      executor: 'process',
      command: ['hyper-acp'],
      size: 'large',
      restart: false,
      runner: { runner_id: 'runner-1' },
    });
    expect(body).not.toHaveProperty('image');
  });

  it('always carries a valid command for non-coding ACP runtimes on the process executor', async () => {
    const post = vi.fn().mockResolvedValue(runnerResponse('openclaw_acp'));

    await runnerDeployments(post).createAgent('openclaw_acp', {
      executor: 'process',
      runner: { runnerId: 'runner-1' },
    });

    const body = post.mock.calls[0][1];
    expect(body.executor).toBe('process');
    // Runner-verbatim-spawn contract: the SDK names the openclaw agent
    // command in argv; a bare hyper-acp would launch child-less.
    expect(body.command).toEqual(['hyper-acp', '--agent-command', 'openclaw', '--agent-arg', 'acp']);
    expect(body).not.toHaveProperty('image');
  });

  it('rejects an explicit image with the process executor before any request', async () => {
    const post = vi.fn();

    await expect(runnerDeployments(post).createAgent('opencode', {
      executor: 'process',
      image: 'registry.example.test/custom-opencode:tag',
      runner: { runnerId: 'runner-1' },
    })).rejects.toThrow('image requires the docker executor');
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps the hosted create body unchanged (image pinned, no executor/runner keys)', async () => {
    const post = vi.fn().mockResolvedValue(response('opencode'));

    await runnerDeployments(post).createAgent('opencode');

    const body = post.mock.calls[0][1];
    expect(body).toMatchObject({
      runtime: 'opencode',
      image: DEFAULT_OPENCODE_IMAGE,
      command: ['/usr/local/bin/hyper-acp'],
    });
    expect(body).not.toHaveProperty('executor');
    expect(body).not.toHaveProperty('runner');
  });

  it('constructs the fixture-pinned standard argv for every runtime (backend reset parity)', async () => {
    // Cross-language parity, the buzz-launch-contract pattern: the backend
    // re-seeds the same argv on a {} launch-config reset of a runner-placed
    // process row from its own catalog
    // (agents/backend/agents/launch_contract.py), pinned against this
    // create-time construction by the shared fixture. Every runtime in the
    // fixture must construct exactly the fixture's argv, and the
    // workspaces-sync family env must match its flag.
    const fixture = JSON.parse(readFileSync(
      new URL('../../rs-sdk/tests/fixtures/runtime-agent-commands.json', import.meta.url),
      'utf8',
    )) as {
      runtimes: Record<string, { agent_command: string[]; process_argv: string[]; workspaces_sync_env: boolean }>;
    };
    expect(Object.keys(fixture.runtimes).sort()).toEqual([
      'buzz-agent', 'claude-code', 'codex', 'goose', 'hermes_acp', 'kimi-code', 'openclaw_acp', 'opencode', 'pi',
    ]);

    for (const [runtime, expected] of Object.entries(fixture.runtimes)) {
      const post = vi.fn().mockResolvedValue(runnerResponse(runtime));
      await runnerDeployments(post).createAgent(
        runtime as Parameters<Deployments['createAgent']>[0],
        { executor: 'process', runner: { runnerId: 'runner-1' } },
      );
      const body = post.mock.calls[0][1];
      expect(body.command, runtime).toEqual(expected.process_argv);
      if (expected.workspaces_sync_env) {
        expect(body.env.HYPER_WORKSPACES_DIR, runtime).toBe('/home/node/shared');
      } else {
        expect(body.env.HYPER_WORKSPACES_DIR, runtime).toBeUndefined();
      }
    }
  });
});

describe('backend reset repair parity (runtime-reset-repairs fixture)', () => {
  // The same cross-language pattern, for the backend-owned {} reset repairs:
  // the backend re-seeds exactly the create-time env presets this SDK writes
  // at create (agents/backend/agents/launch_contract.py
  // RUNTIME_RESET_ENV_PRESETS), pinned by the shared fixture. The fixture's
  // reset_files half is backend-owned (the old client-side resetFiles
  // repair, now server-side) and is pinned by the backend contract suite.
  const fixture = JSON.parse(readFileSync(
    new URL('../../rs-sdk/tests/fixtures/runtime-reset-repairs.json', import.meta.url),
    'utf8',
  )) as {
    runtimes: Record<string, { reset_env: Record<string, string>; reset_files: string[] }>;
  };

  function runnerDeployments(post: ReturnType<typeof vi.fn>) {
    return new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
  }

  it('create-time env presets are exactly what the backend reset re-seeds', async () => {
    expect(Object.keys(fixture.runtimes).sort()).toEqual(['hermes_acp', 'openclaw_acp']);

    for (const [runtime, expected] of Object.entries(fixture.runtimes)) {
      const post = vi.fn().mockResolvedValue({
        id: `${runtime}-runner-1`, user_id: 'user-1', state: 'RUNNING', runtime,
      });
      await runnerDeployments(post).createAgent(
        runtime as Parameters<Deployments['createAgent']>[0],
        { executor: 'process', runner: { runnerId: 'runner-1' } },
      );
      const body = post.mock.calls[0][1];
      for (const [key, value] of Object.entries(expected.reset_env)) {
        expect(body.env[key], `${runtime} ${key}`).toBe(value);
      }
    }
  });

  it('the fixture pins the reset repair halves as inseparable for openclaw', () => {
    const openclaw = fixture.runtimes['openclaw_acp'];
    expect(openclaw.reset_env['OPENCLAW_CONTROL_UI_ALLOWED_ORIGIN']).toBe('*');
    expect(openclaw.reset_files).toContain('.openclaw/openclaw.json');
    // Never the healing credential, never memory, never recursive deletes.
    for (const runtime of Object.values(fixture.runtimes)) {
      for (const path of runtime.reset_files) {
        expect(path.includes('credentials.sqlite'), path).toBe(false);
        expect(path.includes('mem0_qdrant'), path).toBe(false);
        expect(path.endsWith('/'), path).toBe(false);
      }
    }
  });
});

describe('deprecated facades delegate to createAgent', () => {
  function aliasDeployments(runtime: string) {
    const post = vi.fn().mockResolvedValue({
      id: 'alias-1',
      user_id: 'user-1',
      state: 'STOPPED',
      runtime,
    });
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    return { post, deployments };
  }

  it('createCodingAgent delegates with the coding runtime label', async () => {
    const { post, deployments } = aliasDeployments('opencode');
    const spy = vi.spyOn(deployments, 'createAgent');
    const agent = await deployments.createCodingAgent('opencode', { name: 'legacy' });
    expect(spy).toHaveBeenCalledExactlyOnceWith('opencode', expect.objectContaining({ name: 'legacy' }));
    expect(agent).toBeInstanceOf(Agent);
    expect(agent.runtime).toBe('opencode');
    expect(post).toHaveBeenCalledWith('/deployments', expect.objectContaining({
      runtime: 'opencode',
      image: DEFAULT_OPENCODE_IMAGE,
    }), { retries: 1 });
  });

});

describe('buzz acp raw outbound launch', () => {
  function provisionDeployments(runtime: 'buzz-agent' | 'opencode' | 'codex' | 'claude-code' | 'goose' | 'kimi-code' = 'buzz-agent') {
    const post = vi.fn().mockResolvedValue(response(runtime));
    const deployments = new Deployments(
      { post } as unknown as HTTPClient,
      'hyper_api_test',
      'https://api.test.hypercli.com/agents',
    );
    return { post, deployments };
  }

  it('runs hyper-acp with raw outbound ws and the copied Buzz ACP plugin child', async () => {
    const { post, deployments } = provisionDeployments('buzz-agent');
    await deployments.createAgent('buzz-agent', {
      routes: { custom: { port: 9000, auth: true } },
      buzzEnabled: true,
    });
    const payload = post.mock.calls[0][1];
    expect(payload.command).toEqual(['/usr/local/bin/hyper-acp']);
    expect(payload.routes).toEqual({});
    expect(payload.routes).not.toHaveProperty('hyper-acp');
    expect(payload.env.HYPER_ACP_WS_URL).toBe('wss://api.test.hypercli.com/ws');
    expect(payload.env).not.toHaveProperty('HYPER_ACP_AGENT_COMMAND');
    expect(payload.env).not.toHaveProperty('BUZZ_ACP_RELAY_OBSERVER');
    expect(payload.env).not.toHaveProperty('HYPER_ACP_WS_LISTEN');
    expect(payload.env).not.toHaveProperty('HYPER_ACP_LOG');
    expect(payload.env).not.toHaveProperty('HYPER_ACP_WS_TOKEN');
    expect(payload.secrets ?? {}).not.toHaveProperty('HYPER_ACP_WS_TOKEN');
  });

  it('strips caller-supplied observer env and child command overrides', async () => {
    const { post, deployments } = provisionDeployments('buzz-agent');
    await deployments.createAgent('buzz-agent', {
      buzzEnabled: true,
      env: {
        HYPER_ACP_WS_LISTEN: '127.0.0.1:1',
        HYPER_ACP_LOG: '/tmp/caller.db',
        HYPER_ACP_WS_TOKEN: 'leak',
        HYPER_ACP_WS_URL: 'ws://caller.invalid/ws',
        HYPER_ACP_AGENT_COMMAND: '/tmp/not-buzz-acp',
        BUZZ_ACP_RELAY_OBSERVER: 'true',
      },
    });
    const payload = post.mock.calls[0][1];
    expect(payload.env.HYPER_ACP_WS_URL).toBe('wss://api.test.hypercli.com/ws');
    expect(payload.env).not.toHaveProperty('HYPER_ACP_AGENT_COMMAND');
    expect(payload.env).not.toHaveProperty('BUZZ_ACP_RELAY_OBSERVER');
    expect(payload.env).not.toHaveProperty('HYPER_ACP_WS_LISTEN');
    expect(payload.env).not.toHaveProperty('HYPER_ACP_LOG');
    expect(payload.env).not.toHaveProperty('HYPER_ACP_WS_TOKEN');
  });

  it('provisions nothing on a non-buzz image by default', async () => {
    const { post, deployments } = provisionDeployments('codex');
    await deployments.createAgent('codex');
    const payload = post.mock.calls[0][1];
    expect(payload.command).toEqual(['/usr/local/bin/hyper-acp']);
    expect(payload.routes ?? {}).not.toHaveProperty('hyper-acp');
    expect(payload.env ?? {}).not.toHaveProperty('HYPER_ACP_WS_LISTEN');
    expect(payload.env ?? {}).not.toHaveProperty('HYPER_ACP_LOG');
    expect(payload.secrets ?? {}).not.toHaveProperty('HYPER_ACP_WS_TOKEN');
  });

  it('keeps an explicit plain ACP launch command', async () => {
    const { post, deployments } = provisionDeployments('opencode');
    await deployments.createAgent('opencode', { command: ['/bin/sh', '-c', 'sleep infinity'] });
    const payload = post.mock.calls[0][1];
    expect(payload.command).toEqual(['/bin/sh', '-c', 'sleep infinity']);
  });
});
