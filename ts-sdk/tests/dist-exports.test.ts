import { beforeAll, describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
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

// Always compile current sources: a stale dist could hide a version or export
// regression even when an earlier build already exists.
beforeAll(() => {
  execSync('npm run build', { cwd: sdkRoot, stdio: 'inherit' });
}, 180_000);

// Site workspaces consume @hypercli.com/sdk via file: -> dist/. When src
// moves ahead without a rebuild, apps and their test suites silently run
// stale code (missing exports, old behavior). This guard fails loudly.
describe('dist export parity', () => {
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
    // CodingAgent collapsed into Agent: no runtime export remains, only the
    // deprecated type alias (types do not exist at runtime).
    expect(root.CodingAgent).toBeUndefined();
    expect(agents.CodingAgent).toBeUndefined();
    expect(root.DEFAULT_PI_IMAGE).toBe(agents.DEFAULT_CODING_AGENT_IMAGES.pi);
    expect(root.DEFAULT_PI_ENV).toBe(agents.DEFAULT_PI_ENV);
    expect(root.DEFAULT_PI_ENV).toEqual({});
    const agent = root.Agent.fromDict({ id: 'pi-1', runtime: 'pi', state: 'RUNNING' });
    expect(agent).toBeInstanceOf(root.Agent);
    expect(agent.runtime).toBe('pi');
    // The single flat factory plus the one remaining deprecated facade alias.
    expect(root.Deployments.prototype.createAgent).toBeTypeOf('function');
    expect(root.Deployments.prototype.createCodingAgent).toBeTypeOf('function');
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
