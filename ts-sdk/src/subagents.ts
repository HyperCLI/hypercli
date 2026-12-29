import { observerSocket } from './session-subscription.js';
import { SubagentTranscript } from './subagent-transcript.js';
import {
  SubagentError, subagentFrame, type SubagentEvent, type SubagentListResult,
  type SubagentReadResult, type SubagentRosterEvent, type SubagentSubscribed, type SubagentTailResult,
} from './subagent-wire.js';

export { SubagentError, SubagentTranscript };
export type * from './subagent-wire.js';

export interface SubagentPageOptions { cursor?: string; limit?: number }
export interface SubagentWatchOptions {
  /** Exclusive start. A supplied transcript owns its applied position. */
  after?: string;
  transcript?: SubagentTranscript;
  /** Synchronous, ordered notification after the transcript accepts the event. */
  onEvent: (event: SubagentEvent) => void;
  onError: (error: SubagentError) => void;
}

export interface SubagentRosterOptions {
  onEvent: (event: SubagentRosterEvent) => void;
  onError: (error: SubagentError) => void;
}

/** One connection per authorized DM. List, Read and Tail are
 * independent pages. Subscribe and Roster create watches. On loss, reopen explicitly
 * with a fresh Read or a matching retained transcript, never a blind retry.
 */
export interface SubagentObserver {
  /** True only when this connection acknowledged ordered history. */
  readonly history: boolean;
  /** Clear copied previews even after collapse or timeout. An absent child means the entire observer. */
  onAccessLost?: (childId?: string) => void;
  list(options?: SubagentPageOptions): Promise<SubagentListResult>;
  read(childId: string, options?: SubagentPageOptions): Promise<SubagentReadResult>;
  tail(childId: string, options?: SubagentPageOptions & { runId?: string }): Promise<SubagentTailResult>;
  /** The first event replaces the visible tree. */
  subscribeRoster(options: SubagentRosterOptions): Promise<SubagentSubscribed>;
  subscribe(childId: string, options: SubagentWatchOptions): Promise<SubagentSubscribed>;
  unsubscribe(subscriptionId: string): Promise<void>;
  close(): void;
}

type Frame = ReturnType<typeof subagentFrame>;
type Reply = Exclude<Frame, SubagentEvent | SubagentRosterEvent | { type: 'subagentError' }>;
type Pending = { childId?: string; receive: (reply: Reply) => void; fail: (error: SubagentError) => void };
type Watch = { position: string } & (
  (SubagentWatchOptions & { childId: string }) |
  (SubagentRosterOptions & { childId?: undefined; transcript?: undefined })
);
const invalid = () => new SubagentError('invalid_request');
const unavailable = () => new SubagentError('unavailable');
const resync = () => new SubagentError('resync_required');
const revoked = (error: SubagentError) => error.code === 'revoked' || error.code === 'denied';
const discardView = (error: SubagentError) => revoked(error) || error.code === 'resync_required';
const timeout = 10_000;
const identifier = (v: unknown) => typeof v === 'string' && v.length > 0;

function page({ cursor, limit }: SubagentPageOptions = {}) {
  if ((cursor !== undefined && (typeof cursor !== 'string' || !cursor)) ||
      (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 0xffffffff))) throw invalid();
  return { cursor, limit };
}

export async function connectSubagentObserver(
  url: URL, sessionId: string, signal?: AbortSignal,
): Promise<SubagentObserver> {
  if (!identifier(sessionId) || !/\/ws\/?$/.test(url.pathname) ||
      !['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) throw invalid();
  if (signal !== undefined && (typeof signal?.addEventListener !== 'function' ||
      typeof signal.removeEventListener !== 'function')) throw invalid();
  const Socket = await observerSocket();
  if (signal?.aborted) throw unavailable();
  // Only the product command selects the DM on this shared endpoint.
  for (const key of ['agent_id', 'agentId', 'session_id', 'sessionId', 'backend_session_id', 'backendSessionId', 'side']) {
    url.searchParams.delete(key);
  }
  url.searchParams.set('subagentStream', '1');
  url.searchParams.set('subagentHistory', '1');
  let socket: WebSocket;
  try { socket = new Socket(url.toString()); } catch { throw unavailable(); }
  const pending = new Map<string, Pending>();
  // Keep the scope of unanswered requests after the caller times out. A live
  // transcript can outlast its watch, but the observer must not keep it alive.
  const scopes = new Map<string, { childId?: string; released?: WeakRef<SubagentTranscript> }>();
  const views = new Set<WeakRef<SubagentTranscript>>();
  const watches = new Map<string, Watch>();
  // Keep only verified ancestry, including after a roster watch ends. Until
  // its first baseline, no detail watch can prove it is outside a denied branch.
  let parents: Map<string, string | undefined> | undefined;
  const retired = new Set<string>();
  let sequence = 0;
  let closed: SubagentError | undefined;
  let observer: SubagentObserver;
  const atCapacity = () => pending.size >= 8 || scopes.size >= 64;

  function retire(subscriptionId: string) {
    watches.delete(subscriptionId);
    retired.add(subscriptionId);
  }

  function notify(watch: Watch, error: SubagentError) {
    try { watch.onError(error); } catch { /* one listener cannot break another */ }
  }

  function accessLost(childId?: string) {
    try { observer.onAccessLost?.(childId); } catch { /* still notify all affected watches */ }
  }

  function failScope(error: SubagentError, childId?: string) {
    const affectedByDenial = (target?: string) => {
      if (childId === undefined || childId === target) return true;
      if (!parents) return false;
      if (!target || !parents.has(target)) return true;
      for (let parent = parents.get(target); parent; parent = parents.get(parent)) {
        if (parent === childId) return true;
      }
      return false;
    };
    if (revoked(error)) {
      for (const reference of views) {
        const view = reference.deref();
        if (view && !affectedByDenial(view.childId)) continue;
        views.delete(reference);
        view?.invalidate(error);
      }
    }
    for (const waiting of pending.values()) {
      if (affectedByDenial(waiting.childId)) waiting.fail(error);
    }
    // A listener can access another view synchronously. Withdraw all of them first.
    const affected: Watch[] = [];
    for (const [id, watch] of watches) {
      if (!affectedByDenial(watch.childId)) continue;
      retire(id);
      if (discardView(error)) watch.transcript?.invalidate(error);
      affected.push(watch);
    }
    if (revoked(error)) accessLost(childId);
    for (const watch of affected) notify(watch, error);
  }

  function failWatch(id: string, watch: Watch, error: SubagentError) {
    if (revoked(error)) return failScope(error, watch.childId);
    retire(id);
    if (error.code === 'resync_required') watch.transcript?.invalidate(error);
    notify(watch, error);
  }

  function discontinuity(id: string, watch: Watch) {
    failWatch(id, watch, resync());
    releaseUnused(id);
  }

  function request<T>(
    command: { type: string; childId?: string; [key: string]: unknown },
    decode: (frame: Reply) => T, transcript?: SubagentTranscript,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const decline = (error: unknown) => {
        if (error instanceof SubagentError && discardView(error)) transcript?.invalidate(error);
        reject(error);
      };
      if (closed) return decline(closed);
      const releasing = command.type === 'subagentUnsubscribe';
      // Refuse excess work rather than evict an unanswered authorization.
      if (atCapacity()) return decline(unavailable());
      if (!releasing && transcript) {
        for (const reference of views) {
          const held = reference.deref();
          if (!held || held === transcript) views.delete(reference);
        }
        if (views.size >= 1024) return decline(unavailable());
        views.add(new WeakRef(transcript));
      }
      const requestId = String(++sequence);
      const childId = command.childId ?? transcript?.childId;
      if (!releasing) scopes.set(requestId, { childId });
      else if (transcript) scopes.set(requestId, { childId, released: new WeakRef(transcript) });
      const timer = setTimeout(() => fail(unavailable()), timeout);
      const done = () => { clearTimeout(timer); pending.delete(requestId); };
      const fail = (error: SubagentError) => { done(); decline(error); };
      pending.set(requestId, {
        childId,
        fail,
        receive(frame) {
          done();
          try { resolve(decode(frame)); } catch (e) { decline(e); }
        },
      });
      try { socket.send(JSON.stringify({ ...command, requestId })); } catch {
        scopes.delete(requestId);
        fail(unavailable());
      }
    });
  }

  // An unusable watch has no caller awaiting an ACK. Release it even under
  // load without taking a slot from an outstanding authorization check.
  function releaseUnused(subscriptionId: string) {
    if (closed) return;
    try { socket.send(JSON.stringify({ type: 'subagentUnsubscribe', subscriptionId, requestId: String(++sequence) })); }
    catch { /* best effort, already retired locally */ }
  }

  function event(frame: SubagentEvent | SubagentRosterEvent, watch: Watch) {
    if (frame.position === watch.position) return;
    try {
      if (frame.previousPosition !== watch.position) throw resync();
      if ('roster' in frame) {
        if (watch.childId !== undefined) throw resync();
        parents = new Map(frame.roster.map(row => [row.childId, row.parentChildId ?? undefined]));
        watch.onEvent(frame);
      } else {
        if (watch.childId === undefined || ('item' in frame && frame.item.acp.params.sessionId !== watch.childId)) throw resync();
        watch.transcript?.apply(frame);
        watch.onEvent(watch.transcript ? structuredClone(frame) : frame);
      }
      watch.position = frame.position;
    } catch {
      if (!watches.has(frame.subscriptionId)) return;
      discontinuity(frame.subscriptionId, watch);
    }
  }

  return new Promise((resolve, reject) => {
    let ready = false;
    let history = false;
    const deadline = setTimeout(() => finish(unavailable()), timeout);
    const close = () => finish(unavailable());
    function finish(error: SubagentError) {
      if (closed) return;
      closed = error;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', close);
      if (!ready) reject(error);
      failScope(error);
      if (socket.readyState < 2) socket.close();
    }
    observer = {
      get history() { return history; },
      async list(options) {
        return request({ type: 'subagentList', sessionId, ...page(options) }, reply => {
          if (reply.type !== 'subagentListResult') throw invalid();
          return reply;
        });
      },
      async read(childId, options) {
        if (!identifier(childId)) throw invalid();
        return request({ type: 'subagentRead', sessionId, childId, ...page(options) }, reply => {
          if (reply.type !== 'subagentReadResult' || reply.childId !== childId) throw invalid();
          return reply;
        });
      },
      async tail(childId, options) {
        const runId = options?.runId;
        if (!identifier(childId) || (runId !== undefined && !identifier(runId))) throw invalid();
        return request({ type: 'subagentTail', sessionId, childId, runId, ...page(options) }, reply => {
          if (reply.type !== 'subagentTailResult') throw invalid();
          if (reply.items.some(item => item.acp.params.sessionId !== childId || (runId && item.runId !== runId))) throw resync();
          return reply;
        });
      },
      async subscribeRoster({ onEvent, onError }) {
        parents ??= new Map();
        return request({ type: 'subagentRoster', sessionId }, reply => {
          if (reply.type !== 'subagentSubscribed' || watches.has(reply.subscriptionId) || retired.has(reply.subscriptionId)) throw invalid();
          watches.set(reply.subscriptionId, { onEvent, onError, position: reply.position });
          return reply;
        });
      },
      async subscribe(childId, options) {
        const after = options.transcript?.position ?? options.after;
        if (!identifier(childId) || (options.transcript && options.transcript.childId !== childId) ||
            (options.after !== undefined && (!identifier(options.after) || options.after !== after))) throw invalid();
        return request({ type: 'subagentSubscribe', sessionId, childId, after }, reply => {
          if (reply.type !== 'subagentSubscribed' || watches.has(reply.subscriptionId) || retired.has(reply.subscriptionId)) throw invalid();
          if (after && after !== reply.position) {
            retired.add(reply.subscriptionId);
            releaseUnused(reply.subscriptionId);
            throw resync();
          }
          watches.set(reply.subscriptionId, { ...options, childId, position: reply.position });
          return reply;
        }, options.transcript);
      },
      async unsubscribe(id) {
        const watch = watches.get(id);
        if (!watch) throw invalid();
        retire(id); // Fence deliveries now, including ones queued ahead of the ACK.
        if (atCapacity()) {
          releaseUnused(id);
          throw unavailable();
        }
        return request({ type: 'subagentUnsubscribe', subscriptionId: id }, reply => {
          if (reply.type !== 'subagentUnsubscribed' || reply.subscriptionId !== id) throw invalid();
        }, watch.transcript);
      },
      close,
    };

    socket.addEventListener('message', ({ data }) => {
      if (closed) return;
      let raw;
      try { raw = JSON.parse(String(data)); } catch { return finish(invalid()); }
      if (!ready) {
        if (raw?.type !== 'ready') return finish(invalid());
        if (raw.subagentStream !== 1) return finish(new SubagentError('unsupported'));
        if ('subagentHistory' in raw && raw.subagentHistory !== 1) return finish(new SubagentError('unsupported'));
        history = raw.subagentHistory === 1;
        ready = true;
        clearTimeout(deadline);
        resolve(observer);
        return;
      }
      const waiter = pending.get(raw?.requestId);
      const requested = scopes.get(raw?.requestId);
      scopes.delete(raw?.requestId);
      let frame: Frame;
      try { frame = subagentFrame(raw, history); } catch {
        if (waiter) return waiter.fail(invalid());
        // A malformed change on a known watch breaks only its continuity.
        // Never infer identity from the invalid status or payload.
        if (raw?.type === 'subagentEvent' && !('requestId' in raw)) {
          if (retired.has(raw.subscriptionId)) return;
          const watch = watches.get(raw.subscriptionId);
          if (watch) return discontinuity(raw.subscriptionId, watch);
        }
        return finish(invalid());
      }
      if ('requestId' in frame) {
        if (requested && frame.type === 'subagentError' && (frame.code === 'denied' || frame.code === 'revoked')) {
          const error = new SubagentError(frame.code);
          if (!requested.released) return failScope(error, requested.childId);
          // Unsubscribe concerns only the released watch, including a late refusal.
          requested.released.deref()?.invalidate(error);
          waiter?.fail(error);
          return accessLost(requested.childId);
        }
        if (!waiter) {
          // A revoked or timed-out operation may still have a response in flight.
          if (!/^[1-9]\d*$/.test(frame.requestId) || Number(frame.requestId) > sequence) return finish(invalid());
          if (frame.type === 'subagentSubscribed' && !watches.has(frame.subscriptionId) && !retired.has(frame.subscriptionId)) {
            retired.add(frame.subscriptionId);
            releaseUnused(frame.subscriptionId);
          }
          return;
        }
        if (frame.type === 'subagentError') {
          waiter.fail(new SubagentError(frame.code));
        } else waiter.receive(frame);
        return;
      }
      if (retired.has(frame.subscriptionId)) return;
      const watch = watches.get(frame.subscriptionId);
      if (!watch) return finish(resync()); // No pre-ACK delivery.
      if (frame.type === 'subagentError') failWatch(frame.subscriptionId, watch, new SubagentError(frame.code));
      else event(frame, watch);
    });
    socket.addEventListener('close', ({ code }) => {
      finish([1008, 4401, 4403].includes(code) ? new SubagentError('denied') : unavailable());
    });
    socket.addEventListener('error', () => { /* close carries the transport outcome */ });
    signal?.addEventListener('abort', close, { once: true });
  });
}
