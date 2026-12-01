import { getApiKey, getAgentsWsUrl } from '@hypercli.com/sdk';
import { HostPublisher, HostRuntime, type HostResource } from '@hypercli.com/sdk/hosts';
import { parseCommandArgs } from '../core/argv.js';
import { UsageError } from '../core/errors.js';
import type { CommandContext } from '../core/types.js';

export const name = 'host';
export const summary = 'Publish a host resource or consume it from an authorized agent.';
export const usage = [
  'hyper host publish <host> <agent-id> connect <port>',
  'hyper host publish <host> <agent-id> exec [--stdin] [--cwd DIR] [--timeout SECONDS] -- PROGRAM [ARG...]',
  'hyper host connect <host> <port> [local-port]',
  'hyper host exec <exposure-id> [--stdin]',
];

function port(raw: string): number {
  if (!/^\d+$/.test(raw) || +raw < 1 || +raw > 65535) throw new UsageError('Expected port 1..65535');
  return Number(raw);
}

// Keep the foreground command alive for exactly the SDK control connection.
async function foreground(closed: Promise<void>, close: () => Promise<void>): Promise<void> {
  let stopping: Promise<void> | undefined;
  const stop = () => { stopping ??= close(); void stopping.catch(() => {}); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try { await closed; await stopping; } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

export async function run(ctx: CommandContext, args: string[]): Promise<number | void> {
  const split = args.indexOf('--');
  const { positionals, values, help } = parseCommandArgs(split < 0 ? args : args.slice(0, split), {
    stdin: { type: 'boolean' }, cwd: { type: 'string' }, timeout: { type: 'string' },
  });
  if (help) { ctx.output.info(usage.join('\n')); return; }
  const [action, target, ...rest] = positionals;
  const invalid = () => new UsageError(usage.join('\n'));
  if (!target) throw invalid();
  if (action === 'publish') {
    const [agent, kind, value] = rest;
    let resource: HostResource;
    if (kind === 'connect' && rest.length === 3 && split < 0 && !values.stdin && !values.cwd && !values.timeout) {
      resource = { kind, port: port(value) };
    } else if (kind === 'exec' && rest.length === 2 && split >= 0 && args[split + 1]) {
      resource = { kind, argv: args.slice(split + 1), cwd: values.cwd as string | undefined,
        timeoutSeconds: values.timeout === undefined ? undefined : Number(values.timeout), pipedStdin: values.stdin === true };
    } else throw invalid();
    const bearer = getApiKey();
    if (!bearer) throw new Error('Publishing requires an owner API key');
    const owner = await HostPublisher.register({ baseUrl: getAgentsWsUrl(), bearer, host: target });
    try {
      const { exposure } = await owner.publish(agent, resource);
      ctx.output.result({ exposure }, exposure);
      await foreground(owner.closed, () => owner.close());
    } finally { await owner.close(); }
    return;
  }
  if (split >= 0 || values.cwd || values.timeout ||
      !(action === 'connect' && !values.stdin && [1, 2].includes(rest.length) || action === 'exec' && !rest.length)) throw invalid();
  const bearer = process.env.HYPER_AGENTS_API_KEY;
  const proof = process.env.HYPER_HOST_RUNTIME_PROOF;
  if (!bearer || !proof) throw new Error('Hosted runtime required');
  const runtime = new HostRuntime({ baseUrl: process.env.HYPER_ACP_WS_URL || getAgentsWsUrl(), bearer, proof });
  if (action === 'connect') {
    const forward = await runtime.connect({ host: target, port: port(rest[0]), localPort: rest[1] && port(rest[1]) || undefined });
    ctx.output.result({ address: forward.address }, forward.address);
    await foreground(forward.closed, () => forward.close());
  } else {
    const chunks: Buffer[] = [];
    if (values.stdin) for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    const result = await runtime.exec({ exposure: target, stdin: values.stdin ? Buffer.concat(chunks) : undefined });
    if (ctx.format === 'json') {
      ctx.output.result({ stdoutBase64: result.stdout.toString('base64'), stderrBase64: result.stderr.toString('base64'), exit: result.exitCode });
    } else {
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
    }
    return result.exitCode < 0 ? 128 - result.exitCode : result.exitCode;
  }
}
