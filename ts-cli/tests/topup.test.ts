/**
 * Tests for `hyper topup` (src/commands/topup.ts).
 *
 * Mock seam: CommandContext.client is an injectable lazy factory. Tests pass
 * a fake HyperCLI whose .billing is a stub with vi.fn methods, so nothing here
 * touches the network.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  userId: 'user-1',
  transactionId: 'tx-1',
  amountUnits: 1_234_567,
  amountUsd: '1.234567',
  rewards: false,
  adjustmentCount: 0,
  newBalance: {
    total: '3.234567',
    rewards: '1.000000',
    paid: '2.234567',
    available: '3.234567',
  },
};

describe('hyper topup redeem', () => {
  it('redeems the code through the SDK and prints the credit and new balance', async () => {
    const redeem = vi.fn(async () => redemption);
    const client = { billing: { redeemTopUpCode: redeem } } as unknown as HyperCLI;

    await topup.run(makeCtx(client, 'table'), ['redeem', 'ABC-123']);

    expect(redeem).toHaveBeenCalledWith('ABC-123');
    const out = stdout();
    expect(out).toContain('Top-up redeemed');
    expect(out).toContain('ABC-123');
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
});
