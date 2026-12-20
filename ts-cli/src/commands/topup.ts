/**
 * `hyper topup` — redeem GPU top-up codes.
 *
 * One subcommand, modeled on cmdActivate (agents.ts): a single positional
 * code, one SDK call, and a label/value result block. The backend owns the
 * code's validity, one-shot semantics and locking; this command does none of
 * it client-side.
 */

import { parseCommandArgs, type ParsedCommand } from '../core/argv.js';
import { UsageError } from '../core/errors.js';
import { renderGroupHelp } from '../core/help.js';
import type { CommandContext } from '../core/types.js';
import type { TopUpCodeRedemption } from '@hypercli.com/sdk';

export const name = 'topup';
export const summary = 'Redeem GPU top-up codes for account balance.';
export const usage = ['hyper topup redeem <code> [--json]'];

function printHelp(): void {
  process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
}

function onePositional(parsed: ParsedCommand, what: string): string {
  if (parsed.positionals.length === 0) throw new UsageError(`missing ${what}`);
  if (parsed.positionals.length > 1) {
    throw new UsageError(`unexpected extra arguments: ${parsed.positionals.slice(1).join(' ')}`);
  }
  return parsed.positionals[0];
}

/** Label/value block (ut-style): two columns, labels left-padded. */
function recordLabelValue(rows: ReadonlyArray<readonly [string, string]>): string {
  const width = Math.max(0, ...rows.map(([key]) => key.length));
  return rows.map(([key, value]) => `${key.padEnd(width)}  ${value}`.trimEnd()).join('\n');
}

function printRedemption(ctx: CommandContext, result: TopUpCodeRedemption, code: string): void {
  const rows: Array<[string, string]> = [
    ['code', code],
    ['amount', result.amountUsd],
    ['rewards', result.rewards ? 'yes' : 'no'],
    ['transaction', result.transactionId],
    ['new_balance', result.newBalance.total],
  ];
  ctx.output.result(result, `Top-up redeemed\n${recordLabelValue(rows.filter(([, value]) => value !== ''))}`);
}

async function cmdRedeem(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const code = onePositional(parsed, 'code. See hyper topup --help.');
  const client = await ctx.client();
  const result = await client.billing.redeemTopUpCode(code);
  printRedemption(ctx, result, code);
}

export async function run(ctx: CommandContext, args: string[]): Promise<number | void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help || parsed.positionals.length === 0) return printHelp();
  const [command, ...rest] = parsed.positionals;
  if (command === 'redeem') return cmdRedeem(ctx, rest);
  throw new UsageError(`unknown topup command '${command}'`);
}
