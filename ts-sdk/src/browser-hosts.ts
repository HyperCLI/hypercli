import { ConnectApprovals, HostUnavailableError, controlMessage, relayUrl, type ConnectGrant, type ApprovedHostConnect,
  type HostConnectRequest, type RuntimeOptions } from './hosts/interactive.js';

export { HostUnavailableError };
export type { ApprovedHostConnect, HostConnectChoice, HostConnectRequest, RuntimeOptions } from './hosts/interactive.js';

type Frame = string | ArrayBuffer;
const transportError = () => new Error('Host transport closed');

/** One ordered reader per socket. Do not expose WebSocket.url or raw DOM errors. */
class BrowserChannel {
  readonly #ws: WebSocket;
  readonly #reader: globalThis.ReadableStreamDefaultReader<Frame>;
  readonly closed: Promise<void>;
  #closeError: Error = transportError();

  constructor(options: RuntimeOptions, kind: 'control' | 'streams', fields: Record<string, unknown>, approval?: ConnectGrant) {
    const url = relayUrl(options, kind, approval);
    try { this.#ws = new WebSocket(url); } catch { throw new Error('Cannot open host transport'); }
    const ws = this.#ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      try { ws.send(JSON.stringify({ role: 'runtime', bearer: options.bearer, proof: options.proof, ...fields })); }
      catch { ws.close(); }
    };
    this.closed = new Promise(resolve => ws.addEventListener('close', () => resolve(), { once: true }));
    this.#reader = new globalThis.ReadableStream<Frame>({ start: controller => {
      ws.onmessage = ({ data }) => {
        const size = typeof data === 'string' ? data.length : data instanceof ArrayBuffer ? data.byteLength : Infinity;
        if (size > 65536 || (controller.desiredSize ?? 0) <= 0) {
          ws.onmessage = null;
          controller.error(new Error('Host frame limit exceeded'));
          ws.close();
        } else controller.enqueue(data);
      };
      // Drain prior messages (including directional FIN) before reporting closure.
      ws.onclose = ({ code }) => {
        if (code === 1008) this.#closeError = new HostUnavailableError();
        if (controller.desiredSize !== null) controller.close();
      };
    } }, { highWaterMark: 16 }).getReader();
  }
  close() { this.#ws.close(); }
  send(data: string | Uint8Array) {
    if (this.#ws.readyState !== WebSocket.OPEN || this.#ws.bufferedAmount > 1024 * 1024) throw transportError();
    try { this.#ws.send(data); } catch { throw transportError(); }
  }
  async next(ms?: number) {
    const timer = ms === undefined ? undefined : setTimeout(() => this.close(), ms);
    try {
      const frame = await this.#reader.read();
      if (frame.done) throw this.#closeError;
      return frame.value;
    } finally { clearTimeout(timer); }
  }
  async event(ms: number): Promise<Record<string, unknown>> {
    const frame = await this.next(ms);
    if (typeof frame !== 'string') throw new Error('Expected host control message');
    return controlMessage(frame);
  }
}

/** A paired byte stream, without a local TCP bind. Empty wire frames mean directional EOF. */
export interface HostByteStream {
  read(): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): void;
  end(): void;
  close(): void;
}

export class BrowserHostRuntime {
  readonly #options: RuntimeOptions;
  readonly #approvals = new ConnectApprovals();
  constructor(options: RuntimeOptions) {
    if (!options.proof) throw new Error('Missing runtime proof');
    this.#options = { ...options, baseUrl: String(options.baseUrl) };
  }
  requestConnect(request: HostConnectRequest) {
    return this.#approvals.ask(request, hello => new BrowserChannel(this.#options, 'control', hello));
  }
  async connectApproved(choice: ApprovedHostConnect): Promise<HostByteStream> {
    const { selector, approval, target } = this.#approvals.take(choice);
    const control = new BrowserChannel(this.#options, 'control', { request_id: crypto.randomUUID(), ...selector }, approval);
    let stream: BrowserChannel | undefined;
    const close = () => { control.close(); stream?.close(); };
    try {
      const claim = await control.event(5000);
      if (claim.type === 'unavailable') throw new HostUnavailableError();
      const operation = claim.operation as { kind?: string; port?: number } | undefined;
      if (claim.type !== 'approved' || operation?.kind !== 'connect' || operation.port !== target) {
        throw new Error('Unexpected published port');
      }
      const id = crypto.randomUUID();
      control.send(JSON.stringify({ type: 'open', client_id: id }));
      const open = await control.event(5000);
      if (open.type !== 'open' || open.client_id !== id || typeof open.ticket !== 'string' || !open.ticket) {
        throw new Error('Unexpected host stream');
      }
      const leg = stream = new BrowserChannel(this.#options, 'streams', { ticket: open.ticket });
      void control.closed.then(() => leg.close());
      if (await leg.next(11000) !== 'ready') throw new Error('Host stream was not paired');
      void leg.closed.then(() => control.close());
      const heartbeat = setInterval(() => {
        try { control.send('{"type":"ping"}'); } catch { close(); }
      }, 5000);
      void (async () => {
        try { while ((await control.event(20000)).type === 'pong') { /* Wait for the next heartbeat. */ } }
        catch { /* Either channel ending fences this stream. */ }
        finally { clearInterval(heartbeat); close(); }
      })();
      let eof = false, ended = false;
      return {
        async read() {
          if (eof) return null;
          try {
            const frame = await leg.next();
            if (!(frame instanceof ArrayBuffer)) throw new Error('Expected host stream bytes');
            if (frame.byteLength) return new Uint8Array(frame);
            eof = true;
            return null;
          } catch (error) { close(); throw error; }
        },
        write(bytes) {
          if (ended) throw new Error('Host stream input ended');
          try {
            for (let i = 0; i < bytes.length; i += 32768) leg.send(bytes.subarray(i, i + 32768));
          } catch (error) { close(); throw error; }
        },
        end() { if (!ended) { leg.send(new Uint8Array()); ended = true; } },
        close,
      };
    } catch (error) { close(); throw error; }
  }
}
