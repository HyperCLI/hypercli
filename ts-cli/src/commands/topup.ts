/**
 * `hyper topup` — redeem GPU top-up codes.
 *
 * One subcommand, modeled on cmdActivate (agents.ts): a single positional
 * code, one SDK call, and a label/value result block. The backend owns the
 * code's validity, one-shot semantics and locking; this command does none of
 * it client-side.
 */

import { parseCommandArgs, type ParsedCommand } from '../core/argv.js';
import { CliError, UsageError } from '../core/errors.js';
import { renderGroupHelp } from '../core/help.js';
import type { CommandContext } from '../core/types.js';
import type { TopUpCodeRedemption } from '@hypercli.com/sdk';

export const name = 'topup';
export const summary = 'Redeem GPU top-up codes for account balance.';
export const usage = ['hyper topup redeem <code> [--json]'];

function printHelp(): void {
  process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
}

/** Label/value block (ut-style): two columns, labels left-padded. */
function recordLabelValue(rows: ReadonlyArray<readonly [string, string]>): string {
  const width = Math.max(0, ...rows.map(([key]) => key.length));
  return rows.map(([key, value]) => `${key.padEnd(width)}  ${value}`.trimEnd()).join('\n');
}

function printRedemption(ctx: CommandContext, result: TopUpCodeRedemption): void {
  const rows: Array<[string, string]> = [
    ['amount', result.amountUsd],
    ['rewards', result.rewards ? 'yes' : 'no'],
    ['adjustments', String(result.adjustmentCount)],
    ['transaction', result.transactionId],
    ['new_balance', result.newBalance.total],
    ['available', result.newBalance.available],
  ];
  ctx.output.result(result, `Top-up redeemed\n${recordLabelValue(rows)}`);
}

export async function run(ctx: CommandContext, args: string[]): Promise<number | void> {
  let parsed: ParsedCommand;
  try {
    parsed = parseCommandArgs(args);
  } catch {
    throw new UsageError('Invalid topup arguments. See hyper topup --help.');
  }
  if (parsed.help || parsed.positionals.length === 0) return printHelp();
  const [command, raw] = parsed.positionals;
  if (command !== 'redeem' || parsed.positionals.length !== 2 || !raw?.trim()) {
    throw new UsageError('Expected hyper topup redeem <code> [--json]');
  }
  let client;
  try {
    client = await ctx.client();
  } catch {
    throw new CliError('Top-up request not sent. Check your API key (HYPER_API_KEY) and configuration.');
  }
  let result: TopUpCodeRedemption;
  try {
    result = await client.billing.redeemTopUpCode(raw.trim());
  } catch (error) {
    if (error instanceof TypeError) {
      throw new CliError('Top-up request not sent. Check your API key and product API base.');
    }
    switch ((error as { statusCode?: number } | null)?.statusCode) {
      case 401: throw new CliError('Authentication required');
      case 403: throw new CliError('Top-up redemption forbidden');
      case 404: throw new CliError('Top-up code not found');
      case 409: throw new CliError('Top-up code already redeemed');
      case 410: throw new CliError('Top-up code expired');
      default: throw new CliError('Top-up outcome unknown; check balance and transactions before retrying');
    }
  }
  printRedemption(ctx, result);
}
