import { getApiKey, getAgentsWsUrl } from '@hypercli.com/sdk';
import { HostPublisher, HostRuntime, listHosts, type HostResource } from '@hypercli.com/sdk/hosts';
import { parseCommandArgs } from '../core/argv.js';
import { UsageError } from '../core/errors.js';
import { collectExecStdin } from '../core/exec-stdin.js';
import { renderGroupHelp } from '../core/help.js';
import type { CommandContext } from '../core/types.js';

export const name = 'host';
export const summary = 'Publish a host resource or consume it from an authorized agent.';
export const usage = [
  'hyper host ls',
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
async function foreground(closed: Promise<void>, close: () => Promise<void>): Promise<number> {
  let stopping: Promise<void> | undefined;
  let interrupted = false;
  const stop = () => { stopping ??= close(); void stopping.catch(() => {}); };
  const interrupt = () => { interrupted = true; stop(); };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', stop);
  try { await closed; await stopping; return interrupted ? 130 : 0; } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', stop);
  }
}

export async function run(ctx: CommandContext, args: string[]): Promise<number | void> {
  const split = args.indexOf('--');
  const { positionals, values, help } = parseCommandArgs(split < 0 ? args : args.slice(0, split), {
    stdin: { type: 'boolean' }, cwd: { type: 'string' }, timeout: { type: 'string' },
  });
  if (help) {
    ctx.output.result({ name, summary, usage }, renderGroupHelp({ name, summary, usage, run }));
    return;
  }
  const [action, target, ...rest] = positionals;
  const invalid = () => new UsageError(usage.join('\n'));
  if (action === 'ls') {
    if (positionals.length !== 1 || split >= 0 || values.stdin !== undefined || values.cwd !== undefined || values.timeout !== undefined) throw invalid();
    const runtimeKey = process.env.HYPER_AGENTS_API_KEY;
    const proof = process.env.HYPER_HOST_RUNTIME_PROOF;
    if ((runtimeKey || proof) && !(runtimeKey && proof)) throw new Error('Incomplete hosted runtime credentials');
    const bearer = runtimeKey || getApiKey();
    if (!bearer) throw new Error('Host discovery requires authentication');
    const baseUrl = new URL(runtimeKey && process.env.HYPER_ACP_WS_URL || getAgentsWsUrl());
    baseUrl.search = '';
    baseUrl.hash = '';
    const hosts = await listHosts({ baseUrl, bearer, proof });
    ctx.output.result({ hosts }, hosts.map(h => `${h.handle}\t${h.accepts_requests === null ? 'unknown' : h.accepts_requests ? 'accepting requests' : 'publish only'}`).join('\n') || 'No online devices');
    return;
  }
  if (!target) throw invalid();
  if (action === 'publish') {
    const [agent, kind, value] = rest;
    let resource: HostResource;
    if (kind === 'connect' && rest.length === 3 && split < 0 && !values.stdin && values.cwd === undefined && values.timeout === undefined) {
      resource = { kind, port: port(value) };
    } else if (kind === 'exec' && rest.length === 2 && split >= 0 && args[split + 1]) {
      const timeout = values.timeout === undefined ? undefined : Number(values.timeout);
      if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > 300)) {
        throw new UsageError('--timeout must be an integer from 1 to 300 seconds');
      }
      resource = { kind, argv: args.slice(split + 1), cwd: values.cwd as string | undefined,
        timeoutSeconds: timeout, pipedStdin: values.stdin === true };
    } else throw invalid();
    const bearer = getApiKey();
    if (!bearer) throw new Error('Publishing requires an owner API key');
    const owner = await HostPublisher.register({ baseUrl: getAgentsWsUrl(), bearer, host: target });
    try {
      const { exposure } = await owner.publish(agent, resource);
      ctx.output.result({ exposure }, exposure);
      return await foreground(owner.closed, () => owner.close());
    } finally { await owner.close(); }
  }
  if (split >= 0 || values.cwd !== undefined || values.timeout !== undefined ||
      !(action === 'connect' && !values.stdin && [1, 2].includes(rest.length) || action === 'exec' && !rest.length)) throw invalid();
  const bearer = process.env.HYPER_AGENTS_API_KEY;
  const proof = process.env.HYPER_HOST_RUNTIME_PROOF;
  if (!bearer || !proof) throw new Error('Hosted runtime required');
  const baseUrl = new URL(process.env.HYPER_ACP_WS_URL || getAgentsWsUrl());
  // The ACP socket's query belongs to ACP, not its sibling host relay.
  baseUrl.search = '';
  baseUrl.hash = '';
  const runtime = new HostRuntime({ baseUrl, bearer, proof });
  if (action === 'connect') {
    const forward = await runtime.connect({ host: target, port: port(rest[0]), localPort: rest[1] && port(rest[1]) || undefined });
    ctx.output.result({ address: forward.address }, forward.address);
    return foreground(forward.closed, () => forward.close());
  } else {
    const stdin = values.stdin ? await collectExecStdin('host exec') : undefined;
    const result = await runtime.exec({ exposure: target, stdin });
    if (ctx.format === 'json') {
      ctx.output.result({ stdoutBase64: result.stdout.toString('base64'), stderrBase64: result.stderr.toString('base64'), exitCode: result.exitCode });
    } else {
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
    }
    const status = result.exitCode < 0 ? 128 - result.exitCode : result.exitCode;
    return status <= 255 ? status : 1;
  }
}
