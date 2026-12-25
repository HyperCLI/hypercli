import { resolve } from 'node:path';
import { request } from 'node:http';
import { parseAction } from '../core/dry-run.js';
import { resolveSessionId, sessionIdOptions } from '../core/session-id.js';
import { CliError, UsageError } from '../core/errors.js';
import type { CommandContext } from '../core/types.js';

export const name = 'acp';
export const summary = 'Publish files through the local Hyper-ACP host';
export const usage = ['hyper acp attach --file PATH [--id SESSION_ID] [--overwrite] [--dry-run] [--json] (defaults to HYPER_SESSION_ID; alias: --session-id)'];

export async function run(ctx: CommandContext, args: string[]): Promise<number | void> {
  const parsed = parseAction(args, { file: { type: 'string' }, overwrite: { type: 'boolean' }, ...sessionIdOptions });
  if (parsed.help) { ctx.output.result(usage, usage.join('\n')); return; }
  if (parsed.positionals.length !== 1 || parsed.positionals[0] !== 'attach') throw new UsageError(usage[0]!);
  const file = parsed.values.file;
  if (typeof file !== 'string' || !file) throw new UsageError('--file is required');
  const sessionId = resolveSessionId(parsed.values);
  const bearer = process.env.HYPER_API_KEY?.trim() || process.env.HYPER_AGENTS_API_KEY?.trim() || '';
  if (!parsed.dryRun && !bearer) throw new CliError('HYPER_API_KEY or HYPER_AGENTS_API_KEY is required for the local host');
  const port = process.env.HYPER_ACP_MCP_PORT ?? '18521';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new UsageError('Invalid HYPER_ACP_MCP_PORT');
  const endpoint = `http://127.0.0.1:${Number(port)}/mcp`;
  if (process.env.HYPER_ACP_MCP_SERVER && process.env.HYPER_ACP_MCP_SERVER !== endpoint) throw new UsageError('HYPER_ACP_MCP_SERVER must match the loopback listener');
  if (parsed.dryRun) {
    ctx.output.result({ operation: 'acp attach', dry_run: true, executed: false, sessionId },
      `Dry run: attach one file to session ${sessionId}. Nothing was sent.`);
    return;
  }
  const path = resolve(file);
  try {
    const receipt = await publish(Number(port), bearer, { path, sessionId, overwrite: parsed.values.overwrite === true });
    if (receipt?.sessionId !== sessionId || typeof receipt.isError !== 'boolean'
        || typeof receipt.text !== 'string' || !receipt.text.trim()) throw new Error();
    const text = receipt.text.includes(bearer) || receipt.text.includes(path) ? '[redacted]' : receipt.text;
    const result = { content: [{ type: 'text', text }], isError: receipt.isError };
    ctx.output.result(result, JSON.stringify(result, null, 2));
    return result.isError ? 1 : 0;
  } catch {
    throw new CliError('Local attachment request failed; delivery may be uncertain. Do not automatically retry.');
  }
}

// A fresh loopback connection with no proxy, redirect following or retry.
function publish(port: number, bearer: string, body: { path: string; sessionId: string; overwrite: boolean }) {
  return new Promise<Record<string, unknown>>((accept, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: '/attach', method: 'POST', agent: false,
      signal: AbortSignal.timeout(90_000), headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    }, async response => {
      try {
        if (response.statusCode !== 200 || response.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw new Error();
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > 1024 * 1024) throw new Error();
          chunks.push(chunk);
        }
        accept(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}
