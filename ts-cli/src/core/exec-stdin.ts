import { AGENT_EXEC_STDIN_MAX_BYTES } from '@hypercli.com/sdk';
import { CliError } from './errors.js';

export async function collectExecStdin(command: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk as Buffer;
    total += data.byteLength;
    if (total > AGENT_EXEC_STDIN_MAX_BYTES) {
      throw new CliError(`${command} stdin exceeds the ${AGENT_EXEC_STDIN_MAX_BYTES}-byte limit`);
    }
    chunks.push(data);
  }
  return Buffer.concat(chunks, total);
}
