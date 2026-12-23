import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { hostname } from 'node:os';
import { private_, type KeychainAPI, type KeychainAuditView } from '@hypercli.com/sdk';
import { FULL_UUID } from './argv.js';
import { CliError } from './errors.js';
import { readCustody, type PrivateCustody } from './private-sessions.js';

function refuse(): never {
  throw new CliError('Cannot confirm keychain replacement. Check the account and pending custody before retrying.');
}

export function cliDevice(view: KeychainAuditView, key: private_.KeySetPublic) {
  const rows = view.key_sets.filter(r => r.sig_kid === key.sig_kid || r.wrap_kid === key.wrap_kid ||
    r.sig_pk === key.sig_pk || r.wrap_pk === key.wrap_pk);
  if (!rows.length) return;
  const [r] = rows;
  if (rows.length !== 1 || r.kind !== 'cli' || r.p0 || r.runner_id !== null ||
      !FULL_UUID.test(r.key_set_id) || r.sig_kid !== key.sig_kid || r.wrap_kid !== key.wrap_kid ||
      r.sig_pk !== key.sig_pk || r.wrap_pk !== key.wrap_pk) refuse();
  return r;
}

function syncDirectory(path: string) {
  if (process.platform === 'win32') return;
  const fd = openSync(dirname(path), 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function checked(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' &&
      ((stat.mode & 0o077) || stat.uid !== process.getuid?.()))) refuse();
  return readFileSync(path, 'utf8');
}

// Keep the predecessor UID in the staged v1 envelope. A retry can only
// finish this operation, never select a newer generation for destruction.
export async function renewCustody(path: string, api: KeychainAPI, view: KeychainAuditView,
  replace: boolean, original?: PrivateCustody) {
  const pending = `${path}.pending`;
  const old = original && cliDevice(view, original.public);
  const staged = existsSync(pending);
  if (!staged && !replace && (!old || old.revoked_at === null)) return;
  if (process.platform === 'win32') {
    throw new CliError('Use the native Rust CLI for owner-only replacement custody on Windows.');
  }
  if (original && (!old || readCustody(path).public.sig_kid !== original.public.sig_kid ||
      readCustody(path).public.wrap_kid !== original.public.wrap_kid)) refuse();
  const previous = original && checked(path);
  const live = view.generations.filter(g => g.invalidated_at === null);
  const existing = staged ? JSON.parse(checked(pending)) : undefined;
  const uid = existing?.predecessor ?? old?.generation_uid ?? (!original && live.length === 1 ? live[0].uid : undefined);
  const anchors = view.generations.filter(g => g.uid === uid);
  if (typeof uid !== 'string' || !FULL_UUID.test(uid) || anchors.length !== 1 ||
      anchors[0].generation < 1 || (old && old.generation_uid !== uid) || (!original && existsSync(path))) refuse();
  const [anchor] = anchors;
  const resetConfirmed = Number.isFinite(Date.parse(anchor.invalidated_at ?? '')) &&
    (old ? Number.isFinite(Date.parse(old.revoked_at ?? '')) : staged && existing?.previous === null);
  const ready = !view.generations.some(g => g.generation > anchor.generation) &&
    (replace ? live.length === 1 && live[0] === anchor && (!old || old.revoked_at === null)
      : !live.length && resetConfirmed);
  if (!staged) {
    if (!ready) refuse();
    const set = private_.generateKeySet();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(pending, JSON.stringify({
      version: 1, sig_sk: private_.b64encode(set.sig_sk), wrap_sk: private_.b64encode(set.wrap_sk),
      view: { members: [], p0_generation: 0 }, public: private_.keySetPublic(set),
      predecessor: uid, previous: original?.public.sig_kid ?? null, replace,
    }), { mode: 0o600, flag: 'wx', flush: true });
  }
  const raw = checked(pending);
  const intent = JSON.parse(raw);
  const fresh = readCustody(pending);
  if (!Array.isArray(intent.view?.members) || intent.view.members.length ||
      intent.view.p0_generation !== 0 || intent.view.p0_kid != null ||
      (intent.replace !== replace && !(intent.replace === true && !replace && resetConfirmed)) ||
      intent.previous !== (original?.public.sig_kid ?? null) ||
      intent.predecessor !== uid || fresh.public.sig_kid === intent.previous) refuse();
  let expectedId;
  if (!cliDevice(view, fresh.public)) {
    if (!ready) refuse();
    const fd = openSync(pending, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    syncDirectory(path);
    const body = { ...fresh.public, label: `cli@${hostname()}`.slice(0, 128),
      admission_sig: private_.signProofOfPossession(fresh.keySet) };
    const receipt = replace ? await api.replace({ ...body, expected_generation_uid: anchor.uid })
      : await api.register({ ...body, kind: 'cli' });
    if (receipt.generation !== anchor.generation + 1 ||
        ('p0' in receipt && (receipt.p0 || receipt.superseded.length))) refuse();
    expectedId = receipt.key_set_id;
    view = await api.auditView({ pairing: true });
  }
  const active = cliDevice(view, fresh.public);
  const current = view.generations.filter(g => g.invalidated_at === null);
  const prior = view.generations.filter(g => g.uid === anchor.uid);
  if (prior.length !== 1 || prior[0].generation !== anchor.generation ||
      !Number.isFinite(Date.parse(prior[0].invalidated_at ?? '')) ||
      current.length !== 1 || current[0].generation !== anchor.generation + 1 ||
      !FULL_UUID.test(current[0].uid) || !active || active.revoked_at !== null ||
      active.generation_uid !== current[0].uid || (expectedId !== undefined && expectedId !== active.key_set_id) ||
      (original && !cliDevice(view, original.public)?.revoked_at) ||
      checked(pending) !== raw || (original ? checked(path) !== previous : existsSync(path))) refuse();
  renameSync(pending, path);
  syncDirectory(path);
  if (checked(path) !== raw) refuse();
  return { registered: true, admitted: false, key_set_id: active.key_set_id,
    generation: current[0].generation, sig_kid: active.sig_kid, wrap_kid: active.wrap_kid,
    ...(replace ? { invalidated_generation: anchor.generation } : {}) };
}
