import { sessionGoalFromWire } from './session-goal.js';
import { checkedEvent, type RoomEvent } from './room-events.js';
import type { SessionSnapshot } from './acp.js';
import { sessionMessageMetaFromWire, type RoomRecentActivity, type SessionSubscribeOptions } from './sessions.js';

const activityTimestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;

export function validActivityTimestamp(value: unknown): boolean {
  const match = typeof value === 'string' && activityTimestamp.exec(value);
  if (!match) return false;
  // Round-trip the wall time without shifting by the offset. Date normalizes February 30 and 24:00.
  const wallTime = match[1].toUpperCase();
  const date = new Date(wallTime + 'Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === wallTime;
}

function recentActivity(item: unknown, sync: boolean): item is RoomRecentActivity {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const { kind, seq, agentId, createdAt, mode, choice, score, margin, reason, hold, firstMessageArmed, disposition } =
    item as Record<string, unknown>;
  if (typeof agentId !== 'string' || !agentId || !validActivityTimestamp(createdAt)) return false;
  if (kind === 'compaction') {
    const { occurrenceId, status } = item as Record<string, unknown>;
    return Object.keys(item).length === 5 && typeof occurrenceId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(occurrenceId) &&
      typeof status === 'string' && ['in_progress', 'completed', 'failed', 'cancelled'].includes(status);
  }
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return false;
  if (kind === 'turn') {
    if (!sync) return Object.keys(item).length === 4;
    const { messageSeq } = item as Record<string, unknown>;
    return Object.keys(item).length === 5 && (messageSeq === null ||
      typeof messageSeq === 'number' && Number.isSafeInteger(messageSeq) && messageSeq > 0);
  }
  return kind === 'decision' && Object.keys(item).length === 12 &&
    (mode === 'enforce' || mode === 'shadow') && typeof hold === 'boolean' && typeof firstMessageArmed === 'boolean' &&
    disposition === (mode === 'enforce' && hold && !firstMessageArmed ? 'held' : 'proceed') &&
    (choice === null || typeof choice === 'string' && ['answer_now', 'for_someone_else', 'informational', 'told_to_wait'].includes(choice)) &&
    typeof reason === 'string' && ['score', 'state_size', 'breaker', 'timeout', 'transport', 'http', 'response_size', 'json', 'answer'].includes(reason) &&
    [score, margin].every(p => p === null || typeof p === 'number' && p >= 0 && p <= 1) &&
    (reason === 'score' ? score !== null : !hold && choice === null && score === null && margin === null);
}

function activityInstant(value: string): string {
  // Date alone discards sub-millisecond differences in Backend timestamps.
  const fraction = value.match(/\.(\d+)/)?.[1].replace(/0+$/, '') ?? '';
  return new Date(value).toISOString().slice(0, 19) + '.' + fraction;
}

function turnEvidence(rows: unknown, turn: Extract<RoomRecentActivity, { kind: 'turn' }>): rows is RoomEvent[] {
  if (!Array.isArray(rows) || rows.length !== 2) return false;
  try {
    const [start, end] = rows.map(checkedEvent);
    return start.type === 'room_turn_admitted' && end.type === 'room_turn_completed' &&
      start.seq < end.seq && end.seq === turn.seq &&
      start.agent_id === turn.agentId && end.agent_id === turn.agentId &&
      !!start.attempt_id?.trim() && start.attempt_id === end.attempt_id &&
      !!start.epoch_id?.trim() && start.epoch_id === end.epoch_id &&
      validActivityTimestamp(start.created_at) && validActivityTimestamp(end.created_at) &&
      activityInstant(start.created_at) <= activityInstant(end.created_at) &&
      activityInstant(end.created_at) === activityInstant(turn.createdAt) &&
      (turn.messageSeq === null || (turn.messageSeq !== undefined && start.seq < turn.messageSeq && turn.messageSeq < end.seq));
  } catch {
    return false;
  }
}

const snapshotFingerprint = (value: unknown): value is string | null => value === null ||
  typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

/** Shared socket selection for independent product observer connections. */
export async function observerSocket(): Promise<typeof WebSocket> {
  let Socket = globalThis.WebSocket;
  if (!Socket || Function.prototype.toString.call(Socket).startsWith('class _WebSocket')) {
    // Keep the browser entry free of Node dependencies, as with voice sockets.
    const moduleName = 'ws';
    Socket = (await import(moduleName)).default as typeof WebSocket;
  }
  return Socket;
}

/** Node exposes rejected HTTP upgrades. Browsers only expose an opaque network close. */
export function onRejectedUpgrade(ws: WebSocket, handler: (status: number) => void) {
  (ws as WebSocket & { on?: (name: string, handler: (request: unknown, response: {
    statusCode: number; resume(): void;
  }) => void) => void }).on?.('unexpected-response', (_request, response) => {
    response.resume();
    handler(response.statusCode);
  });
}

/** Dedicated product observer transport. Protocol/application failures are terminal. */
export async function subscribeSession(
  url: URL,
  sessionId: string,
  handler: (frame: Record<string, unknown>, sync: boolean) => void | Promise<void>,
  options: SessionSubscribeOptions,
): Promise<void> {
  const Socket = await observerSocket();
  let delay = 250;
  let request = 0;
  while (!options.signal?.aborted) {
    const started = Date.now();
    const ws = new Socket(url.toString());
    const requestId = String(++request);
    await new Promise<void>((resolve, reject) => {
      let finished = false;
      let ready = false;
      let subscribed = false;
      const wantsActivity = Boolean(options.onRoomActivity || options.onTypingChannel);
      let activityEnabled = false;
      let recentEnabled = false;
      let goalsEnabled = false;
      let permissionsEnabled = false;
      let sync = false;
      const wantsChanges = !!options.onRoomSync && !!(options.onRoomSessionChanged || options.onRoomReaction);
      let changes = false;
      let revoked = false;
      let lastOrdinal = 0;
      let expiry: ReturnType<typeof setTimeout> | undefined;
      let processing = Promise.resolve();
      const clearHints = () => {
        clearTimeout(expiry);
        const callbacks = [
          recentEnabled && (() => options.onRoomRecentActivity?.(null)),
          permissionsEnabled && (() => options.onRoomPermission?.(null)),
          activityEnabled && (() => options.onTypingChannel?.(null)),
          activityEnabled && (() => options.onRoomActivity?.([])),
        ];
        recentEnabled = permissionsEnabled = activityEnabled = false;
        let error: unknown;
        for (const clear of callbacks) {
          try { if (clear) clear(); } catch (e) { error ??= e; }
        }
        if (error) throw error;
      };
      const finish = (error?: unknown) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        if (ws.readyState < 2) ws.close();
        if (sync && !revoked) {
          try { options.onRoomSync?.('disconnected'); } catch (e) { error ??= e; }
        }
        try { clearHints(); } catch (e) { error ??= e; }
        if (error && !options.signal?.aborted) reject(error);
        else resolve();
      };
      const abort = () => {
        if (subscribed && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'sessionUnsubscribe', requestId: String(++request), sessionId }));
        }
        finish();
      };
      // A transport that never opens may reconnect. Protocol readiness gets
      // its own terminal deadline only after the WebSocket upgrade succeeds.
      let timer = setTimeout(() => finish(), 10_000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(new Error('Session subscription acknowledgement timed out')), 10_000);
      });
      options.signal?.addEventListener('abort', abort, { once: true });
      onRejectedUpgrade(ws, status => {
        finish([401, 403].includes(status)
          ? new Error(`Session observer authorization failed (${status})`) : undefined);
      });
      ws.addEventListener('message', (event) => {
        processing = processing.then(async () => {
          if (finished || options.signal?.aborted) return;
          const text = typeof event.data === 'string' ? event.data :
            event.data instanceof Blob ? await event.data.text() : String(event.data);
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(text);
            if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Invalid session observer frame');
          } catch (error) {
            if (!sync) throw error;
            if (!revoked) options.onRoomSync?.('incomplete');
            return;
          }
          if (!ready) {
            if (frame.type !== 'ready') throw new Error('Session observer did not send ready');
            ready = true;
            ws.send(JSON.stringify({ type: 'sessionSubscribe', requestId, sessionId,
              ...(options.onRoomSync && { roomSync: 1 }),
              ...(wantsChanges && { roomChanges: 1 }),
              ...(options.onGoal && { sessionGoal: true }),
              ...(options.onRoomRecentActivity && { roomRecentActivity: true }),
              ...(options.onRoomPermission && { roomPermissions: true }), ...(wantsActivity && { roomActivity: true }) }));
            return;
          }
          if (frame.type === 'sessionSubscriptionError') {
            if (options.onRoomSync && typeof frame.requestId === 'string' && frame.requestId &&
                typeof frame.sessionId === 'string' && frame.sessionId &&
                (frame.requestId !== requestId || frame.sessionId !== sessionId)) return;
            if (frame.requestId !== requestId || frame.sessionId !== sessionId) throw new Error('Uncorrelated session subscription error');
            throw new Error(typeof frame.message === 'string' ? frame.message : 'Session subscription rejected');
          }
          if (!subscribed) {
            if (frame.type !== 'sessionSubscribed' || frame.requestId !== requestId || frame.sessionId !== sessionId) {
              throw new Error('Invalid session subscription acknowledgement');
            }
            if (wantsChanges && (frame.roomSync !== 1 || frame.roomChanges !== 1)) {
              throw new Error('Server did not negotiate roomSync:1 and roomChanges:1');
            }
            subscribed = true;
            clearTimeout(timer);
            sync = !!options.onRoomSync && frame.roomSync === 1;
            changes = wantsChanges;
            options.onRoomSync?.(sync ? 'ready' : 'legacy');
            permissionsEnabled = !!options.onRoomPermission && frame.roomPermissions === true;
            goalsEnabled = !!options.onGoal && frame.sessionGoal === true;
            recentEnabled = !!options.onRoomRecentActivity && frame.roomRecentActivity === true;
            activityEnabled = wantsActivity && frame.roomActivity === true;
            if (activityEnabled) options.onTypingChannel?.(active => {
              if (!finished && !revoked && ws.readyState === 1) {
                // The transport can close between the ready check and this
                // best-effort write. Never fail the caller's canonical send.
                try { ws.send(JSON.stringify({ type: 'roomTyping', sessionId, requestId, active })); } catch { /* expires */ }
              }
            });
            await options.onReady?.();
            return;
          }
          if (revoked) return;
          const invalidation = frame.type === 'roomRosterChanged' || frame.type === 'roomSyncGap';
          const change = frame.type === 'roomSessionChanged' || frame.type === 'roomReaction';
          if (change && !changes) return;
          if (invalidation && !sync) return;
          if (frame.type === 'roomRecentActivity' && !recentEnabled) return;
          if (sync && (change || invalidation || frame.type === 'sessionMessage' || frame.type === 'roomRecentActivity')) {
            if (typeof frame.sessionId !== 'string' || !frame.sessionId || typeof frame.requestId !== 'string' || !frame.requestId) {
              options.onRoomSync?.('incomplete');
              return;
            }
            if (frame.sessionId !== sessionId || frame.requestId !== requestId) return;
            if (frame.type === 'roomRosterChanged') {
              if (Object.keys(frame).length === 3) options.onRoomRosterChanged?.();
              else options.onRoomSync?.('incomplete');
              return;
            }
            if (frame.type === 'roomSyncGap') {
              revoked = frame.reason === 'revoked';
              options.onRoomSync?.(revoked ? 'revoked' : 'incomplete');
              if (revoked) clearHints();
              return;
            }
            const ordinal = frame.streamSeq;
            if (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 1) {
              options.onRoomSync?.('incomplete');
              return;
            }
            if (ordinal <= lastOrdinal) return;
            if (ordinal !== lastOrdinal + 1) options.onRoomSync?.('incomplete');
            lastOrdinal = ordinal;
            if (frame.type === 'roomSessionChanged') {
              const kind = frame.change;
              if (Object.keys(frame).length !== 5 || (kind !== 'title' && kind !== 'meta' && kind !== 'permission' &&
                  kind !== 'roster' && kind !== 'settings' && kind !== 'access' && kind !== 'created')) {
                options.onRoomSync?.('incomplete');
              } else if (options.onRoomSessionChanged) options.onRoomSessionChanged(kind);
              else options.onRoomRosterChanged?.();
              return;
            }
            if (frame.type === 'roomReaction') {
              const { messageId, seq } = frame;
              let meta;
              try { meta = sessionMessageMetaFromWire(frame.meta, false); }
              catch { options.onRoomSync?.('incomplete'); return; }
              if (!meta?.reactionUpdatedAt || Object.keys(frame).length !== 7 ||
                  typeof messageId !== 'string' || !messageId.trim() || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
                options.onRoomSync?.('incomplete');
              } else options.onRoomReaction?.({ type: 'roomReaction', session_id: sessionId, message_id: messageId, seq, meta });
              return;
            }
          }
          if (frame.type === 'roomPermissionRequest' || frame.type === 'roomPermissionWithdrawn') {
            const { type, permissionId, agentId, toolCallId, title, options: choices } = frame;
            if (!permissionsEnabled || frame.sessionId !== sessionId || frame.requestId !== requestId ||
              typeof permissionId !== 'string' || !permissionId) return;
            if (type === 'roomPermissionWithdrawn') {
              options.onRoomPermission?.({ type, permissionId });
            } else if (typeof agentId === 'string' && typeof toolCallId === 'string' && typeof title === 'string' &&
              Array.isArray(choices) && choices.every(o => o && typeof o.name === 'string' &&
                typeof o.kind === 'string' && typeof o.optionId === 'string')) {
              options.onRoomPermission?.({ type, permissionId, agentId, toolCallId, title, child: frame.child === true,
                options: choices, respond(optionId) {
                  if (!finished && !revoked && ws.readyState === 1) {
                    ws.send(JSON.stringify({ type: 'roomPermissionResponse', requestId, sessionId, permissionId, optionId }));
                  }
                } });
            }
            return;
          }
          if (frame.type === 'sessionGoal') {
            if (goalsEnabled && frame.sessionId === sessionId) await options.onGoal?.(sessionGoalFromWire(sessionId, frame));
            return;
          }
          if (frame.type === 'roomRecentActivity') {
            if (frame.sessionId !== sessionId || frame.requestId !== requestId) return;
            const event = frame.event;
            if (!recentActivity(event, sync)) {
              if (sync) options.onRoomSync?.('incomplete');
            } else if (sync && event.kind === 'turn') {
              if (turnEvidence(frame.events, event)) options.onRoomRecentActivity?.({ ...event, events: frame.events });
              else options.onRoomSync?.('incomplete');
            } else options.onRoomRecentActivity?.(event);
            return;
          }
          if (activityEnabled && frame.type === 'roomActivity') {
            if (frame.sessionId !== sessionId || !Array.isArray(frame.actors) || !frame.actors.every(a => a && ['user', 'agent'].includes(a.kind) &&
              typeof a.id === 'string' && a.id && Number.isSafeInteger(a.expiresInMs) && a.expiresInMs > 0 && a.expiresInMs <= 120_000)) {
              return; // A bad hint cannot replace valid leases or interrupt canonical observation.
            }
            if (!options.onRoomActivity) return;
            clearTimeout(expiry);
            const now = performance.now();
            const leases = frame.actors.map(({ kind, id, expiresInMs }) => ({ actor: { kind, id }, until: now + expiresInMs }));
            let publishedCount = -1;
            const publish = () => {
              if (finished) return;
              const time = performance.now();
              const live = leases.filter(lease => lease.until > time);
              if (live.length) expiry = setTimeout(publish, Math.ceil(Math.min(...live.map(lease => lease.until)) - time));
              // A timer can wake before the monotonic deadline. With a fixed
              // snapshot, membership changes only when at least one lease expires.
              if (live.length === publishedCount) return;
              publishedCount = live.length;
              try { options.onRoomActivity?.(live.map(lease => lease.actor)); } catch (error) { finish(error); }
            };
            publish();
            return;
          }
          if (frame.type === 'sessionSnapshot') {
            // Activity is only a wakeup. A bad/foreign hint cannot replace or
            // interrupt canonical message observation, and null stays unknown.
            if (frame.sessionId !== sessionId || !Object.hasOwn(frame, 'fingerprint') ||
                !snapshotFingerprint(frame.fingerprint)) return;
            await options.onSessionActivity?.(frame as unknown as SessionSnapshot);
            return;
          }
          if (frame.type !== 'sessionMessage' || frame.sessionId !== sessionId) {
            if (!sync) throw new Error('Invalid session observer event');
            options.onRoomSync?.('incomplete');
            return;
          }
          await handler(frame, sync);
        }).catch(finish);
      });
      // Transport loss retries; explicit authorization close codes do not.
      ws.addEventListener('error', () => { /* close carries the transport outcome */ });
      ws.addEventListener('close', (event) => {
        void processing.then(() => finish([1008, 4401, 4403].includes(event.code)
          ? new Error(`Session observer rejected connection (${event.code})`) : undefined));
      });
      if (options.signal?.aborted) abort();
    });
    if (options.signal?.aborted) break;
    if (Date.now() - started >= 10_000) delay = 250;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, delay);
      options.signal?.addEventListener('abort', done, { once: true });
      if (options.signal?.aborted) done();
    });
    delay = Math.min(delay * 2, 5_000);
  }
}
