/**
 * `hyper flow` — managed AI render flows (images, video, audio, speech).
 *
 *   hyper flow catalog [--family FAMILY]
 *   hyper flow describe FAMILY TEMPLATE
 *   hyper flow submit FAMILY TEMPLATE [--input NAME=VALUE] [--media NAME=FILE_ID]
 *   hyper flow create <type> [typed flags] [--param key=value ...] [--dry-run]
 *   hyper flow list [--state STATE]
 *   hyper flow status <id>
 *   hyper flow wait <id> [--timeout SECONDS]
 *   hyper flow cancel <id> [--yes]
 *
 * Canonical submit uses the server catalog's exact input names and types.
 * Compatibility create resolves each flow type to renders.flow(type, params).
 * Typed flags are per-type sugar from the FLOW_TYPES table; --param key=value
 * overrides typed flags. Visual flows require owned IDs from `hyper files upload`.
 * Legacy types (listed: false) dispatch but are hidden from help.
 */

import { createInterface } from 'node:readline/promises';
import type { ParseArgsConfig } from 'node:util';
import { Renders, type Render } from '@hypercli.com/sdk';
import { parseCommandArgs, parseUniversal } from '../core/argv.js';
import { CliError, redactDownloadLinks, UsageError } from '../core/errors.js';
import { renderGroupHelp } from '../core/help.js';
import type { CommandContext } from '../core/types.js';

export const name = 'flow';
export const summary = 'Create and manage AI render flows.';

type FlagKind = 'string' | 'number' | 'boolean' | 'list';

interface FlowFlag {
  readonly flag: string;
  readonly key: string;
  readonly kind: FlagKind;
}

interface FlowType {
  readonly summary: string;
  readonly listed: boolean;
  readonly required: readonly string[];
  readonly flags: readonly FlowFlag[];
}

const PROMPT: FlowFlag = { flag: 'prompt', key: 'prompt', kind: 'string' };
const TEXT: FlowFlag = { flag: 'text', key: 'text', kind: 'string' };
const NEGATIVE: FlowFlag = { flag: 'negative', key: 'negative', kind: 'string' };
const WIDTH: FlowFlag = { flag: 'width', key: 'width', kind: 'number' };
const HEIGHT: FlowFlag = { flag: 'height', key: 'height', kind: 'number' };
const LENGTH: FlowFlag = { flag: 'length', key: 'length', kind: 'number' };
const NOTIFY_URL: FlowFlag = { flag: 'notify-url', key: 'notify_url', kind: 'string' };
const AUDIO_URL: FlowFlag = { flag: 'audio-url', key: 'audio_url', kind: 'string' };
const FILE_IDS: FlowFlag = { flag: 'file-ids', key: 'file_ids', kind: 'list' };
const MODE: FlowFlag = { flag: 'mode', key: 'mode', kind: 'string' };
const LANGUAGE: FlowFlag = { flag: 'language', key: 'language', kind: 'string' };
const SPEAKER: FlowFlag = { flag: 'speaker', key: 'speaker', kind: 'string' };
const STYLE: FlowFlag = { flag: 'style', key: 'style', kind: 'string' };
const MODEL_SIZE: FlowFlag = { flag: 'model-size', key: 'model_size', kind: 'string' };
const VOICE_DESCRIPTION: FlowFlag = { flag: 'voice-description', key: 'voice_description', kind: 'string' };
const REF_AUDIO_URL: FlowFlag = { flag: 'ref-audio-url', key: 'ref_audio_url', kind: 'string' };
const REF_TEXT: FlowFlag = { flag: 'ref-text', key: 'ref_text', kind: 'string' };
const USE_XVECTOR_ONLY: FlowFlag = { flag: 'use-xvector-only', key: 'use_xvector_only', kind: 'boolean' };

const FLOW_TYPES: Record<string, FlowType> = {
  'text-to-image': {
    summary: 'Generate an image (Qwen-Image)',
    listed: true,
    required: ['prompt'],
    flags: [PROMPT, NEGATIVE, WIDTH, HEIGHT, NOTIFY_URL],
  },
  'text-to-video': {
    summary: 'Generate a video (LTX 2.3)',
    listed: true,
    required: ['prompt'],
    flags: [PROMPT, NEGATIVE, WIDTH, HEIGHT, NOTIFY_URL],
  },
  'image-to-video': {
    summary: 'Animate an image (LTX 2.3)',
    listed: true,
    required: ['prompt'],
    flags: [PROMPT, FILE_IDS, NEGATIVE, WIDTH, HEIGHT, NOTIFY_URL],
  },
  'image-to-image': {
    summary: 'Transform images (Qwen Image Edit)',
    listed: true,
    required: ['prompt'],
    flags: [PROMPT, FILE_IDS, NEGATIVE, WIDTH, HEIGHT, NOTIFY_URL],
  },
  'speaking-video': {
    summary: 'Image-and-audio video (LTX 2.3)',
    listed: true,
    required: ['prompt'],
    flags: [PROMPT, FILE_IDS, NEGATIVE, LENGTH, WIDTH, HEIGHT, NOTIFY_URL],
  },
  'audio-to-text': {
    summary: 'Transcribe audio/video (WhisperX) [legacy]',
    listed: false,
    required: [],
    flags: [AUDIO_URL, FILE_IDS, NOTIFY_URL],
  },
  'text-to-speech': {
    summary: 'Generate speech (Qwen3-TTS) [legacy]',
    listed: false,
    required: ['text'],
    flags: [TEXT, MODE, LANGUAGE, SPEAKER, STYLE, MODEL_SIZE, VOICE_DESCRIPTION, REF_AUDIO_URL, FILE_IDS, REF_TEXT, USE_XVECTOR_ONLY, NOTIFY_URL],
  },
};

const LISTED_TYPES = Object.entries(FLOW_TYPES)
  .filter(([, row]) => row.listed)
  .map(([type]) => type);

export const usage = [
  'hyper flow catalog [--family FAMILY] [--json]',
  'hyper flow describe FAMILY TEMPLATE [--json]',
  'hyper flow submit FAMILY TEMPLATE [--input NAME=VALUE] [--media NAME=FILE_ID]',
  'hyper flow create <type> [typed flags] [--param key=value ...] [--dry-run]',
  'hyper flow list [--state STATE]',
  'hyper flow status <id> [--json]',
  'hyper flow wait <id> [--timeout SECONDS] [--json]',
  'hyper flow cancel <id> [--yes]',
  `Compatibility create types: ${LISTED_TYPES.join(', ')}`,
  "Canonical submit media takes owned file IDs from 'hyper files upload'; names and types come from describe.",
  'submit preserves declared STRING values; other --input values use JSON types, including false and 0.',
  'create: repeat --file-ids for one image (image-to-video), 1-3 images (image-to-image), or image then audio (speaking-video).',
  'status reports state, progress and available results; wait exits nonzero for failed/cancelled.',
  'Named compatibility flags remain server-validated; use describe for supported generic inputs.',
];

const UNIVERSAL_KEYS = new Set(['json', 'output', 'help', 'param', 'dry-run']);
const DEFAULT_WAIT_TIMEOUT_S = 3600;

type ParseOptions = NonNullable<ParseArgsConfig['options']>;

function createParseOptions(): ParseOptions {
  const options: ParseOptions = {
    param: { type: 'string', multiple: true },
    'dry-run': { type: 'boolean', default: false },
  };
  for (const row of Object.values(FLOW_TYPES)) {
    for (const flag of row.flags) {
      if (options[flag.flag]) continue;
      options[flag.flag] =
        flag.kind === 'boolean'
          ? { type: 'boolean' }
          : { type: 'string', multiple: flag.kind === 'list' };
    }
  }
  return options;
}

function coerceFlagValue(flag: FlowFlag, raw: unknown): unknown {
  if (flag.kind === 'boolean') return raw === true;
  if (flag.kind === 'list') {
    return (Array.isArray(raw) ? raw : [raw]).map((item) => String(item));
  }
  if (flag.kind === 'number') {
    const value = typeof raw === 'string' ? raw.trim() : '';
    const parsed = Number(value);
    if (!value || !Number.isFinite(parsed)) {
      throw new UsageError(`--${flag.flag} expects a number`);
    }
    return parsed;
  }
  return String(raw);
}

function coerceParamValue(text: string): string | number | boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'number' || typeof parsed === 'boolean') return parsed;
  } catch {
    // not JSON — keep the raw string
  }
  return text;
}

function resolveParams(
  type: string,
  row: FlowType,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const [flagName, raw] of Object.entries(values)) {
    if (UNIVERSAL_KEYS.has(flagName)) continue;
    const flag = row.flags.find((f) => f.flag === flagName);
    if (!flag) {
      const known = row.flags.map((f) => `--${f.flag}`).join(', ');
      throw new UsageError(`--${flagName} is not a parameter of '${type}' (expects: ${known})`);
    }
    params[flag.key] = coerceFlagValue(flag, raw);
  }
  const overrides = values.param;
  for (const entry of Array.isArray(overrides) ? overrides : []) {
    const text = String(entry);
    const eq = text.indexOf('=');
    if (eq < 1) throw new UsageError(`--param expects key=value (got '${text}')`);
    params[text.slice(0, eq)] = coerceParamValue(text.slice(eq + 1));
  }
  for (const required of row.required) {
    const value = params[required];
    if (value === undefined || value === null || value === '') {
      const flag = row.flags.find((f) => f.key === required);
      const hint = flag ? `--${flag.flag}` : `--param ${required}=...`;
      throw new UsageError(`'${type}' requires ${hint} (or --param ${required}=...)`);
    }
  }
  try {
    Renders.validateFlowMedia(type, params);
  } catch (error) {
    throw new UsageError(`${(error as Error).message}. Repeat --file-ids in input order.`);
  }
  return params;
}

function formatTimestamp(value: unknown): string {
  if (value === null || value === undefined || value === 0 || value === '') return '';
  if (typeof value === 'number') {
    return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
  }
  return String(value);
}

function renderOutput<T extends Pick<Partial<Render>, 'resultUrl' | 'error'>>(render: T): T {
  return {
    ...render,
    resultUrl: render.resultUrl && redactDownloadLinks(render.resultUrl),
    error: render.error && redactDownloadLinks(render.error),
  };
}

function renderDetail(render: Render): string {
  const rows: Array<[string, string]> = [
    ['id', render.renderId],
    ['type', render.renderType ?? render.template ?? ''],
    ['state', render.state],
  ];
  if (render.tags?.length) rows.push(['tags', render.tags.join(', ')]);
  const created = formatTimestamp(render.createdAt);
  if (created) rows.push(['created', created]);
  const started = formatTimestamp(render.startedAt);
  if (started) rows.push(['started', started]);
  const completed = formatTimestamp(render.completedAt);
  if (completed) rows.push(['completed', completed]);
  if (render.resultUrl) rows.push(['result_url', render.resultUrl]);
  if (render.resultFileId) rows.push(['result_file_id', render.resultFileId]);
  if (render.error) rows.push(['error', render.error]);
  const width = Math.max(...rows.map(([key]) => key.length));
  return rows.map(([key, value]) => `${key.padEnd(width)}  ${value}`).join('\n');
}

function positional(parsed: { positionals: string[] }, index: number, usageLine: string): string {
  const value = parsed.positionals[index];
  if (!value) throw new UsageError(`usage: ${usageLine}`);
  const extra = parsed.positionals[index + 1];
  if (extra !== undefined) throw new UsageError(`unexpected argument '${extra}' (${usageLine})`);
  return value;
}

async function cmdCreate(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, createParseOptions());
  const type = positional(parsed, 1, 'hyper flow create <type> [typed flags] [--param key=value ...] [--dry-run]');
  const row = FLOW_TYPES[type];
  if (!row) {
    throw new UsageError(
      `unknown flow type '${type}' — known types: ${LISTED_TYPES.join(', ')}. ` +
        'Arbitrary params pass through with --param key=value.',
    );
  }
  const params = resolveParams(type, row, parsed.values);
  if (parsed.values['dry-run'] === true) {
    const preview: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(params)) {
      if (!/^[A-Za-z0-9._~-]+$/.test(key)) continue;
      if (typeof value === 'boolean' || (typeof value === 'number' && ['width', 'height', 'length'].includes(key))) {
        preview[key] = value;
      } else {
        preview[key] = Array.isArray(value) ? value.map(() => '[redacted]') : '[redacted]';
      }
    }
    const resolved = { type, params: preview };
    ctx.output.result(resolved, JSON.stringify(resolved, null, 2));
    return;
  }
  const client = await ctx.client();
  const render = renderOutput(await client.renders.flow(type, params));
  ctx.output.result(
    render,
    [
      `created flow ${render.renderId}`,
      `  type   ${type}`,
      `  state  ${render.state || 'queued'}`,
      `  track  hyper flow status ${render.renderId}`,
    ].join('\n'),
  );
}

async function cmdList(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { state: { type: 'string' } });
  if (parsed.positionals.length > 1) {
    throw new UsageError(`unexpected argument '${parsed.positionals[1]}' (hyper flow list [--state STATE])`);
  }
  const state = typeof parsed.values.state === 'string' ? parsed.values.state : undefined;
  const client = await ctx.client();
  const renders = (await client.renders.list(state ? { state } : undefined)).map(renderOutput);
  ctx.output.result(renders, {
    columns: ['ID', 'TYPE', 'STATE', 'CREATED', 'RESULTS'],
    rows: renders.map((render) => [
      render.renderId,
      render.renderType ?? render.template ?? '',
      render.state,
      formatTimestamp(render.createdAt),
      render.resultFileId || render.resultUrl ? 1 : 0,
    ]),
  });
}

async function cmdStatus(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  const id = positional(parsed, 1, 'hyper flow status <id>');
  const client = await ctx.client();
  const status = renderOutput(await client.renders.status(id));
  const lines = [`id        ${status.renderId}`, `state     ${status.state}`, `progress  ${status.progress ?? 'unknown'}`];
  if (status.resultFileId) lines.push(`result_file_id  ${status.resultFileId}`);
  if (status.resultUrl) lines.push(`result_url  ${status.resultUrl}`);
  if (status.error) lines.push(`error  ${status.error}`);
  ctx.output.result(status, lines.join('\n'));
}

async function cmdWait(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { timeout: { type: 'string' } });
  const id = positional(parsed, 1, 'hyper flow wait <id> [--timeout SECONDS]');
  let timeoutS = DEFAULT_WAIT_TIMEOUT_S;
  if (parsed.values.timeout !== undefined) {
    timeoutS = Number(parsed.values.timeout);
    if (!Number.isFinite(timeoutS) || timeoutS <= 0) {
      throw new UsageError('--timeout expects a positive number of seconds');
    }
  }
  const client = await ctx.client();
  let render: Render;
  try {
    render = renderOutput(await client.renders.wait(id, { timeoutMs: timeoutS * 1000 }));
  } catch (err) {
    if (err instanceof Error && /did not complete within/.test(err.message)) {
      let finalState = 'unknown';
      try {
        const state = (await client.renders.get(id)).state;
        if (/^(pending|queued|running|processing|completed|failed|cancelled)$/i.test(state)) finalState = state;
      } catch {
        finalState = 'unknown';
      }
      throw new CliError(`flow did not complete within ${timeoutS}s (final state: ${finalState})`);
    }
    throw err;
  }
  const lines = [`flow ${render.renderId} ${render.state}`];
  if (render.resultUrl) lines.push(`result: ${render.resultUrl}`);
  if (render.resultFileId) lines.push(`result_file_id: ${render.resultFileId}`);
  if (render.error) lines.push(`error: ${render.error}`);
  ctx.output.result(render, lines.join('\n'));
  if (['failed', 'cancelled'].includes(render.state.toLowerCase())) {
    throw new CliError(`flow ${render.renderId} ${render.state}`);
  }
}

async function cmdCancel(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { yes: { type: 'boolean', default: false } });
  const id = positional(parsed, 1, 'hyper flow cancel <id> [--yes]');
  const confirmed = parsed.values.yes === true || parsed.format === 'json';
  if (!confirmed) {
    if (!process.stdin.isTTY) {
      throw new CliError(`refusing to cancel ${id} without confirmation: pass --yes (or --json)`);
    }
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = (await rl.question(`Cancel flow ${id}? [y/N] `)).trim().toLowerCase();
      if (answer !== 'y' && answer !== 'yes') throw new CliError(`flow ${id} not cancelled`);
    } finally {
      rl.close();
    }
  }
  const client = await ctx.client();
  await client.renders.cancel(id);
  ctx.output.result({ id, cancelled: true }, `cancelled flow ${id}`);
}

const COMMANDS: Record<string, (ctx: CommandContext, args: string[]) => Promise<void>> = {
  catalog: async (ctx, args) => {
    const parsed = parseCommandArgs(args, { family: { type: 'string' } });
    if (parsed.positionals.length > 1) throw new UsageError('hyper flow catalog [--family FAMILY]');
    const catalog = await (await ctx.client()).renders.catalog();
    const family = parsed.values.family as string | undefined;
    if (family !== undefined && !Object.hasOwn(catalog, family)) throw new UsageError(`unknown family '${family}'`);
    const result = family === undefined ? catalog : { [family]: catalog[family] };
    ctx.output.result(result, JSON.stringify(result, null, 2));
  },
  describe: async (ctx, args) => {
    const parsed = parseCommandArgs(args);
    const [, family, template, ...extra] = parsed.positionals;
    if (!family || !template || extra.length) throw new UsageError('hyper flow describe FAMILY TEMPLATE');
    const catalog = await (await ctx.client()).renders.catalog();
    const descriptor = Object.hasOwn(catalog, family) && Object.hasOwn(catalog[family].templates, template)
      ? catalog[family].templates[template] : undefined;
    if (!descriptor) throw new UsageError(`unknown template '${family}/${template}'`);
    ctx.output.result(descriptor, JSON.stringify(descriptor, null, 2));
  },
  submit: async (ctx, args) => {
    const parsed = parseCommandArgs(args, {
      input: { type: 'string', multiple: true },
      media: { type: 'string', multiple: true },
    });
    const [, family, template, ...extra] = parsed.positionals;
    if (!family || !template || extra.length) throw new UsageError('hyper flow submit FAMILY TEMPLATE [--input NAME=VALUE] [--media NAME=FILE_ID]');
    const client = await ctx.client();
    const catalog = await client.renders.catalog();
    const inputs: Record<string, unknown> = {};
    if (!Object.hasOwn(catalog, family) || !Object.hasOwn(catalog[family].templates, template)) {
      throw new UsageError(`unknown template '${family}/${template}'`);
    }
    for (const [kind, entries] of [['input', parsed.values.input], ['media', parsed.values.media]] as const) {
      for (const entry of (Array.isArray(entries) ? entries : [])) {
        const at = entry.indexOf('=');
        if (at <= 0) throw new UsageError(`--${kind} requires NAME=VALUE`);
        const key = entry.slice(0, at), value = entry.slice(at + 1);
        if (key in inputs) throw new UsageError(`duplicate input '${key}'`);
        const spec = catalog[family]?.templates[template]?.inputs[key];
        if (!spec?.writable) throw new UsageError(`unknown or fixed input '${key}'`);
        if (kind === 'media') {
          if (!spec.media || !Renders.isFileId(value)) throw new UsageError(`input '${key}' requires a declared media input and owned file ID`);
          inputs[key] = { file_id: value };
        }
        else if (spec.media) throw new UsageError(`input '${key}' requires --media NAME=FILE_ID`);
        else if (spec.type === 'STRING') inputs[key] = value;
        else {
          try { inputs[key] = JSON.parse(value); }
          catch { throw new UsageError(`input '${key}' requires a JSON value (or a declared STRING)`); }
        }
      }
    }
    const render = renderOutput(await client.renders.submit(family, template, inputs));
    ctx.output.result(render, renderDetail(render));
  },
  create: cmdCreate,
  list: cmdList,
  status: cmdStatus,
  wait: cmdWait,
  cancel: cmdCancel,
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
      `unknown flow command '${sub}' (expected: ${Object.keys(COMMANDS).join(', ')})`,
    );
  }
  await handler(ctx, args);
}
