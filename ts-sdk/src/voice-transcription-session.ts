/**
 * Voice transcription streaming session over /ws/voice/transcribe.
 *
 * This is intentionally separate from VoiceSession: TTS sends text and receives
 * audio chunks, while transcription sends audio and receives transcript events.
 */
import type NodeWebSocket from 'ws';
import { encodeBase64, VoiceStreamError } from './voice-session.js';
import { PcmTranscriptionTurn } from './pcm-transcription-turn.js';

export type VoiceTranscriptionSessionState = 'closed' | 'ready' | 'streaming' | 'committed';

export type TalkControlAction = 'supersede' | 'silence' | 'end' | 'discard';
export type TalkCause = 'host_dual_timeout' | 'app_quiet_end' | 'app_explicit_end' | 'model_admit';
export type TalkControlPosition = { streamId?: string; basisSeq?: number; cause?: 'app_quiet_end' | 'app_explicit_end'; recent?: readonly string[] };
/** Granular Turn event shapes. `TalkEvent` is the union consumers receive. */
export type TalkPosition = { streamId: string; seq: number };
export type TalkSealRequested = { type: 'talk.sealRequested'; event: 'talk.sealRequested'; streamId: string; basisSeq: number; action: 'silence' | 'end' };
export type TalkAssessment = TalkPosition & {
  type: 'talk.assessment';
  event: 'talk.assessment';
  phase: 'started' | 'finished' | 'failed' | 'superseded';
  route?: string;
  confidence?: number;
  rawRoute?: string;
  scope?: 'preview' | 'silence' | 'end';
  superseded?: boolean;
  reason?: string;
};
export type TalkUpdate = TalkPosition & {
  type: 'talk.update';
  event: 'talk.update';
  action: string;
  basisSeq?: number;
  segment?: number;
  text?: string;
  segments?: number;
  through?: string | null;
  turn_id?: string;
  recent?: string[];
  cause?: TalkCause;
  confidence?: number;
  language?: string;
  noSpeechProbability?: number;
};
export type TalkEditResult = TalkPosition & { type: 'talk.editResult'; event: 'talk.editResult'; status: 'stale' };
export type TalkSubmission = TalkPosition & {
  type: 'talk.submission';
  event: 'talk.submission';
  status: 'pending' | 'failed' | 'uncertain';
  cause?: TalkCause;
  stage?: 'awaiting_finals' | 'awaiting_commit';
  reason?: string;
  route?: string;
};
export type TalkOutcome = TalkPosition & {
  type: 'talk.outcome';
  event: 'talk.outcome';
  route: string;
  messageId?: string;
  committedSeq?: number;
  cause?: TalkCause;
  confidence?: number;
  rawRoute?: string;
  detail?: string;
};
export type TalkTerminal = TalkPosition & { type: 'talk.terminal'; event: 'talk.terminal'; messageId: string; committedSeq: number };
export type TalkTerminalStopped = TalkTerminal & { stopReason: string; error?: never };
export type TalkTerminalFailed = TalkTerminal & { error: 'native_turn_failed'; stopReason?: never };
export type TalkEvent = TalkSealRequested | TalkAssessment | TalkUpdate | TalkEditResult | TalkSubmission | TalkOutcome
  | TalkTerminalStopped | TalkTerminalFailed;

export interface VoiceTranscriptionSessionOptions extends TranscriptionStartOptions {
  /** Agents WS base, e.g. wss://api.agents.hypercli.com/ws */
  wsUrl: string;
  /** API key (hyper_api_...) or opaque access token. */
  credential: string;
  /** Per-request timeout in milliseconds (default 300 000). */
  timeoutMs?: number;
  /** Explicitly negotiate binary mono S16LE/16 kHz. Default: legacy encoded media. */
  protocol?: 1 | 2;
}

export interface TranscriptionStartOptions {
  /** Offer covered publisher boundaries; inspect coveredTalk after open() for acceptance. */
  coveredTalk?: boolean;
  sessionId?: string;
  agentId?: string;
  role?: 'publisher' | 'observer';
  language?: string;
  model?: string;
  responseFormat?: string;
  prompt?: string;
}

export interface VoiceTranscriptionAckEvent {
  type: 'ack';
  [key: string]: unknown;
}

export interface VoiceTranscriptDeltaEvent {
  type: 'transcript.delta';
  text: string;
  delta?: string;
  [key: string]: unknown;
}

export interface VoiceTranscriptFinalEvent {
  type: 'transcript.final';
  text: string;
  [key: string]: unknown;
}

export type VoiceTranscriptionEvent =
  | VoiceTranscriptionAckEvent
  | VoiceTranscriptDeltaEvent
  | VoiceTranscriptFinalEvent;

type NodeWebSocketConstructor = typeof NodeWebSocket;

type Message = Record<string, unknown> | null;

interface Waiter {
  resolve: (value: Message) => void;
  reject: (error: Error) => void;
}

async function loadNodeWebSocket(): Promise<NodeWebSocketConstructor> {
  const moduleName = 'ws';
  const mod = await import(moduleName);
  return (mod.default ?? mod) as NodeWebSocketConstructor;
}

function bytesFromAudio(audio: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(audio);
}

export class VoiceTranscriptionSession {
  state: VoiceTranscriptionSessionState = 'closed';

  private readonly wsUrl: string;
  private readonly credential: string;
  private readonly timeoutMs: number;
  private readonly transcriptionOptions: TranscriptionStartOptions;
  private readonly talkListeners = new Set<{ callback: (event: TalkEvent) => void; onError?: (error: VoiceStreamError) => void }>();
  private observerReady = false;
  private covered = false;
  private quietMs = 800;
  get quietWindowMs(): number { return this.quietMs; }
  private editFence = false;
  get supportsEditFence(): boolean { return this.covered && this.editFence; }
  get coveredTalk(): boolean { return this.covered; }
  private ws: WebSocket | NodeWebSocket | null = null;
  private messages: Message[] = [];
  private preReady: Message[] = [];
  private waiter: Waiter | null = null;
  private closeError: Error | null = null;
  private readonly protocol: 1 | 2;
  private turn?: PcmTranscriptionTurn;
  private readonly usedIds = new Set<string>();
  private readonly owners = new Map<string, string>(); // local turn_id -> streamId, bounded by usedIds
  private readonly checkpoints = new Map<string, number>(); // -1 permanently retires the stream in this era
  private opening?: Promise<this>;
  private generation = 0;

  constructor(options: VoiceTranscriptionSessionOptions) {
    this.wsUrl = options.wsUrl.replace(/\/+$/, '');
    this.credential = options.credential;
    this.timeoutMs = options.timeoutMs ?? 300_000;
    this.protocol = options.protocol ?? (options.role === 'publisher' ? 2 : 1);
    if (options.role === 'publisher' && this.protocol !== 2) throw new Error('Talk publisher requires protocol 2');
    const { sessionId, agentId, role } = options;
    if (options.coveredTalk && role !== 'publisher') throw new Error('Covered Talk requires a publisher binding');
    if ([sessionId, agentId, role].some(value => value !== undefined) &&
        (!sessionId || !agentId || (role !== 'publisher' && role !== 'observer'))) {
      throw new Error('A talk binding requires sessionId, agentId and a publisher or observer role');
    }
    this.transcriptionOptions = {
      sessionId, agentId, role, coveredTalk: options.coveredTalk,
      language: options.language,
      model: options.model,
      responseFormat: options.responseFormat,
      prompt: options.prompt,
    };
  }

  open(): Promise<this> {
    if (this.opening) return this.opening;
    if (this.ws && this.state !== 'closed') return Promise.resolve(this);
    const generation = ++this.generation;
    const opening = this.connect(generation).finally(() => {
      if (this.opening === opening) this.opening = undefined;
    });
    this.opening = opening;
    return opening;
  }

  private async connect(generation: number): Promise<this> {
    if (this.ws) return this;
    this.closeError = null;
    this.messages = [];
    this.preReady = [];
    this.observerReady = false;
    this.usedIds.clear();
    this.owners.clear(); this.checkpoints.clear();
    this.turn = undefined;
    const isNode = typeof process !== 'undefined' && typeof process.versions?.node === 'string';
    const useBrowserSocket = !isNode && 'localStorage' in globalThis && typeof WebSocket !== 'undefined';

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        if (this.protocol === 2) timer = setTimeout(() => reject(new VoiceStreamError('timeout', 'PCM connection timed out')), this.timeoutMs);
        if (useBrowserSocket) {
          const url = this.connectionUrl();
          const ws = new WebSocket(url);
          this.ws = ws;
          ws.onopen = () => resolve();
          ws.onmessage = (event: { data?: unknown }) => { if (this.ws === ws) this.enqueue(String(event.data ?? '')); };
          ws.onerror = () => reject(new Error('voice transcription WS connection failed'));
          ws.onclose = (event: { code?: number; reason?: string }) =>
            this.ws === ws && this.handleClose(event.code ?? 1006, String(event.reason ?? ''));
          return;
        }
        loadNodeWebSocket()
          .then((NodeSocket) => {
            if (this.generation !== generation) throw new Error('Connection was closed');
            const ws = new NodeSocket(this.connectionUrl(), {
              headers: { Authorization: `Bearer ${this.credential}` },
              ...(this.protocol === 2 && { maxPayload: 262144 }),
            });
            this.ws = ws;
            ws.on('open', () => resolve());
            ws.on('message', (data: NodeWebSocket.RawData) =>
              this.ws === ws && this.enqueue(typeof data === 'string' ? data : data.toString()));
            ws.on('error', (error: Error) => reject(error));
            ws.on('close', (code: number, reason: Buffer) =>
              this.ws === ws && this.handleClose(code ?? 1006, reason?.toString() ?? ''));
          })
          .catch(() => reject(new Error('WebSocket is not available in this environment')));
      });
      clearTimeout(timer);
      if (this.generation !== generation) throw new Error('Connection was closed');
      await this.waitForReady();
      this.messages = this.preReady.concat(this.messages);
      this.preReady = [];
      if (this.generation !== generation) throw new Error('Connection was closed');
    } catch (error) {
      if (this.generation === generation) this.close();
      throw error;
    } finally { clearTimeout(timer); }
    this.state = 'ready';
    return this;
  }

  close(): void {
    const ws = this.ws;
    this.generation++;
    this.opening = undefined;
    this.handleClose(1000, 'client closed');
    if (ws) {
      try {
        ws.close();
      } catch {
        // already closed
      }
    }
  }

  sendAudio(audio: Uint8Array | ArrayBuffer): void {
    this.requireLegacy();
    if (!this.ws) throw new Error('Session is not connected');
    this.ws.send(bytesFromAudio(audio));
    this.state = 'streaming';
  }

  sendBase64Audio(audio: string | Uint8Array | ArrayBuffer): void {
    this.requireLegacy();
    this.sendJson({
      event: 'audio',
      audio: typeof audio === 'string' ? audio : encodeBase64(audio),
    });
    this.state = 'streaming';
  }

  commit(): void {
    this.requireLegacy();
    this.sendJson({ event: 'commit' });
    this.state = 'committed';
  }

  private requireLegacy(): void {
    if (this.transcriptionOptions.role === 'observer') throw new Error('Observers cannot send audio');
    if (this.protocol === 2) throw new Error('Use startTurn/sendPcmFrame/commitTurn for protocol 2');
    if (this.state === 'committed') throw new Error('Await the previous transcript or close the connection');
  }

  /** Starts one explicitly correlated PCM turn; IDs must be unique on this socket. */
  async startTurn(turnId: string): Promise<void> {
    if (this.transcriptionOptions.role === 'observer') throw new Error('Observers cannot start turns');
    if (this.protocol !== 2 || !this.ws || this.state !== 'ready' || (this.turn && this.turn.phase !== 'ended')) {
      throw new Error('No ready protocol 2 session');
    }
    if (typeof turnId !== 'string' || !turnId || [...turnId].length > 128 || this.usedIds.has(turnId)) throw new Error('Invalid or reused turn ID');
    if (this.usedIds.size >= 256) throw new Error('Reconnect before starting more PCM turns');
    this.usedIds.add(turnId);
    const turn = new PcmTranscriptionTurn(turnId, this.timeoutMs, error => this.failPcm(error), this.turn?.sealedId);
    this.turn = turn;
    this.sendPcm({ event: 'start', turn_id: turnId, format: 'pcm_s16le', sample_rate: 16000, channels: 1, frame_ms: 20 });
    await turn.started();
    this.state = 'streaming';
  }

  private pcmTurn(expectedId?: string): PcmTranscriptionTurn {
    if (!this.turn) throw new Error('Start a PCM turn first');
    if (expectedId !== undefined && this.turn.id !== expectedId) throw new Error('Stale PCM turn');
    return this.turn;
  }

  /** Await writes serially; a short, even-sized tail is valid only as the last frame. */
  async sendPcmFrame(audio: Uint8Array | ArrayBuffer, turnId?: string): Promise<void> {
    await this.pcmTurn(turnId).write(audio, bytes => this.sendPcm(bytes));
  }

  async commitTurn(turnId?: string): Promise<void> {
    this.pcmTurn(turnId).commit(message => this.sendPcm(message));
    this.state = 'committed';
  }

  async abortTurn(turnId?: string): Promise<void> {
    await this.pcmTurn(turnId).abort(message => this.sendPcm(message));
  }

  private sendPcm(message: Record<string, unknown> | Uint8Array<ArrayBuffer>): void {
    try {
      if (!this.ws || this.ws.readyState !== 1) throw new Error('PCM socket is closed');
      this.ws.send(message instanceof Uint8Array ? message : JSON.stringify(message));
    } catch (error) { this.failPcm(error as Error); throw error; }
  }

  private failPcm(error: Error): void {
    this.turn?.fail(error);
    this.close();
  }

  events(turnId?: string): AsyncGenerator<VoiceTranscriptionEvent, void, undefined> {
    if (this.transcriptionOptions.role === 'observer') throw new Error('Observers receive talk events only');
    if (this.protocol !== 2) return this.legacyEvents();
    return this.pcmTurn(turnId).events();
  }

  private async *legacyEvents(): AsyncGenerator<VoiceTranscriptionEvent, void, undefined> {
    if (!this.ws || this.state === 'closed') {
      throw new Error("Session is not connected; call open() first");
    }
    const ws = this.ws;
    let complete = false;
    try {
      const deadline = Date.now() + this.timeoutMs;
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new VoiceStreamError('timeout', `voice transcription stream timed out after ${this.timeoutMs}ms`);
        }
        const message = await this.nextMessage(remaining);
        if (!message) continue;
        if (message.type === 'error') {
          throw new VoiceStreamError(String(message.code ?? ''), String(message.detail ?? message.message ?? ''));
        }
        if (message.type === 'ack') {
          yield message as unknown as VoiceTranscriptionAckEvent;
          continue;
        }
        if (message.type === 'transcript.delta') {
          yield { ...message, type: 'transcript.delta', text: String(message.text ?? ''), delta: String(message.delta ?? '') };
          continue;
        }
        if (message.type === 'transcript.final') {
          complete = true;
          this.state = this.ws ? 'ready' : 'closed';
          yield { ...message, type: 'transcript.final', text: String(message.text ?? '') };
          return;
        }
      }
    } finally {
      if (!complete && this.ws === ws) this.close(); // Untagged v1 replies cannot be safely reused.
    }
  }

  async *transcribe(
    audio: Uint8Array | ArrayBuffer | string,
    options: { base64?: boolean } = {},
  ): AsyncGenerator<VoiceTranscriptionEvent, void, undefined> {
    if (typeof audio === 'string' || options.base64) {
      this.sendBase64Audio(audio);
    } else {
      this.sendAudio(audio);
    }
    this.commit();
    yield* this.events();
  }

  private sendJson(message: Record<string, unknown>): void {
    if (!this.ws) throw new Error('Session is not connected');
    const body = Object.fromEntries(Object.entries(message).filter(([, value]) => value !== undefined));
    this.ws.send(JSON.stringify(body));
  }

  /** Subscribe before open() to receive updates sent immediately after readiness. */
  onTalkEvent(callback: (event: TalkEvent) => void, onError?: (error: VoiceStreamError) => void): () => void {
    const listener = { callback, onError };
    this.talkListeners.add(listener);
    return () => this.talkListeners.delete(listener);
  }

  sendTalkControl(action: TalkControlAction, through?: string, position: TalkControlPosition = {}): void {
    if (this.transcriptionOptions.role !== 'publisher' || this.state === 'closed') throw new Error('A connected publisher is required');
    if (!['supersede', 'silence', 'end', 'discard'].includes(action)) throw new Error('Invalid talk control action');
    const { streamId, basisSeq, cause, recent } = position;
    if (recent !== undefined && ((action !== 'silence' && action !== 'end') || !Array.isArray(recent) || recent.length > 2 ||
        recent.some(text => typeof text !== 'string' || new TextEncoder().encode(text).length > 2500))) throw new Error('Invalid Talk context');
    if (!this.covered && [streamId, basisSeq, cause].some(v => v !== undefined)) throw new Error('Covered Talk was not negotiated');
    if (basisSeq !== undefined && (!streamId || !Number.isSafeInteger(basisSeq) || basisSeq < 1)) throw new Error('Invalid seal request position');
    const edit = action === 'discard' && (streamId !== undefined || basisSeq !== undefined);
    if (edit && (!this.supportsEditFence || !streamId || basisSeq === undefined)) throw new Error('A negotiated Talk edit fence and exact position are required');
    const owner = through && this.owners.get(through);
    if (this.covered && (action === 'end' || action === 'silence') && (!through || through !== this.turn?.sealedId ||
        (owner && this.checkpoints.get(owner) === -1) || (streamId && (this.checkpoints.get(streamId) === -1 || owner && owner !== streamId)))) {
      throw new Error('Boundary requires the latest sealed PCM turn');
    }
    if (!edit && (action === 'discard' || action === 'supersede')) this.turn?.invalidateCoverage(action === 'discard');
    this.sendJson({ event: 'talk.control', action, through, streamId, basisSeq, cause, recent });
  }

  private connectionUrl(): string {
    const params = new URLSearchParams({ token: this.credential });
    const { sessionId, agentId, role } = this.transcriptionOptions;
    if (sessionId && agentId && role) {
      params.set('session_id', sessionId);
      params.set('agent_id', agentId);
      params.set('role', role);
    }
    if (this.protocol === 2) params.set('protocol', '2');
    if (this.transcriptionOptions.coveredTalk) params.set('talkFsm', '2');
    if (this.transcriptionOptions.language) params.set('language', this.transcriptionOptions.language);
    if (this.transcriptionOptions.model) params.set('model', this.transcriptionOptions.model);
    if (this.transcriptionOptions.responseFormat) params.set('response_format', this.transcriptionOptions.responseFormat);
    if (this.transcriptionOptions.prompt) params.set('prompt', this.transcriptionOptions.prompt);
    return `${this.wsUrl}/voice/transcribe?${params.toString()}`;
  }

  private observeCoverage(event: TalkEvent): void {
    if (!this.covered || (event.type !== 'talk.update' && event.type !== 'talk.sealRequested')) return;
    const stream = event.streamId, seq = event.type === 'talk.update' ? event.seq : event.basisSeq;
    if (!stream || !Number.isSafeInteger(seq) || seq < 1) return;
    const last = this.checkpoints.get(stream);
    if (last === -1 || (last !== undefined && seq < last)) return;
    if (last === undefined && this.checkpoints.size >= 256) throw new VoiceStreamError('overflow','Talk stream limit');
    const id = event.type === 'talk.update' ? event.turn_id ?? event.through : this.turn?.coverageCandidate;
    if (id && this.usedIds.has(id) && !this.owners.has(id)) this.owners.set(id,stream);
    if (event.type === 'talk.update' && event.action === 'discard' && seq !== last) {
      this.checkpoints.set(stream,-1);
      for (const [take, owner] of this.owners) if (owner === stream) this.turn?.retireSeal(take);
    } else this.checkpoints.set(stream,seq);
  }

  private async waitForReady(): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new VoiceStreamError('timeout', `voice transcription stream timed out after ${this.timeoutMs}ms`);
      }
      const message = await this.nextMessage(remaining);
      if (!message) continue;
      if (this.transcriptionOptions.role === 'observer' && message.type === 'talk.ready') return;
      if (this.transcriptionOptions.role === 'observer' && message.type === 'ready') {
        throw new VoiceStreamError('bad-frame', 'Expected talk.ready for observer');
      }
      if (this.transcriptionOptions.role !== 'observer' && message.type === 'ready') {
        if (this.protocol === 2 && (message.protocol !== 2 || !Array.isArray(message.formats) ||
            !message.formats.includes('pcm_s16le') || message.results !== 'post_commit')) {
          throw new VoiceStreamError('unsupported_protocol', 'Worker did not confirm PCM protocol 2');
        }
        this.covered = !!this.transcriptionOptions.coveredTalk && message.talkFsm === 2;
        const window = this.covered ? message.quietWindowMs ?? 800 : 800;
        if (typeof window !== 'number' || !Number.isInteger(window) || window < 1 || window > 60000) {
          throw new VoiceStreamError('bad-frame', 'Invalid Talk quiet window');
        }
        this.quietMs = window;
        this.editFence = message.editFence === true;
        return;
      }
      if (message.type === 'error') {
        throw new VoiceStreamError(String(message.code ?? ''), String(message.detail ?? message.message ?? ''));
      }
      if (this.protocol === 2) throw new VoiceStreamError('bad-frame', 'Expected protocol 2 ready');
      // Queue pre-ready legacy messages separately to avoid reading the same one again.
      this.preReady.push(message);
    }
  }

  private parseMessage(raw: string): Record<string, unknown> | null {
    try {
      const message = JSON.parse(raw) as Record<string, unknown>;
      if (message.type === undefined && typeof message.event === 'string') {
        message.type = message.event;
      }
      if (message.type !== 'talk.terminal' && message.detail === undefined && typeof message.error === 'string') {
        message.detail = message.error;
      }
      return message;
    } catch {
      return null;
    }
  }

  private enqueue(raw: string): void {
    if (this.protocol === 2 && raw.length > 262144) return this.failPcm(new VoiceStreamError('overflow', 'PCM event too large'));
    const msg = this.parseMessage(raw);
    if (this.transcriptionOptions.role) {
      if (this.transcriptionOptions.role === 'observer') {
        if (this.observerReady && msg?.type === 'error') {
          const error = new VoiceStreamError(String(msg.code ?? ''), String(msg.detail ?? msg.message ?? ''));
          for (const { onError } of this.talkListeners) {
            try { onError?.(error); } catch (e) { console.error('onTalkEvent error listener threw', e); }
          }
          return;
        }
        if (msg?.type === 'talk.ready') this.observerReady = true;
      }
      const privateEvent = msg?.type === 'talk.editResult' || msg?.type === 'talk.terminal' || msg?.type === 'talk.sealRequested' || msg?.type === 'talk.submission';
      if (privateEvent && this.transcriptionOptions.role !== 'publisher') return;
      if (msg && (msg.type === 'talk.update' || msg.type === 'talk.outcome' || msg.type === 'talk.assessment' || privateEvent)) {
        const event = { ...msg, event: msg.type } as TalkEvent;
        try { this.observeCoverage(event); } catch (error) { return this.failPcm(error as Error); }
        for (const { callback } of this.talkListeners) {
          try { callback(event); } catch (error) { console.error('onTalkEvent listener threw', error); }
        }
        return;
      }
      if (this.transcriptionOptions.role === 'observer' && this.state !== 'closed') return;
    }
    if (this.protocol === 2) {
      if (this.state !== 'closed') {
        if (!msg || typeof msg.turn_id !== 'string') {
          return this.failPcm(new VoiceStreamError(String(msg?.code ?? 'bad-frame'), String(msg?.detail ?? 'Expected correlated PCM event')));
        }
        if (this.turn && msg.turn_id === this.turn.id) {
          this.turn.receive(msg);
          if (this.ws && this.turn.phase === 'ended') this.state = 'ready';
        }
        return;
      }
      if (this.messages.length >= 2) return this.failPcm(new VoiceStreamError('bad-frame', 'Unexpected events before ready'));
    }
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.resolve(msg);
      return;
    }
    this.messages.push(msg);
  }

  private handleClose(code: number, reason: string): void {
    this.covered = false;
    const notify = this.transcriptionOptions.role && this.state !== 'closed';
    this.ws = null;
    this.state = 'closed';
    this.closeError = new Error(`voice transcription WS closed (${code}): ${reason || 'connection closed'}`);
    this.turn?.fail(this.closeError);
    if (notify) this.notifyTalkDisconnect();
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.reject(this.closeError);
    }
  }

  private notifyTalkDisconnect(): void {
    for (const { onError } of this.talkListeners) {
      try { onError?.(new VoiceStreamError('closed', 'Talk connection closed')); } catch { /* isolate listeners */ }
    }
  }

  private nextMessage(timeoutMs: number): Promise<Message> {
    const queued = this.messages.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (!this.ws) return Promise.reject(this.closeError ?? new Error('Session is not connected'));
    return new Promise<Message>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new VoiceStreamError('timeout', `no message within ${Math.round(timeoutMs)}ms`));
      }, timeoutMs);
      this.waiter = {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
  }
}
