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

import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { APIError, private_ } from '@hypercli.com/sdk';
import { CliError, UsageError } from '../core/errors.js';
import { parseCommandArgs, parseUniversal } from '../core/argv.js';
import type { CommandContext } from '../core/types.js';
import { renderGroupHelp } from '../core/help.js';
import { cliPrivateKeysPath, ensurePrivateCustody } from '../core/private-sessions.js';
const { generateKeySet, keySetPublic, checkGeneratedPair, b64decode, b64encode, unwrapDek,
        pairingSide, exchangeLine, ceremonySas, sasDigits, admissionMessage, sign,
        signProofOfPossession } = private_;
/** The bag stanza's wire shape (structural — the SDK type is not re-exported). */
interface Stanza { recipient_kid: string; kem: string; enc: string; ct: string; wrapped_by: string; wrapped_at: number; sig: string; }

export const name = 'private-keys';
export const summary = 'Private-sessions key holder: mint, register, show, pair and open key material (0600 custody).';
export const usage = [
  'hyper private-keys mint [--out FILE]',
  'hyper private-keys register [--key-file FILE] [--label TEXT] [--pairing-id UUID]',
  'hyper private-keys show [FILE]',
  'hyper private-keys pair --pairing-id UUID [--key-file FILE] [--admit-file FILE]',
  'hyper private-keys open --key-file FILE --bag JSON --session HEX',
];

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
    process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
    return;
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
        + '\n\nregistered, NOT admitted: an already-admitted client (the desktop app)\n'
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
    process.stderr.write('SAS: compare these 16 digits with the peer:\n');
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
      process.stderr.write('post this body to POST /keys/pairing\n');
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
