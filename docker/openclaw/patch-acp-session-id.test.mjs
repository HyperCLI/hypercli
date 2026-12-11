import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { patchInstalledOpenClaw, patchSessionIdentity } from "./patch-acp-session-id.mjs";

// newSession from OpenClaw 2026.12.8 (MIT), the ACP gateway agent, as
// published minified in dist/server-hm01mnxW.mjs, with only the log statement
// and the fields after the in-memory session create omitted. The newSession
// core is byte-identical to the published bundle (tabs around it kept only
// for revision diffs). Dependencies are injected, including the eagerly
// persisted `sessions.create` for identity-less opens: unlike 2026.9.8, an
// open without session-key meta never calls this.resolveSessionKeyFromMeta.
const source = `class AcpGatewayAgent {
	constructor(connection, gateway, opts) {
		this.gateway = gateway;
		this.opts = opts;
		this.newSession = async e => {
			this.assertSupportedSessionSetup(e.mcpServers);
			assertAbsoluteCwd(e.cwd, \`session/new\`);
			this.enforceSessionCreateRateLimit(\`newSession\`);
			const t=randomUUID();const n=parseSessionMeta(e[\`_meta\`]);const r=\`acp-bridge:\${t}\`;const i=Boolean(n.sessionKey||n.sessionLabel||this.opts.defaultSessionKey||this.opts.defaultSessionLabel);const a=i?await this.resolveSessionKeyFromMeta({meta:n,fallbackKey:r}):r;if(!i)await this.gateway.request(\`sessions.create\`,{key:a,cwd:e.cwd});const o=this.sessionStore.createSession({sessionId:t,sessionKey:a,cwd:e.cwd});
			await this.sessionUpdates.startLedgerSession(o, {complete: true, reset: true});
			const sessionSnapshot = await this.sessionState.getSnapshot(o.sessionKey);
			const published = await this.publishSessionSnapshot(o, sessionSnapshot, true);
			return {sessionId: o.sessionId, ...published};
		};
	}
}
// readRuntimeConfig is supplied by the real bundle's existing import.
AcpGatewayAgent;`;

function lifecycle(patched, gateway, notifications, intercept, cfg = { owner: "default" }) {
  const code = patched ? patchSessionIdentity(source, "session-store-key-fixture.mjs", "o").replace(/^import[^\n]+\n/, "") : source;
  let count = 0;
  const sessionsCreated = [];
  const Klass = runInNewContext(code, {
    randomUUID: () => `opaque-${gateway.next++}`,
    parseSessionMeta: () => ({}),
    assertAbsoluteCwd: () => {},
    readRuntimeConfig: () => cfg,
    hypercliResolveSessionStoreKey: (params) => {
      count++;
      assert.equal(params.cfg, cfg);
      // The patch must use the resolver's answer verbatim, not parse prefixes.
      return gateway.canonical(params.sessionKey);
    },
  });
  const instance = new Klass(
    null,
    {
      request: async (method, params) => {
        if (intercept?.create) await intercept.create({ method, ...params });
        sessionsCreated.push({ method, ...params });
      },
    },
    {},
  );
  const sessions = new Map();
  instance.assertSupportedSessionSetup = (servers) => assert.equal(servers.length, 0);
  instance.enforceSessionCreateRateLimit = () => {};
  instance.resolveSessionKeyFromMeta = async ({ fallbackKey }) => fallbackKey;
  instance.sessionStore = { createSession: (session) => { sessions.set(session.sessionId, session); return session; } };
  instance.sessionUpdates = {
    startLedgerSession: async () => {},
  };
  instance.sessionState = { getSnapshot: async () => ({}) };
  instance.publishSessionSnapshot = async (session) => {
    notifications.push(session.sessionId);
    return {};
  };
  return { instance, sessions, resolverCalls: () => count, sessionsCreated };
}

for (const [patched, catalogBeforeNewReply] of [[false, true], [false, false], [true, true], [true, false]]) {
  test(`${patched ? "fixed" : "upstream repro"}: restart discovery ${catalogBeforeNewReply ? "during" : "after"} session/new`, async () => {
    const gateway = { next: 1, keys: new Set(), canonical: (key) => key.startsWith("agent:") ? key : `agent:default:${key}` };
    const notifications = [];
    const first = lifecycle(patched, gateway, notifications);
    const original = await first.instance.newSession({ cwd: "/home/node", mcpServers: [] });
    gateway.keys.add(gateway.canonical(first.sessions.get(original.sessionId).sessionKey)); // first turn persisted
    const platformBindings = new Set([original.sessionId]);
    // The eagerly persisted identity-less open keeps mirroring the upstream store.
    assert.equal(first.sessionsCreated.length, 1);
    assert.equal(first.sessionsCreated[0].method, "sessions.create");
    assert.equal(first.sessionsCreated[0].key, "acp-bridge:opaque-1");
    // Runtime process restarted; the backend can list retained identity while
    // the restarted process is still opening its first session (the
    // production ordering). The eager sessions.create is the only await both
    // the patched and the upstream flow hit before the store create.
    let enteredNew, releaseNew;
    const entered = new Promise((resolve) => { enteredNew = resolve; });
    const release = new Promise((resolve) => { releaseNew = resolve; });
    const restarted = lifecycle(patched, gateway, notifications, {
      create: async () => { enteredNew(); await release; },
    });
    const pendingNew = restarted.instance.newSession({ cwd: "/home/node", mcpServers: [] });
    await entered;
    const delayedCatalog = [...gateway.keys];
    assert.equal(platformBindings.size, 1);
    if (catalogBeforeNewReply) {
      // Both observed CI runs committed the duplicate import just before the
      // second managed session. No elapsed-time sleep is needed to reproduce it.
      for (const id of delayedCatalog) platformBindings.add(id);
      assert.equal(platformBindings.size, patched ? 1 : 2);
    }
    releaseNew();
    const next = await pendingNew;
    gateway.keys.add(gateway.canonical(restarted.sessions.get(next.sessionId).sessionKey)); // next turn persisted
    platformBindings.add(next.sessionId);
    for (const id of delayedCatalog) platformBindings.add(id);
    assert.equal(platformBindings.size, patched ? 2 : 3);
    if (patched) {
      assert.ok(gateway.keys.has(original.sessionId));
      assert.ok(gateway.keys.has(next.sessionId));
      assert.equal(first.resolverCalls(), 1);
      assert.equal(restarted.resolverCalls(), 1);
      assert.deepEqual(notifications, [original.sessionId, next.sessionId]);
      assert.equal(first.sessions.get(original.sessionId).sessionKey, original.sessionId);
      assert.equal(restarted.sessionsCreated[0].key, "acp-bridge:opaque-2");
    } else {
      // Unpatched upstream: the persisted keys diverge from what the platform
      // bound, which is the duplicate-import identity the patch removes.
      assert.equal(gateway.keys.has(original.sessionId), false);
    }
  });
}

test("uses the runtime resolver's opaque identity verbatim", async () => {
  const gateway = { next: 1, keys: new Set(), canonical: () => "Owner/CaseSensitive:ID" };
  const { instance } = lifecycle(true, gateway, []);
  assert.equal((await instance.newSession({ cwd: "/home/node", mcpServers: [] })).sessionId, "Owner/CaseSensitive:ID");
});

test("build patch is version/source guarded and patches the installed bundle", () => {
  const root = mkdtempSync(join(tmpdir(), "openclaw-identity-"));
  try {
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "2026.12.8" }));
    // The 2026.12.8 image ships two session-store-key modules; the barrel
    // re-export does not carry the forward-form export, only the base module.
    writeFileSync(join(root, "dist/session-store-key-barrel-fixture.mjs"),
      'import{ o as reexported } from "./session-store-key-base-fixture.mjs"; export { reexported as resolveSessionStoreKey };\n');
    writeFileSync(join(root, "dist/session-store-key-base-fixture.mjs"),
      "export { resolveSessionStoreKey as o, canonicalizeSessionKeyForAgent as t, resolveSessionStoreAgentId as i };\n");
    const server = join(root, "dist/server-fixture.mjs");
    writeFileSync(server, source);
    patchInstalledOpenClaw(root);
    assert.equal(readFileSync(server, "utf8"), patchSessionIdentity(source, "session-store-key-base-fixture.mjs", "o"));
    assert.throws(() => patchInstalledOpenClaw(root), /Expected one OpenClaw ACP lifecycle bundle/);
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "future" }));
    assert.throws(() => patchInstalledOpenClaw(root), /Review ACP identity patch/);
    assert.throws(() => patchSessionIdentity(source + source, "session-store-key-base-fixture.mjs", "o"), /source changed/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("build patch rejects multiple resolver exports", () => {
  const root = mkdtempSync(join(tmpdir(), "openclaw-identity-"));
  try {
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "2026.12.8" }));
    writeFileSync(join(root, "dist/session-store-key-base-fixture.mjs"), "export { resolveSessionStoreKey as o };\n");
    writeFileSync(join(root, "dist/session-store-key-alias-fixture.mjs"), "export { resolveSessionStoreKey as p };\n");
    assert.throws(() => patchInstalledOpenClaw(root), /Expected one OpenClaw session-key resolver export/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
