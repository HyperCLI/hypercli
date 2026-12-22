/**
 * Tests for `hyper topup` (src/commands/topup.ts).
 *
 * Mock seam: CommandContext.client is an injectable lazy factory. Tests pass
 * a fake HyperCLI whose .billing is a stub with vi.fn methods, so nothing here
 * touches the network.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { HyperCLI } from '@hypercli.com/sdk';
import * as topup from '../src/commands/topup.js';
import { UsageError } from '../src/core/errors.js';
import { createOutput } from '../src/core/output.js';
import type { CommandContext } from '../src/core/types.js';

let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let stdoutChunks: string[];

const stdout = () => stdoutChunks.join('');

beforeEach(() => {
  stdoutChunks = [];
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof stdoutSpy;
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true) as typeof stderrSpy;
});

afterEach(() => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
});

function makeCtx(client: HyperCLI, format: 'table' | 'json'): CommandContext {
  return {
    client: vi.fn(async () => client),
    output: createOutput(format),
    format,
  };
}

const redemption = {
  transactionId: 'tx-1',
  amountUnits: 1_234_567,
  amountUsd: '1.234567',
  rewards: false,
  adjustmentCount: 0,
  newBalance: {
    currency: 'USD', decimals: 6, premiumPaused: false,
    pendingReservations: '0.000000', pendingReservationsUnits: 0,
    totalUnits: 3_234_567, rewardsUnits: 1_000_000, paidUnits: 2_234_567, availableUnits: 3_234_567,
    total: '3.234567',
    rewards: '1.000000',
    paid: '2.234567',
    available: '3.234567',
  },
};

describe('hyper topup redeem', () => {
  it('checks preflight, wire count, ID validation and numeric codes in the real CLI', async () => {
    const home = mkdtempSync(join(tmpdir(), 'topup-cli-'));
    const tx = '22222222-2222-4222-8222-222222222222';
    const calls: unknown[] = [];
    let status = 200;
    let user_id = 'legacy-4';
    let transaction_id = tx;
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      calls.push([req.method, req.url, req.headers.authorization, JSON.parse(raw)]);
      if (status !== 200) {
        res.writeHead(status, 'Q7Z', { 'X-Echo': 'Q7Z' });
        return res.end('Q7Z');
      }
      res.end(JSON.stringify({
        user_id, transaction_id, amount_units: 1, amount_usd: '0.000001', code: 'Q7Z',
        rewards: false, adjustment_count: 0, new_balance: {
          user_id, balance: '0.000001', balance_units: 1, meta: { code: 'Q7Z', key: 'synthetic-key' },
          rewards_balance: '0.000000', rewards_balance_units: 0,
          total_balance: '0.000001', total_balance_units: 1,
          available_balance: '0.000001', available_balance_units: 1,
          pending_reservations: '0.000000', pending_reservations_units: 0,
          currency: 'USD', decimals: 6, premium_paused: false,
        },
      }));
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing loopback address');
      const base = `http://127.0.0.1:${address.port}`;
      const invoke = async (code: string, authenticated = true, json = true) => {
        calls.length = 0;
        const result = await promisify(execFile)(process.execPath, [
          '--import', 'tsx', 'src/index.ts', 'topup', 'redeem', code, ...(json ? ['--json'] : []),
        ], {
          env: {
            HOME: home, HYPER_HOME: home, TSX_DISABLE_CACHE: '1',
            HYPER_API_BASE: base, HYPER_AGENTS_API_BASE: `${base}/agents`,
            ...(authenticated ? { HYPER_API_KEY: 'synthetic-key' } : {}),
          },
          timeout: 8000, encoding: 'utf8',
        }).catch(error => error);
        expect(calls).toEqual(authenticated
          ? [['POST', '/api/topup-codes/redeem', 'Bearer synthetic-key', { code }]] : []);
        expect(result.stderr).not.toMatch(/Q7Z|synthetic-key/);
        expect(result.stdout).not.toMatch(/Q7Z|synthetic-key/);
        if (code === '4' || user_id === 'legacy-Q7Z') {
          expect(result.stderr).toBe('');
          expect(result.stdout).not.toMatch(/userId|user_id|legacy-/);
          expect(JSON.parse(result.stdout)).toEqual({
            transactionId: tx, amountUnits: 1, amountUsd: '0.000001', rewards: false, adjustmentCount: 0,
            newBalance: {
              paid: '0.000001', paidUnits: 1, rewards: '0.000000', rewardsUnits: 0,
              total: '0.000001', totalUnits: 1, available: '0.000001', availableUnits: 1,
              pendingReservations: '0.000000', pendingReservationsUnits: 0,
              currency: 'USD', decimals: 6, premiumPaused: false,
            },
          });
          return '';
        }
        expect(result.code).toBe(1);
        expect(result.stdout).toBe('');
        return result.stderr;
      };
      expect(await invoke('Q7Z', false)).toMatch(/not sent.*API key/);
      status = 503;
      expect(await invoke('Q7Z')).toContain('outcome unknown');
      status = 421;
      await invoke('Q7Z');
      status = 200;
      await invoke('4');
      user_id = 'legacy-Q7Z';
      await invoke('Q7Z');
      user_id = 'legacy-4';
      transaction_id = 'tx-Q7Z';
      expect(await invoke('Q7Z', true, false)).toContain('outcome unknown');
      transaction_id = 'synthetic-key';
      expect(await invoke('Q7Z')).toContain('outcome unknown');
      transaction_id = tx;
      user_id = 'legacy-synthetic-key';
      expect(await invoke('Q7Z')).toContain('outcome unknown');
      user_id = 'Q7Z';
      expect(await invoke('Q7Z')).toContain('outcome unknown');
    } finally {
      server.close();
      server.closeAllConnections();
      rmSync(home, { recursive: true, force: true });
    }
  }, 70000);

  it('redeems the code through the SDK and prints the credit and new balance', async () => {
    const redeem = vi.fn(async () => redemption);
    const client = { billing: { redeemTopUpCode: redeem } } as unknown as HyperCLI;

    await topup.run(makeCtx(client, 'table'), ['redeem', 'ABC-123']);

    expect(redeem).toHaveBeenCalledWith('ABC-123');
    const out = stdout();
    expect(out).toContain('Top-up redeemed');
    expect(out).not.toContain('ABC-123');
    expect(out).toContain('1.234567');
    expect(out).toContain('3.234567');
    expect(out).toContain('tx-1');
  });

  it('emits exactly one JSON object in json mode', async () => {
    const redeem = vi.fn(async () => redemption);
    const client = { billing: { redeemTopUpCode: redeem } } as unknown as HyperCLI;

    await topup.run(makeCtx(client, 'json'), ['redeem', 'ABC-123', '--json']);

    expect(redeem).toHaveBeenCalledWith('ABC-123');
    const lines = stdout().trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]);
    expect(stdout()).not.toContain('ABC-123');
    expect(parsed).toEqual(redemption);
    expect(parsed.transactionId).toBe('tx-1');
    expect(parsed.newBalance.total).toBe('3.234567');
  });

  it('requires a code', async () => {
    const client = { billing: { redeemTopUpCode: vi.fn() } } as unknown as HyperCLI;
    await expect(topup.run(makeCtx(client, 'table'), ['redeem'])).rejects.toThrow(UsageError);
  });

  it('rejects extra arguments', async () => {
    const client = { billing: { redeemTopUpCode: vi.fn() } } as unknown as HyperCLI;
    await expect(
      topup.run(makeCtx(client, 'table'), ['redeem', 'ABC-123', 'extra']),
    ).rejects.toThrow(UsageError);
  });

  it('rejects unknown subcommands', async () => {
    const client = {} as unknown as HyperCLI;
    await expect(topup.run(makeCtx(client, 'table'), ['burn'])).rejects.toThrow(UsageError);
  });

  it('handles help and malformed input before client creation without echo', async () => {
    const ctx = makeCtx({} as HyperCLI, 'table');
    await topup.run(ctx, ['redeem', '--help']);
    for (const args of [['redeem', ' '], ['redeem', 'x', 'voucher'], ['redeem', '--voucher'], ['voucher']]) {
      await expect(topup.run(ctx, args)).rejects.toMatchObject({ exitCode: 2, message: expect.not.stringContaining('voucher') });
    }
    expect(ctx.client).not.toHaveBeenCalled();
  });

  it.each([[401, 'Authentication'], [403, 'forbidden'], [404, 'not found'], [409, 'already redeemed'],
    [410, 'expired'], [503, 'outcome unknown']] as const)('sanitizes %i without replay', async (statusCode, text) => {
    const redeem = vi.fn().mockRejectedValue(Object.assign(new Error('--voucher'), { statusCode }));
    const ctx = makeCtx({ billing: { redeemTopUpCode: redeem } } as unknown as HyperCLI, 'json');
    const error = await topup.run(ctx, ['redeem', '--', '--voucher']).catch(e => e);
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain(text);
    expect(error.message).not.toContain('--voucher');
    expect(redeem).toHaveBeenCalledExactlyOnceWith('--voucher');
    expect(stdout()).toBe('');
  });
});
