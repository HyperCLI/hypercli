/**
 * The private-sessions key-holder commands (v2): mint a key set with the
 * independent-randomness rule + the birational self-check (normative in
 * BOTH generation stacks), register this machine's public half with
 * kind='cli' (registered is honestly NOT admitted), show a custody file's
 * public half, the committed-DH pairing ceremony's client side, and the
 * FULL membership surface: wrap-first (mint the per-(session,epoch)
 * keypair on key_missing, upload the epoch pk, wrap the session sk for
 * self), admit (the re-wrap), heal, revoke, rotate (the re-key with its
 * pk upload), and open (one's own stanza from a fetched bag).
 */

import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { APIError, KeychainAPI, private_ } from '@hypercli.com/sdk';
import { approvePairing, requestPairing } from '../core/private-pairing.js';
import { CliError, UsageError } from '../core/errors.js';
import { FULL_UUID, parseCommandArgs, parseUniversal } from '../core/argv.js';
import type { CommandContext } from '../core/types.js';
import { renderGroupHelp } from '../core/help.js';
import {
  cliPrivateKeysPath, ensurePrivateCustody, readCustody, sessionUuidBytes,
  openEpochKey, PrivateChatLane, type PrivateCustody, type RosterRow,
} from '../core/private-sessions.js';
const { generateKeySet, keySetPublic, checkGeneratedPair, b64decode, b64encode,
        wrapSessionKey, mintEpochKey,
        pairingSide, exchangeLine, ceremonySas, sasDigits, admissionMessage, sign,
        signProofOfPossession } = private_;

export const name = 'private';
export const summary = 'Manage the account keychain, device pairing and private session access.';
export const usage = [
  'hyper private create',
  'hyper private reset --yes',
  'hyper private mint [--out FILE]',
  'hyper private register [--key-file FILE] [--label TEXT] [--pairing-id UUID]',
  'hyper private show [FILE]',
  'hyper private pair [--label TEXT] [--json] (keep the streamed pairing code private)',
  'hyper private approve PAIRING_ID [--json] (type the applicant code in this terminal)',
  'hyper private wrap-first --session UUID [--recipient KEY_SET_UUID ...] [--key-file FILE] --yes',
  'hyper private pair --pairing-id UUID [--key-file FILE] [--admit-file FILE]',
  'hyper private authorize --file SIGNED_PAIRING_JSON --yes',
  'hyper private admit --session UUID --key-set UUID [--key-file FILE] [--yes]',
  'hyper private heal --session UUID [--key-file FILE]',
  'hyper private revoke --key-set UUID --yes',
  'hyper private rotate --session UUID --recipient KEY_SET_UUID [--recipient KEY_SET_UUID ...] [--key-file FILE] --yes',
  'hyper private open --key-file FILE --bag JSON --session HEX',
];

function uuid(value: unknown, flag: string): string {
  if (typeof value !== 'string' || !FULL_UUID.test(value)) throw new UsageError(`--${flag} requires a full UUID`);
  return value.toLowerCase();
}

function signedPairing(file: unknown, ): Parameters<KeychainAPI['recordPairing']>[0] {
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
  throw new UsageError('expected a signed pairing JSON body from private pair');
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

// ---------------------------------------------------------------------------
// The session operations: wrap-first, admit, rotate (the FULL membership
// surface — mint, first-wrap, and admit in full).
// ---------------------------------------------------------------------------

export function registeredCustody(roster: RosterRow[], identity: private_.KeySetPublic): boolean {
  return roster.some(row => row.revoked_at === null &&
    row.sig_kid === identity.sig_kid && row.wrap_kid === identity.wrap_kid &&
    row.sig_pk === identity.sig_pk && row.wrap_pk === identity.wrap_pk);
}

/** Both creators confirm the exact write and reopen the served self-stanza
 * before reporting success or allowing a prompt. */
export async function confirmFirstWrap(
  keychain: KeychainAPI, sessionId: string, epoch: number, encPk: string,
  receipt: { stored: boolean; epoch: number }, custody: PrivateCustody, roster: RosterRow[],
): Promise<PrivateChatLane> {
  if (receipt.stored !== true || receipt.epoch !== epoch) {
    throw new CliError('The registry did not confirm this session key write.');
  }
  const served = await keychain.getKeybag(sessionId);
  KeychainAPI.validateKeybagEnvelope(sessionId, served);
  if (served.epoch !== epoch || served.enc_pk !== encPk) {
    throw new CliError('The refetched keybag does not confirm the first wrap epoch public key.');
  }
  return PrivateChatLane.open(sessionId, custody, served, roster);
}

async function createOwner(ctx: CommandContext) {
  const { keychain } = await ctx.client();
  const { custody } = ensurePrivateCustody(cliPrivateKeysPath());
  const identity = custody.public;
  const lookup = async () => {
    const view = await keychain.auditView();
    const matches = view.key_sets.filter(row =>
      row.sig_kid === identity.sig_kid || row.wrap_kid === identity.wrap_kid ||
      row.sig_pk === identity.sig_pk || row.wrap_pk === identity.wrap_pk);
    if (!matches.length) return;
    const [row] = matches;
    const live = view.generations.filter(anchor => anchor.invalidated_at === null);
    if (matches.length !== 1 || row.kind !== 'cli' || row.p0 || row.runner_id !== null ||
        !FULL_UUID.test(row.key_set_id) || !registeredCustody(matches, identity) ||
        live.length !== 1 || live[0].generation < 1) {
      throw new CliError('Cannot confirm an active CLI registration for this custody.');
    }
    return { key_set_id: row.key_set_id, generation: live[0].generation, label: row.label };
  };
  let active = await lookup();
  if (!active) {
    const receipt = await keychain.register({
      kind: 'cli', label: `cli@${hostname()}`.slice(0, 128), ...identity,
      admission_sig: signProofOfPossession(custody.keySet),
    });
    active = await lookup();
    if (!active || active.key_set_id !== receipt.key_set_id || active.generation !== receipt.generation ||
        receipt.p0 || receipt.superseded.length) {
      throw new CliError('The registry did not confirm this CLI registration.');
    }
  }
  ctx.output.result({ registered: true, admitted: false, ...active,
    sig_kid: identity.sig_kid, wrap_kid: identity.wrap_kid },
    `Registered CLI ${active.key_set_id} in generation ${active.generation}. No session access granted.`);
}

async function manage(ctx: CommandContext, args: string[], verb: string) {
  // Collect repeats so a second selector can never silently replace the first.
  const strings = { type: 'string', multiple: true } as const;
  const yes = { type: 'boolean' } as const;
  const sessionOptions = { session: strings, 'key-file': strings, recipient: strings };
  const { values, positionals } = parseCommandArgs(args,
    verb === 'create' ? {} :
    verb === 'reset' ? { yes } :
    verb === 'authorize' ? { file: strings, yes } :
    verb === 'revoke' ? { 'key-set': strings, yes } :
    verb === 'wrap-first' ? { ...sessionOptions, yes } :
    verb === 'rotate' ? { ...sessionOptions, yes } :
    verb === 'admit' ? { ...sessionOptions, 'key-set': strings, yes } : sessionOptions);
  if (positionals.length !== 1) throw new UsageError(`unexpected argument for ${verb}`);
  const one = (flag: string) => {
    const entries = values[flag] as string[] | undefined;
    if (entries && entries.length !== 1) throw new UsageError(`specify --${flag} only once`);
    return entries?.[0];
  };
  if (['reset', 'authorize', 'revoke', 'rotate', 'wrap-first'].includes(verb) && !values.yes) {
    throw new UsageError(`private ${verb} requires --yes`);
  }
  if (verb === 'create') return createOwner(ctx);
  if (verb === 'reset') {
    const receipt = await (await ctx.client()).keychain.reset();
    if (!Number.isSafeInteger(receipt.invalidated_generation) || receipt.invalidated_generation < 1 ||
        !Number.isSafeInteger(receipt.next_generation) || receipt.next_generation <= receipt.invalidated_generation) {
      throw new CliError('The registry did not confirm the keychain reset.');
    }
    ctx.output.result(receipt, `Reset account keychain generation ${receipt.invalidated_generation}. ` +
      `Its encrypted sessions are permanently invalid. Next generation: ${receipt.next_generation}.`);
    return;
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
  const firstWrap = verb === 'wrap-first';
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

  const [sessionBag, view] = await Promise.all([keychain.getKeybag(sid), keychain.auditView()]);
  const roster = view.key_sets;
  try {
    KeychainAPI.validateKeybagEnvelope(sid, sessionBag);
  } catch {
    throw new CliError('Invalid current session keybag.');
  }
  const own = sessionBag.stanzas.find(s => s.recipient_kid === custody.public.wrap_kid);
  const registered = registeredCustody(roster, custody.public);
  if (firstWrap) {
    if (sessionBag.state !== 'key_missing') throw new CliError('wrap-first refuses a non-empty current keybag; use admit.');
    if (!registered) throw new CliError('wrap-first requires an active registration for this custody.');
    const explicit = (values.recipient ?? []) as string[];
    const targets: RosterRow[] = [];
    for (const id of explicit) {
      const row = roster.find(key => key.key_set_id === id && key.revoked_at === null);
      if (!row) throw new CliError(`No active key set ${id}`);
      if (private_.kid(b64decode(row.sig_pk)) !== row.sig_kid ||
          private_.kid(b64decode(row.wrap_pk)) !== row.wrap_kid) throw new CliError('Inconsistent device identity');
      targets.push(row);
    }
    const epoch = sessionBag.epoch;
    const uuidBytes = sessionUuidBytes(sid);
    const epochKey = mintEpochKey();
    const encPk = b64encode(epochKey.pk);
    const selfAndTargets = [custody.public, ...targets.map(row => ({
      sig_pk: row.sig_pk, wrap_pk: row.wrap_pk, sig_kid: row.sig_kid, wrap_kid: row.wrap_kid,
    }))];
    const stanzas = selfAndTargets.map(target => {
      const { wrapped_at, ...write } = wrapSessionKey(
        custody.keySet, custody.public.sig_kid, target, uuidBytes, epoch, epochKey.sk, 0);
      return write;
    });
    const receipt = await keychain.putKeybag(sid, epoch, { enc_v: 2, enc_pk: encPk, stanzas });
    await confirmFirstWrap(keychain, sid, epoch, encPk, receipt, custody, roster);
    ctx.output.result({ session_id: sid, epoch, enc_pk: encPk, key_set_ids: explicit, stored: true },
      `First-wrapped session ${sid} at epoch ${epoch}: the epoch public key is ${encPk}`);
    return;
  }

  if (sessionBag.state !== undefined || !own || !registered) {
    throw new CliError('This device needs a current session stanza to admit or rotate.');
  }
  const targets = ids.map(id => {
    const row = roster.find(key => key.key_set_id === id && key.revoked_at === null);
    if (!row) throw new CliError(`No active key set ${id}`);
    if (private_.kid(b64decode(row.sig_pk)) !== row.sig_kid ||
        private_.kid(b64decode(row.wrap_pk)) !== row.wrap_kid) throw new CliError('Inconsistent device identity');
    return row;
  });
  if (rotating && !targets.some(row => row.wrap_kid === custody.public.wrap_kid)) {
    throw new UsageError('include your own key set as a --recipient');
  }
  if (!rotating && sessionBag.stanzas.some(s => s.recipient_kid === targets[0].wrap_kid)) {
    throw new CliError('This key set already holds a current stanza.');
  }
  const bytes = sessionUuidBytes(sid);
  const wrapper = roster.find(row => row.sig_kid === own.wrapped_by);
  if (!wrapper) throw new CliError('Unknown signer of the current stanza');
  private_.verifyStanza(b64decode(wrapper.sig_pk), bytes, sessionBag.epoch, b64decode(own.recipient_kid), own);
  const { sk } = openEpochKey(sessionBag, own, custody.keySet, bytes);
  if (rotating) {
    // The re-key: mint the NEXT epoch's keypair, upload its pk, re-wrap.
    if (sessionBag.epoch === 0xffffffff) throw new CliError('The next keybag epoch exceeds the protocol limit.');
    const epoch = sessionBag.epoch + 1;
    const epochKey = mintEpochKey();
    const encPk = b64encode(epochKey.pk);
    const stanzas = targets.map(row => {
      const { wrapped_at, ...write } = wrapSessionKey(
        custody.keySet, custody.public.sig_kid, {
          sig_pk: row.sig_pk, wrap_pk: row.wrap_pk, sig_kid: row.sig_kid, wrap_kid: row.wrap_kid,
        }, bytes, epoch, epochKey.sk, 0);
      return write;
    });
    const receipt = await keychain.putKeybag(sid, epoch, { enc_v: 2, enc_pk: encPk, stanzas });
    if (receipt.stored !== true || receipt.epoch !== epoch) throw new CliError('The registry did not confirm this session key write.');
    ctx.output.result({ session_id: sid, epoch, enc_pk: encPk, key_set_ids: ids, stored: true },
      `Rotated session ${sid} at epoch ${epoch}: ${ids.join(', ')}`);
    return;
  }
  const epoch = sessionBag.epoch;
  const stanzas = targets.map(row => {
    const { wrapped_at, ...write } = wrapSessionKey(
      custody.keySet, custody.public.sig_kid, {
        sig_pk: row.sig_pk, wrap_pk: row.wrap_pk, sig_kid: row.sig_kid, wrap_kid: row.wrap_kid,
      }, bytes, epoch, sk, 0);
    return write;
  });
  const receipt = await keychain.putKeybag(sid, epoch, { enc_v: 2, stanzas });
  if (receipt.stored !== true || receipt.epoch !== epoch) throw new CliError('The registry did not confirm this session key write.');
  ctx.output.result({ session_id: sid, epoch, key_set_ids: ids, stored: true },
    `Admitted to session ${sid} at epoch ${epoch}: ${ids.join(', ')}`);
}

export async function run(ctx: CommandContext, args: string[]): Promise<void> {
  const scan = parseUniversal(args);
  const [verb] = scan.positionals;
  if (scan.help || !verb) {
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n\n` +
      'Create registers or reuses this CLI device. Reset permanently invalidates the account’s\n' +
      'current keys and encrypted sessions across devices. Only --yes confirms reset.\n' +
      'Authorize only after comparing both pairing codes. Registering a device gives it no session access.\n' +
      'A capable creator self-admits at creation (wrap-first); a keyless creator defers to a first\n' +
      'admission by a current holder, who uses admit — or fulfills a heal request — for one session.\n' +
      'Revoke removes a device account-wide. Rotate each affected session for future turns;\n' +
      'list every recipient explicitly, including your own key set and the runtime host.\n');
    return;
  }
  if (verb === 'approve' || (verb === 'pair' && !args.some(arg => arg === '--pairing-id' || arg.startsWith('--pairing-id=')))) {
    if (args.some(arg => arg === '--pin' || arg.startsWith('--pin='))) {
      throw new UsageError('Enter the pairing code only at the terminal prompt.');
    }
    const { values, positionals } = parseCommandArgs(args, verb === 'pair'
      ? { label: { type: 'string', multiple: true } } : {});
    const labels = values.label as string[] | undefined;
    if (positionals.length !== (verb === 'pair' ? 1 : 2) || (labels && labels.length !== 1)) {
      throw new UsageError(`Invalid private ${verb} arguments.`);
    }
    try {
      if (verb === 'approve') return await approvePairing(ctx, positionals[1].toLowerCase());
      return await requestPairing(ctx, labels?.[0]?.trim() || `cli@${hostname()}`);
    } catch (error) {
      if (error instanceof CliError) throw error;
      const status = error instanceof APIError ? ` (HTTP ${error.statusCode})` : '';
      throw new CliError(`private ${verb} failed${status}. Check your devices before retrying.`);
    }
  }
  if (['create', 'reset', 'authorize', 'admit', 'heal', 'revoke', 'rotate', 'wrap-first'].includes(verb)) {
    try {
      return await manage(ctx, args, verb);
    } catch (error) {
      if (error instanceof CliError) throw error;
      const status = error instanceof APIError ? ` (HTTP ${error.statusCode})` : '';
      throw new CliError(`private ${verb} failed${status}`);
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
    throw new UsageError(`unexpected argument '${parsed.positionals[2]}' (hyper private --help)`);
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
    // the proof of possession; ADMISSION (a keybag stanza) is another
    // client's act, or the creation-time self-admission (wrap-first).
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
      throw new CliError(`private register failed: ${detail}`);
    }
    // The honest state: registered is NOT admitted by registering. The
    // capable-creator path (wrap-first at creation) is where self-admission
    // happens; everything else is a current holder's act.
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
        + '\n\nregistered, NOT admitted: this key joins the registry only.\n'
        + 'A capable creator self-admits at creation (wrap-first); otherwise an\n'
        + 'already-admitted client must wrap the session key for this key.\n'
        + 'The CLI never sends plaintext.',
    );
    return;
  }
  if (verb === 'show') {
    const path = parsed.positionals[1] ?? (parsed.values['key-file'] as string | undefined)
      ?? cliPrivateKeysPath();
    if (!existsSync(path)) {
      throw new UsageError(`no custody file at ${path} (run: hyper private create)`);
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
    if (!pairingId) throw new UsageError('private pair requires --pairing-id (a UUID shared by both ceremony sides)');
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
    const ownLine = exchangeLine(side, own);
    // The --json thread-through: the exchange line and (below) the SAS and
    // the admission body are machine-readable when the global --json rides
    // the args — the fixtures extract them without screen-scraping.
    if (ctx.format === 'json') {
      ctx.output.info(JSON.stringify({ pairing_id: pairingId, exchange_line: JSON.parse(ownLine) }));
    } else {
      process.stdout.write(`${ownLine}\n`);
      process.stderr.write("paste the peer's exchange line, then press enter:\n");
    }
    const peerLine = await readStdinLine();
    const code = ceremonySas(side, admitter !== undefined, id, peerLine);
    let admission: Record<string, unknown> | undefined;
    if (admitter) {
      const peer = JSON.parse(peerLine) as { key_set?: { sig_pk: string; wrap_pk: string; sig_kid: string; wrap_kid: string } };
      if (!peer.key_set) throw new UsageError('the peer line carries no key set to admit');
      const digits = sasDigits(code);
      const message = admissionMessage(id, digits, b64decode(peer.key_set.sig_pk), b64decode(peer.key_set.wrap_pk));
      const signature = b64encode(sign(admitter.sigSk, message));
      admission = {
        pairing_id: pairingId,
        sas_code: code,
        admitter_sig_kid: admitter.public.sig_kid,
        applicant: peer.key_set,
        admission_sig: signature,
      };
    }
    if (ctx.format === 'json') {
      const payload = { pairing_id: pairingId, sas_code: code, ...(admission ? { admission } : {}) };
      ctx.output.result(payload, JSON.stringify(payload));
    } else {
      process.stderr.write('SAS: compare this code with the peer:\n');
      ctx.output.result({ sas: code }, `SAS: ${code}`);
      if (admission) {
        ctx.output.result(admission as object, JSON.stringify(admission, null, 2));
        process.stderr.write('After comparing the codes, save this body and run hyper private authorize --file FILE --yes\n');
      }
    }
    return;
  }
  if (verb === 'open') {
    const path = (parsed.values['key-file'] as string | undefined) ?? cliPrivateKeysPath();
    const bagText = parsed.values.bag as string | undefined;
    const sessionHex = parsed.values.session as string | undefined;
    if (!bagText) throw new UsageError('private open requires --bag');
    if (!existsSync(path)) {
      throw new UsageError(`no custody file at ${path} (run: hyper private create)`);
    }
    if (!sessionHex || !/^[0-9a-f]{32}$/i.test(sessionHex)) {
      throw new UsageError('private open requires --session (the platform session UUID, 32 hex chars) — the wrap AAD binds it');
    }
    const { readFileSync } = await import('node:fs');
    const record = JSON.parse(readFileSync(path, 'utf8')) as { sig_sk: string; wrap_sk: string };
    const bag = JSON.parse(bagText) as { epoch: number; enc_pk?: string; stanzas: private_.Stanza[] };
    const keySet = { sig_sk: b64decode(record.sig_sk), wrap_sk: b64decode(record.wrap_sk) };
    const publicView = keySetPublic(keySet);
    const own = bag.stanzas.find((s) => s.recipient_kid === publicView.wrap_kid);
    if (!own) throw new UsageError('no stanza for this holder (the explicit unpaired state)');
    const sessionUuid = new Uint8Array(16);
    for (let i = 0; i < 16; i++) sessionUuid[i] = parseInt(sessionHex.slice(i * 2, i * 2 + 2), 16);
    const { pk } = openEpochKey(bag, own, keySet, sessionUuid);
    ctx.output.result({ epoch: bag.epoch, enc_pk: b64encode(pk) },
      `epoch      ${bag.epoch}\nepoch pk   ${b64encode(pk)} (the session key is held in memory only)`);
    return;
  }
  throw new UsageError(`unknown private verb '${verb}' (hyper private --help)`);
}
