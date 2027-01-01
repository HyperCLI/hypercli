import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };

const here = dirname(fileURLToPath(import.meta.url));
const sdkRoot = resolve(here, '..');

function prototypeMethods(value: unknown): string[] {
  if (typeof value !== 'function' || !value.prototype) return [];
  return Object.getOwnPropertyNames(value.prototype)
    .filter((name) => name !== 'constructor')
    .sort();
}

// Build current sources once for both suites. A parallel build in another
// test file can truncate declarations while the transport check reads them.
beforeAll(() => {
  execSync('npm run build', { cwd: sdkRoot, stdio: 'inherit' });
}, 180_000);

// Site workspaces consume @hypercli.com/sdk via file: -> dist/. When src
// moves ahead without a rebuild, apps and their test suites silently run
// stale code (missing exports, old behavior). This guard fails loudly.
describe('dist export parity', () => {
  it('compiles the published transport types without presentation fields', () => {
    execFileSync(process.execPath, [fileURLToPath(import.meta.resolve('typescript/bin/tsc')),
      '--noEmit', '--strict', '--skipLibCheck', '--module', 'NodeNext', '--target', 'ES2022',
      'tests/transport-surface.mts'], { cwd: sdkRoot, stdio: 'inherit' });
  });

  it('keeps display helpers and draft types out of public entries and declarations', async () => {
    const removed = ['AGENT_STOPPING_DELETE_OFFER_SECONDS', 'isAgentDeleteOfferable', 'sessionReactionDisplay',
      'formatRoomPrompt', 'unrollRoomPrompt', 'RoomPromptDraft', 'RoomPromptInput'];
    for (const target of Object.values(pkg.exports)) {
      if (typeof target === 'string') continue; // Artifact catalog JSON.
      const entry = 'node' in target ? target.node : target;
      const exports = await import(resolve(sdkRoot, entry.import));
      for (const name of removed) expect(exports, entry.import).not.toHaveProperty(name);
      const declaration = readFileSync(resolve(sdkRoot, entry.types), 'utf8');
      expect(declaration, entry.types).not.toMatch(new RegExp(`\\b(${removed.join('|')})\\b`));
    }
    for (const module of ['sessions', 'room-prompt']) {
      const declaration = readFileSync(resolve(sdkRoot, `dist/${module}.d.ts`), 'utf8');
      for (const name of removed) expect(declaration, module).not.toContain(name);
    }
  });

  it('retains ordered key permissions and connector configuration without display copy', async () => {
    const root = await import('../dist/index.js');
    const browser = await import('../dist/browser.js');
    const keys = await import('../dist/keys.js');
    const families = ['api', 'user', 'jobs', 'renders', 'files', 'agents', 'models', 'voice', 'flow'];
    for (const entry of [root, browser, keys]) {
      expect(entry.API_KEY_BASELINE_FAMILIES).toEqual(families.map(key => ({
        key, allowed: ['models', 'voice', 'flow'].includes(key) ? ['none', '*'] : ['none', 'self', '*'],
      })));
    }
    for (const entry of [root, browser]) {
      expect(Object.keys(entry.CHAT_INTEGRATIONS)).toEqual(['slack', 'buzz', 'teams', 'telegram']);
      for (const config of Object.values(entry.CHAT_INTEGRATIONS)) {
        expect(Object.keys(config).sort()).toEqual(['defaults', 'fields', 'secrets']);
      }
    }
  });

  it('returns native runtime method data without sign-in copy', async () => {
    const { Agent } = await import('../dist/agents.js');
    for (const [runtime, ids] of Object.entries({
      codex: ['device'], 'claude-code': ['claude-ai', 'console', 'sso'], opencode: ['provider'],
    })) {
      const methods = await Agent.fromDict({ id: 'a', runtime, state: 'RUNNING' }).auth.methods();
      expect(methods.map(method => method.id)).toEqual(ids);
      for (const method of methods) {
        expect(Object.keys(method).sort()).toEqual(['command', 'id', 'kind', 'metadata']);
        expect(method.command.length).toBeGreaterThan(0);
      }
    }
  });
  it('exports the Node-only host clients through the published subpath', async () => {
    const hosts = await import('@hypercli.com/sdk/hosts');
    expect(typeof hosts.HostPublisher.register).toBe('function');
    expect(typeof hosts.HostRuntime.prototype.connect).toBe('function');
    expect(typeof hosts.HostRuntime.prototype.exec).toBe('function');
    expect(() => new hosts.HostRuntime({ baseUrl: 'wss://example.test/ws', bearer: 'a', proof: '' })).toThrow();
    const rt = new hosts.HostRuntime({ baseUrl: 'ws://example.test/ws', bearer: 'a', proof: 'p' });
    await expect(rt.exec({ exposure: 'unpublished' })).rejects.toThrow(/WSS/);
  });
  it('reports the release version from the published manifest', async () => {
    const root = await import('../dist/index.js');
    expect(root.APP_VERSION).toBe(pkg.version);
  });
  it('exposes APIError through the package errors subpath', async () => {
    const { APIError } = await import('@hypercli.com/sdk/errors');
    const error = new APIError(403, 'forbidden');
    expect(error).toBeInstanceOf(APIError);
    expect(error.statusCode).toBe(403);
  });
  it('exports the flat Agent surface and pi defaults from root and agents entry points', async () => {
    const root = await import('../dist/index.js');
    const agents = await import('../dist/agents.js');
    expect(root.Agent).toBe(agents.Agent);
    expect(root.DEFAULT_PI_IMAGE).toBe(agents.DEFAULT_CODING_AGENT_IMAGES.pi);
    const agent = root.Agent.fromDict({ id: 'pi-1', runtime: 'pi', state: 'RUNNING' });
    expect(agent).toBeInstanceOf(root.Agent);
    expect(agent.runtime).toBe('pi');
    expect(root.Deployments.prototype.createAgent).toBeTypeOf('function');
    expect(root.Deployments.prototype.createOpenClaw).toBeUndefined();
    expect(root.Deployments.prototype.createHermesAgent).toBeUndefined();
    expect(root.Deployments.prototype.createPi).toBeUndefined();
    expect(root.Deployments.prototype.createOpenCode).toBeUndefined();
    expect(root.Deployments.prototype.startOpenClaw).toBeUndefined();
    expect(root.Deployments.prototype.startHermesAgent).toBeUndefined();
    expect(root.Deployments.prototype.createOpenClawPro).toBeUndefined();
  });

  it('exports dynamic persona APIs from the root entry point', async () => {
    const root = await import('../dist/index.js');
    expect(root.canonicalSoul).toBeTypeOf('function');
    expect(root.PersonasAPI).toBeTypeOf('function');
    expect(root.PersonaError).toBeTypeOf('function');
  });

  const entries = Object.entries(pkg.exports as Record<string, { import?: string }>)
    .filter(([, target]) => typeof target.import === 'string' && target.import.endsWith('.js'))
    .map(([subpath, target]) => {
      const importPath = target.import as string;
      return {
        subpath,
        src: resolve(sdkRoot, importPath.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')),
        dist: resolve(sdkRoot, importPath),
      };
    });

  for (const { subpath, src, dist } of entries) {
    it(`${subpath || '.'} exports match src and dist`, async () => {
      const srcModule = await import(src);
      const distModule = await import(dist);
      const srcKeys = Object.keys(srcModule).sort();
      const distKeys = Object.keys(distModule).sort();
      expect(
        distKeys,
        `ts-sdk dist is stale for ${subpath || '.'} — run: npm --prefix ts-sdk run build`,
      ).toEqual(srcKeys);

      const srcExports = srcModule as Record<string, unknown>;
      const distExports = distModule as Record<string, unknown>;
      for (const exportName of srcKeys) {
        const srcMethods = prototypeMethods(srcExports[exportName]);
        const distMethods = prototypeMethods(distExports[exportName]);
        if (srcMethods.length === 0 && distMethods.length === 0) continue;
        expect(
          distMethods,
          `ts-sdk dist class ${exportName} is stale for ${subpath || '.'} — run: npm --prefix ts-sdk run build`,
        ).toEqual(srcMethods);
      }
    });
  }
});

describe('native ESM configuration', () => {
  let packedFiles: string[];

  beforeAll(() => {
    const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], {
      cwd: sdkRoot, encoding: 'utf8',
    }));
    packedFiles = pack.files.map((file: { path: string }) => file.path);
    expect(packedFiles).toEqual(expect.arrayContaining([
      'runtime/config-require.node.js', 'runtime/config-require.browser.js', 'runtime/config-require.d.ts',
    ]));
  }, 180_000);

  it.each([false, true])('loads saved config (getBuiltinModule removed: %s)', (removeBuiltinModule) => {
    const home = mkdtempSync(join(tmpdir(), 'hypercli-native-esm-'));
    try {
      // Run only the publishable files, with no source tree or tsx loader.
      const installedSdk = join(home, 'sdk');
      for (const path of packedFiles) {
        const target = join(installedSdk, path);
        mkdirSync(dirname(target), { recursive: true });
        cpSync(join(sdkRoot, path), target);
      }
      symlinkSync(join(sdkRoot, 'node_modules'), join(installedSdk, 'node_modules'), 'dir');
      const hyperHome = join(home, 'selected');
      mkdirSync(hyperHome);
      writeFileSync(join(hyperHome, 'config'), [
        'export HYPER_API_KEY="synthetic=saved-key"',
        'export HYPER_API_BASE="https://saved.example/prefix"',
        'export HYPER_AGENTS_API_BASE="https://control.example/tenant/api///"',
      ].join('\n'));
      const result = spawnSync(process.env.HYPERCLI_TEST_NODE || process.execPath, [
        '--input-type=module', '--eval', `
          import assert from 'node:assert/strict';
          import { unlinkSync } from 'node:fs';
          assert.equal(typeof require, 'undefined');
          if (${removeBuiltinModule}) {
            delete process.getBuiltinModule;
            assert.equal(process.getBuiltinModule, undefined);
          }
          const config = await import('./dist/config.js');
          const { HyperCLI } = await import('@hypercli.com/sdk');
          assert.equal(config.getApiKey(), 'synthetic=saved-key');
          assert.equal(config.getAgentApiKey(), 'synthetic=saved-key');
          assert.equal(config.getApiUrl(), 'https://saved.example/prefix');
          assert.equal(config.getAgentsApiBaseUrl(), 'https://control.example/tenant/agents');
          const saved = new HyperCLI();
          assert.equal(saved.apiKey, 'synthetic=saved-key');
          assert.equal(saved.deployments.agentApiKey, 'synthetic=saved-key');
          assert.equal(saved.deployments.agentApiBase, 'https://control.example/tenant/agents');
          assert.equal(saved.deployments.agentsWsUrl, 'wss://control.example/tenant/ws');
          assert.equal(saved.agent.baseUrl, 'https://saved.example/prefix/v1');

          process.env.HYPER_API_KEY = 'synthetic-env-key';
          process.env.HYPER_API_BASE = 'https://env.example';
          assert.equal(config.getAgentApiKey(), 'synthetic-env-key');
          assert.equal(config.getApiUrl(), 'https://env.example');
          const explicit = new HyperCLI({
            apiKey: 'synthetic-explicit-key', agentApiKey: 'synthetic-explicit-agent',
            apiUrl: 'https://explicit.example', agentsApiBaseUrl: 'https://explicit-agent.example/agents',
          });
          assert.equal(explicit.apiKey, 'synthetic-explicit-key');
          assert.equal(explicit.deployments.agentApiKey, 'synthetic-explicit-agent');
          assert.equal(explicit.apiUrl, 'https://explicit.example');
          assert.equal(explicit.deployments.agentApiBase, 'https://explicit-agent.example/agents');
          delete process.env.HYPER_API_KEY;
          delete process.env.HYPER_API_BASE;

          config.configure('synthetic-updated-key');
          assert.equal(config.getAgentApiKey(), 'synthetic-updated-key');
          assert.equal(config.getApiUrl(), 'https://saved.example/prefix');
          config.configure('synthetic-updated-key', 'https://updated.example');
          assert.equal(config.getApiUrl(), 'https://updated.example');
          assert.equal(config.getAgentsApiBaseUrl(), 'https://control.example/tenant/agents');
          unlinkSync(process.env.HYPER_HOME + '/config');
          assert.equal(config.getApiKey(), undefined);
          assert.equal(config.getAgentApiKey(), 'synthetic-runtime-key');
          assert.equal(config.getApiUrl(), config.DEFAULT_API_URL);
        `,
      ], {
        cwd: installedSdk,
        encoding: 'utf8',
        timeout: 30_000,
        // Do not inherit credentials, loader flags, or the user's config directory.
        env: { HOME: home, USERPROFILE: home, HYPER_HOME: hyperHome, HYPER_AGENTS_API_KEY: 'synthetic-runtime-key' },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
