import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import type { TopUpCodeBalance, TopUpCodeRedemption } from '../src/index.js';
import { Billing } from '../src/billing.js';
import { HTTPClient } from '../src/http.js';

const receipt = {
  user_id: 'owner', transaction_id: '22222222-2222-4222-8222-222222222222', amount_units: 1_234_567,
  amount_usd: '1.234567', rewards: true, adjustment_count: 2,
  new_balance: {
    user_id: 'owner', balance: '-2.000000', balance_units: -2_000_000,
    rewards_balance: '1.234567', rewards_balance_units: 1_234_567,
    total_balance: '-0.765433', total_balance_units: -765_433,
    pending_reservations: '0.000001', pending_reservations_units: 1,
    available_balance: '-0.765434', available_balance_units: -765_434,
    currency: 'USD', decimals: 6, premium_paused: false,
  },
};

const fake = (post: ReturnType<typeof vi.fn>, credential = 'fixture') => new Billing({
  post, credential, base: 'http://127.0.0.1',
} as never);

describe('Billing.redeemTopUpCode', () => {
  it('projects only typed receipt fields and refuses empty codes locally', async () => {
    const post = vi.fn().mockResolvedValue({ ...receipt, code: 'voucher' });
    const billing = fake(post);
    await expect(billing.redeemTopUpCode('  ')).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
    const result: TopUpCodeRedemption = await billing.redeemTopUpCode(' voucher ');
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/topup-codes/redeem', { code: 'voucher' },
      { singleTransmission: true, trace: false });
    const balance: TopUpCodeBalance = result.newBalance;
    expect(balance).toEqual({
      paid: '-2.000000', paidUnits: -2_000_000, rewards: '1.234567',
      rewardsUnits: 1_234_567, total: '-0.765433', totalUnits: -765_433,
      available: '-0.765434', availableUnits: -765_434, pendingReservations: '0.000001',
      pendingReservationsUnits: 1, currency: 'USD', decimals: 6, premiumPaused: false,
    });
    expect(result).toEqual({ transactionId: receipt.transaction_id, amountUnits: 1_234_567,
      amountUsd: '1.234567', rewards: true, adjustmentCount: 2, newBalance: balance });
  });

  it.each([
    { new_balance: undefined }, { transaction_id: 'voucher' }, { amount_units: 1.5 },
    { transaction_id: 'tx-Q7Z' }, { transaction_id: '22222222222242228222222222222222' },
    { transaction_id: '22222222-2222-1222-8222-222222222222' },
    { transaction_id: '22222222-2222-4222-7222-222222222222' },
    { transaction_id: '22222222-2222-4222-8222-22222222222F' },
    { amount_units: 2 ** 53, amount_usd: '9007199254.740992' }, { amount_usd: '1.234568' },
    { rewards: 1 }, { adjustment_count: -1 }, { new_balance: { ...receipt.new_balance, user_id: 'other' } },
    { new_balance: { ...receipt.new_balance, decimals: 2 } },
    { new_balance: { ...receipt.new_balance, available_balance_units: 0 } },
    { new_balance: { ...receipt.new_balance, premium_paused: null } },
  ])('fails closed on malformed receipt %#', async patch => {
    const post = vi.fn().mockResolvedValue({ ...receipt, ...patch });
    await expect(fake(post).redeemTopUpCode('voucher')).rejects.toThrow('outcome unknown');
    expect(post).toHaveBeenCalledTimes(1);
  });

  const withOwner = (user_id: string) => ({
    ...receipt, user_id, new_balance: { ...receipt.new_balance, user_id },
  });

  it.each([['legacy-4', '4'], ['legacy-Q7Z', 'Q7Z'], ['a'.repeat(36), '4'],
    ['11111111-1111-4111-8111-111111111111', '4']])(
    'validates and discards owner %s when redeeming %s', async (owner, code) => {
      const post = vi.fn().mockResolvedValue(withOwner(owner));
      const result = await fake(post).redeemTopUpCode(code);
      expect(result.transactionId).toBe(receipt.transaction_id);
      expect(result).not.toHaveProperty('userId');
      expect(result.newBalance).not.toHaveProperty('userId');
      expect(JSON.stringify(result)).not.toMatch(/user_id|Q7Z|fixture/);
      expect(post).toHaveBeenCalledTimes(1);
    });

  it.each(['', ' ', 'a'.repeat(37), 'bad\nid', 'Q7Z', 'fixture', 'legacy-fixture'])(
    'rejects invalid or echoed owner %#', async owner => {
      const post = vi.fn().mockResolvedValue(withOwner(owner));
      await expect(fake(post).redeemTopUpCode('Q7Z')).rejects.toThrow('outcome unknown');
      expect(post).toHaveBeenCalledTimes(1);
    });

  it.each([[receipt.transaction_id, '4'], ['2222-4222', '4'], ['fixture', receipt.transaction_id]])(
    'rejects credential or voucher echoes even in a valid UUID %#', async (key, code) => {
    const post = vi.fn().mockResolvedValue(receipt);
    await expect(fake(post, key).redeemTopUpCode(code)).rejects.toThrow('outcome unknown');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('fails closed on a producer rounding mismatch within the safe integer range', async () => {
    const exact = { ...receipt, amount_units: 8_589_934_592_000_001, amount_usd: '8589934592.000001' };
    const post = vi.fn().mockResolvedValueOnce(exact).mockResolvedValueOnce({ ...exact, amount_usd: '8589934592.000002' });
    await expect(fake(post).redeemTopUpCode('first')).resolves.toMatchObject({ amountUsd: exact.amount_usd });
    await expect(fake(post).redeemTopUpCode('second')).rejects.toThrow('outcome unknown');
  });

  it('fails locally on missing credentials or an invalid base', async () => {
    for (const [base, key] of [['http://127.0.0.1', ''], ['invalid', 'fixture']]) {
      const http = new HTTPClient(base, key);
      const post = vi.spyOn(http, 'post').mockRejectedValue(new Error('unexpected request'));
      await expect(new Billing(http).redeemTopUpCode('voucher')).rejects.toThrow(TypeError);
      expect(post).not.toHaveBeenCalled();
    }
  });

  it('blocks browser-bound redemption before fetch while ordinary balance remains available', async () => {
    const calls: string[] = [];
    const server = createServer((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      req.resume();
      if (req.method === 'POST') res.writeHead(421);
      res.end(JSON.stringify(receipt.new_balance));
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing loopback address');
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [
        '--conditions=browser', '--input-type=module', '-e', `
          import assert from 'node:assert/strict';
          import { BrowserHyperCLI } from '@hypercli.com/sdk/browser';
          const apiUrl = 'http://127.0.0.1:${address.port}';
          const { billing } = new BrowserHyperCLI({ apiUrl, agentsApiBaseUrl: apiUrl + '/agents', token: 'fixture' });
          const original = globalThis.fetch;
          let count = 0;
          globalThis.fetch = (...args) => { count++; return original(...args); };
          await assert.rejects(billing.redeemTopUpCode('Q7Z'), /^Error: Top-up redemption requires Node.js; request not sent$/);
          assert.equal(count, 0);
          assert.equal((await billing.balance()).userId, 'owner');
          assert.equal(count, 1);
        `,
      ], { cwd: new URL('../', import.meta.url), env: {}, timeout: 8000 });
      expect(stdout + stderr).not.toMatch(/Q7Z|fixture/);
      expect(calls).toEqual(['GET /api/balance']);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }, 10000);

  it('never follows, retries or traces a voucher, including a dropped response', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'topup-'));
    const trace = join(dir, 'trace');
    vi.stubEnv('HYPER_HTTP_TRACE_FILE', trace);
    const calls: unknown[] = [];
    let status = 200;
    const server = createServer(async (req, res) => {
      if (req.url === '/control') return res.end('{}');
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push([req.method, req.url, req.headers.authorization, body]);
      if (!status) return req.socket.destroy();
      // An automatic 421 replay would receive a successful receipt.
      const reply = calls.length > 1 ? 200 : status;
      res.writeHead(reply, { Location: '/sink', 'x-request-id': 'voucher' });
      res.end(reply === 200 ? JSON.stringify(receipt) : 'voucher');
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing loopback address');
      const http = new HTTPClient(`http://127.0.0.1:${address.port}`, 'fixture', 1000);
      await http.get('/control');
      const billing = new Billing(http);
      for (status of [200, 307, 308, 401, 403, 404, 409, 410, 421, 503, 0]) {
        calls.length = 0;
        const result = await billing.redeemTopUpCode('voucher').catch(e => e);
        if (status === 200) expect(result.transactionId).toBe(receipt.transaction_id);
        else {
          expect(result).toBeInstanceOf(Error);
          if (status >= 400) expect(result.statusCode).toBe(status);
          if (status >= 500) expect(result.message).toContain('outcome unknown');
          expect(String(result) + JSON.stringify(result)).not.toContain('voucher');
        }
        expect(calls).toEqual([['POST', '/api/topup-codes/redeem', 'Bearer fixture', '{"code":"voucher"}']]);
      }
      const log = readFileSync(trace, 'utf8');
      expect(log).toContain('/control');
      expect(log).not.toContain('voucher');
    } finally {
      server.close();
      server.closeAllConnections();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
