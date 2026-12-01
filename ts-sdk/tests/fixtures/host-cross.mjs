// Peer of rs-sdk/tests/host_cross_turn.rs. Only coordination uses stdio.
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { HostPublisher, HostRuntime, HostUnavailableError } from '@hypercli.com/sdk/hosts';

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const spec = JSON.parse((await lines.next()).value);
const baseUrl = process.env.HOST_TEST_WS;
if (process.argv[2] === 'publisher') {
  const owner = await HostPublisher.register({ baseUrl, host: spec.host, bearer: 'test-owner' });
  try {
    await owner.publish(spec.agent, { kind: 'connect', port: spec.port });
    const success = await owner.publish(spec.agent, { kind: 'exec', argv: spec.argv, pipedStdin: true });
    const running = await owner.publish(spec.agent, { kind: 'exec', argv: spec.runningArgv });
    process.stdout.write(JSON.stringify({ success: success.exposure, running: running.exposure }) + '\n');
    assert.equal((await lines.next()).value, 'disconnect');
  } finally { await owner.close(); }
} else {
  const runtime = new HostRuntime({ baseUrl, bearer: 'test-runtime', proof: 'test-proof' });
  const forward = await runtime.connect({ host: spec.host, port: spec.port });
  const port = Number(forward.address.split(':')[1]);
  const payload = Buffer.from([0, 255, 1]);
  const stream = createConnection(port, '127.0.0.1');
  stream.end(payload);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from([255, 0, 9]));
  assert.deepEqual(await runtime.exec({ exposure: spec.success, stdin: payload }), {
    stdout: Buffer.from([0, 255, 1, 0]), stderr: Buffer.from([255, 0]), exitCode: 17,
  });
  await assert.rejects(runtime.exec({ exposure: spec.success }), HostUnavailableError);
  const active = createConnection(port, '127.0.0.1');
  const received = active[Symbol.asyncIterator]();
  assert.deepEqual((await received.next()).value, Buffer.from('T'));
  await assert.rejects(runtime.exec({ exposure: spec.running }), /Host transport closed/);
  try { assert.equal((await received.next()).done, true); }
  catch (error) { assert.ok(['ECONNRESET', 'ECONNABORTED'].includes(error.code)); }
  await assert.rejects(forward.close(), /disconnected/);
  await assert.rejects(runtime.connect({ host: spec.host, port: spec.port }), HostUnavailableError);
}
