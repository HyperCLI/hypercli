/**
 * `hyper webhooks` — deployment webhook registrations and trigger result reads.
 *
 * Registration trio (`list`, `register`, `revoke`) rides `client.webhooks`
 * (`ts-sdk/src/webhooks.ts`) against the owner-authenticated, deployment-scoped
 * `/agents/deployments/{agent_id}/webhooks` surface:
 *   - `--agent` is required on all three registration commands.
 *   - `register` supports `trigger` (default) and `chat` (day-one provider
 *     `telegram` only; the Teams route is NOT part of this CLI).
 *   - Secrets are ALWAYS minted server-side and displayed ONCE on fresh create
 *     (omitted on idempotent replay). Never logged, never re-printed.
 *
 * `results` uses the standalone SDK lookup with only the webhook secret.
 */

import { createInterface } from 'node:readline/promises';
import {
  APIError,
  getWebhookResult,
  WebhookResultError,
  type WebhookResultLookup,
  type Webhook,
  type WebhookCreateOptions,
  type WebhookKind,
  type WebhookRegistration,
  type WebhookRevokeReceipt,
} from '@hypercli.com/sdk';
import { parseCommandArgs, parseUniversal, type ParsedCommand } from '../core/argv.js';
import { collectExecStdin } from '../core/exec-stdin.js';
import { CliError, UsageError } from '../core/errors.js';
import { closestMatch, renderGroupHelp } from '../core/help.js';
import type { CommandContext } from '../core/types.js';
import { resolveAgentRef } from './agents.js';

export const name = 'webhooks';
export const summary = 'Register agent webhooks, read trigger results, and revoke them.';
export const usage = [
  'hyper webhooks list --agent NAME|ID [--json]',
  'hyper webhooks register --agent NAME|ID [--kind trigger|chat] [--provider NAME] [--label TEXT] [--session ID] [--idempotency-key KEY] [--json]',
  'hyper webhooks revoke <webhook-id> --agent NAME|ID [--yes] [--json]',
  'hyper webhooks results <webhook-id> <request-id> (--secret SECRET | --secret-stdin) [--json]',
];

const COMMANDS = ['list', 'register', 'revoke', 'results'] as const;
const VALID_KINDS: ReadonlySet<string> = new Set(['trigger', 'chat']);

function printHelp(): void {
  process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
}

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

function describeError(err: unknown): string {
  if (err instanceof APIError) return `HTTP ${err.statusCode}: ${err.detail}`;
  return err instanceof Error ? err.message : String(err);
}

/** Wrap one SDK call: CliError/UsageError pass through, the rest -> CliError. */
async function api<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(`${what} failed: ${describeError(err)}`);
  }
}

function onePositional(parsed: ParsedCommand, what: string): string {
  if (parsed.positionals.length === 0) throw new UsageError(`missing ${what}`);
  if (parsed.positionals.length > 1) {
    throw new UsageError(`unexpected extra arguments: ${parsed.positionals.slice(1).join(' ')}`);
  }
  return parsed.positionals[0];
}

function str(parsed: ParsedCommand, key: string): string | undefined {
  const value = parsed.values[key];
  return typeof value === 'string' ? value : undefined;
}

function recordLabelValue(rows: ReadonlyArray<readonly [string, string]>): string {
  const width = Math.max(0, ...rows.map(([key]) => key.length));
  return rows.map(([key, value]) => `${key.padEnd(width)}  ${value}`.trimEnd()).join('\n');
}

// ---------------------------------------------------------------------------
// secret stdin — used only by `results --secret-stdin`
// ---------------------------------------------------------------------------

/** Test seam: tests replace `read` instead of piping process.stdin. */
export const secretStdin = { read: readSecretStdin };

async function readSecretStdin(): Promise<string> {
  if (process.stdin.isTTY === true) {
    throw new UsageError('--secret-stdin requires piped stdin (a terminal would echo the secret)');
  }
  return (await collectExecStdin('webhook secret')).toString('utf8');
}

async function secretFromStdin(): Promise<string> {
  const secret = (await secretStdin.read()).trim();
  if (!secret) throw new UsageError('secret read from stdin was empty');
  return secret;
}

// ---------------------------------------------------------------------------
// confirmation gate — --yes or --json skips; non-TTY refuses before API access
// ---------------------------------------------------------------------------

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^\s*y(es)?\s*$/i.test(await rl.question(question));
  } finally {
    rl.close();
  }
}

async function confirmOrAbort(
  ctx: CommandContext,
  options: { yes: boolean; describe: string },
): Promise<boolean> {
  if (options.yes || ctx.format === 'json') return true;
  if (!process.stdin.isTTY) {
    throw new CliError(`refusing to ${options.describe} without confirmation: pass --yes (or --json)`);
  }
  const prompt = `${options.describe.charAt(0).toUpperCase()}${options.describe.slice(1)}? [y/N] `;
  if (!(await confirm(prompt))) {
    ctx.output.info(`aborted; ${options.describe} not performed`);
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

async function cmdList(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { agent: { type: 'string' } });
  if (parsed.help) return printHelp();
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected arguments: ${parsed.positionals.join(' ')}`);
  }
  const agentRef = str(parsed, 'agent');
  if (!agentRef) throw new UsageError('--agent is required');

  const client = await ctx.client();
  const agentId = await resolveAgentRef(client.deployments, agentRef);
  const webhooks: Webhook[] = await api('list webhooks', () => client.webhooks.list(agentId));
  ctx.output.info(`total ${webhooks.length}`);
  ctx.output.result(
    webhooks,
    webhooks.length === 0
      ? 'No webhooks found.'
      : {
          columns: ['ID', 'KIND', 'PROVIDER', 'LABEL', 'SESSION', 'STATE', 'CREATED'],
          rows: webhooks.map((w) => [
            w.id,
            w.kind,
            w.provider ?? '',
            w.label ?? '',
            w.sessionId ?? '',
            w.state,
            w.createdAt ?? '',
          ]),
        },
  );
}

// ---------------------------------------------------------------------------
// register — backend mints secret server-side and returns it ONCE on fresh create
// ---------------------------------------------------------------------------

async function cmdRegister(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    agent: { type: 'string' },
    kind: { type: 'string' },
    provider: { type: 'string' },
    label: { type: 'string' },
    session: { type: 'string' },
    'idempotency-key': { type: 'string' },
  });
  if (parsed.help) return printHelp();
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected arguments: ${parsed.positionals.join(' ')}`);
  }

  const agentRef = str(parsed, 'agent');
  if (!agentRef) throw new UsageError('--agent is required');

  const rawKind = str(parsed, 'kind') ?? 'trigger';
  if (!VALID_KINDS.has(rawKind)) {
    throw new UsageError(`--kind must be 'trigger' or 'chat' (got '${rawKind}')`);
  }
  const kind = rawKind as WebhookKind;

  const provider = str(parsed, 'provider');
  if (provider !== undefined && provider.trim() === '') {
    throw new UsageError('--provider must not be empty');
  }
  if (kind === 'chat' && provider === undefined) {
    throw new UsageError('--provider is required when --kind is chat');
  }

  const label = str(parsed, 'label');
  if (label !== undefined && label.trim() === '') {
    throw new UsageError('--label must not be empty');
  }

  const sessionId = str(parsed, 'session');
  if (sessionId !== undefined && sessionId.trim() === '') {
    throw new UsageError('--session must not be empty');
  }
  if (kind === 'chat' && sessionId !== undefined) {
    throw new UsageError('--session is only valid when --kind is trigger');
  }

  const idempotencyKey = str(parsed, 'idempotency-key');
  if (idempotencyKey !== undefined && idempotencyKey.trim() === '') {
    throw new UsageError('--idempotency-key must not be empty');
  }

  const client = await ctx.client();
  const agentId = await resolveAgentRef(client.deployments, agentRef);
  const options: WebhookCreateOptions = {
    kind,
    ...(provider !== undefined ? { provider } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  };
  const registration: WebhookRegistration = await api('register webhook', () =>
    client.webhooks.create(agentId, options),
  );

  if (registration.secret !== undefined) {
    ctx.output.info(
      `secret for webhook ${registration.id} shown once — store it now — not retrievable later`,
    );
  } else {
    ctx.output.info(
      `existing webhook ${registration.id} returned by idempotent replay — secret is not shown again`,
    );
  }

  const rows: Array<readonly [string, string]> = [
    ['id', registration.id],
    ['url', registration.url],
    ...(registration.secret !== undefined ? ([['secret', registration.secret]] as const) : []),
    ['state', registration.state],
    ['kind', registration.kind],
    ...(registration.provider !== null ? ([['provider', registration.provider]] as const) : []),
    ...(registration.label !== null ? ([['label', registration.label]] as const) : []),
    ...(registration.sessionId !== null ? ([['session', registration.sessionId]] as const) : []),
  ];
  ctx.output.result(registration, recordLabelValue(rows));
}

// ---------------------------------------------------------------------------
// revoke
// ---------------------------------------------------------------------------

async function cmdRevoke(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    agent: { type: 'string' },
    yes: { type: 'boolean', short: 'y', default: false },
  });
  if (parsed.help) return printHelp();

  const webhookId = onePositional(parsed, 'webhook id');
  const agentRef = str(parsed, 'agent');
  if (!agentRef) throw new UsageError('--agent is required');

  if (!(await confirmOrAbort(ctx, {
    yes: parsed.values.yes === true,
    describe: `revoke webhook ${webhookId}`,
  }))) {
    return;
  }

  const client = await ctx.client();
  const agentId = await resolveAgentRef(client.deployments, agentRef);
  const receipt: WebhookRevokeReceipt = await api('revoke webhook', () =>
    client.webhooks.revoke(agentId, webhookId),
  );

  const rows: Array<readonly [string, string]> = [
    ['revoked', receipt.id],
    ['state', receipt.state],
    ['kind', receipt.kind],
    ...(receipt.provider !== null ? ([['provider', receipt.provider]] as const) : []),
    ...(receipt.label !== null ? ([['label', receipt.label]] as const) : []),
    ...(receipt.sessionId !== null ? ([['session', receipt.sessionId]] as const) : []),
  ];
  ctx.output.result(receipt, recordLabelValue(rows));
}

// ---------------------------------------------------------------------------
// results — secret input and rendering
// ---------------------------------------------------------------------------

async function cmdResults(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, {
    secret: { type: 'string' },
    'secret-stdin': { type: 'boolean', default: false },
  });
  if (parsed.help) return printHelp();
  if (parsed.positionals.length === 0) throw new UsageError('missing webhook id');
  if (parsed.positionals.length === 1) throw new UsageError('missing request id');
  if (parsed.positionals.length > 2) {
    throw new UsageError(`unexpected extra arguments: ${parsed.positionals.slice(2).join(' ')}`);
  }

  const [webhookId, requestId] = parsed.positionals as [string, string];
  const secretValue = str(parsed, 'secret');
  const secretStdinFlag = parsed.values['secret-stdin'] === true;
  if ((secretValue !== undefined) === secretStdinFlag) {
    throw new UsageError('pass exactly one of --secret or --secret-stdin');
  }
  if (secretValue !== undefined && secretValue.trim() === '') {
    throw new UsageError('--secret must not be empty');
  }
  const secret = secretStdinFlag ? await secretFromStdin() : (secretValue as string);

  let lookup: WebhookResultLookup;
  try {
    lookup = await getWebhookResult(webhookId, requestId, secret);
  } catch (err) {
    if (!(err instanceof WebhookResultError)) throw new CliError('results lookup failed');
    const status = err.status === undefined ? '' : ` (HTTP ${err.status})`;
    const hint = err.retryAfterSeconds === undefined ? '' : ` — retry after ${err.retryAfterSeconds}s`;
    throw new CliError(`results lookup failed${status}: ${err.message}${hint}`);
  }
  const { result: payload, retryAfterSeconds: retryAfter } = lookup;
  if (retryAfter !== undefined) {
    ctx.output.info(`queued — retry after ${retryAfter}s`);
  }

  const rows: Array<readonly [string, string]> = [
    ['request', payload.requestId],
    ['state', payload.state],
  ];
  if (retryAfter !== undefined) rows.push(['retry_after', `${retryAfter}s`]);
  if (payload.state !== 'queued') {
    rows.push(['settled_at', payload.settledAt]);
    if (payload.stopReason !== undefined) rows.push(['stop_reason', payload.stopReason]);
    if (payload.usage !== null) rows.push(['usage', String(payload.usage)]);
    if (payload.message !== undefined) rows.push(['message', payload.message]);
    if (payload.error) rows.push(['error', `${payload.error.code}: ${payload.error.message}`]);
  }
  ctx.output.result(payload, recordLabelValue(rows));
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

export async function run(ctx: CommandContext, args: string[]): Promise<number | void> {
  const pre = parseUniversal(args);
  if (pre.help || pre.positionals.length === 0) {
    printHelp();
    return;
  }
  const [sub] = pre.positionals;
  // Splice at the first positional TOKEN — never indexOf the word, which can
  // hit an earlier flag value (e.g. `webhooks --agent list list`).
  const subArgs = [...args];
  subArgs.splice(pre.firstPositionalIndex, 1);
  switch (sub) {
    case 'list':
      return cmdList(ctx, subArgs);
    case 'register':
      return cmdRegister(ctx, subArgs);
    case 'revoke':
      return cmdRevoke(ctx, subArgs);
    case 'results':
      return cmdResults(ctx, subArgs);
    default: {
      const hint = closestMatch(sub, COMMANDS);
      throw new UsageError(
        `unknown webhooks command '${sub}'${hint ? ` — did you mean '${hint}'?` : ''}\nusage: ${usage.join('\n       ')}`,
      );
    }
  }
}
