/** Foreground Node endpoints. Credentials are supplied by their respective principals. */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { createConnection, createServer, type Socket } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import { CleanupError, prepare, type HostResource } from './hosts/operation.js';
import { bridge, Channel, Control, HostUnavailableError, port, sendBytes, text, type RelayOptions } from './hosts/wire.js';
import { ApprovalSigner, type ApprovalGrant, type PreparedOperation } from './hosts/approval.js';
import { HelperWorker } from './hosts/helper.js';
import { OwnerControl, type OwnerControlHandlers, type PendingApproval } from './hosts/owner-control.js';

import { ConnectApprovals, type ConnectGrant, type ApprovedHostConnect, type HostConnectRequest, type RuntimeOptions } from './hosts/interactive.js';
export type { ApprovedHostConnect, HostConnectChoice, HostConnectRequest } from './hosts/interactive.js';
export { HostUnavailableError };
export type { HostResource, RelayOptions };
export { OwnerControl };
export type { OwnerControlHandlers, PendingApproval };
export interface Publication { exposure: string; close(): Promise<void> }
/** close waits for local teardown. Unexpected loss of control rejects; it is not a host stop receipt. */
export interface HostForward { address: string; readonly closed: Promise<void>; close(): Promise<void> }
export interface HostExecResult { stdout: Buffer; stderr: Buffer; exitCode: number }

/** An agent-originated request for one owner decision, as relayed to a publisher. */
export interface HostRequestNotice {
  handle: string;
  requestId: string;
  agent: string;
  sessionId: string;
  operation: HostResource;
}

/** Owner-side confirmation, distinct from the runtime's correlated `HostChoice`. */
export type HostOwnerChoice = 'approved' | 'declined' | 'unavailable';

/** Relay-reported operation state. Unknown future states remain observable. */
export type HostOperationState
  = 'pending' | 'approved' | 'claimed' | 'stopping' | 'closed' | 'unknown'
  | 'expired' | 'unavailable' | 'declined' | 'exited' | 'launch_failed' | 'timeout'
  | 'stopped' | (string & {});

/** Owner-control events. Sending a decision is not a receipt: `owner_choice`
 * arrives separately from the relay. */
export type HostPublisherEvent =
  | { type: 'request'; notice: HostRequestNotice }
  | { type: 'owner_choice'; handle: string; choice: HostOwnerChoice }
  | { type: 'claimed'; handle: string; exposure: string; expiresAtMs: number }
  | { type: 'ready'; handle: string; port: number }
  | { type: 'closed'; handle: string; state: HostOperationState }
  | { type: 'expired'; handle: string };

export type HostPublisherEvents = (event: HostPublisherEvent) => void;

/**
 * Prepare a literal owner review without inspecting the requested executable
 * or directory. Relative and omitted working directories are anchored to the
 * publisher process cwd. Path components and argv remain literal during
 * review; only on explicit Allow does the publisher resolve the cwd (and on
 * Windows the executable), then sign and retain that exact execution plan.
 */
export function prepareOperation(operation: HostResource): HostResource {
  if (operation.kind === 'connect') {
    return { kind: 'connect', port: port(operation.port) };
  }
  if (operation.kind !== 'exec') throw new Error('invalid exec request');
  const argv = [...operation.argv];
  const timeout = operation.timeoutSeconds ?? 30;
  const piped = operation.pipedStdin ?? false;
  const cwd = operation.cwd;
  if (!argv[0] || argv.length > 256 || argv.some(a => typeof a !== 'string' || a.includes('\0') ||
    Buffer.byteLength(a) > 16384) || argv.reduce((n, a) => n + Buffer.byteLength(a), 0) > 32768 ||
    !Number.isInteger(timeout) || timeout < 1 || timeout > 300 || typeof piped !== 'boolean' ||
    (cwd !== undefined && (cwd.length === 0 || cwd.length > 4096 || cwd.includes('\0')))) {
    throw new Error('invalid exec request');
  }
  // Review does not try to resolve the directory or find the program.
  return {
    kind: 'exec',
    argv,
    cwd: isAbsolute(cwd ?? '') ? cwd : resolve(process.cwd(), cwd ?? ''),
    timeoutSeconds: timeout,
    pipedStdin: piped,
  };
}

export class HostExecError extends Error {
  constructor(readonly reason: 'launch_failed' | 'timed_out' | 'stopped' | 'unknown') {
    super(`Host exec: ${reason}`); this.name = 'HostExecError';
  }
}

interface TrackedRequest {
  notice: HostRequestNotice;
  approval?: { resource: Awaited<ReturnType<typeof prepare>>; prepared: PreparedOperation; grant: ApprovalGrant };
  localDecision?: { resolve(): void; reject(error: Error): void };
}

interface Offer {
  resource: Awaited<ReturnType<typeof prepare>>;
  expires: number;
  /** Integer wall-clock deadline for events and helper records; expires is monotonic. */
  claimDeadlineMs?: number;
  spent: boolean;
  active: Map<Channel, Promise<void>>;
  cleanupError?: CleanupError;
  fence: AbortController;
  approval?: { grant: ApprovalGrant };
  worker?: HelperWorker;
}

async function stop(offer: Offer) {
  offer.fence.abort();
  try { offer.worker?.kill(); } catch { /* the exit watcher reports the outcome */ }
  for (const leg of offer.active.keys()) leg.close();
  await Promise.all(offer.active.values());
  if (offer.cleanupError) throw offer.cleanupError;
}

interface PublisherRegistration {
  events?: HostPublisherEvents;
  helper?: string;
  acceptsRequests: boolean;
  signer?: ApprovalSigner;
}

export class HostPublisher {
  private readonly control: Control;
  private readonly offers = new Map<string, Offer>();
  private readonly pending = new Map<string, { offer: Offer; resolve(id: string): void; reject(error: Error): void }>();
  /** Relay-forwarded requests awaiting an owner decision. */
  private readonly requests = new Map<string, TrackedRequest>();
  /** Locally reviewed (prepared) requests by request handle. */
  private readonly reviews = new Map<string, PendingApproval>();
  private readonly resolving = new Set<string>();
  private ownerControlServer: { close(): void } | null = null;
  private readonly cleanup: Promise<void>;
  private closing = false;
  private cleanupError?: CleanupError;
  private readonly retiring = new Set<Promise<unknown>>();
  private constructor(private options: RelayOptions, channel: Channel, private proof: string,
    private readonly registration: PublisherRegistration) {
    this.control = new Control(channel, frame => this.handle(frame));
    this.cleanup = this.control.ended.catch(() => {}).then(async () => {
      for (const entry of this.pending.values()) entry.reject(new Error('Publisher disconnected'));
      this.pending.clear();
      for (const entry of this.requests.values()) {
        entry.localDecision?.reject(new Error('Publisher disconnected'));
      }
      this.requests.clear();
      this.reviews.clear();
      await Promise.all([...this.offers.values()].map(stop));
      await Promise.all(this.retiring);
      this.ownerControlServer?.close();
      this.ownerControlServer = null;
      if (this.cleanupError) throw this.cleanupError;
      this.offers.clear();
    });
    void this.cleanup.catch(() => {});
  }

  static async register(options: RelayOptions & { host: string }): Promise<HostPublisher> {
    return HostPublisher.connect(options, { acceptsRequests: false });
  }

  /** Register an interactive publisher: relayed requests become owner events. */
  static async registerWithRequests(options: RelayOptions & { host: string }, events: HostPublisherEvents): Promise<HostPublisher> {
    return HostPublisher.connect(options, { events, acceptsRequests: true });
  }

  /** Register the same owner control connection, executing approved operations
   * only in the specified installed foreground helper (one child per
   * exposure, no fallback). The helper is the installed Rust `hyper-proxy`
   * binary; the Node SDK spawns it and never re-implements it. */
  static async registerWithHelper(options: RelayOptions & { host: string }, events: HostPublisherEvents, helper: string): Promise<HostPublisher> {
    return HostPublisher.connect(options, { events, helper, acceptsRequests: true });
  }

  /** Register a publish-only publisher whose non-request events flow to
   * `events`; owner requests are auto-declined by the relay or here. */
  static async registerPublishOnlyWithHelper(options: RelayOptions & { host: string }, events: HostPublisherEvents, helper: string): Promise<HostPublisher> {
    return HostPublisher.connect(options, { events, helper, acceptsRequests: false });
  }

  private static async connect(options: RelayOptions & { host: string }, registration: PublisherRegistration): Promise<HostPublisher> {
    const config = { ...options, baseUrl: String(options.baseUrl) };
    const channel = new Channel(config, 'control', { role: 'host', name: config.host, accepts_requests: registration.acceptsRequests });
    try {
      const hello = await channel.event(5000);
      if (hello.type !== 'advertised') throw new Error('Host not registered');
      // The approval signer exists only for publishers that accept requests.
      const signer = registration.acceptsRequests ? new ApprovalSigner() : undefined;
      return new HostPublisher(config, channel, text(hello.host_proof), { ...registration, signer });
    } catch (e) { channel.close(); throw e; }
  }

  /** Listener for `hyper-proxy requests`/`approve` style same-user control. */
  async enableOwnerControl(endpoint: OwnerControl): Promise<void> {
    if (!this.registration.acceptsRequests) throw new Error('Interactive publisher required');
    if (this.ownerControlServer) throw new Error('Owner control already enabled');
    this.ownerControlServer = await endpoint.serve({
      requests: async () => [...this.reviews.values()],
      allow: async id => {
        const entry = [...this.reviews.entries()].find(([, review]) => review.id === id);
        if (!entry) throw new HostUnavailableError();
        await this.approveRequest(entry[0], undefined, true);
      },
    });
  }

  /** On Unix this is `enableOwnerControl`; Windows-only replacement handling
   * remains a Rust SDK surface. */
  async enableOwnerControlAfterShutdown(endpoint: OwnerControl): Promise<void> {
    await this.enableOwnerControl(endpoint);
  }

  private emit(event: HostPublisherEvent): void {
    const sink = this.registration.events;
    if (!sink) return;
    try { sink(event); } catch { this.control.channel.close(); } // a broken sink ends the publisher
  }

  /** Report and withdraw an offer whose helper worker exited. */
  private async workerExited(exposure: string): Promise<void> {
    const offer = this.offers.get(exposure);
    if (!offer) return; // Already withdrawn; an unobserved exit is none of the relay's business.
    this.offers.delete(exposure);
    try { await stop(offer); } catch { /* exit is the outcome here */ }
    await this.control.channel.send({ type: 'withdraw', exposure: exposure }).catch(() => this.control.channel.close());
    await this.control.barrier();
    this.emit({ type: 'closed', handle: exposure, state: 'unavailable' });
  }
  async publish(agent: string, operation: HostResource): Promise<Publication> {
    const resource = await prepare(operation);
    if (this.offers.size + this.pending.size >= 16) throw new Error('Publication limit reached');
    const offer: Offer = { resource, expires: 0, spent: false, active: new Map(), fence: new AbortController() };
    const publisher = randomUUID();
    const timer = setTimeout(() => this.control.channel.close(), 5000);
    try {
      const exposure = await new Promise<string>((resolve, reject) => {
        this.pending.set(publisher, { offer, resolve, reject });
        void this.control.channel.send({ type: 'publish', agent, publisher, operation: resource.wire }).catch(reject);
      });
      let closing: Promise<void> | undefined;
      return { exposure, close: () => closing ??= this.withdraw(exposure, offer) };
    } finally { this.pending.delete(publisher); clearTimeout(timer); }
  }
  private async withdraw(id: string, offer: Offer) {
    await stop(offer);
    this.offers.delete(id);
    // Even an already-consumed offer gets a relay acknowledgement. A lost
    // control socket cannot certify withdrawal.
    await this.control.channel.send({ type: 'withdraw', exposure: id });
    await this.control.barrier();
  }
  /** Send one owner approval. The returned result confirms local socket
   * delivery only; the relay's owner choice arrives as a separate event. */
  async allowOnce(handle: string): Promise<void> {
    await this.approveRequest(handle, undefined, false);
  }

  /** Approve only if `reviewed` equals the stored literal review returned by
   * {@link prepareOperation}. The publisher resolves host paths after that
   * check and signs the exact plan that will be handed to the worker. */
  async allowReviewed(handle: string, reviewed: HostResource): Promise<void> {
    await this.approveRequest(handle, reviewed, false);
  }

  /** Send one owner refusal without manufacturing a choice receipt. */
  async decline(handle: string): Promise<void> {
    const entry = this.requests.get(handle);
    if (!entry || entry.approval) throw new Error('Request is no longer pending');
    this.reviews.delete(handle);
    this.requests.delete(handle);
    await this.control.channel.send({ type: 'decline', handle });
  }

  /** Stop claimed access or withdraw an approved unclaimed interactive offer.
   * Closure is reported separately after the relay's close event or
   * withdrawal acknowledgement, not when this method returns. */
  async stop(handle: string): Promise<void> {
    const offer = this.offers.get(handle);
    if (offer && offer.approval && offer.claimDeadlineMs === undefined) {
      this.offers.delete(handle);
      await stop(offer);
      // Withdrawal is certified by the relay's acknowledgement ping.
      await this.control.channel.send({ type: 'withdraw', exposure: handle });
      await this.control.barrier();
      this.emit({ type: 'closed', handle, state: 'stopped' });
      return;
    }
    if (offer?.approval) offer.fence.abort();
    this.reviews.delete(handle);
    await this.control.channel.send({ type: 'stop', handle });
  }

  private async approveRequest(handle: string, reviewed: HostResource | undefined, awaitChoice: boolean): Promise<void> {
    const review = this.reviews.get(handle);
    const entry = this.requests.get(handle);
    if (!review || !entry || entry.approval || this.resolving.has(review.id)) throw new HostUnavailableError();
    if (reviewed !== undefined && !resourceEquals(reviewed, review.operation)) throw new HostUnavailableError();
    const signer = this.registration.signer ?? (() => { throw new HostUnavailableError(); })();
    this.resolving.add(review.id);
    try {
      // Resolve the literal review into the exact plan an approval signs.
      const resource = await prepare(review.operation);
      const { grant, token } = signer.mint(
        {
          agent: review.agent,
          handle,
          requestId: review.requestId,
          sessionId: review.sessionId,
          operation: entry.notice.operation,
        },
        resource.prepared,
      );
      entry.approval = { resource, prepared: resource.prepared, grant };
      this.reviews.delete(handle);
      await this.control.channel.send({ type: 'allow', handle, approval: token });
      if (awaitChoice) {
        // A local owner-control allow resolves on the relay's owner choice.
        await new Promise<void>((resolve, reject) => {
          entry.localDecision = {
            resolve: () => { entry.localDecision = undefined; resolve(); },
            reject: error => { entry.localDecision = undefined; reject(error); },
          };
        });
      }
    } finally {
      this.resolving.delete(review.id);
    }
  }

  private handle(frame: Record<string, unknown>): void | Promise<void> {
    if (frame.type === 'unavailable' && typeof frame.publisher === 'string') {
      this.pending.get(frame.publisher)?.reject(new HostUnavailableError());
      this.pending.delete(frame.publisher);
      return;
    }
    if (frame.type === 'published') {
      const pending = this.pending.get(text(frame.publisher));
      const id = text(frame.exposure);
      if (!pending || this.offers.has(id)) throw new Error('Unexpected publication receipt');
      this.pending.delete(text(frame.publisher));
      if (this.registration.helper) {
        if (this.offers.size + this.pending.size >= 16) {
          pending.reject(new Error('Host publication capacity reached'));
          void this.control.channel.send({ type: 'withdraw', exposure: id }).catch(() => this.control.channel.close());
          return;
        }
        return HelperWorker.start(this.registration.helper, pending.offer.resource.prepared, id, exited => void this.workerExited(exited))
          .then(worker => {
            pending.offer.worker = worker;
            this.offers.set(id, pending.offer);
            pending.resolve(id);
          }, error => {
            // A failed helper launch withdraws the exposure and fails the call;
            // no acknowledgement receipt is owed for a publication that never served.
            void this.control.channel.send({ type: 'withdraw', exposure: id }).catch(() => this.control.channel.close());
            pending.reject(error as Error);
          });
      }
      this.offers.set(id, pending.offer);
      pending.resolve(id);
      return;
    }
    if (frame.type === 'request') {
      if (!this.registration.events) {
        // No owner control installed: decline remains the default.
        void this.control.channel.send({ type: 'decline', handle: frame.handle }).catch(() => this.control.channel.close());
        return;
      }
      return this.receiveRequest(frame);
    }
    if (frame.type === 'choice' || frame.type === 'expired' || frame.type === 'ready') {
      return this.observeLifecycle(frame);
    }
    if (typeof frame.handle !== 'string') return;
    const offer = this.offers.get(frame.handle);
    if (frame.type === 'claimed' && offer) {
      return this.handleClaim(frame, offer);
    }
    if (!offer || offer.fence.signal.aborted) return;
    if (frame.type === 'closed' || frame.type === 'stop') {
      this.offers.delete(frame.handle);
      const done = stop(offer).catch(err => { this.cleanupError = err as CleanupError; });
      this.retiring.add(done);
      void done.finally(() => this.retiring.delete(done));
      const state = frame.type === 'stop' ? 'stopped' : stateFromFrame(frame);
      this.emit({ type: 'closed', handle: frame.handle, state });
      return;
    }
    if (frame.type === 'open' && offer.claimDeadlineMs !== undefined
      && performance.now() < offer.expires && !offer.spent && offer.active.size < 16) {
      const leg = new Channel(this.options, 'streams', { role: 'host', host_proof: this.proof, ticket: text(frame.ticket) });
      offer.spent = !!offer.resource.run;
      const serve = offer.worker
        ? offer.worker.route(leg, offer.claimDeadlineMs)
        : this.serve(offer, leg);
      const task = serve.catch(err => {
        if (err instanceof CleanupError) offer.cleanupError = err;
      }).finally(() => { leg.close(); offer.active.delete(leg); });
      offer.active.set(leg, task);
    }
  }

  /** Relay a forwarded request into owner review, or drop it as already known. */
  private receiveRequest(frame: Record<string, unknown>): void {
    const notice = requestNoticeFromFrame(frame);
    if (this.requests.has(notice.handle)) return;
    if (this.requests.size >= 1024) throw new Error('Request capacity reached');
    try {
      const reviewed = prepareOperation(notice.operation);
      this.reviews.set(notice.handle, {
        id: randomUUID(),
        requestId: notice.requestId,
        agent: notice.agent,
        sessionId: notice.sessionId,
        operation: reviewed,
      });
    } catch {
      // Without a review the request can still be declined by handle.
    }
    this.requests.set(notice.handle, { notice });
    this.emit({ type: 'request', notice });
  }

  /** Owner choices, relay-side expiry events and runtime forward binds. */
  private async observeLifecycle(frame: Record<string, unknown>): Promise<void> {
    const handle = typeof frame.handle === 'string' ? frame.handle : '';
    if (frame.type === 'choice') {
      const choice = choiceFromFrame(frame.choice);
      this.reviews.delete(handle);
      const entry = this.requests.get(handle);
      if (entry?.localDecision) {
        if (choice === 'approved') entry.localDecision.resolve();
        else entry.localDecision.reject(new HostUnavailableError());
      }
      if (choice === 'approved') {
        if (!entry?.approval) throw new Error('Unexpected interactive approval');
        let worker: HelperWorker | undefined;
        if (this.registration.helper) {
          try {
            worker = await HelperWorker.start(this.registration.helper, entry.approval.prepared, handle, exited => void this.workerExited(exited));
          } catch {
            // The owner approved; local execution is unavailable. The relay's
            // withdrawal acknowledgement runs detached so the reader can keep
            // draining pongs, mirroring the Rust ack queue.
            void (async () => {
              await this.control.channel.send({ type: 'withdraw', exposure: handle }).catch(() => this.control.channel.close());
              await this.control.barrier();
              this.emit({ type: 'closed', handle, state: 'unavailable' });
            })();
            this.emit({ type: 'owner_choice', handle, choice });
            return;
          }
        }
        const offer: Offer = {
          resource: entry.approval.resource,
          expires: 0,
          spent: false,
          active: new Map(),
          fence: new AbortController(),
          approval: { grant: entry.approval.grant },
          ...(worker ? { worker } : {}),
        };
        this.offers.set(handle, offer);
      } else {
        this.requests.delete(handle);
      }
      this.emit({ type: 'owner_choice', handle, choice });
      return;
    }
    if (frame.type === 'expired') {
      const entry = this.requests.get(handle);
      entry?.localDecision?.reject(new HostUnavailableError());
      this.requests.delete(handle);
      this.reviews.delete(handle);
      const offer = this.offers.get(handle);
      if (offer) {
        this.offers.delete(handle);
        const done = stop(offer).catch(() => {});
        this.retiring.add(done);
        void done.finally(() => this.retiring.delete(done));
      }
      this.emit({ type: 'expired', handle });
      return;
    }
    // frame.type === 'ready': a runtime forward bound its local listener.
    if (typeof frame.port !== 'number' || !Number.isInteger(frame.port)) throw new Error('Invalid forward bind');
    this.emit({ type: 'ready', handle, port: port(frame.port) });
  }

  /** Claims on an approval-bearing offer verify the grant before answering. */
  private async handleClaim(frame: Record<string, unknown>, offer: Offer): Promise<void> {
    const handle = text(frame.handle);
    if (frame.exposure !== handle || !Number.isSafeInteger(frame.expires_at_ms)) throw new Error('Invalid host claim');
    const expiresAtMs = Number(frame.expires_at_ms);
    if (!offer.approval) {
      if (offer.claimDeadlineMs !== undefined) throw new Error('Invalid host claim');
      const now = Date.now();
      const end = Math.min(expiresAtMs, now + 300000);
      offer.claimDeadlineMs = end;
      offer.expires = performance.now() + (end - now);
      this.emit({ type: 'claimed', handle, exposure: handle, expiresAtMs: end });
      return;
    }
    const grant = offer.approval.grant;
    const signer = this.registration.signer ?? (() => { throw new HostUnavailableError(); })();
    const attempt = typeof frame.attempt === 'string' && uuidLike(frame.attempt) ? frame.attempt : undefined;
    if (attempt === undefined) return;
    if (offer.claimDeadlineMs !== undefined || offer.fence.signal.aborted) {
      void this.control.channel.send({ type: 'claim_result', handle, attempt, accepted: false }).catch(() => this.control.channel.close());
      return;
    }
    const verified = signer.verify(grant, offer.resource.prepared, frame);
    if (verified === null || verified <= Date.now()) {
      void this.control.channel.send({ type: 'claim_result', handle, attempt, accepted: false }).catch(() => this.control.channel.close());
      return;
    }
    const end = Math.min(expiresAtMs, verified);
    void this.control.channel.send({ type: 'claim_result', handle, attempt, accepted: true }).catch(() => this.control.channel.close());
    offer.claimDeadlineMs = end;
    offer.expires = performance.now() + (end - Date.now());
    this.emit({ type: 'claimed', handle, exposure: handle, expiresAtMs: end });
  }

  private async serve(offer: Offer, leg: Channel) {
    await leg.paired();
    offer.fence.signal.throwIfAborted();
    if (performance.now() >= offer.expires) throw new HostUnavailableError();
    const local = new AbortController();
    const abort = () => local.abort();
    offer.fence.signal.addEventListener('abort', abort, { once: true });
    void leg.closed.then(abort);
    const deadline = setTimeout(abort, offer.expires - performance.now());
    try {
      if (offer.resource.run) await offer.resource.run(leg, local.signal);
      else {
        const socket = createConnection({ host: '127.0.0.1', port: offer.resource.target, allowHalfOpen: true, signal: local.signal });
        await bridge(socket, leg);
      }
    } finally { clearTimeout(deadline); offer.fence.signal.removeEventListener('abort', abort); }
  }
  /** Close this local publisher and await its local legs; not a remote receipt. */
  get closed(): Promise<void> {
    return this.cleanup.then(() => {
      if (!this.closing) throw new Error('Publisher control disconnected');
    });
  }
  async close() {
    this.closing = true;
    this.control.channel.close();
    await this.cleanup;
  }
}

function uuidLike(value: unknown): value is string {
  return typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
}

/** The claim wire keys stay snake_case; identifiers must be UUIDs. */
function requestNoticeFromFrame(frame: Record<string, unknown>): HostRequestNotice {
  if (!uuidLike(frame.handle) || !uuidLike(frame.request_id) || !uuidLike(frame.agent) || !uuidLike(frame.session_id)) {
    throw new Error('Invalid host request');
  }
  return {
    handle: frame.handle,
    requestId: frame.request_id,
    agent: frame.agent,
    sessionId: frame.session_id,
    operation: resourceFromFrame(frame.operation),
  };
}

function resourceFromFrame(value: unknown): HostResource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid host request');
  const frame = value as Record<string, unknown>;
  if (frame.kind === 'connect' && typeof frame.port === 'number') return { kind: 'connect', port: port(frame.port) };
  if (frame.kind === 'exec' && Array.isArray(frame.argv) && frame.argv.every(a => typeof a === 'string')) {
    return {
      kind: 'exec',
      argv: [...frame.argv as string[]],
      ...(typeof frame.cwd === 'string' ? { cwd: frame.cwd } : {}),
      ...(typeof frame.timeout === 'number' ? { timeoutSeconds: frame.timeout } : {}),
      ...(typeof frame.piped_stdin === 'boolean' ? { pipedStdin: frame.piped_stdin } : {}),
    };
  }
  throw new Error('Invalid host request');
}

function choiceFromFrame(value: unknown): HostOwnerChoice {
  if (value === 'approved' || value === 'declined' || value === 'unavailable') return value;
  throw new Error('Invalid owner choice');
}

function stateFromFrame(frame: Record<string, unknown>): HostOperationState {
  const state = text(frame.state);
  const known: readonly HostOperationState[] = ['pending', 'approved', 'claimed', 'stopping', 'closed', 'unknown',
    'expired', 'unavailable', 'declined', 'exited', 'launch_failed', 'timeout', 'stopped'];
  return known.includes(state as HostOperationState) ? (state as HostOperationState) : state;
}

/** Literal operation comparison for reviewed approvals. */
export function resourceEquals(left: HostResource, right: HostResource): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'connect' && right.kind === 'connect') return left.port === right.port;
  if (left.kind === 'exec' && right.kind === 'exec') {
    return left.argv.length === right.argv.length && left.argv.every((argument, index) => argument === right.argv[index])
      && left.cwd === right.cwd
      && (left.timeoutSeconds ?? 30) === (right.timeoutSeconds ?? 30)
      && (left.pipedStdin ?? false) === (right.pipedStdin ?? false);
  }
  return false;
}

export async function listHosts(options: RelayOptions & { proof?: string }): Promise<{handle: string; accepts_requests: boolean | null}[]> {  const identity = options.proof === undefined ? { role: 'host' } : { role: 'runtime', proof: options.proof };
  const channel = new Channel(options, 'control', { ...identity, type: 'list' });
  try {
    const frame = await channel.event(5000);
    if (frame.type !== 'hosts') throw new Error('Invalid host list response');
    if (Array.isArray(frame.hosts)) return frame.hosts.map(row => {
      if (!row || typeof row.handle !== 'string' || (row.accepts_requests !== null && typeof row.accepts_requests !== 'boolean')) {
        throw new Error('Invalid host presence');
      }
      return { handle: row.handle, accepts_requests: row.accepts_requests };
    });
    if (!Array.isArray(frame.names)) throw new Error('Missing host list');
    return frame.names.map(name => ({ handle: text(name), accepts_requests: null }));
  } finally { channel.close(); }
}

export class HostRuntime {
  readonly #approvals = new ConnectApprovals();
  readonly #options: RuntimeOptions;
  constructor(options: RuntimeOptions) {
    if (!options.proof) throw new Error('Missing runtime proof');
    this.#options = { ...options, baseUrl: String(options.baseUrl) };
  }
  private socket(channel: 'streams' | 'control', fields: Record<string, unknown>, approval?: ConnectGrant) {
    return new Channel(this.#options, channel, { role: 'runtime', proof: this.#options.proof, ...fields }, approval);
  }
  requestConnect(request: HostConnectRequest) {
    return this.#approvals.ask(request, hello => this.socket('control', hello));
  }
  private async claim(selector: Record<string, unknown>, approval?: ConnectGrant) {
    const channel = this.socket('control', { request_id: randomUUID(), ...selector }, approval);
    try {
      const frame = await channel.event(5000);
      if (frame.type === 'unavailable') throw new HostUnavailableError();
      if (frame.type !== 'approved' || !frame.operation || typeof frame.operation !== 'object') throw new Error('Invalid claim response');
      return { channel, op: frame.operation as Record<string, unknown> };
    } catch (err) { channel.close(); throw err; }
  }
  async connect(request: { host: string; port: number; localPort?: number }): Promise<HostForward> {
    const target = port(request.port);
    const local = request.localPort === undefined ? 0 : port(request.localPort);
    return this.forward(target, local, { name: request.host, operation: { kind: 'connect', port: target } });
  }
  async connectApproved(choice: ApprovedHostConnect, localPort?: number): Promise<HostForward> {
    const local = localPort === undefined ? 0 : port(localPort);
    const { target, selector, approval } = this.#approvals.take(choice);
    return this.forward(target, local, selector, approval);
  }
  private async forward(target: number, local: number, selector: Record<string, unknown>, approval?: ConnectGrant): Promise<HostForward> {
    const { channel, op } = await this.claim(selector, approval);
    const clients = new Map<string, Socket>();
    const legs = new Set<Channel>();
    const server = createServer({ allowHalfOpen: true }, socket => {
      if (clients.size >= 16) { socket.destroy(); return; }
      const id = randomUUID();
      clients.set(id, socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => clients.delete(id));
      void channel.send({ type: 'open', client_id: id }).catch(() => socket.destroy());
    });
    const control = new Control(channel, frame => {
      if (frame.type !== 'open') throw new Error('Unexpected forward event');
      const socket = clients.get(text(frame.client_id));
      if (!socket) return;
      const leg = this.socket('streams', { ticket: text(frame.ticket) });
      legs.add(leg);
      void leg.paired().then(() => bridge(socket, leg)).catch(() => socket.destroy())
        .finally(() => { leg.close(); legs.delete(leg); });
    });
    const cleanup = control.ended.catch(() => {}).then(async () => {
      for (const socket of clients.values()) socket.destroy();
      for (const leg of legs) leg.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    try {
      if (op.kind !== 'connect' || op.port !== target) throw new Error('Unexpected published port');
      server.listen({ host: '127.0.0.1', port: local });
      await once(server, 'listening');
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Missing bound endpoint');
      await channel.send({ type: 'ready', port: addr.port });
      let closing: Promise<void> | undefined;
      const close = async () => {
        const connected = channel.connected;
        channel.close();
        await cleanup;
        if (!connected) throw new Error('Forward control disconnected');
      };
      return {
        address: `${addr.address}:${addr.port}`,
        get closed() {
          return cleanup.then(() => {
            if (!closing) throw new Error('Forward control disconnected');
          });
        },
        close: () => closing ??= close(),
      };
    } catch (err) { channel.close(); await cleanup; throw err; }
  }
  async exec(request: { exposure: string; stdin?: Uint8Array }): Promise<HostExecResult> {
    const { channel, op } = await this.claim({
      exposure: request.exposure, kind: request.stdin === undefined ? 'exec' : 'exec_with_stdin',
    });
    let leg: Channel | undefined;
    try {
      if (op.kind !== 'exec' || (request.stdin !== undefined && op.piped_stdin !== true)) throw new Error('Input not published');
      const seconds = op.timeout ?? 30;
      if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 300) throw new Error('Invalid exec timeout');
      const id = randomUUID();
      await channel.send({ type: 'open', client_id: id });
      const open = await channel.event(5000);
      if (open.type !== 'open' || open.client_id !== id) throw new Error('Unexpected exec stream');
      const stream = leg = this.socket('streams', { ticket: text(open.ticket) });
      const control = new Control(channel, () => { throw new Error('Unexpected exec control event'); });
      const deadline = setTimeout(() => stream.close(), (seconds + 12) * 1000);
      try {
        await stream.paired();
        const input = async () => {
          if (request.stdin) await sendBytes(stream, Buffer.from(request.stdin), 73);
          await stream.send(Buffer.from('F'));
        };
        const [, result] = await Promise.race([
          Promise.all([input(), readResult(stream)]), control.ended,
        ]);
        return result;
      } finally { clearTimeout(deadline); }
    } finally { leg?.close(); channel.close(); }
  }
}

async function readResult(stream: Channel): Promise<HostExecResult> {
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  let size = 0;
  for (;;) {
    const frame = await stream.binary();
    if (frame[0] === 88 && frame.length === 5) return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode: frame.readInt32BE(1) };
    if (frame[0] === 90 && frame.length === 2) {
      const reasons = { L: 'launch_failed', T: 'timed_out', S: 'stopped', U: 'unknown' } as const;
      const reason = reasons[String.fromCharCode(frame[1]) as keyof typeof reasons];
      if (reason) throw new HostExecError(reason);
    }
    if (frame[0] !== 79 && frame[0] !== 69) throw new Error('Invalid exec output');
    size += frame.length - 1;
    if (size > 256 * 1024) throw new Error('Exec output limit exceeded');
    if (frame.length > 1) (frame[0] === 79 ? stdout : stderr).push(frame.subarray(1));
  }
}
