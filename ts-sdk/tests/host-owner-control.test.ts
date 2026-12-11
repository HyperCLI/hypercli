// Peers of rs-sdk host_access/owner_control.rs: the same-user local endpoint
// speaks the exact wire frames the Rust `hyper-proxy requests`/`allow` CLI
// uses, so the Rust CLI and this SDK interoperate against one publisher.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { HostPublisher, OwnerControl, type HostPublisherEvent, type PendingApproval } from '../src/hosts.js';
import { FakeRelay, completeHandshake, runtimeAsk, awaitEvent } from './fixtures/host-relay.js';

const relays: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of relays.splice(0).reverse()) await close(); });

function freshEndpoint(): OwnerControl {
  // Unique per run: endpoints live in the shared /tmp owner directory.
  return OwnerControl.named(randomUUID());
}

const noHandlers = { requests: async () => [] as PendingApproval[], allow: async () => {} };

/** The per-uid root is shared; hostile tests must plant and restore it. */
function ownerRoot(): string {
  const { getuid } = process as unknown as { getuid(): number };
  return `/tmp/hypercli-owner-${getuid()}`;
}

function resetOwnerRoot(): void {
  rmSync(ownerRoot(), { recursive: true, force: true });
}

/** Plant a hostile variant of the guessable /tmp root, restoring it after. */
function withHostileRoot(plant: () => void, run: () => Promise<void>): Promise<void> {
  resetOwnerRoot();
  let tearDown: () => void = resetOwnerRoot;
  try {
    plant();
    tearDown = resetOwnerRoot;
  } catch (error) {
    resetOwnerRoot();
    throw error;
  }
  return run().then(result => {
    tearDown();
    return result;
  }, error => {
    tearDown();
    throw error;
  });
}

it('refuses a foreign pre-seeded permissive owner root (serve and dial)', async () => {
  await withHostileRoot(() => {
    // The uid-guessable root pre-planted with group/other access: this is the
    // local-user privilege shape rs owner_unix refuses at directory().
    mkdirSync(ownerRoot(), { mode: 0o700 });
    chmodSync(ownerRoot(), 0o777);
  }, async () => {
    await expect(freshEndpoint().serve(noHandlers)).rejects.toThrow(/Unsafe publisher directory/);
    await expect(freshEndpoint().requests()).rejects.toThrow(/Unsafe publisher directory/);
  });
});

it('refuses a symlinked owner root and never follows it', async () => {
  await withHostileRoot(() => {
    // Any local user can plant this symlink in sticky /tmp: it must never be
    // followed into attacker-controlled directories.
    const decoy = mkdtempSync(join(tmpdir(), 'hypercli-decoy-'));
    symlinkSync(decoy, ownerRoot());
  }, async () => {
    await expect(freshEndpoint().serve(noHandlers)).rejects.toThrow(/Unsafe publisher directory/);
    await expect(freshEndpoint().requests()).rejects.toThrow(/Unsafe publisher directory/);
  });
});

it('refuses a non-directory owner root', async () => {
  await withHostileRoot(() => {
    writeFileSync(ownerRoot(), 'occupied');
  }, async () => {
    await expect(freshEndpoint().serve(noHandlers)).rejects.toThrow(/Unsafe publisher directory/);
    await expect(freshEndpoint().requests()).rejects.toThrow(/Unsafe publisher directory/);
  });
});

it('validates the root inside serve and dial paths, not once at construction', async () => {
  // Construction alone performs no filesystem work; each access re-validates.
  const endpoint = freshEndpoint();
  await withHostileRoot(() => {
    writeFileSync(ownerRoot(), 'not-a-directory');
  }, async () => {
    await expect(endpoint.serve(noHandlers)).rejects.toThrow(/Unsafe publisher directory/);
    await expect(endpoint.requests()).rejects.toThrow(/Unsafe publisher directory/);
  });
  // With the tree repaired, the same endpoint serves and dials again.
  const server = await endpoint.serve(noHandlers);
  try {
    await expect(endpoint.requests()).resolves.toEqual([]);
  } finally {
    server.close();
  }
});


it('serves requests and allow exactly like the local owner CLI', async () => {
  const endpoint = freshEndpoint();
  const review: PendingApproval = {
    id: randomUUID(),
    requestId: randomUUID(),
    agent: randomUUID(),
    sessionId: randomUUID(),
    operation: { kind: 'connect', port: 5173 },
  };
  const decisions: string[] = [];
  const server = await endpoint.serve({
    requests: async () => [review],
    allow: async id => { decisions.push(id); },
  });
  try {
    const listed = await new OwnerControl(endpoint.instance).requests();
    expect(listed).toEqual([review]);
    await new OwnerControl(endpoint.instance).allow(review.id);
    expect(decisions).toEqual([review.id]);
  } finally {
    server.close();
  }
  await expect(new OwnerControl(endpoint.instance).requests()).rejects.toThrow();
});

it('refuses colliding listeners and recovers the endpoint after close', async () => {
  const endpoint = freshEndpoint();
  const first = await endpoint.serve(noHandlers);
  try {
    // A live publisher owns the endpoint; a second server must not take it.
    await expect(endpoint.serve(noHandlers)).rejects.toThrow();
    // The same-user client path is unaffected by the collision.
    await expect(new OwnerControl(endpoint.instance).requests()).resolves.toEqual([]);
  } finally {
    first.close();
  }
  await expect(endpoint.serve(noHandlers)).resolves.toBeTypeOf('object');
});

it('routes a local owner allow through the publisher and the relay choice', async () => {
  const relay = await FakeRelay.spawn(teardown => relays.push(teardown));
  const events: HostPublisherEvent[] = [];
  const endpoint = freshEndpoint();
  const publisher = await completeHandshake(relay, HostPublisher.registerWithRequests(
    { baseUrl: relay.url, host: 'workstation', bearer: 'owner' }, event => events.push(event)), true,
    instance => relays.push(async () => { await instance.close(); }));
  await publisher.enableOwnerControl(endpoint);
  runtimeAsk(relay);
  const noticeEvent = await awaitEvent(events, 'request');
  const handle = (noticeEvent as { type: 'request'; notice: { handle: string } }).notice.handle;

  const listed = await endpoint.requests();
  expect(listed).toHaveLength(1);
  expect(listed[0].operation).toEqual({ kind: 'connect', port: 5173 });

  // The local allow resolves only once the relay reports its owner choice.
  const approving = endpoint.allow(listed[0].id);
  const allow = await relay.next('host');
  expect(allow).toMatchObject({ type: 'allow', handle });
  expect(typeof allow.approval).toBe('string');
  relay.send(relay.hostSocket, { type: 'choice', handle, choice: 'approved' });
  await approving;
  expect(await awaitEvent(events, 'owner_choice')).toEqual({ type: 'owner_choice', handle, choice: 'approved' });
}, 10000);

it('keeps named instances isolated in the per-user directory', async () => {
  const endpoint = freshEndpoint();
  const other = freshEndpoint();
  const server = await endpoint.serve(noHandlers);
  try {
    await expect(other.serve(noHandlers)).resolves.toBeTypeOf('object');
  } finally {
    server.close();
  }
});

it('closes the endpoint with the publisher', async () => {
  const relay = await FakeRelay.spawn(teardown => relays.push(teardown));
  const events: HostPublisherEvent[] = [];
  const endpoint = freshEndpoint();
  const publisher = await completeHandshake(relay, HostPublisher.registerWithRequests(
    { baseUrl: relay.url, host: 'workstation', bearer: 'owner' }, event => events.push(event)), true);
  await publisher.enableOwnerControl(endpoint);
  await expect(endpoint.requests()).resolves.toEqual([]);
  await publisher.close();
  await expect(endpoint.requests()).rejects.toThrow();
}, 10000);

// F3: machine-proof the README claim that the Rust hyper-proxy
// `requests`/`allow` CLI speaks this endpoint's exact wire protocol.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const hyperProxyCli = join(repoRoot, 'target/debug/hyper-proxy');
const runCli = promisify(execFile);

it.skipIf(!existsSync(hyperProxyCli))('the real hyper-proxy CLI drives a Node-served owner control endpoint', async () => {
  const endpoint = freshEndpoint();
  const review: PendingApproval = {
    id: randomUUID(),
    requestId: randomUUID(),
    agent: randomUUID(),
    sessionId: randomUUID(),
    operation: { kind: 'exec', argv: ['/usr/bin/printf', 'cli-parity'], cwd: process.cwd(), timeoutSeconds: 30, pipedStdin: false },
  };
  const allowed: string[] = [];
  const server = await endpoint.serve({
    requests: async () => [review],
    allow: async id => { allowed.push(id); },
  });
  const cliEnv = { ...process.env, HYPER_OWNER_CONTROL_INSTANCE: endpoint.instance };
  try {
    const listed = await runCli(hyperProxyCli, ['requests'], { env: cliEnv });
    // Byte-level wire parity: the CLI's stdout is the snake-case JSON this
    // endpoint serves, and it deserializes into exactly the pending review.
    expect(JSON.parse(listed.stdout)).toEqual([{
      id: review.id,
      request_id: review.requestId,
      agent: review.agent,
      session_id: review.sessionId,
      operation: { kind: 'exec', argv: ['/usr/bin/printf', 'cli-parity'], cwd: process.cwd(), timeout: 30, piped_stdin: false },
    }]);
    const decision = await runCli(hyperProxyCli, ['allow', '--request', review.id], { env: cliEnv });
    expect(decision.stdout.trim()).toBe('approved');
    expect(allowed).toEqual([review.id]);
  } finally {
    server.close();
  }
}, 15000);
