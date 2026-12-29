import { APIError } from './errors.js';
import { observerSocket, onRejectedUpgrade } from './session-subscription.js';

type RoomOperation =
  | 'me' | 'listRooms' | 'createRoom' | 'listMyRoomInvitations'
  | 'getRoom' | 'updateRoom' | 'deleteRoom' | 'listRoomSessions' | 'createRoomSession'
  | 'listRoomParticipants' | 'enrollRoomMember' | 'inviteRoomMember' | 'listRoomInvitations' | 'listRoomGrants'
  | 'getRoomInvitation' | 'acceptRoomInvitation' | 'declineRoomInvitation'
  | 'cancelRoomInvitation' | 'resendRoomInvitation' | 'issueRoomMember' | 'revokeRoomMember'
  | 'getRoomSession' | 'getSession' | 'renameSession' | 'deleteSession'
  | 'getSessionBudgets' | 'updateSessionBudgets' | 'getRoomParticipants'
  | 'getRoomPrompt' | 'getRoomSetup'
  | 'listRoomSessionParticipants' | 'addRoomParticipant' | 'addRoomAgent'
  | 'listSessionGrants' | 'getMessages' | 'getRoomEvents' | 'createRoomMessage'
  | 'getSessionGoal' | 'setSessionGoal' | 'setRoomPermission' | 'issueSessionMember'
  | 'revokeSessionMember' | 'addRoomReaction' | 'removeRoomReaction';

type Params = {
  roomId?: string; sessionId?: string; grantId?: string; invitationId?: string;
  messageId?: string; query?: object; body?: object;
};

type Pending = {
  op: RoomOperation;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

/** Explicit client cleanup interrupted this command before transmission. */
export class RoomCommandNotSentError extends Error {
  constructor() {
    super('Room command not sent: client closed');
    this.name = 'RoomCommandNotSentError';
  }
}

/** One command channel per authenticated client. Disconnect never replays requests. */
export class RoomCommands {
  private connection?: Promise<WebSocket>;
  private discarded = false;
  private readonly pending = new Map<string, Pending>();
  private next = 0;

  constructor(private readonly endpoint: () => URL) {}

  private async open(): Promise<WebSocket> {
    const Socket = await observerSocket();
    const url = this.endpoint();
    url.searchParams.set('roomCommands', '1');
    return new Promise((resolve, reject) => {
      const ws = new Socket(url.toString());
      let ready = false;
      let closed = false;
      const fail = (error: Error) => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        this.connection = undefined;
        reject(error);
        for (const pending of this.pending.values()) pending.reject(error);
        if (ws.readyState < 2) ws.close();
      };
      const timer = setTimeout(() => fail(new Error('Room command negotiation timed out')), 10_000);
      onRejectedUpgrade(ws, status => fail(new APIError(status, 'Room WebSocket upgrade refused')));
      ws.addEventListener('close', event => {
        if (!ready && [4401, 4403].includes(event.code)) {
          fail(new APIError(event.code === 4401 ? 401 : 403, 'Room authorization failed'));
        } else fail(new Error('Room connection closed; outstanding outcomes unknown'));
      });
      ws.addEventListener('error', () => fail(new Error('Room connection failed; outstanding outcomes unknown')));
      ws.addEventListener('message', event => {
        if (closed) return;
        let frame;
        try { frame = JSON.parse(String(event.data)); }
        catch {
          // An uncorrelated frame cannot settle any outstanding request.
          if (!ready) fail(new TypeError('Invalid Room negotiation frame'));
          return;
        }
        if (!ready) {
          if (frame?.type !== 'ready' || frame.roomCommands !== 1) {
            return fail(new Error('Server does not support Room commands'));
          }
          clearTimeout(timer);
          ready = true;
          resolve(ws);
          return;
        }
        if (frame?.type !== 'roomResult' || typeof frame.requestId !== 'string') return;
        const call = this.pending.get(frame.requestId);
        if (!call) return; // A cancelled or timed-out call may still complete.
        const { op, status, data } = frame;
        if (call.op !== op || !Number.isInteger(status) || status < 200 || status > 599 ||
            !data || typeof data !== 'object' || (status >= 400 && !Object.hasOwn(data, 'detail'))) {
          call.reject(new TypeError('Invalid Room receipt; outcome unknown'));
        } else if (status >= 400) {
          const detail = typeof data?.detail === 'string' ? data.detail : JSON.stringify(data?.detail ?? data);
          call.reject(new APIError(status, detail, op, undefined, JSON.stringify(data)));
        } else if (status !== (['createRoom', 'createRoomSession', 'createRoomMessage'].includes(op) ? 201 : 200)) {
          call.reject(new TypeError('Unexpected Room receipt status; outcome unknown'));
        } else if (Array.isArray(data) !== ['getRoomEvents', 'listRoomGrants', 'listSessionGrants'].includes(op)) {
          call.reject(new TypeError('Invalid Room receipt data; outcome unknown'));
        } else call.resolve(data);
      });
    });
  }

  close() {
    this.discarded = true;
    void this.connection?.then(ws => ws.close(), () => {});
  }

  async call<T>(op: RoomOperation, params: Params = {}, signal?: AbortSignal): Promise<T> {
    if (this.discarded) throw new RoomCommandNotSentError();
    signal?.throwIfAborted();
    const requestId = String(++this.next);
    const payload = JSON.stringify({ type: 'roomCommand', requestId, op, ...params });
    const connection = this.connection ??= this.open();
    let ws: WebSocket;
    try { ws = await connection; }
    catch (error) {
      if (this.connection === connection) this.connection = undefined;
      if (this.discarded) throw new RoomCommandNotSentError();
      throw error;
    }
    // Even an already-ready connection yields to cleanup at the await above.
    if (this.discarded) throw new RoomCommandNotSentError();
    signal?.throwIfAborted();
    if (ws.readyState !== 1 || this.pending.size >= 128) throw new Error('Room command channel unavailable');
    return new Promise<T>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.pending.delete(requestId);
      };
      const abort = () => { done(); reject(signal?.reason); };
      const timer = setTimeout(() => {
        done();
        reject(new Error('Room command timed out; outcome unknown'));
      }, 30_000);
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(requestId, {
        op, resolve(value) { done(); resolve(value as T); }, reject(error) { done(); reject(error); },
      });
      try { ws.send(payload); }
      catch { done(); reject(new Error('Room command transmission failed; outcome unknown')); }
    });
  }
}
