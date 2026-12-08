import { VoiceStreamError } from './voice-session.js';
import type { VoiceTranscriptionEvent } from './voice-transcription-session.js';

type Phase = 'starting' | 'recording' | 'committed' | 'aborting' | 'ended';
const FRAME_BYTES = 640;
const MAX_OUTSTANDING = 10 * FRAME_BYTES;

/** A turn owns its waiters and result queue even after the socket starts another turn. */
export class PcmTranscriptionTurn {
  phase: Phase = 'starting';
  private sent = 0;
  private acknowledged = 0;
  private commitSent = false;
  sealedId?: string;
  private credit = 0;
  private shortFrame = false;
  private writing = false;
  private reading = false;
  private failure?: Error;
  private queue: VoiceTranscriptionEvent[] = [];
  private readonly waiters = new Set<() => void>();
  private terminalTimer?: ReturnType<typeof setTimeout>;

  constructor(readonly id: string, private timeoutMs: number, private disconnect: (error: Error) => void,
              private priorSeal?: string) {}

  invalidateCoverage(discard: boolean): void {
    this.priorSeal = undefined;
    if (discard) this.sealedId = undefined;
  }

  get coverageCandidate(): string | undefined { return this.sealedId ?? this.priorSeal; }
  retireSeal(id: string): void {
    if (this.priorSeal === id) this.priorSeal = undefined;
    if (this.sealedId === id) this.sealedId = undefined;
  }

  private notify(): void {
    for (const wake of [...this.waiters]) wake();
  }

  fail(error: Error): void {
    if (this.phase === 'ended') return;
    this.failure = error;
    this.sealedId = undefined;
    this.queue = [];
    this.finish();
  }

  private finish(): void {
    this.phase = 'ended';
    clearTimeout(this.terminalTimer);
    this.notify();
  }

  private timeout = () => this.disconnect(new VoiceStreamError('timeout', 'PCM transcription timed out'));

  private async until(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    while (!predicate() && !this.failure) {
      await new Promise<void>(resolve => {
        const wake = () => { clearTimeout(timer); this.waiters.delete(wake); resolve(); };
        const timer = setTimeout(this.timeout, Math.max(0, deadline - Date.now()));
        this.waiters.add(wake);
      });
    }
    if (this.failure) throw this.failure;
  }

  async started(): Promise<void> {
    await this.until(() => this.phase !== 'starting');
    if (this.phase !== 'recording') throw new Error('PCM turn did not start');
  }

  receive(msg: Record<string, unknown>): void {
    if (this.phase === 'ended') return;
    const invalid = () => this.disconnect(new VoiceStreamError('bad-frame', 'Invalid PCM transcription event'));
    const type = msg.type;
    if (type === 'error') {
      this.fail(new VoiceStreamError(String(msg.code ?? 'error'), String(msg.detail ?? msg.message ?? '')));
      return;
    }
    if (type === 'aborted' && this.phase === 'aborting') {
      this.fail(new VoiceStreamError('aborted', 'PCM transcription aborted'));
      if (!this.commitSent && this.sent === 0) this.sealedId = this.priorSeal;
      return;
    }
    if (type === 'started' || type === 'ack') {
      const credit = msg.credit_bytes;
      if (typeof credit !== 'number' || !Number.isSafeInteger(credit) || credit < 0) return invalid();
      if (type === 'started') {
        if (this.phase !== 'starting') return invalid();
        this.phase = 'recording';
      } else {
        const bytes = msg.bytes;
        if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes % 2 !== 0 || bytes < this.acknowledged || bytes > this.sent) return invalid();
        this.acknowledged = bytes;
        // ACKs are cumulative; keep at most the latest unread ACK.
        if (this.queue.at(-1)?.type === 'ack') this.queue.pop();
        this.queue.push({ ...msg, type: 'ack' });
      }
      this.credit = Math.min(credit, MAX_OUTSTANDING);
      this.notify();
      return;
    }
    if (type !== 'transcript.delta' && type !== 'transcript.final') return invalid();
    if (this.phase === 'aborting' && type === 'transcript.delta') return;
    if (!this.commitSent) return invalid();
    if (typeof msg.text !== 'string' || (msg.delta !== undefined && typeof msg.delta !== 'string')) return invalid();
    if (this.queue.length >= 64) return this.disconnect(new VoiceStreamError('overflow', 'PCM result consumer fell behind'));
    this.queue.push({ ...msg, type, text: msg.text });
    if (type === 'transcript.final') this.finish();
    else this.notify();
  }

  async write(audio: Uint8Array | ArrayBuffer, send: (bytes: Uint8Array<ArrayBuffer>) => void): Promise<void> {
    const n = audio.byteLength;
    if (this.phase !== 'recording' || this.writing || this.shortFrame) throw new Error('PCM turn cannot accept another frame; await each write');
    if (!n || n > FRAME_BYTES || n % 2) throw new RangeError('PCM frames must contain 1–320 complete S16LE samples');
    if (this.sent + n > 120 * 16000 * 2) throw new RangeError('PCM turn exceeds 120 seconds');
    // Copy before waiting: a microphone producer can recycle its original buffer.
    const bytes = audio instanceof Uint8Array ? new Uint8Array(audio) : new Uint8Array(audio.slice(0));
    this.writing = true;
    try {
      await this.until(() => this.phase !== 'recording' || this.sent + n <= this.acknowledged + this.credit);
      if (this.phase !== 'recording') throw new Error('PCM turn is no longer recording');
      send(bytes);
      this.sent += n;
      this.shortFrame = n < FRAME_BYTES;
    } finally { this.writing = false; }
  }

  commit(send: (message: Record<string, unknown>) => void): void {
    if (this.phase !== 'recording' || this.writing) throw new Error('PCM turn is not ready to commit');
    send({ event: 'commit', turn_id: this.id, total_samples: this.sent / 2 });
    this.commitSent = true;
    this.sealedId = this.sent > 0 ? this.id : undefined;
    this.phase = 'committed';
    this.terminalTimer = setTimeout(this.timeout, this.timeoutMs);
  }

  async abort(send: (message: Record<string, unknown>) => void): Promise<void> {
    if (this.phase !== 'recording' && this.phase !== 'committed') throw new Error('No abortable PCM turn');
    this.sealedId = undefined; // A crossing ASR final may end the turn, but cannot restore coverage.
    send({ event: 'abort', turn_id: this.id });
    this.phase = 'aborting';
    this.queue = [];
    this.notify();
    try { await this.until(() => this.phase === 'ended'); }
    catch (error) { if (error instanceof VoiceStreamError && error.code === 'aborted') return; throw error; }
    // A committed final may have won before the abort reached the worker.
  }

  async *events(): AsyncGenerator<VoiceTranscriptionEvent, void, undefined> {
    if (this.reading) throw new Error('Only one PCM event reader is allowed per turn');
    this.reading = true;
    try {
      while (true) {
        await this.until(() => this.queue.length > 0 || this.phase === 'ended');
        const event = this.queue.shift();
        if (!event) return;
        yield event;
        if (event.type === 'transcript.final') return;
      }
    } finally { this.reading = false; }
  }
}
