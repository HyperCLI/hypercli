/**
 * argv parsing on node:util parseArgs. No commander/yargs/typer.
 *
 * Universal flags understood everywhere:
 *   --json            machine output (single JSON.stringify on stdout)
 *   --output, -o FMT  'table' (default) or 'json'
 *   --help, -h        print help
 *
 * parseUniversal()  — non-strict top-level scan used by the entrypoint to
 *                     find the group name and global flags without rejecting
 *                     group-specific options.
 * parseCommandArgs()— strict parse inside a command group; merges the
 *                     universal options with group-specific ones and maps
 *                     parse failures to UsageError (exit 2).
 */

import { parseArgs, type ParseArgsConfig } from 'node:util';
import { UsageError } from './errors.js';
import type { OutputFormat } from './output.js';

type Options = NonNullable<ParseArgsConfig['options']>;

export const FULL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const UNIVERSAL_OPTIONS: Options = {
  json: { type: 'boolean', default: false },
  output: { type: 'string', short: 'o' },
  help: { type: 'boolean', short: 'h', default: false },
};

/**
 * Parsed argv shape shared by parseUniversal() and parseCommandArgs(). The
 * parsing behavior differs (non-strict vs strict) but the result shape is
 * identical.
 */
export interface ParsedArgs {
  values: Record<string, unknown>;
  positionals: string[];
  format: OutputFormat;
  help: boolean;
}

/** Back-compat alias — same shape as ParsedArgs. */
export type ParsedCommand = ParsedArgs;

/** ParsedArgs plus the argv index of the first positional token — group
    dispatchers splice at this index rather than textually searching for the
    group/subcommand word, which can collide with an earlier flag value. */
export interface ParsedUniversal extends ParsedArgs {
  /** argv index of the first positional token, or -1 when there are none. */
  firstPositionalIndex: number;
}

/** Resolve the output format from --json / --output. */
export function resolveFormat(values: Record<string, unknown>): OutputFormat {
  const output = typeof values.output === 'string' ? values.output : undefined;
  if (values.json === true || output === 'json') return 'json';
  if (output !== undefined && output !== 'table') {
    throw new UsageError(`unknown output format '${output}' (expected 'table' or 'json')`);
  }
  return 'table';
}

/** Non-strict scan of full argv, except for retired public environment flags. */
export function parseUniversal(argv: string[]): ParsedUniversal {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    options: UNIVERSAL_OPTIONS,
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  for (const token of tokens ?? []) {
    if (token.kind === 'option' && (token.name === 'dev' || token.name === 'prod')) {
      throw new UsageError(`--${token.name} is not supported; set HYPER_API_BASE and/or HYPER_AGENTS_API_BASE instead`);
    }
  }
  const firstPositional = (tokens ?? []).find((token) => token.kind === 'positional');
  if (positionals[0] === 'topup' && typeof values.output === 'string' &&
      values.output !== 'table' && values.output !== 'json') {
    throw new UsageError('Invalid topup output format (expected table or json)');
  }
  return {
    values: values as Record<string, unknown>,
    positionals,
    format: resolveFormat(values as Record<string, unknown>),
    help: values.help === true,
    firstPositionalIndex: firstPositional?.index ?? -1,
  };
}

/**
 * Strict parse for inside a command group. Universal options are always
 * allowed; pass only group-specific options. Bad flags -> UsageError.
 */
export function parseCommandArgs(
  args: string[],
  options: Options = {},
  config: { allowPositionals?: boolean } = {},
): ParsedCommand {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      options: { ...UNIVERSAL_OPTIONS, ...options },
      allowPositionals: config.allowPositionals ?? true,
      strict: true,
    });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const values = parsed.values as Record<string, unknown>;
  return {
    values,
    positionals: parsed.positionals,
    format: resolveFormat(values),
    help: values.help === true,
  };
}
