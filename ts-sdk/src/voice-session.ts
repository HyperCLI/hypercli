/**
 * Voice streaming session over the /ws/voice WebSocket.
 *
 * The server owns text chunking; a session receives an ordered stream of
 * audio chunks. One request at a time: idle → rendering → receiving → idle.
 * Works in both Node (`ws` package, Authorization header) and the browser
 * (global WebSocket, `?token=` query — browsers cannot set WS headers).
 * Generation defaults to PCM, automatically requesting incremental delivery
 * when chunked. Request an encoded format explicitly for file output.
 */
import type NodeWebSocket from 'ws';

export type VoiceSessionState = 'closed' | 'idle' | 'rendering' | 'receiving';

export interface VoiceAudioMetadata {
  format?: string;
  contentType?: string;
  sampleRate?: number;
  channels?: number;
  sampleFormat?: string;
  bytesPerSample?: number;
}

export interface VoiceChunkEvent {
  requestId: string;
  index: number;
  /** null only for explicitly negotiated incremental PCM; DONE carries the count. */
  total: number | null;
  audio: Uint8Array;
  final: boolean;
  metadata?: VoiceAudioMetadata;
}

export interface VoiceSessionOptions {
  /** Agents WS base, e.g. wss://api.agents.hypercli.com/ws */
  wsUrl: string;
  /** API key (hyper_api_...) or opaque access token. */
  credential: string;
  /** Per-request timeout in milliseconds (default 300 000). */
  timeoutMs?: number;
}

export interface CloneSpeakOptions {
  streamMode?: 'incremental_pcm';
  text: string;
  refAudio: Uint8Array | ArrayBuffer;
  language?: string;
  xVectorOnly?: boolean;
  format?: string;
  chunks?: boolean;
  requestId?: string;
}

export class VoiceStreamError extends Error {
  constructor(
    public readonly code: string,
    public readonly detail: string,
  ) {
    super(`voice stream error ${code}: ${detail}`);
    this.name = 'VoiceStreamError';
  }
}

export function encodeBase64(bytes: Uint8Array | ArrayBuffer): string {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(data).toString('base64');
  }
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < data.length; i += CHUNK) {
    binary += String.fromCharCode(...data.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function randomRequestId(): string {
  return Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
}

function positiveNumber(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function stringValue(value: unknown): string | undefined {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || undefined;
}

function metadataFromStartFrame(message: Record<string, unknown>): VoiceAudioMetadata {
  const metadata = {
    format: stringValue(message.format),
    contentType: stringValue(message.content_type) ?? stringValue(message.contentType),
    sampleRate: positiveNumber(message.sample_rate ?? message.sampleRate),
    channels: positiveNumber(message.channels),
    sampleFormat: stringValue(message.sample_format) ?? stringValue(message.sampleFormat),
    bytesPerSample: positiveNumber(message.bytes_per_sample ?? message.bytesPerSample),
  };
  return Object.fromEntries(
    Object.entries(metadata).filter((entry): entry is [keyof VoiceAudioMetadata, string | number] => entry[1] !== undefined),
  );
}

interface Waiter {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface OpenAttempt {
  promise: Promise<void>;
  reject: (error: Error) => void;
  socket: WebSocket | NodeWebSocket | null;
  settled: boolean;
  closed: boolean;
  closeCalled: boolean;
  opened: boolean;
  messages: unknown[];
  waiter: Waiter | null;
  closeError: Error | null;
}

type NodeWebSocketConstructor = typeof NodeWebSocket;

async function loadNodeWebSocket(): Promise<NodeWebSocketConstructor> {
  const moduleName = 'ws';
  const mod = await import(moduleName);
  return (mod.default ?? mod) as NodeWebSocketConstructor;
}

export class VoiceSession {
  state: VoiceSessionState = 'closed';

  private readonly wsUrl: string;
  private readonly credential: string;
  private readonly timeoutMs: number;
  private ws: WebSocket | NodeWebSocket | null = null;
  private opening: OpenAttempt | null = null;
  private failedOpen: OpenAttempt | null = null;
  private permanentlyClosed = false;

  constructor(options: VoiceSessionOptions) {
    this.wsUrl = options.wsUrl.replace(/\/+$/, '');
    this.credential = options.credential;
    this.timeoutMs = options.timeoutMs ?? 300_000;
  }

  async open(): Promise<this> {
    if (this.ws && this.opening?.opened) return this;
    if (this.permanentlyClosed) {
      throw new VoiceStreamError('closed', 'session closed while opening');
    }
    if (this.opening && !this.opening.closed) {
      const attempt = this.opening;
      await attempt.promise;
      if (attempt.closed || this.permanentlyClosed || this.ws !== attempt.socket) {
        throw new VoiceStreamError('closed', 'session closed while opening');
      }
      return this;
    }

    let resolveOpen!: () => void;
    let rejectOpen!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveOpen = resolve;
      rejectOpen = reject;
    });
    const attempt: OpenAttempt = {
      promise, reject: rejectOpen, socket: null, settled: false, closed: false, closeCalled: false, opened: false,
      messages: [], waiter: null, closeError: null,
    };
    this.opening = attempt;
    this.failedOpen = null;
    void this.connect(attempt, resolveOpen).catch((error: unknown) => {
      this.failOpen(attempt, error instanceof Error ? error : new Error(String(error)));
    });

    await promise;
    if (attempt.closed || this.permanentlyClosed || !this.ws) {
      throw new VoiceStreamError('closed', 'session closed while opening');
    }
    this.state = 'idle';
    return this;
  }

  private async connect(attempt: OpenAttempt, resolveOpen: () => void): Promise<void> {
    const useBrowserSocket = 'localStorage' in globalThis && typeof WebSocket !== 'undefined';
    const current = (ws: WebSocket | NodeWebSocket) =>
      !attempt.closed && !this.permanentlyClosed && this.opening === attempt && this.ws === ws;
    const attach = (ws: WebSocket | NodeWebSocket): boolean => {
      attempt.socket = ws;
      if (attempt.closed || this.permanentlyClosed || this.opening !== attempt) {
        this.closeAttemptSocket(attempt);
        return false;
      }
      this.ws = ws;
      return true;
    };

    if (useBrowserSocket) {
      let ws: WebSocket;
      try {
        // Browsers cannot set WS headers — credential rides the token query param.
        const url = `${this.wsUrl}/voice?token=${encodeURIComponent(this.credential)}`;
        ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';
      } catch (error) {
        throw error;
      }
      ws.onopen = () => {
        if (!current(ws)) { this.closeAttemptSocket(attempt); return; }
        attempt.opened = true;
        attempt.settled = true;
        resolveOpen();
      };
      ws.onmessage = (event: { data?: unknown }) => {
        if (current(ws)) this.enqueue(attempt, event.data ?? '');
      };
      ws.onerror = () => {
        if (current(ws) && !attempt.opened) this.failOpen(attempt, new Error('voice WS connection failed'));
      };
      ws.onclose = (event: { code?: number; reason?: string }) => {
        // A retired attempt keeps its own close event for any outstanding reader.
        if (this.opening !== attempt && this.failedOpen !== attempt) return;
        if (attempt.socket !== ws || (!attempt.opened && !current(ws) && this.failedOpen !== attempt)) return;
        if (!attempt.opened) {
          this.failOpen(attempt, new Error('voice WS connection failed'));
          return;
        }
        this.handleClose(attempt, event.code ?? 1000, String(event.reason ?? ''));
      };
      attach(ws);
    } else {
      loadNodeWebSocket()
        .then((NodeSocket) => {
          // Send the credential as both ?token= and an Authorization: Bearer
          // header so either server-side probe shape accepts the session.
          const ws = new NodeSocket(`${this.wsUrl}/voice?token=${encodeURIComponent(this.credential)}`, {
            headers: { Authorization: `Bearer ${this.credential}` },
          });
          ws.on('open', () => {
            if (!current(ws)) { this.closeAttemptSocket(attempt); return; }
            attempt.opened = true;
            attempt.settled = true;
            resolveOpen();
          });
          ws.on('message', (data: NodeWebSocket.RawData, isBinary: boolean) => {
            if (current(ws)) this.enqueue(attempt, isBinary ? data : textFromRaw(data));
          });
          ws.on('error', (error: Error) => {
            if (current(ws) && !attempt.opened) this.failOpen(attempt, error);
          });
          ws.on('close', (code: number, reason: Buffer) => {
            if (this.opening !== attempt && this.failedOpen !== attempt) return;
            if (attempt.socket !== ws || (!attempt.opened && !current(ws) && this.failedOpen !== attempt)) return;
            if (!attempt.opened) {
              this.failOpen(attempt, new Error('voice WS connection failed'));
              return;
            }
            this.handleClose(attempt, code ?? 1000, reason?.toString() ?? '');
          });
          attach(ws);
        })
        .catch(() => {
          if (!attempt.closed) this.failOpen(attempt, new Error('WebSocket is not available in this environment'));
        });
    }
  }

  close(): void {
    this.state = 'closed';
    const ws = this.ws;
    this.ws = null;
    const attempt = this.opening ?? this.failedOpen;
    if (attempt) {
      if (!attempt.opened && !attempt.settled) {
        this.permanentlyClosed = true;
        attempt.settled = true;
        attempt.reject(new VoiceStreamError('closed', 'session closed while opening'));
      }
      attempt.closed = true;
      this.settleAttemptClose(attempt, 1000, 'connection closed');
      this.closeAttemptSocket(attempt);
    }
    if (ws && ws !== attempt?.socket) {
      try {
        ws.close();
      } catch {
        // already closed
      }
    }
  }

  private closeAttemptSocket(attempt: OpenAttempt): void {
    if (attempt.closeCalled || !attempt.socket) return;
    attempt.closeCalled = true;
    try {
      attempt.socket.close();
    } catch {
      // already closed
    }
  }

  private failOpen(attempt: OpenAttempt, error: Error): void {
    attempt.settled = true;
    attempt.reject(error);
    this.retireFailedOpen(attempt);
  }

  private retireFailedOpen(attempt: OpenAttempt): void {
    attempt.closed = true;
    if (this.opening === attempt) this.opening = null;
    if (this.ws === attempt.socket) this.ws = null;
    this.failedOpen = attempt;
  }

  private settleAttemptClose(attempt: OpenAttempt, code: number, reason: string): void {
    attempt.closeError = new Error(`voice WS closed (${code}): ${reason || 'connection closed'}`);
    if (attempt.waiter) {
      const waiter = attempt.waiter;
      attempt.waiter = null;
      waiter.reject(attempt.closeError);
    }
  }

  async cancel(requestId: string): Promise<void> {
    this.send(this.opening, { type: 'cancel', request_id: requestId });
  }

  /** Speak text in a voice cloned from reference audio. */
  async *speakClone(options: CloneSpeakOptions): AsyncGenerator<VoiceChunkEvent, void, undefined> {
    yield* this.runSpeak(
      'clone',
      {
        text: options.text,
        ref_audio_base64: encodeBase64(options.refAudio),
        language: options.language ?? 'auto',
        x_vector_only: options.xVectorOnly ?? true,
      },
      options,
    );
  }

  private async *runSpeak(
    op: string,
    body: Record<string, unknown>,
    options: { format?: string; chunks?: boolean; requestId?: string; streamMode?: 'incremental_pcm' },
  ): AsyncGenerator<VoiceChunkEvent, void, undefined> {
    if (!this.ws || this.state === 'closed' || !this.opening?.opened) {
      throw new Error("Session is not connected; call open() first");
    }
    if (this.state !== 'idle') {
      throw new Error(`Session is ${this.state}; one request at a time`);
    }
    const attempt = this.opening;

    const format = options.format ?? 'pcm';
    const streamMode = options.streamMode
      ?? (format === 'pcm' && options.chunks !== false ? 'incremental_pcm' : undefined);
    const requestId = options.requestId ?? randomRequestId();
    const deadline = Date.now() + this.timeoutMs;
    this.state = 'rendering';
    let finished = false;
    try {
      this.send(attempt, {
        type: 'speak',
        request_id: requestId,
        op,
        format,
        chunks: options.chunks ?? true,
        ...(streamMode ? { stream_mode: streamMode } : {}),
        ...body,
      });

      let expectedSeq = 0;
      let receivedChunks = 0;
      let sawFinal = false;
      let metadata: VoiceAudioMetadata | undefined;
      let incremental = false;
      let unknownTotal = false;

      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new VoiceStreamError('timeout', `voice stream timed out after ${this.timeoutMs}ms`);
        }
        const raw = await this.nextMessage(attempt, remaining);
        if (typeof raw !== 'string' && !isTextBuffer(raw)) {
          throw new VoiceStreamError('protocol', 'Unexpected binary frame without audio header');
        }
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(textFromRaw(raw)) as Record<string, unknown>;
        } catch {
          throw new VoiceStreamError('protocol', 'Expected JSON control frame');
        }
        const rid = String(message.request_id ?? '');
        if (rid !== '' && rid !== requestId) continue;

        switch (message.type) {
          case 'start':
            metadata = metadataFromStartFrame(message);
            incremental = streamMode === 'incremental_pcm' && message.stream_mode === 'incremental_pcm'
              && format === 'pcm' && message.format === 'pcm' && options.chunks !== false;
            break;
          case 'audio': {
            if (!incremental && message.total === null) {
              throw new VoiceStreamError('protocol', 'Unknown audio total was not negotiated');
            }
            if (sawFinal) {
              throw new VoiceStreamError('protocol', 'Audio frame received after final chunk');
            }
            const seq = Number(message.seq ?? -1);
            if (seq !== expectedSeq) {
              throw new VoiceStreamError('protocol', `Unexpected audio sequence: expected ${expectedSeq}, got ${seq}`);
            }
            const audio = await this.readAudioPayload(attempt, message, deadline);
            const total = incremental && message.total == null ? null : Number(message.total ?? 1);
            const final = Boolean(message.final);
            if (total !== null && (!Number.isSafeInteger(total) || total < 1 || seq >= total)) {
              throw new VoiceStreamError('protocol', `Invalid audio total ${total} for sequence ${seq}`);
            }
            unknownTotal ||= total === null;
            expectedSeq += 1;
            receivedChunks += 1;
            sawFinal = final;
            this.state = 'receiving';
            yield {
              requestId,
              index: seq,
              total,
              audio,
              final,
              metadata,
            };
            break;
          }
          case 'done':
            if (incremental && !Number.isSafeInteger(message.total_chunks)) {
              throw new VoiceStreamError('protocol', 'Unknown audio total requires exact DONE total_chunks');
            }
            if (message.total_chunks !== undefined && Number(message.total_chunks) !== receivedChunks) {
              throw new VoiceStreamError('protocol', `Done chunk count mismatch: expected ${receivedChunks}, got ${String(message.total_chunks)}`);
            }
            if (message.chunks !== undefined && Number(message.chunks) !== receivedChunks) {
              throw new VoiceStreamError('protocol', `Done chunk count mismatch: expected ${receivedChunks}, got ${String(message.chunks)}`);
            }
            if (receivedChunks > 0 && !sawFinal && !unknownTotal) {
              throw new VoiceStreamError('protocol', 'Done received before final audio chunk');
            }
            finished = true;
            return;
          case 'error':
            finished = true;
            throw new VoiceStreamError(String(message.code ?? ''), String(message.detail ?? ''));
          default:
            break;
        }
      }
    } catch (error) {
      if (!finished && this.opening === attempt && !attempt.closed) {
        // Protocol/transport failures may leave us between a header and payload.
        // Preserve the original error, but never reuse an ambiguous stream.
        try { this.send(attempt, { type: 'cancel', request_id: requestId }); } catch { /* socket may be gone */ }
        this.close();
      }
      throw error;
    } finally {
      if (!finished && this.opening === attempt && !attempt.closed) {
        // Iterator return is at a yield boundary. Retain ownership until the
        // server settles cancellation, including any already-sent audio pairs.
        try {
          this.send(attempt, { type: 'cancel', request_id: requestId });
          await this.drainCancelledRequest(attempt, requestId, deadline);
        } catch (error) {
          if (this.opening === attempt && !attempt.closed) this.close();
          throw error;
        }
      }
      if (this.opening === attempt) this.state = this.ws === attempt.socket && !attempt.closed ? 'idle' : 'closed';
    }
  }

  private async readAudioPayload(attempt: OpenAttempt, message: Record<string, unknown>, deadline: number): Promise<Uint8Array> {
    const expected = Number(message.bytes ?? -1);
    if (!Number.isSafeInteger(expected) || expected < 0) {
      throw new VoiceStreamError('protocol', 'Audio header has invalid byte length');
    }
    const audio = bytesFromRaw(await this.nextMessage(attempt, Math.max(0, deadline - Date.now())));
    if (audio.length !== expected) {
      throw new VoiceStreamError('protocol', `Audio payload length mismatch: expected ${expected}, got ${audio.length}`);
    }
    return audio;
  }

  private async drainCancelledRequest(attempt: OpenAttempt, requestId: string, deadline: number): Promise<void> {
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new VoiceStreamError('timeout', `voice stream timed out after ${this.timeoutMs}ms`);
      }
      const raw = await this.nextMessage(attempt, remaining);
      let message: Record<string, unknown>;
      try {
        if (typeof raw !== 'string' && !isTextBuffer(raw)) throw new Error();
        message = JSON.parse(textFromRaw(raw)) as Record<string, unknown>;
      } catch {
        throw new VoiceStreamError('protocol', 'Expected JSON control frame during cancellation');
      }
      if (message.type === 'audio') {
        await this.readAudioPayload(attempt, message, deadline);
      } else if ((!message.request_id || message.request_id === requestId)
        && (message.type === 'error' || message.type === 'done')) {
        return;
      }
    }
  }

  private send(attempt: OpenAttempt | null, message: Record<string, unknown>): void {
    if (!attempt?.opened || attempt.closed || this.opening !== attempt || this.ws !== attempt.socket || !attempt.socket) {
      throw new Error('Session is not connected');
    }
    attempt.socket.send(JSON.stringify(message));
  }

  private enqueue(attempt: OpenAttempt, raw: unknown): void {
    if (attempt.waiter) {
      const waiter = attempt.waiter;
      attempt.waiter = null;
      waiter.resolve(raw);
      return;
    }
    attempt.messages.push(raw);
  }

  private handleClose(attempt: OpenAttempt, code: number, reason: string): void {
    if (this.opening === attempt) {
      this.opening = null;
      this.ws = null;
      this.state = 'closed';
    }
    attempt.closed = true;
    this.settleAttemptClose(attempt, code, reason);
  }

  private nextMessage(attempt: OpenAttempt, timeoutMs: number): Promise<unknown> {
    const queued = attempt.messages.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    if (attempt.closed || !attempt.opened) {
      return Promise.reject(attempt.closeError ?? new Error('Session is not connected'));
    }
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        attempt.waiter = null;
        reject(new VoiceStreamError('timeout', `no message within ${Math.round(timeoutMs)}ms`));
      }, timeoutMs);
      attempt.waiter = {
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

function isTextBuffer(raw: unknown): boolean {
  return typeof Buffer !== 'undefined' && Buffer.isBuffer(raw);
}

function textFromRaw(raw: unknown): string {
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[]).toString();
  return typeof raw === 'string' ? raw : Buffer.from(raw as Uint8Array).toString();
}

function bytesFromRaw(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (Array.isArray(raw)) return new Uint8Array(Buffer.concat(raw as Buffer[]));
  throw new VoiceStreamError('protocol', 'Expected binary audio payload after audio header');
}
