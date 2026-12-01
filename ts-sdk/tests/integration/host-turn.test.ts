// Run with tools/run_host_relay_turn.py --fixture --sdk node, or point it at the product relay.
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createConnection, createServer, type AddressInfo } from 'node:net';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { HostPublisher, HostRuntime, HostUnavailableError } from '@hypercli.com/sdk/hosts';

const baseUrl = process.env.HOST_TEST_WS ?? '';
const agent = '470a6379-999d-4108-98ce-4016e4c34cf6';

it.skipIf(!baseUrl)('published SDK endpoints exchange TCP and exact one-shot exec over the relay', async () => {
  const host = 'node-turn';
  const runtime = (bearer: string) => new HostRuntime({ baseUrl, bearer, proof: 'test-proof' });
  const intended = runtime('test-runtime');
  const sibling = runtime('test-sibling');
  const publisher = await HostPublisher.register({ baseUrl, host, bearer: 'test-owner' });
  const server = createServer({ allowHalfOpen: true }, socket => {
    const received: Buffer[] = [];
    socket.on('data', data => received.push(data));
    socket.on('end', () => socket.end(Buffer.concat(received)));
  });
  const dir = await mkdtemp(join(tmpdir(), 'node-host-'));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    await expect(intended.connect({ host, port })).rejects.toBeInstanceOf(HostUnavailableError);
    await expect(intended.exec({ exposure: randomUUID() })).rejects.toBeInstanceOf(HostUnavailableError);
    const pub = await publisher.publish(agent, { kind: 'connect', port });
    const argv = [process.execPath, '-e', `
      require('fs').appendFileSync('runs', '1');
      if (JSON.stringify(process.argv.slice(1)) !== JSON.stringify(['', '-flag', 'two words'])) process.exit(99);
      process.stdin.pipe(process.stdout);
      process.stderr.write(Buffer.from([255, 0]));
      process.exitCode = 7;`, '--', '', '-flag', 'two words'];
    const command = await publisher.publish(agent, { kind: 'exec', argv, cwd: dir, pipedStdin: true, timeoutSeconds: 8 });
    argv[0] = 'changed-after-publication';
    await expect(sibling.connect({ host, port })).rejects.toBeInstanceOf(HostUnavailableError);

    // Choose a runtime port different from the service port; release it immediately before bind.
    const reserve = createServer().listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const localPort = (reserve.address() as AddressInfo).port;
    await new Promise<void>(resolve => reserve.close(() => resolve()));
    const forward = await intended.connect({ host, port, localPort });
    try {
      expect(forward.address).toBe(`127.0.0.1:${localPort}`);
      for (const payload of [Buffer.from([0, 255]), Buffer.alloc(65537, 127)]) {
        const client = createConnection(localPort, '127.0.0.1');
        client.end(payload);
        const reply: Buffer[] = [];
        for await (const data of client) reply.push(data);
        expect(Buffer.concat(reply).equals(payload)).toBe(true);
      }
    } finally { await forward.close(); await pub.close(); }
    await expect(intended.connect({ host, port })).rejects.toBeInstanceOf(HostUnavailableError);

    // The port withdrawal must leave the independently published exec usable.
    const request = { exposure: command.exposure, stdin: Buffer.from([0, 255, 1]) };
    await expect(sibling.exec(request)).rejects.toBeInstanceOf(HostUnavailableError);
    await expect(runtime('test-foreign').exec(request)).rejects.toBeInstanceOf(HostUnavailableError);
    expect(await intended.exec(request)).toEqual({ stdout: request.stdin, stderr: Buffer.from([255, 0]), exitCode: 7 });
    await expect(intended.exec(request)).rejects.toBeInstanceOf(HostUnavailableError);
    expect(await readFile(join(dir, 'runs'), 'utf8')).toBe('1');
    await command.close();
    const withdrawn = await publisher.publish(agent, { kind: 'exec', argv: [process.execPath, '-v'] });
    await withdrawn.close();
    await expect(intended.exec({ exposure: withdrawn.exposure })).rejects.toBeInstanceOf(HostUnavailableError);

    const early = await publisher.publish(agent, { kind: 'exec', pipedStdin: true, argv: ['node', '-e', `
      require('fs').closeSync(0);
      process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 9;`] });
    expect(await intended.exec({ exposure: early.exposure, stdin: Buffer.alloc(512 * 1024, 1) }))
      .toEqual({ stdout: Buffer.from('out'), stderr: Buffer.from('err'), exitCode: 9 });
    await early.close();
    const gone = await mkdtemp(join(dir, 'missing-'));
    const missing = await publisher.publish(agent, { kind: 'exec', cwd: gone, argv: [process.execPath, '-v'] });
    await rm(gone, { recursive: true });
    await expect(intended.exec({ exposure: missing.exposure })).rejects.toMatchObject({ reason: 'launch_failed' });
    await missing.close();
    if (process.platform === 'win32') {
      for (const file of ['unsafe.cmd', 'unsafe.bat']) {
        await expect(publisher.publish(agent, { kind: 'exec', argv: [file] })).rejects.toThrow(/\.exe/);
      }
    }
    const lateWrite = `setTimeout(() => require('fs').writeFileSync('escaped','1'), 3500)`;
    const timeout = await publisher.publish(agent, {
      kind: 'exec', cwd: dir, timeoutSeconds: 3,
      argv: [process.execPath, '-e', `
        require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(lateWrite)}], {stdio:'ignore'});
        require('fs').writeFileSync('started','1');
        setInterval(() => {}, 5000);`],
    });
    await expect(intended.exec({ exposure: timeout.exposure })).rejects.toMatchObject({ reason: 'timed_out' });
    await access(join(dir, 'started'));
    await delay(1500);
    await expect(access(join(dir, 'escaped'))).rejects.toMatchObject({ code: 'ENOENT' });
    await timeout.close();

    const lost = await publisher.publish(agent, { kind: 'exec', cwd: dir, argv: [process.execPath, '-e', `
      require('fs').writeFileSync('running','1');
      setTimeout(() => require('fs').writeFileSync('late','1'), 1200);`] });
    const result = intended.exec({ exposure: lost.exposure });
    const interrupted = expect(result).rejects.toThrow(); // A disconnect has no observed exit.
    await expect.poll(async () => readFile(join(dir, 'running'), 'utf8').catch(() => ''),
      { timeout: 5000, interval: 25 }).toBe('1');
    await publisher.close();
    await interrupted;
    await expect(lost.close()).rejects.toThrow(); // No relay receipt after control disconnect.
    await delay(1400);
    await expect(access(join(dir, 'late'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await publisher.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
