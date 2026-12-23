import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { private_, type KeychainAPI, type KeychainAuditView, type PairingExchange, type PairingStatus } from '@hypercli.com/sdk';
import { FULL_UUID } from './argv.js';
import { CliError, UsageError } from './errors.js';
import { cliPrivateKeysPath, pairingCustody, sessionUuidBytes } from './private-sessions.js';
import type { CommandContext } from './types.js';

type Public = private_.KeySetPublic;
const { b64decode, b64encode, pairingSide, ceremonySas, exchangeLine, sasDigits } = private_;

function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new CliError('Cannot confirm this pairing. Check your devices before retrying.');
}

function emit(ctx: CommandContext, event: object, text: string) {
  if (ctx.format === 'json') process.stdout.write(`${JSON.stringify(event)}\n`);
  else process.stderr.write(`${text}\n`);
}

function checked(key: Public): Public {
  const [sig, wrap] = private_.validatePublicKeySet(key.sig_pk, key.wrap_pk);
  requireMatch(sig === key.sig_kid && wrap === key.wrap_kid);
  return { sig_kid: sig, wrap_kid: wrap, sig_pk: key.sig_pk, wrap_pk: key.wrap_pk };
}

function identity(view: KeychainAuditView, key: Public) {
  const matches = view.key_sets.filter(row => row.sig_kid === key.sig_kid || row.wrap_kid === key.wrap_kid ||
    row.sig_pk === key.sig_pk || row.wrap_pk === key.wrap_pk);
  if (!matches.length) return;
  const [row] = matches;
  requireMatch(matches.length === 1 && row.revoked_at === null && !row.p0 && row.runner_id === null &&
    FULL_UUID.test(row.key_set_id) && equal(checked(row), key));
  return row;
}

function observe(view: KeychainAuditView, pins: private_.PinnedView) {
  const live = view.generations.filter(row => row.invalidated_at === null);
  const recovery = view.key_sets.filter(row => row.revoked_at === null && (row.p0 || row.kind === 'recovery'));
  requireMatch(live.length <= 1 && (!live.length || live[0].generation > 0) && recovery.length <= 1);
  const [root] = recovery;
  if (root) {
    requireMatch(root.p0 && root.kind === 'recovery' && root.p0_generation === live[0]?.generation);
    requireMatch(!pins.p0_kid || root.p0_generation !== pins.p0_generation || pins.p0_kid === root.sig_kid);
    checked(root);
  }
  private_.observeP0(pins, root?.p0_generation ?? 0, root?.sig_kid);
  return live[0]?.generation;
}

function checkStatus(status: PairingStatus, id: string, key: Public, account?: string) {
  requireMatch(status.pairing_id === id && equal(status.applicant, key) && FULL_UUID.test(status.account) &&
    (!account || status.account === account));
  if ('response' in status) {
    requireMatch(!('sas_digits' in status || 'consumed' in status || 'runner_id' in status) &&
      status.response?.key_set == null);
  }
}

function deadline(expires: string) {
  const until = Math.min(Date.parse(expires), Date.now() + 600000);
  return () => {
    const remaining = until - Date.now();
    if (!(remaining > 0)) throw new CliError('Pairing expired. Start a new request.');
    return remaining;
  };
}

export async function requestPairing(ctx: CommandContext, label: string) {
  if (ctx.format !== 'json' && !process.stderr.isTTY) throw new UsageError('Use a private terminal for the code.');
  if (label.length > 128 || /\p{Cc}/u.test(label)) throw new UsageError('Invalid CLI label.');
  const { keychain } = await ctx.client();
  const custody = pairingCustody(true);
  const applicant = custody.public;
  const before = await keychain.auditView({ pairing: true });
  if (identity(before, applicant)) throw new CliError('Already registered. Use separate custody for each device.');
  requireMatch(before.account && FULL_UUID.test(before.account));
  const generationUid = before.generations.find(g => g.invalidated_at === null)?.uid;
  const savedGeneration = custody.pins.p0_generation;
  const savedRecovery = custody.pins.p0_kid;
  const generation = observe(before, custody.pins);
  if (generation === undefined) private_.firstUse(before);
  else requireMatch(generationUid && FULL_UUID.test(generationUid));
  const parts = crypto.randomUUID().split('-');
  parts[2] = '8088';
  const pairing_id = parts.join('-');
  const side = pairingSide();
  const ask = await keychain.announcePairing({ pairing_id, label, exchange_line: JSON.parse(exchangeLine(side, applicant)) });
  requireMatch(ask.pairing_id === pairing_id && ask.refreshed === false);
  const remaining = deadline(ask.expires_at);
  remaining();
  emit(ctx, { event: 'pairing_pending', pairing_id }, `Select this request on desktop or run hyper private approve ${pairing_id}.`);
  let peer: PairingExchange | undefined, digits: string | undefined;
  for (;;) {
    remaining();
    const status = await keychain.pairingStatus(pairing_id);
    remaining();
    checkStatus(status, pairing_id, applicant, before.account);
    if (!('response' in status)) {
      requireMatch(digits && status.sas_digits === digits && status.consumed === false && status.runner_id === null);
      break;
    }
    if (peer) requireMatch(equal(status.response, peer));
    else if (status.response !== null) {
      peer = status.response;
      const code = ceremonySas(side, false, sessionUuidBytes(pairing_id), JSON.stringify(peer));
      digits = sasDigits(code);
      emit(ctx, { event: 'pairing_code', code }, `Your pairing code is: ${code}`);
    }
    await delay(Math.min(2000, remaining()));
  }
  custody.check();
  const receipt = await keychain.register({ ...applicant, kind: 'cli', label, pairing_id,
    admission_sig: private_.signProofOfPossession(custody.keySet) });
  const after = await keychain.auditView({ pairing: true });
  const row = identity(after, applicant);
  requireMatch(row?.kind === 'cli' && row.label === label && row.key_set_id === receipt.key_set_id && receipt.generation > 0 &&
    (generation === undefined ? after.generations.length === 1 && receipt.generation === 1 : generation === receipt.generation) &&
    receipt.p0 === false && receipt.superseded.length === 0 && observe(after, custody.pins) === receipt.generation);
  const { evidence } = private_.resolvePairingTrust(after, {
    local: applicant, pins: custody.pins, account: before.account, generationUid,
  });
  const index = after.pairing_admissions.findIndex(a => a.pairing_id === pairing_id);
  const verified = evidence[index];
  requireMatch(verified?.disposition === 'verified' && after.pairing_admissions[index].applicant_sig_kid === applicant.sig_kid &&
    after.pairing_admissions[index].sas_digits === digits);
  try {
    custody.pin(verified.peer.sig_kid);
  } catch (error) {
    // The verified peer can be rediscovered. A custody change or a missed
    // monotonic recovery fence cannot be treated as a cache miss.
    custody.check();
    if (custody.pins.p0_generation !== savedGeneration || custody.pins.p0_kid !== savedRecovery) throw error;
    process.stderr.write('Paired, but could not save the local signer pin. It will be verified again from the registry.\n');
  }
  emit(ctx, { event: 'cli_paired', key_set_id: row.key_set_id }, 'CLI registered. No session access was granted.');
}

async function typedPin(ctx: CommandContext, pairing_id: string, timeout: number) {
  // A private terminal with no readline output or history. Keep the PIN out of argv.
  const terminal = createInterface({ input: process.stdin, terminal: true, historySize: 0,
    signal: AbortSignal.timeout(timeout) });
  try {
    emit(ctx, { event: 'awaiting_pin', pairing_id }, 'Type the code shown on the applicant’s terminal:');
    for await (const line of terminal) return sasDigits(line);
    throw new CliError('No pairing code entered.');
  } finally {
    terminal.close();
  }
}

/** Only for a deliberate first wrap or selected, unanswered request. */
export async function privateHolder(keychain: KeychainAPI, view: KeychainAuditView, applicant?: Public) {
  const existing = existsSync(cliPrivateKeysPath()) ? pairingCustody(false) : undefined;
  const holder = private_.firstUse(view, existing?.public);
  const custody = existing ?? pairingCustody(true);
  if (applicant) requireMatch(applicant.sig_kid !== custody.public.sig_kid && applicant.wrap_kid !== custody.public.wrap_kid);
  observe(view, custody.pins);
  if (!holder) {
    view = await private_.registerInitial(keychain, view, {
      ...custody.public, kind: 'cli', label: `cli@${hostname()}`.slice(0, 128),
      admission_sig: private_.signProofOfPossession(custody.keySet),
    });
  }
  custody.check();
  return { view, custody };
}

export function automaticPairingId(id: string): boolean {
  return FULL_UUID.test(id) && ['8087', '8088'].includes(id.split('-')[2]);
}

export async function approvePairing(ctx: CommandContext, requested?: string) {
  if (requested !== undefined && !automaticPairingId(requested)) {
    throw new UsageError('Expected an automatic CLI or Runner pairing ID.');
  }
  if (!process.stdin.isTTY) throw new UsageError('Type the applicant’s code in a private terminal.');
  const { keychain } = await ctx.client();
  const snapshot = await keychain.auditView({ pairing: true });
  if (requested === undefined) {
    const pending = snapshot.pairing_intents?.filter(row => automaticPairingId(row.pairing_id));
    if (pending?.length !== 1) {
      throw new CliError('Expected one pending request. Use hyper private requests and specify its pairing ID.');
    }
    requested = pending[0].pairing_id;
  }
  const pairing_id = requested;
  const selected = (view: KeychainAuditView) => {
    const asks = view.pairing_intents?.filter(row => row.pairing_id === pairing_id);
    requireMatch(asks?.length === 1 && view.account && FULL_UUID.test(view.account));
    return asks[0];
  };
  const intent = selected(snapshot);
  const { exchange_line, expires_at } = intent;
  const remaining = deadline(expires_at);
  remaining();
  const applicant = checked(exchange_line.key_set);
  requireMatch(!identity(snapshot, applicant));
  const id = sessionUuidBytes(pairing_id);
  const side = pairingSide();
  const peer = b64decode(exchange_line.public);
  private_.verifyPeer(side, peer, b64decode(exchange_line.commitment));
  private_.shared(side, peer).fill(0);
  const initial = await keychain.pairingStatus(pairing_id);
  checkStatus(initial, pairing_id, applicant, snapshot.account);
  requireMatch('response' in initial && initial.response === null);
  remaining();
  const { view, custody } = await privateHolder(keychain, snapshot, applicant);
  const inspect = (current: KeychainAuditView) => {
    requireMatch(equal(selected(current), intent) && !identity(current, applicant));
    const owner = private_.firstUse(current, custody.public);
    requireMatch(owner);
    private_.resolvePairingTrust(current, { local: custody.public, pins: custody.pins, account: initial.account });
    return { id: owner.key_set_id, generation: observe(current, custody.pins), uid: owner.generation_uid };
  };
  const before = inspect(view);
  remaining();
  const response = JSON.parse(exchangeLine(side));
  const receipt = await keychain.replyToPairing(pairing_id, { applicant: exchange_line, response });
  requireMatch(receipt.pairing_id === pairing_id);
  const code = ceremonySas(side, true, id, JSON.stringify(exchange_line));
  const typed = await typedPin(ctx, pairing_id, remaining());
  if (typed !== sasDigits(code)) throw new CliError('Pairing code mismatch. No authorization signed.');
  const status = await keychain.pairingStatus(pairing_id);
  checkStatus(status, pairing_id, applicant, initial.account);
  requireMatch('response' in status && status.response &&
    equal({ ...status.response, key_set: null }, { ...response, key_set: null }) &&
    equal(before, inspect(await keychain.auditView({ pairing: true }))));
  custody.check();
  remaining();
  const message = private_.admissionMessage(id, typed, b64decode(applicant.sig_pk), b64decode(applicant.wrap_pk));
  const result = await keychain.recordPairing({ pairing_id, applicant, sas_code: code,
    admitter_sig_kid: custody.public.sig_kid, admission_sig: b64encode(private_.sign(custody.keySet.sig_sk, message)) });
  requireMatch(result.pairing_id === pairing_id && result.consumed === false);
  emit(ctx, { event: 'pairing_approved', pairing_id, consumed: false }, `Approved pairing ${pairing_id}. No session access granted.`);
}
