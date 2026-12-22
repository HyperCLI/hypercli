import { parseCommandArgs } from './argv.js';
import { UsageError } from './errors.js';
import type { CommandContext } from './types.js';

/** Only opt-in leaves accept this flag. Never scan a child command's argv. */
export function parseAction(args: string[], options: Parameters<typeof parseCommandArgs>[1] = {}) {
  const parsed = parseCommandArgs(args, { ...options, 'dry-run': { type: 'boolean' } });
  return { ...parsed, dryRun: parsed.values['dry-run'] === true };
}

/** Pass only explicitly selected, non-sensitive fields, never the parsed options. */
export function preview(
  ctx: CommandContext,
  operation: string,
  target: string | null,
  action: string,
  details: Record<string, string | boolean | number | string[]> = {},
): void {
  if (target !== null && !target.trim()) throw new UsageError('missing target reference');
  const fields = Object.entries(details).map(([key, value]) => `${key}=${JSON.stringify(value)}`);
  ctx.output.result(
    { dry_run: true, executed: false, operation, target, ...details },
    `Dry run: would ${action}${target === null ? '' : ` ${JSON.stringify(target)}`}`
      + (fields.length ? ` (${fields.join(', ')})` : ''),
  );
}

export function previewExec(ctx: CommandContext, group: 'agents' | 'jobs', ref: string, command: string[], timeout: number): void {
  if (!command[0] || command.some(arg => arg.includes('\0'))) throw new UsageError('invalid command');
  if (command.reduce((bytes, arg) => bytes + Buffer.byteLength(arg), 0) > 65_536) {
    throw new UsageError('command exceeds 65536 UTF-8 bytes');
  }
  preview(ctx, `${group} exec`, ref, `run a command in ${group === 'agents' ? 'agent' : 'job'}`, {
    argument_count: command.length, timeout_seconds: timeout,
  });
}
