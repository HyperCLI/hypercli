import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { VoiceAPI } from '../src/voice.js';
import { HTTPClient } from '../src/http.js';
import { VoiceTranscriptionSession } from '../src/voice-transcription-session.js';
import fixture from '../../rs-sdk/tests/fixtures/talk-wire.json';

describe('VoiceTranscriptionSession', () => {
  let server: WebSocketServer;
  let url: string;
  let received: Array<string | Buffer>;
  let requestUrl = '';

  function startServer(onMessage: (ws: ServerSocket, raw: string | Buffer) => void): Promise<void> {
    return new Promise((resolve) => {
      server = new WebSocketServer({ port: 0 }, () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        url = `ws://127.0.0.1:${port}`;
        resolve();
      });
      server.on('connection', (ws, request) => {
        requestUrl = request.url ?? '';
        ws.send(JSON.stringify({ event: 'ready' }));
        ws.on('message', (raw) => {
          const value = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          received.push(value);
          onMessage(ws, value);
        });
      });
    });
  }

  beforeEach(() => {
    received = [];
    requestUrl = '';
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends binary audio and commit, then yields delta/final events', async () => {
    await startServer((ws, raw) => {
      if (Buffer.isBuffer(raw) && raw.toString() === '{"event":"commit"}') {
        ws.send(JSON.stringify({ event: 'ack' }));
        ws.send(JSON.stringify({ event: 'transcript.delta', delta: 'hello ', text: 'hello ' }));
        ws.send(JSON.stringify({ event: 'transcript.final', text: 'hello world' }));
      }
    });

    const session = new VoiceTranscriptionSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();

    expect(new URL(requestUrl, url).searchParams.toString()).toBe('token=hyper_api_test');
    expect(() => session.sendTalkControl('end')).toThrow(/publisher/);
    const events = [];
    for await (const event of session.transcribe(new Uint8Array([1, 2, 3]))) {
      events.push(event);
    }
    session.close();

    expect(received[0]).toEqual(Buffer.from([1, 2, 3]));
    expect(JSON.parse(received[1].toString())).toEqual({ event: 'commit' });
    expect(events.map((event) => event.type)).toEqual(['ack', 'transcript.delta', 'transcript.final']);
    expect(events[2]).toMatchObject({ text: 'hello world' });
  });

  it('sends the credential as both ?token= and an Authorization header in Node', async () => {
    let authorization: string | undefined;
    await startServer(() => {});
    server.on('connection', (_ws, request) => {
      authorization = request.headers.authorization;
    });

    const session = new VoiceTranscriptionSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();
    session.close();

    expect(new URL(requestUrl, url).searchParams.get('token')).toBe('hyper_api_test');
    expect(authorization).toBe('Bearer hyper_api_test');
  });

  it('reuses one socket for ordered incremental/cumulative deltas and one final per turn', async () => {
    let commits = 0;
    await startServer((ws, raw) => {
      if (raw.toString() !== '{"event":"commit"}') return;
      const turn = ++commits;
      const text = turn === 1 ? 'hello' : 'hello world';
      const pieces = turn === 1 ? [['hel', 'hel'], ['lo', 'hello']] : [['hello', 'hello'], [' world', 'hello world']];
      for (const [delta, cumulative] of pieces) {
        ws.send(JSON.stringify({ event: 'transcript.delta', delta, text: cumulative }));
      }
      ws.send(JSON.stringify({ event: 'transcript.final', text }));
    });

    let connections = 0;
    server.on('connection', () => { connections += 1; });
    const session = new VoiceTranscriptionSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();
    const turns: Array<Array<Record<string, unknown>>> = [];
    for (const audio of [new Uint8Array([1]), new Uint8Array([2])]) {
      session.sendAudio(audio);
      session.commit();
      const events: Array<Record<string, unknown>> = [];
      for await (const event of session.events()) events.push(event as Record<string, unknown>);
      turns.push(events);
      expect(session.state).toBe('ready');
    }

    expect(connections).toBe(1);
    expect(commits).toBe(2);
    expect(turns.map(events => events.map(event => event.type))).toEqual([
      ['transcript.delta', 'transcript.delta', 'transcript.final'],
      ['transcript.delta', 'transcript.delta', 'transcript.final'],
    ]);
    expect(turns[0][0]).toMatchObject({ delta: 'hel', text: 'hel' });
    expect(turns[0][1]).toMatchObject({ delta: 'lo', text: 'hello' });
    expect(turns[1][0]).toMatchObject({ delta: 'hello', text: 'hello' });
    expect(turns[1][1]).toMatchObject({ delta: ' world', text: 'hello world' });
    expect(received.map(raw => raw.toString())).toEqual([
      Buffer.from([1]).toString(), '{"event":"commit"}',
      Buffer.from([2]).toString(), '{"event":"commit"}',
    ]);
    session.close();
  });

  it('surfaces an aborted recognition as an error, never a successful final', async () => {
    await startServer((ws, raw) => {
      if (raw.toString() === '{"event":"commit"}') {
        ws.send(JSON.stringify({ event: 'error', code: 'aborted', detail: 'recognition aborted' }));
      }
    });
    const session = new VoiceTranscriptionSession({ wsUrl: url, credential: 'hyper_api_test' });
    await session.open();
    session.sendAudio(new Uint8Array([1]));
    session.commit();
    await expect((async () => {
      for await (const _event of session.events()) { /* must not yield a final */ }
    })()).rejects.toMatchObject({ code: 'aborted', detail: 'recognition aborted' });
    session.close();
  });

  it('rejects a pending event read on close and times out a silent commit honestly', async () => {
    await startServer(() => {});
    const closing = new VoiceTranscriptionSession({ wsUrl: url, credential: 'hyper_api_test' });
    await closing.open();
    closing.sendAudio(new Uint8Array([1]));
    closing.commit();
    const pending = closing.events().next();
    closing.close();
    await expect(pending).rejects.toThrow(/closed|not connected/i);

    const timingOut = new VoiceTranscriptionSession({ wsUrl: url, credential: 'hyper_api_test', timeoutMs: 20 });
    await timingOut.open();
    timingOut.sendAudio(new Uint8Array([2]));
    timingOut.commit();
    await expect((async () => {
      for await (const _event of timingOut.events()) { /* no final arrives */ }
    })()).rejects.toMatchObject({ code: 'timeout' });
    timingOut.close();
  });

  it('sends optional transcription config and base64 audio', async () => {
    await startServer((ws, raw) => {
      const message = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (message.event === 'commit') {
        ws.send(JSON.stringify({ event: 'transcript.final', text: 'done' }));
      }
    });

    const session = new VoiceTranscriptionSession({
      wsUrl: url,
      credential: 'hyper_api_test',
      language: 'en',
      model: 'tiny',
      responseFormat: 'json',
      prompt: 'names',
    });
    await session.open();
    for await (const _event of session.transcribe('AQID', {
      base64: true,
    })) {
      // consume
    }
    session.close();

    const params = new URLSearchParams(requestUrl.split('?')[1] ?? '');
    expect(params.get('language')).toBe('en');
    expect(params.get('model')).toBe('tiny');
    expect(params.get('response_format')).toBe('json');
    expect(params.get('prompt')).toBe('names');
    expect(JSON.parse(received[0].toString())).toEqual({ event: 'audio', audio: 'AQID' });
    expect(JSON.parse(received[1].toString())).toEqual({ event: 'commit' });
  });
});

const ready = { event: 'ready', protocol: 2, formats: ['pcm_s16le'], results: 'post_commit' };

describe('negotiated microphone', () => {
  let server: WebSocketServer;
  async function connect(onConnection: (socket: ServerSocket) => void, timeoutMs = 1000, role?: 'publisher' | 'observer', coveredTalk = false) {
    server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise(resolve => server.once('listening', resolve));
    server.on('connection', (ws, req) => {
      const target = new URL(req.url!, 'http://localhost');
      expect(target.pathname).toBe('/ws/voice/transcribe');
      expect(target.searchParams.get('protocol')).toBe('2');
      if (role) expect(Object.fromEntries(target.searchParams)).toEqual({protocol: '2', token: 'test', session_id: 's&1', agent_id: 'a', role, ...(coveredTalk && {talkFsm:'2'})});
      onConnection(ws);
    });
    const addr = server.address() as { port: number };
    const api = new VoiceAPI(new HTTPClient(`http://127.0.0.1:${addr.port}`, 'test'));
    return api.connectMicrophone({ timeoutMs, coveredTalk, ...(role && { sessionId: 's&1', agentId: 'a', role }) });
  }
  afterEach(async () => {
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  it('refuses unconfirmed legacy ready without sending audio', async () => {
    let frames = 0;
    const session = await connect(ws => { ws.send('{"event":"ready"}'); ws.on('message', () => frames++); });
    await expect(session.open()).rejects.toMatchObject({ code: 'unsupported_protocol' });
    expect(session.state).toBe('closed');
    expect(frames).toBe(0);
  });
  it.each(fixture.successorAbort.cases)('restores predecessor coverage only on confirmed empty abort: $name', async ({name, restore}) => {
    const trace = fixture.successorAbort;
    const ends: unknown[] = [];
    let peer!: ServerSocket;
    const session = await connect(ws => {
      peer = ws;
      ws.send(JSON.stringify({...ready,talkFsm:2}));
      ws.on('message', (raw,binary) => {
        if (binary) return;
        const frame = JSON.parse(String(raw));
        if (frame.event === 'start') ws.send(JSON.stringify({event:'started',turn_id:frame.turn_id,credit_bytes:640}));
        if (frame.event === 'commit' && frame.turn_id === 'prior') {
          ws.send(JSON.stringify(trace.binding)); ws.send(JSON.stringify(trace.priorFinal));
        }
        if (frame.event === 'commit' && frame.turn_id === 'fresh-take') {
          ws.send(JSON.stringify(trace.freshBinding)); ws.send(JSON.stringify(trace.discards['own-discard']));
          ws.send(JSON.stringify({event:'transcript.final',turn_id:'fresh-take',text:'New words'}));
        }
        if (frame.event === 'abort') {
          ws.send(JSON.stringify(trace.wrongAck));
          if (Object.hasOwn(trace.discards,name)) ws.send(JSON.stringify(trace.discards[name as keyof typeof trace.discards]));
          ws.send(JSON.stringify(trace.barrier));
        }
        if (frame.action === 'end') ends.push(frame);
      });
    }, 1000, 'publisher', true);
    const barrier = new Promise<void>(resolve => session.onTalkEvent(e => { if (e.type === 'talk.assessment') resolve(); }));
    await session.open();
    const closed = new Promise(resolve => peer.once('close', resolve));
    try {
      await session.startTurn('prior');
      await session.sendPcmFrame(new Uint8Array(640), 'prior');
      await session.commitTurn('prior');
      expect((await session.events('prior').next()).value).toMatchObject({text:trace.priorFinal.text});
      await session.startTurn('successor');
      if (name === 'sent-pcm') await session.sendPcmFrame(new Uint8Array(2), 'successor');
      if (name === 'committed-empty') await session.commitTurn('successor');
      if (name === 'supersede' || name === 'discard') session.sendTalkControl(name);
      const abort = session.abortTurn('successor');
      await barrier;
      try { expect(() => session.sendTalkControl('end','prior')).toThrow(/sealed/); }
      finally {
        peer.send(JSON.stringify(name === 'error-with-aborted-code' ? trace.error : trace.ack));
        await abort;
      }
      expect(() => session.sendTalkControl('end','successor')).toThrow(/sealed/);
      if (restore) session.sendTalkControl('end','prior');
      else {
        expect(() => session.sendTalkControl('end','prior')).toThrow(/sealed/);
        expect(() => session.sendTalkControl('end','prior',{streamId:'s',basisSeq:3})).toThrow(/sealed/);
      }
      await session.startTurn('fresh-take'); await session.sendPcmFrame(new Uint8Array(640),'fresh-take');
      await session.commitTurn('fresh-take');
      expect((await session.events('fresh-take').next()).value).toMatchObject({text:'New words'});
      session.sendTalkControl('end','fresh-take');
    } finally { session.close(); await closed; }
    expect(ends).toEqual([...(restore ? [trace.end] : []),trace.freshEnd]);
  });

  it('never restores aborted coverage when a committed final crosses the abort', async () => {
    const trace = fixture.abortCrossing;
    const controls: unknown[] = [];
    const session = await connect(ws => {
      ws.send(JSON.stringify({...ready, talkFsm:2}));
      ws.on('message', (raw, binary) => {
        if (binary) return;
        const frame = JSON.parse(String(raw));
        if (frame.event === 'start') ws.send(JSON.stringify({event:'started', turn_id:frame.turn_id, credit_bytes:640}));
        if (frame.event === 'abort') ws.send(JSON.stringify(trace.lateFinal));
        if (frame.event === 'commit' && frame.turn_id === 'next') ws.send(JSON.stringify(trace.nextFinal));
        if (frame.event === 'talk.control') controls.push(frame);
      });
    }, 1000, 'publisher', true);
    await session.open();
    try {
      for (const take of ['t', 'next']) {
        await session.startTurn(take);
        await session.sendPcmFrame(new Uint8Array(640), take);
        await session.commitTurn(take);
        if (take === 't') {
          await session.abortTurn(take);
          expect(() => session.sendTalkControl('end', take)).toThrow(/sealed/);
        } else {
          expect((await session.events(take).next()).value).toMatchObject({text:trace.nextFinal.text});
          session.sendTalkControl('end', take);
        }
      }
      await expect.poll(() => controls).toEqual(trace.expectedControls);
    } finally { session.close(); }
  });

  it.each([true, false])('fences edits without invalidating the successor seal (editFence=%s)', async editFence => {
    const writes: unknown[] = [];
    const session = await connect(ws => {
      ws.send(JSON.stringify({...ready,talkFsm:2,editFence,quietWindowMs:613}));
      ws.on('message',(raw,binary) => {
        if (binary) return;
        const msg = JSON.parse(String(raw));
        if (msg.event === 'start') ws.send(JSON.stringify({event:'started',turn_id:'t',credit_bytes:640}));
        if (msg.event === 'talk.control') writes.push(msg);
      });
    },1000,'publisher',true);
    await session.open(); await session.startTurn('t'); await session.sendPcmFrame(new Uint8Array(640),'t'); await session.commitTurn('t');
    const edit = () => session.sendTalkControl('discard',undefined,{streamId:'previous',basisSeq:2});
    expect(session.quietWindowMs).toBe(613);
    if (editFence) edit(); else expect(edit).toThrow(/edit fence/);
    session.sendTalkControl('end','t');
    await expect.poll(() => writes).toEqual([...(editFence ? [{event:'talk.control',action:'discard',streamId:'previous',basisSeq:2}] : []),{event:'talk.control',action:'end',through:'t'}]);
    session.close();
  });
  it.each([true, false])('encodes controls and dispatches ordered frames (covered=%s)', async covered => {
    const writes: unknown[] = [], seen: unknown[] = [];
    const frames = covered ? fixture.events : [fixture.legacy];
    const session = await connect(ws => {
      ws.send(JSON.stringify({...ready, ...(covered && {talkFsm:2})}));
      ws.on('message', (raw, binary) => {
        if (binary) return;
        const msg = JSON.parse(String(raw));
        if (msg.event === 'start') ws.send(JSON.stringify({event:'started', turn_id:'t', credit_bytes:640}));
        if (msg.event === 'talk.control') {
          writes.push(msg);
          for (const frame of frames) ws.send(JSON.stringify(frame));
        }
      });
    }, 1000, 'publisher', true);
    session.onTalkEvent(event => seen.push(event));
    await session.open();
    expect(session.coveredTalk).toBe(covered);
    await session.startTurn('t');
    await session.sendPcmFrame(new Uint8Array(640), 't');
    const position = {streamId:'s', basisSeq:2, recent:['Question?', 'Yes']};
    expect(() => session.sendTalkControl('end','t',position)).toThrow(/sealed|negotiated/);
    await session.commitTurn('t');
    expect(() => session.sendTalkControl('end','t',{recent:['🦊'.repeat(626)]})).toThrow(/context/);
    session.sendTalkControl('end','t',covered ? position : undefined);
    await expect.poll(() => seen).toEqual(frames.map(f => ({...f,type:f.event})));
    expect(writes).toEqual([covered ? {...fixture.control,recent:position.recent} : {event:'talk.control',action:'end',through:'t'}]);
    session.close();
  });
  it('notifies a ready publisher exactly once when an uncorrelated PCM frame fails the socket', async () => {
    let peer!: ServerSocket;
    const session = await connect(ws => { peer = ws; ws.send(JSON.stringify(ready)); }, 1000, 'publisher');
    const errors: string[] = [];
    session.onTalkEvent(() => {}, error => errors.push(error.code));
    await session.open();
    expect(session.state).toBe('ready');
    const closed = new Promise<void>(resolve => peer.once('close', () => resolve()));
    peer.send(JSON.stringify({ event: 'ack' })); // Missing the required turn_id.
    await closed;
    expect(session.state).toBe('closed');
    expect(errors).toEqual(['closed']);
  });
  it.each([
    ['publisher', { stopReason: 'end_turn' }], ['publisher', { error: 'native_turn_failed' }], ['observer', { stopReason: 'end_turn' }],
  ] as const)('separates talk frames from ASR for a bound %s (%j)', async (role, evidence) => {
    const update = { event: 'talk.update', streamId: 'stream', seq: 1, action: 'final', segment: 0, turn_id: 't', text: 'hey' };
    const boundary = { event: 'talk.update', streamId: 'stream', seq: 2, action: 'end', segments: 1, recent: [], through: 't' };
    const assessment = { event: 'talk.assessment', streamId: 'stream', seq: 2, phase: 'started' };
    const outcome = { event: 'talk.outcome', streamId: 'stream', seq: 2, route: 'regular_turn', messageId: 'm', committedSeq: 1 };
    const terminal = { event: 'talk.terminal', streamId: 'stream', seq: 2, messageId: 'm', committedSeq: 1, ...evidence };
    const writes: unknown[] = [];
    const session = await connect(ws => {
      const send = (msg: unknown) => ws.send(JSON.stringify(msg));
      send(role === 'observer' ? { event: 'talk.ready' } : ready);
      // Even if a misbehaving peer sends the publisher-only frame, do not expose it to an observer.
      if (role === 'observer') { send(update); send(boundary); send(assessment); send(outcome); send(terminal); }
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString()); writes.push(msg);
        if (msg.event === 'start') send({ event: 'started', turn_id: 't', credit_bytes: 640 });
        if (msg.event === 'commit') { send(update); send({ event: 'transcript.final', turn_id: 't', text: 'hey' }); }
        if (msg.event === 'talk.control') { send(boundary); send(assessment); send(outcome); send(terminal); }
      });
    }, 1000, role);
    const seen: unknown[] = [];
    const done = new Promise<void>(resolve => session.onTalkEvent(msg => {
      seen.push(msg); if (msg.event === (role === 'publisher' ? 'talk.terminal' : 'talk.outcome')) resolve();
    }));
    await session.open();
    if (role === 'publisher') {
      await session.startTurn('t'); await session.commitTurn('t');
      expect((await session.events('t').next()).value).toMatchObject({ type: 'transcript.final', text: 'hey' });
      session.sendTalkControl('end', 't');
    } else {
      await expect(session.startTurn('t')).rejects.toThrow(/observer/i);
      expect(() => session.sendTalkControl('end')).toThrow(/publisher/);
    }
    await done;
    if (role === 'publisher') expect(writes.at(-1)).toEqual({ event: 'talk.control', action: 'end', through: 't' });
    else expect(writes).toEqual([]);
    const disconnected = new Promise(resolve => session.onTalkEvent(() => {}, resolve));
    for (const ws of server.clients) ws.close();
    await expect(disconnected).resolves.toMatchObject({code: 'closed'});
    const expected = [update, boundary, assessment, outcome, ...(role === 'publisher' ? [terminal] : [])];
    expect(seen).toEqual(expected.map(msg => ({ ...msg, type: msg.event })));
    session.close();
  });
  it.each([true, false])('delivers observer errors on the correct side of readiness (ready=%s)', async ready => {
    const session = await connect(ws => {
      if (ready) ws.send('{"event":"talk.ready","role":"observer"}');
      ws.send('{"type":"error","code":"502","detail":"Voice upstream unavailable"}');
    }, 1000, 'observer');
    const errors: Error[] = [];
    session.onTalkEvent(() => {}, error => errors.push(error));
    const expected = { code: '502', detail: 'Voice upstream unavailable' };
    if (ready) {
      await session.open();
      await expect.poll(() => errors[0]).toMatchObject(expected);
    } else {
      await expect(session.open()).rejects.toMatchObject(expected);
      expect(errors).toEqual([]);
    }
    session.close();
  });
  it('bounds binary writes by credit, isolates an abort and error, then commits a distinct turn', async () => {
    const frames: Buffer[] = [];
    let allowNext!: () => void;
    let sawFrame!: () => void;
    const firstFrame = new Promise<void>(resolve => { sawFrame = resolve; });
    const session = await connect(ws => {
      let id = '';
      let bytes = 0;
      const send = (event: string, fields: Record<string, unknown> = {}) => ws.send(JSON.stringify({ event, turn_id: id, ...fields }));
      ws.send(JSON.stringify(ready));
      ws.on('message', (raw, binary) => {
        if (binary) {
          const frame = Buffer.from(raw as Buffer); frames.push(frame); bytes += frame.length;
          if (id === 'first' && bytes === 640) { allowNext = () => send('ack', { bytes, credit_bytes: 640 }); sawFrame(); }
          else send('ack', { bytes, credit_bytes: 640 });
          return;
        }
        const msg = JSON.parse(raw.toString());
        if (msg.event === 'start') {
          id = msg.turn_id; bytes = 0;
          expect(msg).toEqual({ event: 'start', turn_id: id, format: 'pcm_s16le', sample_rate: 16000, channels: 1, frame_ms: 20 });
          send('started', { credit_bytes: 640 });
        } else if (msg.event === 'commit') {
          expect(msg.total_samples).toBe(bytes / 2);
          if (id === 'bad') { send('error', { code: 'stt_failed', detail: 'test' }); return; }
          send('transcript.delta', { text: 'first words', delta: 'first words' });
          if (id === 'last') {
            send('transcript.final', { turn_id: 'first', text: 'stale' });
            send('transcript.final', { text: 'last words' });
          }
        } else if (msg.event === 'abort') send('aborted');
      });
    });
    await session.open();
    await session.startTurn('first');
    await session.sendPcmFrame(Buffer.alloc(640, 1));
    await firstFrame;
    let wrote = false;
    const pending = session.sendPcmFrame(Buffer.from([3, 0])).then(() => { wrote = true; });
    await new Promise(r => setTimeout(r, 15)); expect(wrote).toBe(false); expect(frames.length).toBe(1);
    allowNext(); await pending;
    await expect(session.sendPcmFrame(Buffer.alloc(640))).rejects.toThrow();
    await session.commitTurn();
    const events = session.events();
    while ((await events.next()).value?.type !== 'transcript.delta') { /* Wait for actual generation. */ }
    await session.abortTurn();
    await expect(events.next()).rejects.toMatchObject({ code: 'aborted' });
    await session.startTurn('bad'); await session.sendPcmFrame(Buffer.from([4, 0])); await session.commitTurn();
    await expect((async () => { for await (const _ of session.events()) { /* drain */ } })()).rejects.toMatchObject({ code: 'stt_failed' });
    await expect(session.startTurn('first')).rejects.toThrow('reused');
    await session.startTurn('last');
    await expect(session.sendPcmFrame(Buffer.alloc(640), 'bad')).rejects.toThrow('Stale');
    await session.sendPcmFrame(Buffer.alloc(640, 2), 'last'); await session.commitTurn('last');
    const finals = []; for await (const event of session.events()) if (event.type === 'transcript.final') finals.push(event.text);
    expect(finals).toEqual(['last words']);
    expect(frames).toEqual([Buffer.alloc(640, 1), Buffer.from([3, 0]), Buffer.from([4, 0]), Buffer.alloc(640, 2)]);
    session.close();
  });
  it('rejects a final after an abort when no commit was sent', async () => {
    const session = await connect(ws => {
      ws.send(JSON.stringify(ready));
      ws.on('message', raw => {
        const { event, turn_id } = JSON.parse(raw.toString());
        if (event === 'start') ws.send(JSON.stringify({ event: 'started', turn_id, credit_bytes: 640 }));
        if (event === 'abort') ws.send(JSON.stringify({ event: 'transcript.final', turn_id, text: 'never committed' }));
      });
    });
    await session.open();
    await session.startTurn('recording');
    const events = session.events('recording');
    await expect(session.abortTurn('recording')).rejects.toMatchObject({ code: 'bad-frame' });
    await expect(events.next()).rejects.toMatchObject({ code: 'bad-frame' });
    expect(session.state).toBe('closed');
  });
  it('accepts a final that wins an abort and reuses the socket', async () => {
    let releaseFinal!: () => void;
    const finalGate = new Promise<void>(resolve => { releaseFinal = resolve; });
    const aborted: string[] = [];
    const session = await connect(ws => {
      let id = '';
      let bytes = 0;
      let chain = Promise.resolve();
      const send = (event: string, fields: Record<string, unknown> = {}, turnId = id) =>
        ws.send(JSON.stringify({ event, turn_id: turnId, ...fields }));
      ws.send(JSON.stringify(ready));
      ws.on('message', (raw, binary) => {
        // Keep server reads ordered: the winning final is sent before abort is read.
        chain = chain.then(async () => {
          if (binary) {
            bytes += Buffer.from(raw as Buffer).length;
            send('ack', { bytes, credit_bytes: 640 });
            return;
          }
          const msg = JSON.parse(raw.toString());
          if (msg.event === 'start') {
            id = msg.turn_id; bytes = 0;
            if (id === 'next') send('transcript.final', { text: 'stale' }, 'race');
            send('started', { credit_bytes: 640 });
          } else if (msg.event === 'commit') {
            if (id === 'race') {
              await finalGate;
              send('transcript.delta', { text: 'fenced', delta: 'fenced' });
              send('transcript.final', { text: 'authoritative' });
              send('transcript.final', { text: 'duplicate' });
            } else send('transcript.final', { text: 'next words' });
          } else if (msg.event === 'abort') aborted.push(msg.turn_id);
        });
      });
    });
    await session.open();
    await session.startTurn('race');
    await session.sendPcmFrame(Buffer.from([1, 0]));
    await session.commitTurn();
    const events = session.events('race');
    const aborting = session.abortTurn('race');
    releaseFinal();
    await aborting;
    const raced = []; for await (const event of events) if (event.type !== 'ack') raced.push(event);
    expect(raced.map(event => event.type)).toEqual(['transcript.final']);
    expect(raced[0]).toMatchObject({ text: 'authoritative' });
    expect(session.state).toBe('ready');

    await session.startTurn('next');
    await session.sendPcmFrame(Buffer.from([2, 0]));
    await session.commitTurn();
    const finals = []; for await (const event of session.events('next')) if (event.type === 'transcript.final') finals.push(event.text);
    expect(finals).toEqual(['next words']);
    expect(session.state).toBe('ready');
    expect(aborted).toEqual(['race']);
    session.close();
  });
  it('retires the socket after a lost terminal instead of assigning the next turn a late final', async () => {
    const session = await connect(ws => {
      ws.send(JSON.stringify(ready));
      ws.on('message', raw => { if (JSON.parse(raw.toString()).event === 'start') ws.send('{"event":"started","turn_id":"t","credit_bytes":640}'); });
    }, 100);
    await session.open(); await session.startTurn('t'); await session.commitTurn();
    await expect(session.events().next()).rejects.toMatchObject({ code: 'timeout' });
    expect(session.state).toBe('closed'); await expect(session.startTurn('new')).rejects.toThrow();
  });
});
