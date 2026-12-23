import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { private_, type HyperCLI } from '@hypercli.com/sdk';
import { run } from '../src/commands/private.js';
import { createOutput } from '../src/core/output.js';
import { account, audit } from './private-audit.js';

const runner = 'aaaaaaaa-bbbb-8087-8ddd-eeeeeeeeeeee';
const cli = 'aaaaaaaa-bbbb-8088-8ddd-eeeeeeeeeeee';
const manual = 'aaaaaaaa-bbbb-4000-8ddd-eeeeeeeeeeee';
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hyper-approval-'));
  vi.stubEnv('HYPER_HOME', home);
  vi.spyOn(process, 'stdin', 'get').mockReturnValue({ isTTY: true } as typeof process.stdin);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function fixture(ids: string[]) {
  const applicant = private_.keySetPublic(private_.generateKeySet());
  const exchange_line = JSON.parse(private_.exchangeLine(private_.pairingSide(), applicant));
  const pairing_intents = ids.map(pairing_id => ({
    pairing_id, exchange_line, label: 'device', expires_at: new Date(Date.now() + 60000).toISOString(),
  }));
  // An answered request stops the ceremony immediately after selection.
  const pairingStatus = vi.fn(async (pairing_id: string) => ({ account, applicant, pairing_id, response: {} }));
  const auditView = vi.fn(async () => ({ ...audit([]), pairing_intents }));
  const keychain = { auditView, pairingStatus, register: vi.fn(), replyToPairing: vi.fn() };
  const approve = (...args: string[]) => run({
    client: async () => ({ keychain } as unknown as HyperCLI), format: 'json', output: createOutput('json'),
  }, ['approve', ...args, '--json']);
  return { approve, keychain };
}

it.each([runner, cli])('selects the sole automatic request %s and checks status before custody', async id => {
  const { approve, keychain } = fixture([manual, id]);
  await expect(approve()).rejects.toThrow(/Cannot confirm this pairing/);
  expect(keychain.pairingStatus.mock.calls).toEqual([[id]]);
  expect(keychain.register).not.toHaveBeenCalled();
  expect(keychain.replyToPairing).not.toHaveBeenCalled();
  expect(existsSync(join(home, 'private-keys.json'))).toBe(false);
});

it.each([[], [manual], [runner, cli], [cli, cli]].map(ids => ({ ids })))(
  'refuses a missing or ambiguous automatic selection: $ids', async ({ ids }) => {
    const { approve, keychain } = fixture(ids);
    await expect(approve()).rejects.toThrow(/hyper private requests/);
    expect(keychain.pairingStatus).not.toHaveBeenCalled();
    expect(keychain.register).not.toHaveBeenCalled();
    expect(keychain.replyToPairing).not.toHaveBeenCalled();
    expect(existsSync(join(home, 'private-keys.json'))).toBe(false);
  });

it('honors a named request and never substitutes another for a missing ID', async () => {
  const { approve, keychain } = fixture([runner, cli]);
  await expect(approve(cli.toUpperCase())).rejects.toThrow(/Cannot confirm this pairing/);
  await expect(approve(runner.replace('aaaa', 'bbbb'))).rejects.toThrow();
  expect(keychain.pairingStatus.mock.calls).toEqual([[cli]]);
});

it('rejects invalid and extra selectors before discovery', async () => {
  const { approve, keychain } = fixture([runner]);
  for (const args of [[manual], ['invalid'], [runner, cli]]) await expect(approve(...args)).rejects.toThrow();
  expect(keychain.auditView).not.toHaveBeenCalled();
});
