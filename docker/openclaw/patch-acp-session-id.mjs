// OpenClaw 2026.12.8's ACP newSession returns an ephemeral UUID while its
// session/list returns the persisted gateway key. Use the gateway's OWN key
// resolver before publishing the new identity; never infer aliases in clients.
// (2026.12.8 also persists an ACP session ledger upstream, but this platform's
// contract — newSession's published sessionId must BE the persisted store key —
// is what resumes and reconnect reconciliation key on, so the patch ports on.)
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The core of the minified 2026.12.8 newSession (dist/server-*.mjs), from the
// randomUUID() after the session-create rate limit up to the in-memory session
// store create. Minifier variable names are captured, structure is pinned.
// Capture groups: 1 uuid, 2 meta, 3 params, 4 fallback key, 5 has-explicit-
// identity boolean, 6 resolved session key, 7 in-memory session.
const NEW_SESSION_CORE =
  "const (\\w+)=randomUUID\\(\\);const (\\w+)=parseSessionMeta\\((\\w+)\\[`_meta`\\]\\);" +
  "const (\\w+)=`acp-bridge:\\$\\{\\1\\}`;" +
  "const (\\w+)=Boolean\\(\\2\\.sessionKey\\|\\|\\2\\.sessionLabel\\|\\|this\\.opts\\.defaultSessionKey\\|\\|this\\.opts\\.defaultSessionLabel\\);" +
  "const (\\w+)=\\5\\?await this\\.resolveSessionKeyFromMeta\\(\\{meta:\\2,fallbackKey:\\4\\}\\):\\4;" +
  "if\\(!\\5\\)await this\\.gateway\\.request\\(`sessions\\.create`,\\{key:\\6,cwd:\\3\\.cwd\\}\\);" +
  "const (\\w+)=this\\.sessionStore\\.createSession\\(\\{sessionId:\\1,sessionKey:\\6,cwd:\\3\\.cwd\\}\\);";

export function patchSessionIdentity(source, resolverFile, resolverExport) {
  const before = new RegExp(NEW_SESSION_CORE, "g");
  const found = [...source.matchAll(before)];
  if (found.length !== 1 || !source.includes("readRuntimeConfig")) {
    throw new Error("OpenClaw ACP newSession source changed; review identity patch");
  }
  if (!/^session-store-key-[\w-]+\.mjs$/.test(resolverFile) || !/^\w+$/.test(resolverExport)) {
    throw new Error("Unexpected OpenClaw session-key resolver export");
  }
  const [, uuid, meta, params, fallback, explicit, sessionKey, session] = found[0];
  const patchedCore =
    "const " + uuid + "=randomUUID();const " + meta + "=parseSessionMeta(" + params + "[`_meta`]);" +
    "const " + fallback + "=`acp-bridge:${" + uuid + "}`;" +
    "const " + explicit + "=Boolean(" + meta + ".sessionKey||" + meta + ".sessionLabel||this.opts.defaultSessionKey||this.opts.defaultSessionLabel);" +
    "const " + sessionKey + "=" + explicit + "?await this.resolveSessionKeyFromMeta({meta:" + meta + ",fallbackKey:" + fallback + "}):" + fallback + ";" +
    "if(!" + explicit + ")await this.gateway.request(`sessions.create`,{key:" + sessionKey + ",cwd:" + params + ".cwd});" +
    "const hypercliSessionKey = hypercliResolveSessionStoreKey({ cfg: readRuntimeConfig(), sessionKey: " + sessionKey + " });" +
    "const " + session + " = this.sessionStore.createSession({ sessionId: hypercliSessionKey, sessionKey: hypercliSessionKey, cwd: " + params + ".cwd });";
  return 'import { ' + resolverExport + ' as hypercliResolveSessionStoreKey } from "./' + resolverFile + '";\n' +
    source.replace(before, patchedCore);
}

export function patchInstalledOpenClaw(root) {
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  if (version !== "2026.12.8") throw new Error(`Review ACP identity patch for OpenClaw ${version}`);
  const dist = join(root, "dist");
  // 2026.12.8 ships two session-store-key modules: the base module and a
  // re-export barrel. Only the base exports the native resolver forward-form.
  const resolvers = [];
  for (const name of readdirSync(dist)) {
    if (!/^session-store-key-[\w-]+\.mjs$/.test(name)) continue;
    const exported = readFileSync(join(dist, name), "utf8").match(/\bresolveSessionStoreKey as (\w+)\b/g) ?? [];
    for (const entry of exported) resolvers.push({ name, export: entry.split(" ").at(-1) });
  }
  if (resolvers.length !== 1) throw new Error("Expected one OpenClaw session-key resolver export");
  const resolver = resolvers[0];
  const minified = new RegExp(NEW_SESSION_CORE);
  const candidates = readdirSync(dist).filter((name) => /^server-[\w-]+\.mjs$/.test(name))
    .map((name) => ({ name, source: readFileSync(join(dist, name), "utf8") }))
    .filter(({ source }) => minified.test(source) && source.includes("readRuntimeConfig"));
  if (candidates.length !== 1) throw new Error("Expected one OpenClaw ACP lifecycle bundle");
  const { name, source } = candidates[0];
  writeFileSync(join(dist, name), patchSessionIdentity(source, resolver.name, resolver.export));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error("usage: patch-acp-session-id.mjs OPENCLAW_ROOT");
  patchInstalledOpenClaw(process.argv[2]);
}
