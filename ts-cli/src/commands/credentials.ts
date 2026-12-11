/**
 * `hyper credentials` — stored provider credentials (the `password`
 * integration) addressed by name through the /integrations facade.
 *
 *   hyper credentials ls [--json]
 *   hyper credentials search [query] [--tag KEY=VALUE ...] [--json]
 *   hyper credentials stat <name> [--json]
 *   hyper credentials stat --id ID [--json]
 *   hyper credentials get <name> [--field FIELD] [--json]
 *   hyper credentials get --id ID [--field FIELD] [--json]
 *   hyper credentials set <name> [--file <path|->] [--tag KEY=VALUE ...] [--provider NAME]
 *   hyper credentials set --id ID [--file <path|->] [--tag KEY=VALUE ...] [--provider NAME]
 *
 * A credential's key is its connection id. Its name is the easy address, for
 * an agent that never sees the id: the facade resolves one inside the
 * caller's own credentials, and an exact id wins. `ls` lists every password
 * credential and takes no filter; narrowing is what `search` is for. `stat`
 * reads one credential's metadata and never its value.
 *
 * `get --field` prints ONLY that value on stdout in table mode, so a mail
 * tool can pipe it. `set` resolves a name before it writes, then creates or
 * replaces. Its document comes from `--file`, or from stdin when `--file` is
 * omitted and stdin is not a terminal. Whether a key may replace an existing
 * credential is decided by the facade, never here.
 */

import { APIError, type ConnectionInfo } from '@hypercli.com/sdk';
import { parseCommandArgs, parseUniversal } from '../core/argv.js';
import { CliError, UsageError } from '../core/errors.js';
import { renderGroupHelp } from '../core/help.js';
import type { CommandContext } from '../core/types.js';
import { printCredentials, privateRequestError, readCredentials, stringOption, summaryTable, tagsOption, toCliError } from './integrations.js';

export const name = 'credentials';
export const summary = 'List, search, inspect, read and set stored provider credentials by name.';
export const usage = [
  'hyper credentials ls [--json]',
  'hyper credentials search [query] [--tag KEY=VALUE ...] [--json]',
  'hyper credentials stat <name> [--json]',
  'hyper credentials stat --id ID [--json]',
  'hyper credentials get <name> [--field FIELD] [--json]',
  'hyper credentials get --id ID [--field FIELD] [--json]',
  'hyper credentials set <name> [--file <path|->] [--tag KEY=VALUE ...] [--provider NAME]',
  'hyper credentials set --id ID [--file <path|->] [--tag KEY=VALUE ...] [--provider NAME]',
];

const DEFAULT_PROVIDER = 'password';

/** Exactly one of a name and an explicit id addresses a credential. An empty one is none. */
function selector(parsed: { positionals: string[]; values: Record<string, unknown> }, usageLine: string): { name: string; id?: undefined } | { id: string; name?: undefined } {
  const [name, extra] = parsed.positionals;
  const id = stringOption(parsed.values.id);
  if (extra !== undefined) throw new UsageError(`unexpected argument '${extra}' (${usageLine})`);
  const named = name ?? '';
  const byId = id ?? '';
  if (!named === !byId) throw new UsageError(`usage: ${usageLine}`);
  return byId ? { id: byId } : { name: named };
}

async function cmdLs(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument '${parsed.positionals[0]}' (hyper credentials ls)`);
  }
  const client = await ctx.client();
  let rows: ConnectionInfo[];
  try { rows = await client.integrations.searchConnections(DEFAULT_PROVIDER); }
  catch (err) { throw toCliError(err, 'failed to list credentials'); }
  ctx.output.result(rows, summaryTable(rows));
}

async function cmdSearch(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { tag: { type: 'string', multiple: true } });
  const [query, ...rest] = parsed.positionals;
  if (rest.length > 0) {
    throw new UsageError('usage: hyper credentials search [query] [--tag KEY=VALUE ...] [--json]');
  }
  const tags = tagsOption(parsed.values.tag);
  if ((query ?? '').trim() === '' && tags === undefined) {
    throw new UsageError("search needs a query or a tag; 'hyper credentials ls' lists every credential");
  }
  const client = await ctx.client();
  let rows: ConnectionInfo[];
  try { rows = await client.integrations.searchConnections(DEFAULT_PROVIDER, query, { tags }); }
  catch (err) { throw toCliError(err, 'failed to search credentials'); }
  ctx.output.result(rows, summaryTable(rows));
}

async function cmdGet(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { id: { type: 'string' }, field: { type: 'string' } });
  const { name, id } = selector(parsed, 'hyper credentials get (<name> | --id ID) [--field FIELD] [--json]');
  const client = await ctx.client();
  let result;
  try { result = await client.integrations.credentials(DEFAULT_PROVIDER, name ?? id); }
  catch (err) { throw privateRequestError(err, 'failed to retrieve credential'); }
  printCredentials(ctx, result, stringOption(parsed.values.field));
}

async function cmdSet(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    id: { type: 'string' }, file: { type: 'string' }, tag: { type: 'string', multiple: true }, provider: { type: 'string' },
  });
  const usageLine = 'hyper credentials set (<name> | --id ID) [--file <path|->] [--tag KEY=VALUE ...] [--provider NAME]';
  const { name, id } = selector(parsed, usageLine);
  // --file names the document. Without it the document is stdin, unless stdin is a
  // terminal: reading one echoes what is typed, so that is still refused unread.
  // An explicitly empty value is a script's unset variable, not a request for stdin.
  const given = stringOption(parsed.values.file);
  const source = given !== undefined ? given : process.stdin.isTTY ? '' : '-';
  if (!source) throw new UsageError('--file is required; use - for stdin');
  const tags = tagsOption(parsed.values.tag);
  const providerName = stringOption(parsed.values.provider) ?? DEFAULT_PROVIDER;
  if (!providerName) throw new UsageError('--provider expects a provider name');
  const payload = await readCredentials(source);
  const client = await ctx.client();
  let connection: ConnectionInfo;
  let outcome: 'created' | 'replaced';
  try {
    if (id !== undefined) {
      connection = await client.integrations.importConnection(providerName, payload.credentials, {
        connectionId: id, connectionConfig: payload.connection_config, tags,
      });
      outcome = 'replaced';
    } else {
      // Resolve before any write: an ambiguous name stops here, and a replace addresses an id, never a name.
      const options = { connectionConfig: payload.connection_config, tags };
      let existing: ConnectionInfo | undefined;
      try { existing = await client.integrations.resolveConnection(providerName, name); }
      catch (err) { if (!(err instanceof APIError && err.statusCode === 404)) throw err; }
      connection = existing
        ? await client.integrations.importConnection(providerName, payload.credentials, { ...options, connectionId: existing.id })
        : await client.integrations.importConnection(providerName, payload.credentials, { ...options, label: name });
      outcome = existing ? 'replaced' : 'created';
    }
  } catch (err) { throw privateRequestError(err, 'failed to set credential'); }
  ctx.output.result(connection, `${outcome} ${name ?? id}  ${connection.id}`);
}

/** One credential's metadata: the listing's row, then when it was last written and which agent deposited it. */
function statTable(row: ConnectionInfo) {
  const [label, id, enabled, createdAt, tags] = summaryTable([row]).rows[0];
  return {
    columns: ['LABEL', 'CONNECTION_ID', 'ENABLED', 'CREATED_AT', 'UPDATED_AT', 'TAGS', 'DEPOSITED_BY'],
    rows: [[label, id, enabled, createdAt, row.updatedAt ?? '', tags, row.tags?.runtime_agent ?? '']],
  };
}

/** One credential's metadata. Reads the listing route only, never the credential route, which returns the value. */
async function cmdStat(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { id: { type: 'string' } });
  const { name, id } = selector(parsed, 'hyper credentials stat (<name> | --id ID) [--json]');
  const client = await ctx.client();
  let row: ConnectionInfo | undefined;
  try {
    // A name is resolved by the server, as `set` resolves it before a write. No read
    // filter takes an id, so an id is matched exactly over the caller's own rows.
    row = id === undefined
      ? await client.integrations.resolveConnection(DEFAULT_PROVIDER, name)
      : (await client.integrations.searchConnections(DEFAULT_PROVIDER)).find((candidate) => candidate.id === id);
  } catch (err) { throw toCliError(err, 'failed to stat credential'); }
  if (!row) throw new CliError('failed to stat credential: Connection not found');
  ctx.output.result(row, statTable(row));
}

const COMMANDS: Record<string, (ctx: CommandContext, args: string[]) => Promise<void>> = {
  ls: cmdLs,
  search: cmdSearch,
  stat: cmdStat,
  get: cmdGet,
  set: cmdSet,
};

export async function run(ctx: CommandContext, args: string[]): Promise<void> {
  const scan = parseUniversal(args);
  const [sub] = scan.positionals;
  if (scan.help || !sub) {
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
    return;
  }
  const handler = COMMANDS[sub];
  if (!handler) {
    throw new UsageError(
      `unknown credentials command '${sub}' (expected: ${Object.keys(COMMANDS).join(', ')})`,
    );
  }
  const subArgs = [...args];
  subArgs.splice(scan.firstPositionalIndex, 1);
  await handler(ctx, subArgs);
}
