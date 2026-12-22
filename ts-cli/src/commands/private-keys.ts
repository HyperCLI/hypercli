/**
 * The private-sessions key-holder commands (087): mint a key set with the
 * independent-randomness rule + the birational self-check (F15 — normative
 * in BOTH generation stacks), register this machine's public half with
 * kind='cli' (the default custody lives under the CLI home; registered is
 * honestly NOT admitted — only an already-admitted client can wrap the
 * session DEK for this key), show a custody file's public half, open one's
 * own stanza from a fetched bag (the 0600 custody mirror; DEKs are never
 * persisted — the Node zeroization honesty is stated in the SDK's module
 * docs: the DEK necessarily passes through JS, best-effort), and the
 * committed-DH pairing ceremony's client side (audit-D1's arm): the
 * exchange line, the human-ferried peer line, the compared SAS, and the
 * admitter's signed admission body.
 */

import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { APIError, type KeychainAPI, private_ } from '@hypercli.com/sdk';
import { CliError, UsageError } from '../core/errors.js';
import { FULL_UUID, parseCommandArgs, parseUniversal } from '../core/argv.js';
import type { CommandContext } from '../core/types.js';
import { renderGroupHelp } from '../core/help.js';
import { cliPrivateKeysPath, ensurePrivateCustody, readCustody, sessionUuidBytes } from '../core/private-sessions.js';
const { generateKeySet, keySetPublic, checkGeneratedPair, b64decode, b64encode, unwrapDek,
        pairingSide, exchangeLine, ceremonySas, sasDigits, admissionMessage, sign,
        signProofOfPossession } = private_;
/** The bag stanza's wire shape (structural — the SDK type is not re-exported). */
interface Stanza { recipient_kid: string; kem: string; enc: string; ct: string; wrapped_by: string; wrapped_at: number; sig: string; }

export const name = 'private-keys';
export const summary = 'Manage private-session devices, pairing, access and session key rotation.';
export const usage = [
  'hyper private-keys mint [--out FILE]',
  'hyper private-keys register [--key-file FILE] [--label TEXT] [--pairing-id UUID]',
  'hyper private-keys show [FILE]',
  'hyper private-keys pair --pairing-id UUID [--key-file FILE] [--admit-file FILE]',
  'hyper private-keys authorize --file SIGNED_PAIRING_JSON --yes',
  'hyper private-keys admit --session UUID --key-set UUID [--key-file FILE] [--yes]',
  'hyper private-keys heal --session UUID [--key-file FILE]',
  'hyper private-keys revoke --key-set UUID --yes',
  'hyper private-keys rotate --session UUID --recipient KEY_SET_UUID [--recipient KEY_SET_UUID ...] [--key-file FILE] --yes',
  'hyper private-keys open --key-file FILE --bag JSON --session HEX',
];

function uuid(value: unknown, flag: string): string {
  if (typeof value !== 'string' || !FULL_UUID.test(value)) throw new UsageError(`--${flag} requires a full UUID`);
  return value.toLowerCase();
}

function signedPairing(file: unknown): Parameters<KeychainAPI['recordPairing']>[0] {
  if (typeof file !== 'string') throw new UsageError('authorize requires --file');
  // Never send arbitrary file contents (particularly a custody record) to the registry.
  try {
    const body = JSON.parse(readFileSync(file, 'utf8'));
    const fields = (row: Record<string, unknown>, names: string[]) =>
      Object.keys(row).length === names.length && names.every(key => typeof row[key] === 'string' && row[key]);
    const { applicant, ...rest } = body;
    if (fields(rest, ['pairing_id', 'sas_code', 'admitter_sig_kid', 'admission_sig']) &&
        fields(applicant, ['sig_kid', 'sig_pk', 'wrap_kid', 'wrap_pk']) && FULL_UUID.test(body.pairing_id)) {
      sasDigits(body.sas_code);
      return body;
    }
  } catch { /* Do not echo the file or a parser excerpt. */ }
  throw new UsageError('expected a signed pairing JSON body from private-keys pair');
}

async function manage(ctx: CommandContext, args: string[], verb: string) {
  // Collect repeats so a second selector can never silently replace the first.
  const strings = { type: 'string', multiple: true } as const;
  const yes = { type: 'boolean' } as const;
  const sessionOptions = { session: strings, 'key-file': strings };
  const { values, positionals } = parseCommandArgs(args,
    verb === 'authorize' ? { file: strings, yes } :
    verb === 'revoke' ? { 'key-set': strings, yes } :
    verb === 'rotate' ? { ...sessionOptions, recipient: strings, yes } :
    verb === 'admit' ? { ...sessionOptions, 'key-set': strings, yes } : sessionOptions);
  if (positionals.length !== 1) throw new UsageError(`unexpected argument for ${verb}`);
  const one = (flag: string) => {
    const entries = values[flag] as string[] | undefined;
    if (entries && entries.length !== 1) throw new UsageError(`specify --${flag} only once`);
    return entries?.[0];
  };
  if (['authorize', 'revoke', 'rotate'].includes(verb) && !values.yes) {
    throw new UsageError(`private-keys ${verb} requires --yes`);
  }
  if (verb === 'authorize') {
    const body = signedPairing(one('file'));
    const receipt = await (await ctx.client()).keychain.recordPairing(body);
    ctx.output.result(receipt, receipt.consumed
      ? `Pairing ${receipt.pairing_id} was already consumed.`
      : `Recorded pairing ${receipt.pairing_id}. Register the device before admitting it to a session.`);
    return;
  }
  if (verb === 'revoke') {
    const id = uuid(one('key-set'), 'key-set');
    await (await ctx.client()).keychain.revoke(id);
    ctx.output.result({ revoked: true, key_set_id: id }, `Revoked ${id} account-wide. Rotate affected sessions to protect future turns.`);
    return;
  }
  const sid = uuid(one('session'), 'session');
  const rotating = verb === 'rotate';
  const ids = rotating ? ((values.recipient ?? []) as string[]).map(id => uuid(id, 'recipient'))
    : verb === 'admit' ? [uuid(one('key-set'), 'key-set')] : [];
  if (rotating && !ids.length) throw new UsageError('rotate requires an explicit --recipient for every retained key set');
  if (new Set(ids).size !== ids.length) throw new UsageError('duplicate --recipient');
  const custody = readCustody(one('key-file') ?? cliPrivateKeysPath());
  const { keychain } = await ctx.client();
  if (verb === 'heal') {
    const receipt = await keychain.requestHeal(sid, custody.public.sig_kid);
    ctx.output.result(receipt, `Requested a new stanza for ${sid}. A current holder must admit this device.`);
    return;
  }

  const [bag, view] = await Promise.all([keychain.getKeybag(sid), keychain.auditView()]);
  const own = bag.stanzas.find(s => s.recipient_kid === custody.public.wrap_kid);
  if (bag.sessionId !== sid || bag.state || bag.enc_v !== 1 || bag.epoch < 1 || !own ||
      !view.key_sets.some(row => row.wrap_kid === custody.public.wrap_kid &&
        row.sig_kid === custody.public.sig_kid && row.revoked_at === null)) {
    throw new CliError('This device needs a current session stanza to admit or rotate.');
  }
  const targets = ids.map(id => {
    const row = view.key_sets.find(key => key.key_set_id === id && key.revoked_at === null);
    if (!row) throw new CliError(`No active key set ${id}`);
    const [sig, wrap] = private_.validatePublicKeySet(row.sig_pk, row.wrap_pk);
    if (sig !== row.sig_kid || wrap !== row.wrap_kid) throw new CliError('Inconsistent device identity');
    return row;
  });
  if (rotating && !targets.some(row => row.wrap_kid === custody.public.wrap_kid)) {
    throw new UsageError('include your own key set as a --recipient');
  }
  if (!rotating && bag.stanzas.some(s => s.recipient_kid === targets[0].wrap_kid)) {
    throw new CliError('This key set already holds a current stanza.');
  }
  const bytes = sessionUuidBytes(sid);
  const wrapper = view.key_sets.find(row => row.sig_kid === own.wrapped_by);
  if (!wrapper) throw new CliError('Unknown signer of the current stanza');
  private_.verifyStanza(b64decode(wrapper.sig_pk), bytes, bag.epoch, b64decode(own.recipient_kid), own);
  const dek = unwrapDek(own, custody.keySet, bytes, bag.epoch);
  const epoch = rotating ? bag.epoch + 1 : bag.epoch;
  try {
    if (rotating) crypto.getRandomValues(dek);
    const stanzas = targets.map(row => {
      const { wrapped_at, ...write } = private_.wrapDek(custody.keySet, custody.public.sig_kid, row, bytes, epoch, dek, 0);
      return write;
    });
    const receipt = await keychain.putKeybag(sid, epoch, { enc_v: 1, stanzas });
    if (!receipt.stored || receipt.epoch !== epoch) throw new CliError('The registry did not confirm this session key write.');
    ctx.output.result({ session_id: sid, epoch, key_set_ids: ids, stored: true },
      `${rotating ? 'Rotated' : 'Admitted to'} session ${sid} at epoch ${epoch}: ${ids.join(', ')}`);
  } finally {
    dek.fill(0);
  }
}

/** One line from stdin (the ceremony's peer ferry). */
function readStdinLine(): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const stdin = process.stdin;
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline >= 0) {
        cleanup();
        resolve(buffer.slice(0, newline));
      }
    };
    const onEnd = () => { cleanup(); resolve(buffer.trim()); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', onError);
    };
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
  });
}

export async function run(ctx: CommandContext, args: string[]): Promise<void> {
  const scan = parseUniversal(args);
  const [verb] = scan.positionals;
  if (scan.help || !verb) {
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n\n` +
      'Authorize only after comparing both pairing codes. Registering a device gives it no session access.\n' +
      'A current holder uses admit to grant access or fulfill a heal request for one session.\n' +
      'Revoke removes a device account-wide. Rotate each affected session for future turns;\n' +
      'list every recipient explicitly, including your own key set and the runtime host.\n');
    return;
  }
  if (['authorize', 'admit', 'heal', 'revoke', 'rotate'].includes(verb)) {
    try {
      return await manage(ctx, args, verb);
    } catch (error) {
      if (error instanceof CliError) throw error;
      const status = error instanceof APIError ? ` (HTTP ${error.statusCode})` : '';
      throw new CliError(`private-keys ${verb} failed${status}`);
    }
  }
  const parsed = parseCommandArgs(args, {
    out: { type: 'string' },
    'key-file': { type: 'string' },
    bag: { type: 'string' },
    session: { type: 'string' },
    'pairing-id': { type: 'string' },
    'admit-file': { type: 'string' },
    label: { type: 'string' },
  });
  if (parsed.positionals.length > 2) {
    throw new UsageError(`unexpected argument '${parsed.positionals[2]}' (hyper private-keys --help)`);
  }
  if (verb === 'mint') {
    const keySet = generateKeySet();
    const record = {
      version: 1,
      sig_sk: b64encode(keySet.sig_sk),
      wrap_sk: b64encode(keySet.wrap_sk),
      view: { members: [], p0_generation: 0 },
      public: keySetPublic(keySet),
    };
    const text = JSON.stringify(record, null, 2);
    const out = parsed.values.out as string | undefined;
    if (out) {
      const { writeFileSync, chmodSync } = await import('node:fs');
      writeFileSync(out, text + '\n', { mode: 0o600 });
      chmodSync(out, 0o600);
      ctx.output.result({ out }, `minted key set -> ${out} (0600)`);
    } else {
      ctx.output.result(JSON.parse(text) as object, text);
    }
    return;
  }
  if (verb === 'register') {
    const path = (parsed.values['key-file'] as string | undefined) ?? cliPrivateKeysPath();
    const label = (parsed.values.label as string | undefined)?.trim() || `cli@${hostname()}`;
    if (label.length > 128) throw new UsageError('--label is at most 128 characters');
    const pairingId = parsed.values['pairing-id'] as string | undefined;
    if (pairingId !== undefined
        && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pairingId)) {
      throw new UsageError('--pairing-id must be a UUID');
    }
    // The custody: reuse the file at the path, or mint one (0600). A minted
    // set never bootstraps itself — registration is the public half plus
    // the proof of possession; ADMISSION (a keybag stanza) is always
    // another, already-admitted client's act.
    const { custody, minted } = ensurePrivateCustody(path);
    if (minted) ctx.output.info(`minted key set -> ${path} (0600)`);
    const client = await ctx.client();
    let registered;
    try {
      registered = await client.keychain.register({
        kind: 'cli',
        label,
        sig_kid: custody.public.sig_kid,
        sig_pk: custody.public.sig_pk,
        wrap_kid: custody.public.wrap_kid,
        wrap_pk: custody.public.wrap_pk,
        admission_sig: signProofOfPossession(custody.keySet),
        ...(pairingId !== undefined ? { pairing_id: pairingId } : {}),
      });
    } catch (err) {
      const detail = err instanceof APIError ? `HTTP ${err.statusCode}: ${err.detail}` : String(err);
      throw new CliError(`private-keys register failed: ${detail}`);
    }
    // The honest state: registered is NOT admitted. Nothing in this command
    // wraps or mints a DEK, and nothing may present it as usable yet.
    ctx.output.result(
      {
        registered: true,
        admitted: false,
        key_set_id: registered.key_set_id,
        generation: registered.generation,
        sig_kid: custody.public.sig_kid,
        wrap_kid: custody.public.wrap_kid,
        label,
      },
      [
        ['registered', 'true'],
        ['admitted', 'false'],
        ['key_set_id', registered.key_set_id],
        ['generation', String(registered.generation)],
        ['sig_kid', custody.public.sig_kid],
        ['wrap_kid', custody.public.wrap_kid],
      ].map(([key, value]) => `${key.padEnd(11)}  ${value}`).join('\n')
        + '\n\nregistered, NOT admitted: an already-admitted client\n'
        + 'must wrap the session DEK for this key before private sessions work.\n'
        + 'The CLI never admits itself and never sends plaintext.',
    );
    return;
  }
  if (verb === 'show') {
    const path = parsed.positionals[1] ?? (parsed.values['key-file'] as string | undefined)
      ?? cliPrivateKeysPath();
    if (!existsSync(path)) {
      throw new UsageError(`no custody file at ${path} (run: hyper private-keys register)`);
    }
    const { readFileSync } = await import('node:fs');
    const record = JSON.parse(readFileSync(path, 'utf8')) as { version: number; sig_sk: string; wrap_sk: string };
    if (record.version !== 1) throw new UsageError(`unknown custody version ${record.version}`);
    const keySet = { sig_sk: b64decode(record.sig_sk), wrap_sk: b64decode(record.wrap_sk) };
    checkGeneratedPair(keySet);
    const shown = JSON.stringify(keySetPublic(keySet), null, 2);
    ctx.output.result(JSON.parse(shown) as object, shown);
    return;
  }
  if (verb === 'pair') {
    const pairingId = parsed.values['pairing-id'] as string | undefined;
    if (!pairingId) throw new UsageError('private-keys pair requires --pairing-id (a UUID shared by both ceremony sides)');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pairingId)) {
      throw new UsageError('the pairing id must be a UUID');
    }
    const id = new Uint8Array(16);
    const hex = pairingId.replace(/-/g, '');
    for (let i = 0; i < 16; i++) id[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    // The APPLICANT's custody (optional): its key set is the ceremony's
    // SUBJECT and rides the exchange line.
    let own: ReturnType<typeof keySetPublic> | undefined;
    const keyFile = parsed.values['key-file'] as string | undefined;
    if (keyFile) {
      const { readFileSync } = await import('node:fs');
      const record = JSON.parse(readFileSync(keyFile, 'utf8')) as { version: number; sig_sk: string; wrap_sk: string };
      if (record.version !== 1) throw new UsageError(`unknown custody version ${record.version}`);
      own = keySetPublic({ sig_sk: b64decode(record.sig_sk), wrap_sk: b64decode(record.wrap_sk) });
    }
    // The ADMITTER's custody (optional): signs the admission over the
    // peer's key set — the POST /keys/pairing body.
    let admitter: { sigSk: Uint8Array; public: ReturnType<typeof keySetPublic> } | undefined;
    const admitFile = parsed.values['admit-file'] as string | undefined;
    if (admitFile) {
      const { readFileSync } = await import('node:fs');
      const record = JSON.parse(readFileSync(admitFile, 'utf8')) as { version: number; sig_sk: string; wrap_sk: string };
      if (record.version !== 1) throw new UsageError(`unknown custody version ${record.version}`);
      const keySet = { sig_sk: b64decode(record.sig_sk), wrap_sk: b64decode(record.wrap_sk) };
      admitter = { sigSk: keySet.sig_sk, public: keySetPublic(keySet) };
    }
    const side = pairingSide();
    process.stdout.write(`${exchangeLine(side, own)}\n`);
    process.stderr.write('paste the peer\'s exchange line, then press enter:\n');
    const peerLine = await readStdinLine();
    const code = ceremonySas(side, admitter !== undefined, id, peerLine);
    process.stderr.write('SAS: compare this code with the peer:\n');
    ctx.output.result({ sas: code }, `SAS: ${code}`);
    if (admitter) {
      const peer = JSON.parse(peerLine) as { key_set?: { sig_pk: string; wrap_pk: string; sig_kid: string; wrap_kid: string } };
      if (!peer.key_set) throw new UsageError('the peer line carries no key set to admit');
      const digits = sasDigits(code);
      const message = admissionMessage(id, digits, b64decode(peer.key_set.sig_pk), b64decode(peer.key_set.wrap_pk));
      const signature = b64encode(sign(admitter.sigSk, message));
      const body = JSON.stringify({
        pairing_id: pairingId,
        sas_code: code,
        admitter_sig_kid: admitter.public.sig_kid,
        applicant: peer.key_set,
        admission_sig: signature,
      }, null, 2);
      ctx.output.result(JSON.parse(body) as object, body);
      process.stderr.write('After comparing the codes, save this body and run hyper private-keys authorize --file FILE --yes\n');
    }
    return;
  }
  if (verb === 'open') {
    const path = (parsed.values['key-file'] as string | undefined) ?? cliPrivateKeysPath();
    const bagText = parsed.values.bag as string | undefined;
    const sessionHex = parsed.values.session as string | undefined;
    if (!bagText) throw new UsageError('private-keys open requires --bag');
    if (!existsSync(path)) {
      throw new UsageError(`no custody file at ${path} (run: hyper private-keys register)`);
    }
    if (!sessionHex || !/^[0-9a-f]{32}$/i.test(sessionHex)) {
      throw new UsageError('private-keys open requires --session (the platform session UUID, 32 hex chars) — the wrap AAD binds it');
    }
    const { readFileSync } = await import('node:fs');
    const record = JSON.parse(readFileSync(path, 'utf8')) as { sig_sk: string; wrap_sk: string };
    const bag = JSON.parse(bagText) as { epoch: number; stanzas: Stanza[] };
    const keySet = { sig_sk: b64decode(record.sig_sk), wrap_sk: b64decode(record.wrap_sk) };
    const publicView = keySetPublic(keySet);
    const own = bag.stanzas.find((s) => s.recipient_kid === publicView.wrap_kid);
    if (!own) throw new UsageError('no stanza for this holder (the explicit unpaired state)');
    const sessionUuid = new Uint8Array(16);
    for (let i = 0; i < 16; i++) sessionUuid[i] = parseInt(sessionHex.slice(i * 2, i * 2 + 2), 16);
    const dek = unwrapDek(own, keySet, sessionUuid, bag.epoch);
    ctx.output.result({ epoch: bag.epoch, dekBytes: dek.length },
      `epoch      ${bag.epoch}\ndek bytes  ${dek.length} (held in memory only)`);
    return;
  }
  throw new UsageError(`unknown private-keys verb '${verb}' (hyper private-keys --help)`);
}
