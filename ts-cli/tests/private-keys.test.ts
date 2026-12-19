/**
 * Tests for `hyper private-keys register` (087): the CLI-home custody
 * ($HYPER_HOME/private-keys.json, 0600), the kind='cli' registration with a
 * verifiable proof of possession, and the honest non-admitted state.
 *
 * Mock seam: CommandContext.client is an injectable lazy factory whose
 * keychain.register is a vi.fn — nothing touches the network.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APIError, private_, type HyperCLI, type KeychainRegisterOptions, type KeychainRegisterResult } from '@hypercli.com/sdk';
import * as privateKeys from '../src/commands/private-keys.js';
import { CliError } from '../src/core/errors.js';
import { createOutput } from '../src/core/output.js';
import type { CommandContext } from '../src/core/types.js';

let stdoutChunks: string[];
let stderrChunks: string[];
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let home: string;

const stdout = () => stdoutChunks.join('');
const stderr = () => stderrChunks.join('');
const custodyPath = () => join(home, 'private-keys.json');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hyper-private-keys-'));
  vi.stubEnv('HYPER_HOME', home);
  stdoutChunks = [];
  stderrChunks = [];
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof stdoutSpy;
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof stderrSpy;
});

afterEach(() => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function makeCtx(register: ReturnType<typeof vi.fn>): { ctx: CommandContext; clientFactory: ReturnType<typeof vi.fn> } {
  const client = { keychain: { register } } as unknown as HyperCLI;
  const clientFactory = vi.fn(async () => client);
  return { ctx: { client: clientFactory, output: createOutput('json'), format: 'json' as const }, clientFactory };
}

const REGISTER_OK: KeychainRegisterResult = {
  key_set_id: '77777777-7777-4777-8777-777777777777',
  generation: 1,
  p0: false,
  p0_generation: 0,
  superseded: [],
};

describe('hyper private-keys register', () => {
  it('mints the CLI-home custody (0600) and registers kind=cli with a verifiable PoP', async () => {
    const register = vi.fn(async () => structuredClone(REGISTER_OK));
    const { ctx } = makeCtx(register);

    await privateKeys.run(ctx, ['register', '--label', 'laptop']);

    // The custody file: $HYPER_HOME/private-keys.json, mode 0600, the pinned shape.
    expect(existsSync(custodyPath())).toBe(true);
    const record = JSON.parse(readFileSync(custodyPath(), 'utf8')) as {
      version: number; sig_sk: string; wrap_sk: string; public: { sig_kid: string; sig_pk: string; wrap_kid: string; wrap_pk: string };
    };
    expect(record.version).toBe(1);
    expect((statSync(custodyPath()).mode & 0o777)).toBe(0o600);

    expect(register).toHaveBeenCalledTimes(1);
    const body = register.mock.calls[0][0] as KeychainRegisterOptions;
    expect(body.kind).toBe('cli');
    expect(body.label).toBe('laptop');
    expect(body.sig_kid).toBe(record.public.sig_kid);
    expect(body.wrap_kid).toBe(record.public.wrap_kid);
    // The PoP opens under the registered sig_pk (the backend's verify path).
    const message = private_.popMessage(private_.b64decode(body.sig_pk), private_.b64decode(body.wrap_pk));
    expect(private_.verifyStrict(private_.b64decode(body.sig_pk), private_.b64decode(body.admission_sig), message)).toBe(true);

    // The honest state: registered is NOT admitted.
    const payload = JSON.parse(stdout()) as { registered: boolean; admitted: boolean; key_set_id: string };
    expect(payload.registered).toBe(true);
    expect(payload.admitted).toBe(false);
    expect(payload.key_set_id).toBe(REGISTER_OK.key_set_id);
  });

  it('reuses the existing custody instead of re-minting', async () => {
    const keySet = private_.generateKeySet();
    const existing = {
      version: 1,
      sig_sk: private_.b64encode(keySet.sig_sk),
      wrap_sk: private_.b64encode(keySet.wrap_sk),
      view: { members: [], p0_generation: 0 },
      public: private_.keySetPublic(keySet),
    };
    writeFileSync(custodyPath(), JSON.stringify(existing, null, 2) + '\n', { mode: 0o600 });

    const register = vi.fn(async () => structuredClone(REGISTER_OK));
    const { ctx } = makeCtx(register);
    await privateKeys.run(ctx, ['register']);

    expect(stderr()).not.toContain('minted key set');
    const body = register.mock.calls[0][0] as KeychainRegisterOptions;
    expect(body.sig_kid).toBe(existing.public.sig_kid);
  });

  it('surfaces a refused registration as a CliError without hiding the status', async () => {
    const register = vi.fn(async () => {
      throw new APIError(409, 'Key set already registered');
    });
    const { ctx } = makeCtx(register);

    await expect(privateKeys.run(ctx, ['register'])).rejects.toBeInstanceOf(CliError);
    // The custody still exists (0600) — a refused registration is not a
    // lifecycle event for the local material.
    expect(existsSync(custodyPath())).toBe(true);
  });

  it('rejects a malformed --pairing-id before any request', async () => {
    const register = vi.fn();
    const { ctx, clientFactory } = makeCtx(register);
    await expect(privateKeys.run(ctx, ['register', '--pairing-id', 'not-a-uuid']))
      .rejects.toThrow('--pairing-id must be a UUID');
    expect(clientFactory).not.toHaveBeenCalled();
  });
});
