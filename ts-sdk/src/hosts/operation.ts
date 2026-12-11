import { fork } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { delimiter, extname, isAbsolute, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { Channel, port, sendBytes } from './wire.js';

export type HostResource =
  | { kind: 'connect'; port: number }
  | { kind: 'exec'; argv: readonly string[]; cwd?: string; timeoutSeconds?: number; pipedStdin?: boolean };

export async function prepare(resource: HostResource) {
  if (resource.kind === 'connect') {
    const target = port(resource.port);
    return { wire: { kind: 'connect', port: target }, prepared: { kind: 'connect', port: target }, target } as const;
  }
  if (resource.kind !== 'exec') throw new Error('Invalid host operation');
  const argv = [...resource.argv];
  const timeout = resource.timeoutSeconds ?? 30;
  const piped = resource.pipedStdin ?? false;
  if (!argv[0] || argv.length > 256 || argv.some(a => typeof a !== 'string' || a.includes('\0') ||
    Buffer.byteLength(a) > 16384) || argv.reduce((n, a) => n + Buffer.byteLength(a), 0) > 32768 ||
    !Number.isInteger(timeout) || timeout < 1 || timeout > 300 || typeof piped !== 'boolean') {
    throw new Error('Invalid exec publication');
  }
  const selectorCwd = resource.cwd;
  const cwd = await realpath(selectorCwd ?? process.cwd());
  if (!(await stat(cwd)).isDirectory()) throw new Error('Expected working directory');
  const resolved = [...(argv as string[])];
  if (process.platform === 'win32') resolved[0] = await executable(argv[0], cwd);
  return {
    wire: { kind: 'exec', argv, cwd: selectorCwd, timeout, piped_stdin: piped },
    // The prepared plan is the exact, resolved operation an approval signs.
    prepared: { kind: 'exec', argv: resolved, cwd, timeout, piped_stdin: piped },
    run: (data: Channel, signal: AbortSignal) => execute(data, signal, resolved, cwd, timeout, piped),
  } as const;
}

async function executable(name: string, cwd: string) {
  const ext = extname(name).toLowerCase();
  if (ext && ext !== '.exe') throw new Error('Expected a Windows executable (.exe)');
  const file = ext ? name : `${name}.exe`;
  const dirs = isAbsolute(file) || /[/\\]/.test(file) ? [cwd] : (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    try {
      const path = await realpath(resolve(cwd, dir, file));
      if (extname(path).toLowerCase() === '.exe' && (await stat(path)).isFile()) return path;
    } catch { /* Continue the publisher's executable search path. */ }
  }
  throw new Error('Windows executable not found');
}

export class CleanupError extends Error {}

async function execute(data: Channel, signal: AbortSignal, argv: string[], cwd: string, seconds: number, piped: boolean) {
  signal.throwIfAborted();
  const windows = process.platform === 'win32';
  const job = windows ? (await import('./windows-job.js')).createJob() : undefined;
  const launch = () => fork(new URL('./worker.js', import.meta.url), [], {
    cwd, detached: !windows, silent: true, execArgv: [],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP },
  });
  let child;
  try { signal.throwIfAborted(); child = launch(); }
  catch (e) { await job?.stop(); throw e; }
  const worker = child;
  const closed = new Promise<void>(resolve => worker.once('close', () => resolve()));
  const exited = new Promise<void>(resolve => {
    worker.once('exit', () => resolve());
    worker.once('error', () => { if (!worker.pid) resolve(); });
  });
  const terminate = async () => {
    if (job) {
      try { worker.kill(); await exited; }
      finally { await job.stop(); }
    } else if (worker.pid) {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        // The group leader is no longer pinned. Its PID may already have been reused.
        worker.stdin?.destroy(); worker.stdout?.destroy(); worker.stderr?.destroy();
        throw new Error('Host process group leader lost');
      }
      process.kill(-worker.pid, 'SIGKILL');
    }
    await closed;
  };
  let terminated: Promise<void> | undefined;
  const stop = () => terminated ??= terminate().catch(cause => {
    throw new CleanupError('Host process teardown unconfirmed', { cause });
  });
  const abort = () => { void stop().catch(() => {}); };
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; abort(); }, seconds * 1000);
  signal.addEventListener('abort', abort, { once: true });
  const stdin = worker.stdin!;
  stdin.on('error', () => {}); // write callbacks handle closed pipes.
  const input = async () => {
    let writing = piped;
    if (!piped) stdin.end();
    for (;;) {
      const frame = await data.binary();
      if (frame.equals(Buffer.from('F'))) { stdin.end(); return; }
      if (!piped || frame[0] !== 73) throw new Error('Unexpected stdin frame');
      if (writing && !stdin.destroyed) {
        await new Promise<void>((resolve, reject) => stdin.write(frame.subarray(1), err => {
          if (err) {
            if (!['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED'].includes((err as { code?: string }).code ?? '')) return reject(err);
            writing = false; // Discard the rest through F; stdout, stderr and real exit are independent.
          }
          resolve();
        }));
      }
    }
  };
  const output = async (pipe: Readable, tag: number) => {
    for await (const bytes of pipe) await sendBytes(data, bytes, tag);
  };
  try {
    const outcome = new Promise<{ failed?: boolean; exit?: number }>(resolve => {
      worker.once('message', msg => resolve(msg as { failed?: boolean; exit?: number }));
      worker.once('error', () => resolve({ failed: true }));
      void exited.then(() => resolve({}));
    });
    worker.send({ argv, job: job?.name }, err => { if (err) abort(); });
    const [result] = await Promise.all([
      outcome.then(async result => { await stop(); return result; }),
      output(worker.stdout!, 79), output(worker.stderr!, 69), input(),
    ]);
    signal.throwIfAborted(); // Transport loss/withdrawal is not an observed remote exit.
    if (timedOut || result.failed || !Number.isInteger(result.exit)) {
      await data.send(Buffer.from(timedOut ? 'ZT' : result.failed ? 'ZL' : 'ZU'));
    } else {
      const frame = Buffer.alloc(5);
      frame[0] = 88;
      frame.writeInt32BE(Number(result.exit), 1);
      await data.send(frame);
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    await stop();
  }
}
