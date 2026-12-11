/**
 * Tests for `hyper credentials` (src/commands/credentials.ts).
 *
 * Mock seam: the SDK's fetch, stubbed as tests/integrations-contract.test.ts
 * does it, so every test runs the real command, the real SDK and the real
 * request. The stub throws for any URL it is not told to answer, so no test
 * can reach a live endpoint. Credentials are the suite's synthetic values.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HyperCLI } from '@hypercli.com/sdk';
import * as credentials from '../src/commands/credentials.js';
import { exitCodeFor } from '../src/core/errors.js';
import { renderGroupHelp, renderRootHelp } from '../src/core/help.js';
import { createOutput } from '../src/core/output.js';
import type { CommandContext } from '../src/core/types.js';
import { GROUPS, findGroup } from '../src/registry.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const { readFile } = vi.hoisted(() => ({ readFile: vi.fn() }));
vi.mock('node:fs/promises', () => ({ readFile }));

const API = 'http://facade.test/integrations';
const CANARY = 'synthetic-password';
const PRIVATE = 'synthetic-private-input';
const ROW = { connection_id: 'pw-1', created_at: '2026-12-04T10:00:00Z', enabled: true, label: 'Work router', tags: { environment: 'prod', purpose: 'mail' } };
const BACKUP = { ...ROW, connection_id: 'pw-2', enabled: false, label: 'Work backup', tags: { environment: 'prod', purpose: 'backup' } };
const SUMMARY = { id: 'pw-1', errors: [], hyperEnabled: true, label: 'Work router', createdAt: '2026-12-04T10:00:00Z', tags: { environment: 'prod', purpose: 'mail' } };
/** What the facade answers on the wire, and what the SDK makes of it. */
const CREDENTIALS = { type: 'BASIC', username: '', password: CANARY };
const ANSWER = { provider: 'password', connection_id: 'pw-1', credentials: CREDENTIALS, stack: 'dev' };
const OBJECT = { provider: 'password', connectionId: 'pw-1', credentials: CREDENTIALS, stack: 'dev' };
const DOCUMENT = { credentials: CREDENTIALS };
const REFUSED = { detail: 'Runtime keys cannot manage user connections' };
/** A row the facade has stamped, and what the SDK makes of it. ROW and SUMMARY above stay unstamped: an older facade's answers. */
const STAMPED_AT = '2026-12-10T08:00:00.000Z';
const DEPOSIT_TAGS = { purpose: 'mail', runtime: 'agent', runtime_agent: 'a-1' };
const STAMPED = { ...ROW, updated_at: STAMPED_AT, tags: DEPOSIT_TAGS };
const DEPOSIT = { ...SUMMARY, updatedAt: STAMPED_AT, tags: DEPOSIT_TAGS };
const STAT_TABLE = [
  'LABEL        CONNECTION_ID  ENABLED  CREATED_AT            UPDATED_AT                TAGS                                                        DEPOSITED_BY',
  'Work router  pw-1           yes      2026-12-04T10:00:00Z  2026-12-10T08:00:00.000Z  {"purpose":"mail","runtime":"agent","runtime_agent":"a-1"}  a-1',
].join('\n') + '\n';

let stdoutChunks: string[];
let stderrChunks: string[];
let fetchMock: ReturnType<typeof vi.fn>;
let stdin: { reads: number; isTTY?: true; [Symbol.asyncIterator](): AsyncIterableIterator<Buffer> };
/** What stdin hands over before EOF: the document, unless a test pipes something else. */
let piped: Buffer[];

/** Run one command the way the entry point does. It prints nothing for an error itself:
 * the thrown error carries the exit code and the line the entry point would print. */
async function run(args: string[], format: 'table' | 'json' = 'table') {
  stdoutChunks = [];
  stderrChunks = [];
  const ctx: CommandContext = {
    client: async () => new HyperCLI({ apiKey: 'synthetic-hyper-key', agentsApiBaseUrl: 'http://facade.test/agents' }),
    output: createOutput(format), format,
  };
  try {
    await credentials.run(ctx, args);
    return { code: 0, message: '', stdout: stdoutChunks.join(''), stderr: stderrChunks.join('') };
  } catch (err) {
    return { code: exitCodeFor(err), message: err instanceof Error ? err.message : String(err), stdout: stdoutChunks.join(''), stderr: stderrChunks.join('') };
  }
}
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const listing = (connections: unknown[], extra: object = {}) => ({ connections: { password: { backend_available: true, connected: true, connections, ...extra } } });
const requests = () => fetchMock.mock.calls.map((call) => `${call[1]?.method ?? 'GET'} ${call[0]}`);
const sentBody = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body);
/** The stub answers a listing by URL and an import by URL; the caller decides the answers. */
const routing = (resolve: () => Response | Promise<Response>, write: () => Response | Promise<Response>) => async (url: URL | string) =>
  await (String(url).includes('/connections?') ? resolve() : write());

beforeEach(() => {
  vi.stubEnv('HYPER_INTEGRATIONS_API_BASE', '');
  vi.spyOn(process.stdout, 'write').mockImplementation((data) => { stdoutChunks.push(String(data)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((data) => { stderrChunks.push(String(data)); return true; });
  fetchMock = vi.fn(() => { throw new Error('Unexpected offline fetch'); });
  vi.stubGlobal('fetch', fetchMock);
  readFile.mockReset();
  piped = [Buffer.from(JSON.stringify(DOCUMENT))];
  stdin = {
    reads: 0,
    [Symbol.asyncIterator]() {
      stdin.reads += 1;
      return (async function * () { yield* piped; })()[Symbol.asyncIterator]();
    },
  };
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as NodeJS.ReadStream & { fd: 0 });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('hyper credentials ls', () => {
  it('ls sends one unfiltered request', async () => {
    fetchMock.mockImplementation(async () => response(listing([ROW, BACKUP])));
    expect((await run(['ls'])).code).toBe(0);
    expect(requests()).toEqual([`GET ${API}/connections?provider=password`]);
    expect(stdoutChunks.join('')).toBe([
      'LABEL        CONNECTION_ID  ENABLED  CREATED_AT            TAGS',
      'Work router  pw-1           yes      2026-12-04T10:00:00Z  {"environment":"prod","purpose":"mail"}',
      'Work backup  pw-2           no       2026-12-04T10:00:00Z  {"environment":"prod","purpose":"backup"}',
    ].join('\n') + '\n');
  });

  it('ls prints the header alone and [] when there are none', async () => {
    fetchMock.mockImplementation(async () => response(listing([])));
    expect((await run(['ls'])).stdout).toBe('LABEL  CONNECTION_ID  ENABLED  CREATED_AT  TAGS\n');
    expect((await run(['ls', '--json'], 'json')).stdout).toBe('[]\n');
  });

  it('ls fails instead of printing an empty list when the backend is down', async () => {
    fetchMock.mockImplementation(async () => response(listing([], { backend_available: false })));
    const table = await run(['ls']);
    expect(table).toMatchObject({ code: 1, stdout: '' });
    expect(table.message).toContain('Integration backend unavailable');
    expect(await run(['ls', '--json'], 'json')).toMatchObject({ code: 1, stdout: '' });
  });

  it('ls takes no filter and no page flag', async () => {
    for (const args of [['--name', 'x'], ['--tag', 'k=v'], ['--provider', 'x'], ['--limit', '1'], ['--page', '2'], ['work']]) {
      expect(await run(['ls', ...args]), args.join(' ')).toMatchObject({ code: 2, stdout: '' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ls --json is one array of summaries', async () => {
    fetchMock.mockImplementation(async () => response(listing([{ ...ROW, credentials: { password: CANARY } }])));
    const result = await run(['ls', '--json'], 'json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([SUMMARY]);
    expect(`${result.stdout}${result.stderr}`).not.toContain(CANARY);
  });
});

describe('hyper credentials search', () => {
  it('search sends the query and the repeated tags', async () => {
    fetchMock.mockImplementation(async () => response(listing([ROW], { filters_applied: true })));
    await run(['search', 'work', '--tag', 'environment=work', '--tag', 'purpose=mail']);
    expect(requests()).toEqual([`GET ${API}/connections?provider=password&query=work&tag=environment%3Dwork&tag=purpose%3Dmail`]);
  });

  it('search with neither a query nor a tag is a usage error', async () => {
    for (const args of [[], ['   ']]) {
      const result = await run(['search', ...args]);
      expect(result).toMatchObject({ code: 2, stdout: '' });
      expect(result.message).toContain('hyper credentials ls');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('search with an unknown flag is a usage error', async () => {
    // A valid query beside the flag, so only the flag can be the reason.
    for (const args of [['--name', 'work'], ['work', '--name', 'work'], ['work', '--name']]) {
      expect(await run(['search', ...args]), args.join(' ')).toMatchObject({ code: 2, stdout: '' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('search with no match exits zero', async () => {
    fetchMock.mockImplementation(async () => response(listing([], { filters_applied: true })));
    expect(await run(['search', 'nomatch'])).toMatchObject({ code: 0, stdout: 'LABEL  CONNECTION_ID  ENABLED  CREATED_AT  TAGS\n' });
    expect(await run(['search', 'nomatch', '--json'], 'json')).toMatchObject({ code: 0, stdout: '[]\n' });
  });
});

describe('hyper credentials get', () => {
  it('get sends the name as the selector', async () => {
    fetchMock.mockImplementation(async () => response(ANSWER));
    await run(['get', 'work-router']);
    expect(requests()).toEqual([`POST ${API}/credentials/password?connection_id=work-router`]);
    // An empty --id beside a name is none, so the name stays the address.
    await run(['get', 'work-router', '--id', '']);
    expect(requests()[1]).toBe(`POST ${API}/credentials/password?connection_id=work-router`);
  });

  it('get --id sends the id as the selector', async () => {
    fetchMock.mockImplementation(async () => response(ANSWER));
    await run(['get', '--id', '6d77d1eb-4a5b-4a57-b5bc-92e3a2d93b2e']);
    expect(requests()).toEqual([`POST ${API}/credentials/password?connection_id=6d77d1eb-4a5b-4a57-b5bc-92e3a2d93b2e`]);
  });

  it('get with both or neither is a usage error', async () => {
    for (const args of [['work-router', '--id', 'pw-1'], [], ['--id', ''], ['work-router', 'extra']]) {
      expect(await run(['get', ...args]), args.join(' ')).toMatchObject({ code: 2, stdout: '' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('get --field prints only the value', async () => {
    fetchMock.mockImplementation(async () => response(ANSWER));
    const result = await run(['get', 'work-router', '--field', 'password']);
    expect(result.stdout).toBe(`${CANARY}\n`);
    expect(result.stderr).toBe('');
  });

  it('get --json prints the whole object once', async () => {
    fetchMock.mockImplementation(async () => response(ANSWER));
    const result = await run(['get', 'work-router', '--json'], 'json');
    expect(JSON.parse(result.stdout)).toEqual(OBJECT);
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1);
  });

  it('get and set refusals expose the status, never the body, and print nothing on stdout', async () => {
    readFile.mockResolvedValue(JSON.stringify(DOCUMENT));
    for (const status of [403, 404, 409, 422, 503]) {
      fetchMock.mockImplementation(async () => response({ detail: PRIVATE }, status));
      for (const format of ['table', 'json'] as const) {
        const read = await run(['get', 'work-router'], format);
        expect(read, `get ${status} ${format}`).toMatchObject({ code: 1, stdout: '', stderr: '' });
        expect(read.message).toContain(`HTTP ${status}`);
        expect(read.message).not.toContain(PRIVATE);
        const write = await run(['set', '--id', 'pw-1', '--file', '/synthetic.json'], format);
        expect(write, `set ${status} ${format}`).toMatchObject({ code: 1, stdout: '', stderr: '' });
        expect(write.message).toContain(`HTTP ${status}`);
        expect(write.message).not.toContain(PRIVATE);
      }
    }
  });

  it('get and set print nothing of a refusal that is not JSON, nor of a transport that fails', async () => {
    readFile.mockResolvedValue(JSON.stringify(DOCUMENT));
    for (const format of ['table', 'json'] as const) {
      // The SDK falls back to the whole body when it is not JSON.
      fetchMock.mockImplementation(async () => new Response(`<html>${PRIVATE}</html>`, { status: 502, headers: { 'Content-Type': 'text/plain' } }));
      for (const args of [['get', 'work-router'], ['set', '--id', 'pw-1', '--file', '/synthetic.json']]) {
        const refused = await run(args, format);
        expect(refused, `${args[0]}, plain text, ${format}`).toMatchObject({ code: 1, stdout: '', stderr: '' });
        expect(refused.message, `${args[0]}, plain text, ${format}`).toContain('HTTP 502');
        expect(refused.message, `${args[0]}, plain text, ${format}`).not.toContain(PRIVATE);
      }
      // A transport that fails is not an HTTP error at all.
      fetchMock.mockRejectedValue(new TypeError(`fetch failed: ${PRIVATE}`));
      for (const args of [['get', 'work-router'], ['set', '--id', 'pw-1', '--file', '/synthetic.json']]) {
        const failed = await run(args, format);
        expect(failed, `${args[0]}, transport, ${format}`).toMatchObject({ code: 1, stdout: '', stderr: '' });
        expect(failed.message, `${args[0]}, transport, ${format}`).not.toContain(PRIVATE);
      }
    }
  });

  it('get with a missing or non-string field fails closed', async () => {
    fetchMock.mockImplementation(async () => response({ ...ANSWER, credentials: { ...CREDENTIALS, port: 9973 } }));
    // An empty field is a missing one: it must never print the whole object.
    for (const field of ['missing', 'port', '']) {
      for (const format of ['table', 'json'] as const) {
        expect(await run(['get', 'work-router', '--field', field], format), `${JSON.stringify(field)} ${format}`)
          .toMatchObject({ code: 1, stdout: '', stderr: '', message: 'Requested credential field is not a string' });
      }
    }
  });
});

describe('hyper credentials set', () => {
  it('set resolves first and creates when nothing has that name', async () => {
    readFile.mockResolvedValue(JSON.stringify(DOCUMENT));
    fetchMock.mockImplementation(routing(async () => response({ detail: 'Connection name not found' }, 404), async () => response({ connection: ROW })));
    const result = await run(['set', 'work-router', '--file', '/synthetic.json']);
    expect(result).toMatchObject({ code: 0, stdout: 'created work-router  pw-1\n', stderr: '' });
    expect(requests()).toEqual([`GET ${API}/connections?provider=password&name=work-router`, `POST ${API}/connections/password/import`]);
    expect(sentBody(1)).toEqual({ credentials: DOCUMENT.credentials, connection_config: {}, label: 'work-router' });
    expect(`${result.stdout}${result.stderr}`).not.toContain(CANARY);
    const json = await run(['set', 'work-router', '--file', '/synthetic.json'], 'json');
    expect(json).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(json.stdout)).toEqual(SUMMARY);
  });

  it('set replaces by the resolved id and keeps the name', async () => {
    readFile.mockResolvedValue(JSON.stringify(DOCUMENT));
    fetchMock.mockImplementation(routing(async () => response(listing([ROW], { filters_applied: true, connection: ROW })), async () => response({ connection: ROW })));
    const result = await run(['set', 'work-router', '--file', '/synthetic.json']);
    expect(result).toMatchObject({ code: 0, stdout: 'replaced work-router  pw-1\n', stderr: '' });
    expect(requests()).toEqual([`GET ${API}/connections?provider=password&name=work-router`, `POST ${API}/connections/password/import?connection_id=pw-1`]);
    expect(sentBody(1)).toEqual({ credentials: DOCUMENT.credentials, connection_config: {} });
    expect(`${result.stdout}${result.stderr}`).not.toContain(CANARY);
    const json = await run(['set', 'work-router', '--file', '/synthetic.json'], 'json');
    expect(json).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(json.stdout)).toEqual(SUMMARY);
  });

  it('set stops on an ambiguous name without writing', async () => {
    readFile.mockResolvedValue(JSON.stringify(DOCUMENT));
    fetchMock.mockImplementation(routing(async () => response({ detail: 'Ambiguous connection name; use connection_id: pw-1, pw-2' }, 409), async () => response({ connection: ROW })));
    const result = await run(['set', 'work-router', '--file', '/synthetic.json']);
    expect(result).toMatchObject({ code: 1, stdout: '', stderr: '' });
    expect(result.message).toContain('HTTP 409');
    expect(requests()).toEqual([`GET ${API}/connections?provider=password&name=work-router`]);
  });

  it('set --id sends that id and does not resolve', async () => {
    readFile.mockResolvedValue(JSON.stringify(DOCUMENT));
    fetchMock.mockImplementation(async () => response({ connection: ROW }));
    const result = await run(['set', '--id', 'pw-1', '--file', '/synthetic.json']);
    expect(result).toMatchObject({ code: 0, stdout: 'replaced pw-1  pw-1\n', stderr: '' });
    expect(requests()).toEqual([`POST ${API}/connections/password/import?connection_id=pw-1`]);
    expect(sentBody(0)).toEqual({ credentials: DOCUMENT.credentials, connection_config: {} });
  });

  it('set reports a refusal as a refusal', async () => {
    readFile.mockResolvedValue(JSON.stringify(DOCUMENT));
    // The resolve succeeds and the replace is refused, which is the owner's rule for a runtime key.
    fetchMock.mockImplementation(routing(async () => response(listing([ROW], { filters_applied: true, connection: ROW })), async () => response(REFUSED, 403)));
    for (const format of ['table', 'json'] as const) {
      fetchMock.mockClear();
      const result = await run(['set', 'work-router', '--file', '/synthetic.json'], format);
      expect(result, format).toMatchObject({ code: 1, stdout: '', stderr: '' });
      expect(result.message, format).toContain('HTTP 403');
      expect(result.message, format).not.toContain(REFUSED.detail);
      expect(requests(), format).toEqual([`GET ${API}/connections?provider=password&name=work-router`, `POST ${API}/connections/password/import?connection_id=pw-1`]);
    }
  });

  it('set reports a refused create as a refusal', async () => {
    readFile.mockResolvedValue(JSON.stringify(DOCUMENT));
    fetchMock.mockImplementation(routing(async () => response({ detail: 'Connection name not found' }, 404), async () => response(REFUSED, 403)));
    for (const format of ['table', 'json'] as const) {
      fetchMock.mockClear();
      const result = await run(['set', 'work-router', '--file', '/synthetic.json'], format);
      expect(result, format).toMatchObject({ code: 1, stdout: '', stderr: '' });
      expect(result.message, format).toContain('HTTP 403');
      expect(result.message, format).not.toContain(REFUSED.detail);
      expect(requests(), format).toEqual([`GET ${API}/connections?provider=password&name=work-router`, `POST ${API}/connections/password/import`]);
    }
  });

  it('set reports a refused resolve as a refusal', async () => {
    readFile.mockResolvedValue(JSON.stringify(DOCUMENT));
    fetchMock.mockImplementation(async () => response(REFUSED, 403));
    for (const format of ['table', 'json'] as const) {
      fetchMock.mockClear();
      const result = await run(['set', 'work-router', '--file', '/synthetic.json'], format);
      expect(result, format).toMatchObject({ code: 1, stdout: '', stderr: '' });
      expect(result.message, format).toContain('HTTP 403');
      expect(result.message, format).not.toContain(REFUSED.detail);
      expect(requests(), format).toEqual([`GET ${API}/connections?provider=password&name=work-router`]);
    }
  });

  it('set with both or neither is a usage error', async () => {
    for (const args of [['work-router', '--id', 'pw-1', '--file', '-'], ['--file', '-']]) {
      expect(await run(['set', ...args]), args.join(' ')).toMatchObject({ code: 2, stdout: '' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(stdin.reads).toBe(0);
  });

  it('set without --file is refused unread at a terminal, with the line it always printed', async () => {
    stdin.isTTY = true;
    for (const args of [['set', 'work-router'], ['set', 'work-router', '--file', ''], ['set', '--id', 'pw-1'], ['set', 'work-router', '--tag', 'purpose=mail']]) {
      const result = await run(args);
      expect(result, args.join(' ')).toMatchObject({ code: 2, stdout: '', stderr: '' });
      expect(result.message, args.join(' ')).toBe('--file is required; use - for stdin');
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(stdin.reads).toBe(0);
  });

  it('set never echoes an invalid credential file', async () => {
    readFile.mockResolvedValue(PRIVATE);
    const invalid = await run(['set', 'work-router', '--file', '/synthetic.json']);
    expect(invalid).toMatchObject({ code: 2, stdout: '', stderr: '' });
    expect(invalid.message).toBe('Could not read native Nango credentials JSON (expected credentials and optional connection_config objects)');
    readFile.mockRejectedValue(new Error(`EISDIR: readfile '${PRIVATE}'`));
    const unreadable = await run(['set', 'work-router', '--file', '/synthetic/directory.json']);
    expect(unreadable).toMatchObject({ code: 2, stdout: '' });
    expect(unreadable.message).toBe(invalid.message);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(stdin.reads).toBe(0);
  });

  it('set refuses a document of the right kind and the wrong shape', async () => {
    for (const document of ['[]', '{}', '{"credentials":{"type":"BASIC"},"extra":1}', '{"credentials":{"type":"BASIC"},"connection_config":"host"}']) {
      readFile.mockResolvedValue(document);
      const result = await run(['set', 'work-router', '--file', '/synthetic.json']);
      expect(result, document).toMatchObject({ code: 2, stdout: '', stderr: '', message: 'Could not read native Nango credentials JSON (expected credentials and optional connection_config objects)' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(stdin.reads).toBe(0);
  });

  it('set never echoes an upstream error body', async () => {
    readFile.mockResolvedValue(JSON.stringify(DOCUMENT));
    fetchMock.mockImplementation(async () => response({ detail: PRIVATE }, 400));
    const result = await run(['set', '--id', 'pw-1', '--file', '/synthetic.json']);
    expect(result).toMatchObject({ code: 1, stdout: '', stderr: '' });
    expect(result.message).toContain('HTTP 400');
    expect(result.message).not.toContain(PRIVATE);
  });

  it('set --provider sends that provider on both calls', async () => {
    readFile.mockResolvedValue(JSON.stringify(DOCUMENT));
    const key = { ...ROW, connection_id: 'key-1', label: 'my-key' };
    fetchMock.mockImplementation(routing(async () => response({ connections: { openai: { backend_available: true, connected: true, filters_applied: true, connections: [key] } } }), async () => response({ connection: key })));
    const result = await run(['set', 'my-key', '--provider', 'openai', '--file', '/synthetic.json']);
    expect(result).toMatchObject({ code: 0, stdout: 'replaced my-key  key-1\n' });
    expect(requests()).toEqual([`GET ${API}/connections?provider=openai&name=my-key`, `POST ${API}/connections/openai/import?connection_id=key-1`]);
  });
});

describe('hyper credentials set without --file', () => {
  const createStore = () => routing(async () => response({ detail: 'Connection name not found' }, 404), async () => response({ connection: ROW }));
  const unreadable = 'Could not read native Nango credentials JSON (expected credentials and optional connection_config objects)';

  it('reads a piped stdin exactly as --file - does', async () => {
    fetchMock.mockImplementation(createStore());
    const pipedRun = await run(['set', 'work-router', '--tag', 'purpose=mail']);
    expect(pipedRun).toMatchObject({ code: 0, stdout: 'created work-router  pw-1\n', stderr: '' });
    expect(stdin.reads).toBe(1);
    expect(readFile).not.toHaveBeenCalled();
    expect(requests()).toEqual([`GET ${API}/connections?provider=password&name=work-router`, `POST ${API}/connections/password/import`]);
    expect(sentBody(1)).toEqual({ credentials: DOCUMENT.credentials, connection_config: {}, label: 'work-router', tags: { purpose: 'mail' } });
    expect(`${pipedRun.stdout}${pipedRun.stderr}`).not.toContain(CANARY);
  });

  it('reads a redirected stdin the same way: a redirect is not a terminal either', async () => {
    // A file redirect hands over its whole content before EOF, in one piece.
    piped = [Buffer.from(JSON.stringify(DOCUMENT))];
    fetchMock.mockImplementation(routing(async () => response(listing([ROW], { filters_applied: true, connection: ROW })), async () => response({ connection: ROW })));
    const redirected = await run(['set', 'work-router']);
    expect(redirected).toMatchObject({ code: 0, stdout: 'replaced work-router  pw-1\n', stderr: '' });
    expect(stdin.reads).toBe(1);
    expect(readFile).not.toHaveBeenCalled();
    expect(requests()).toEqual([`GET ${API}/connections?provider=password&name=work-router`, `POST ${API}/connections/password/import?connection_id=pw-1`]);
    expect(sentBody(1)).toEqual({ credentials: DOCUMENT.credentials, connection_config: {} });
  });

  it('an empty stdin is the empty document: the fixed line, nothing sent, nothing echoed', async () => {
    piped = [];
    const result = await run(['set', 'work-router']);
    expect(result).toMatchObject({ code: 2, stdout: '', stderr: '' });
    expect(result.message).toBe(unreadable);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a piped document of the wrong shape is refused the same way, and none of it is echoed', async () => {
    piped = [Buffer.from(PRIVATE)];
    const result = await run(['set', 'work-router']);
    expect(result).toMatchObject({ code: 2, stdout: '', stderr: '' });
    expect(result.message).toBe(unreadable);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('--file <path> wins over a piped stdin, which is never touched', async () => {
    readFile.mockResolvedValue(JSON.stringify({ credentials: { type: 'BASIC', username: 'login', password: CANARY } }));
    fetchMock.mockImplementation(createStore());
    await run(['set', 'work-router', '--file', '/synthetic.json']);
    expect(stdin.reads).toBe(0);
    expect(sentBody(1)).toEqual({ credentials: { type: 'BASIC', username: 'login', password: CANARY }, connection_config: {}, label: 'work-router' });
  });

  it('--file - at a terminal still reads stdin, as it always did', async () => {
    stdin.isTTY = true;
    fetchMock.mockImplementation(createStore());
    const result = await run(['set', 'work-router', '--file', '-']);
    expect(result).toMatchObject({ code: 0, stdout: 'created work-router  pw-1\n' });
    expect(stdin.reads).toBe(1);
  });

  it('an empty --file value counts as omitted', async () => {
    fetchMock.mockImplementation(createStore());
    const result = await run(['set', 'work-router', '--file', '']);
    expect(result).toMatchObject({ code: 0, stdout: 'created work-router  pw-1\n' });
    expect(stdin.reads).toBe(1);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('a usage error never reads stdin', async () => {
    for (const args of [['set', 'work-router', '--id', 'pw-1'], ['set'], ['set', '--id', ''], ['set', 'work-router', 'extra']]) {
      expect(await run(args), args.join(' ')).toMatchObject({ code: 2, stdout: '' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(stdin.reads).toBe(0);
  });
});

describe('hyper credentials stat', () => {
  const stamped = () => listing([STAMPED], { filters_applied: true, connection: STAMPED });

  it('stat by name sends one read of the listing route and prints the seven columns', async () => {
    fetchMock.mockImplementation(async () => response(stamped()));
    const result = await run(['stat', 'work-router']);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(requests()).toEqual([`GET ${API}/connections?provider=password&name=work-router`]);
    expect(result.stdout).toBe(STAT_TABLE);
  });

  it('stat --json is one object in the listing-row shape', async () => {
    fetchMock.mockImplementation(async () => response(stamped()));
    const result = await run(['stat', 'work-router', '--json'], 'json');
    expect(JSON.parse(result.stdout)).toEqual(DEPOSIT);
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1);
    expect(result.stderr).toBe('');
  });

  it('stat --id matches the id exactly over one unfiltered listing', async () => {
    fetchMock.mockImplementation(async () => response(listing([
      { ...ROW, connection_id: 'real-id', label: 'pw-2' },
      { ...STAMPED, connection_id: 'pw-2', label: 'Work backup' },
    ])));
    const result = await run(['stat', '--id', 'pw-2']);
    expect(result).toMatchObject({ code: 0 });
    expect(requests()).toEqual([`GET ${API}/connections?provider=password`]);
    // The row whose id it is, never the row that carries the same text as its name.
    expect(result.stdout).toBe([
      STAT_TABLE.split('\n')[0],
      'Work backup  pw-2           yes      2026-12-04T10:00:00Z  2026-12-10T08:00:00.000Z  {"purpose":"mail","runtime":"agent","runtime_agent":"a-1"}  a-1',
    ].join('\n') + '\n');
    expect(result.stdout).not.toContain('real-id');
  });

  it('stat --id is an exact match on an id: a name, or the start of an id, is not found', async () => {
    // The listing holds pw-1, labelled Work router. Neither the label, in any spelling, nor a prefix of the id is an id.
    fetchMock.mockImplementation(async () => response(listing([STAMPED])));
    for (const id of ['Work router', 'work-router', 'pw', 'PW-1']) {
      const result = await run(['stat', '--id', id]);
      expect(result, id).toMatchObject({ code: 1, stdout: '', stderr: '' });
      expect(result.message, id).toBe('failed to stat credential: Connection not found');
    }
    // Each attempt made one unfiltered listing and nothing else: no name lookup was ever tried.
    expect(requests()).toEqual(Array.from({ length: 4 }, () => `GET ${API}/connections?provider=password`));
  });

  it('stat --id answers a nameless, disabled, never-stamped credential: blank cells where a value is absent', async () => {
    const nameless = { connection_id: 'pw-3', created_at: '2026-12-04T10:00:00Z', enabled: false, tags: {} };
    fetchMock.mockImplementation(async () => response(listing([nameless])));
    const result = await run(['stat', '--id', 'pw-3']);
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toBe([
      'LABEL  CONNECTION_ID  ENABLED  CREATED_AT            UPDATED_AT  TAGS  DEPOSITED_BY',
      '       pw-3           no       2026-12-04T10:00:00Z              {}',
    ].join('\n') + '\n');
  });

  it('stat a disabled credential answers instead of refusing, unlike get', async () => {
    const off = { ...STAMPED, enabled: false };
    fetchMock.mockImplementation(async () => response(listing([off], { filters_applied: true, connection: off })));
    const result = await run(['stat', 'work-router']);
    expect(result.code).toBe(0);
    expect(result.stdout.split('\n')[1]).toMatch(/^Work router  pw-1           no /);
    expect(requests()).toEqual([`GET ${API}/connections?provider=password&name=work-router`]);
  });

  it('stat a miss, a tie, a refusal and an unavailable backend: exit 1, nothing on stdout, the server text', async () => {
    const cases: [() => Response, string][] = [
      [() => response({ detail: 'Connection name not found' }, 404), 'failed to stat credential: Connection name not found'],
      [() => response({ detail: 'Ambiguous connection name; use connection_id: pw-1, pw-2' }, 409), 'failed to stat credential: Ambiguous connection name; use connection_id: pw-1, pw-2'],
      [() => response(listing([], { backend_available: false })), 'failed to stat credential: Integration backend unavailable'],
      [() => response({ detail: 'This key requires api:self access' }, 403), 'failed to stat credential: This key requires api:self access'],
      [() => response({ detail: 'Unknown integration' }, 404), 'failed to stat credential: Unknown integration'],
    ];
    for (const [answer, message] of cases) {
      for (const format of ['table', 'json'] as const) {
        fetchMock.mockImplementation(async () => answer());
        const result = await run(['stat', 'work-router'], format);
        expect(result, `${message} ${format}`).toMatchObject({ code: 1, stdout: '', stderr: '' });
        expect(result.message, format).toBe(message);
      }
    }
  });

  it('stat --id with no such id says Connection not found, the server wording for an id miss', async () => {
    fetchMock.mockImplementation(async () => response(listing([ROW])));
    const result = await run(['stat', '--id', 'no-such-id']);
    expect(result).toMatchObject({ code: 1, stdout: '', stderr: '' });
    expect(result.message).toBe('failed to stat credential: Connection not found');
    expect(requests()).toEqual([`GET ${API}/connections?provider=password`]);
  });

  it('stat never calls the credential route and never prints a value', async () => {
    const carrying = { ...STAMPED, credentials: { password: CANARY } };
    fetchMock.mockImplementation(async () => response(listing([carrying], { filters_applied: true, connection: carrying })));
    for (const format of ['table', 'json'] as const) {
      for (const args of [['stat', 'work-router'], ['stat', '--id', 'pw-1']]) {
        const result = await run(args, format);
        expect(`${result.stdout}${result.stderr}${result.message}`).not.toContain(CANARY);
      }
    }
    expect(requests()).toEqual([
      `GET ${API}/connections?provider=password&name=work-router`, `GET ${API}/connections?provider=password`,
      `GET ${API}/connections?provider=password&name=work-router`, `GET ${API}/connections?provider=password`,
    ]);
  });

  it('stat takes exactly one of a name and --id, and no flag of its own', async () => {
    for (const args of [[], ['work-router', '--id', 'pw-1'], ['--id', '']]) {
      const result = await run(['stat', ...args]);
      expect(result, args.join(' ')).toMatchObject({ code: 2, stdout: '' });
      expect(result.message, args.join(' ')).toBe('usage: hyper credentials stat (<name> | --id ID) [--json]');
    }
    for (const args of [['work-router', 'extra'], ['--id', 'pw-1', '--provider', 'openai'], ['--id', 'pw-1', '--tag', 'k=v'], ['--id', 'pw-1', '--field', 'password'], ['--id', 'pw-1', '--nope']]) {
      expect(await run(['stat', ...args]), args.join(' ')).toMatchObject({ code: 2, stdout: '' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stat takes a leading-hyphen name after --', async () => {
    const edged = { ...STAMPED, connection_id: 'edge', label: '-edge-' };
    fetchMock.mockImplementation(async () => response(listing([edged], { filters_applied: true, connection: edged })));
    const result = await run(['stat', '--', '-edge-']);
    expect(result).toMatchObject({ code: 0 });
    expect(requests()).toEqual([`GET ${API}/connections?provider=password&name=-edge-`]);
    expect(result.stdout).toContain('-edge-  edge');
  });
});

describe('hyper credentials against an older facade', () => {
  it('a row the facade did not stamp has no updatedAt key in ls --json', async () => {
    fetchMock.mockImplementation(async () => response(listing([ROW, STAMPED])));
    const result = await run(['ls', '--json'], 'json');
    const rows = JSON.parse(result.stdout);
    expect(rows).toEqual([SUMMARY, DEPOSIT]);
    expect(Object.keys(rows[0])).not.toContain('updatedAt');
    expect(Object.keys(rows[1])).toContain('updatedAt');
  });

  it('stat shows a blank UPDATED_AT and prints no updatedAt key', async () => {
    fetchMock.mockImplementation(async () => response(listing([ROW], { filters_applied: true, connection: ROW })));
    const table = await run(['stat', 'work-router']);
    expect(table.stdout).toBe([
      'LABEL        CONNECTION_ID  ENABLED  CREATED_AT            UPDATED_AT  TAGS                                     DEPOSITED_BY',
      'Work router  pw-1           yes      2026-12-04T10:00:00Z              {"environment":"prod","purpose":"mail"}',
    ].join('\n') + '\n');
    const json = await run(['stat', 'work-router', '--json'], 'json');
    expect(JSON.parse(json.stdout)).toEqual(SUMMARY);
    expect(json.stdout).not.toContain('updatedAt');
  });

  it('set --json against an unstamped answer prints what it printed before', async () => {
    readFile.mockResolvedValue(JSON.stringify(DOCUMENT));
    fetchMock.mockImplementation(routing(async () => response({ detail: 'Connection name not found' }, 404), async () => response({ connection: ROW })));
    const result = await run(['set', 'work-router', '--file', '/synthetic.json'], 'json');
    // The same keys, in the same order, as before the stamp existed.
    expect(Object.keys(JSON.parse(result.stdout))).toEqual(['id', 'errors', 'hyperEnabled', 'label', 'tags', 'createdAt']);
    expect(JSON.parse(result.stdout)).toEqual(SUMMARY);
    expect(result.stdout).not.toContain('updatedAt');
  });
});

describe('hyper credentials registry and help', () => {
  it('credentials is registered and in the root help', () => {
    expect(findGroup('credentials')).toBe(credentials);
    expect(renderRootHelp(GROUPS)).toContain('credentials');
    expect(renderRootHelp(GROUPS)).toContain(credentials.summary);
  });

  it('help lists stat, and --file as optional on set', () => {
    const help = renderGroupHelp(credentials);
    for (const line of [
      'hyper credentials stat <name> [--json]',
      'hyper credentials stat --id ID [--json]',
      'hyper credentials set <name> [--file <path|->] [--tag KEY=VALUE ...] [--provider NAME]',
      'hyper credentials set --id ID [--file <path|->] [--tag KEY=VALUE ...] [--provider NAME]',
    ]) expect(help).toContain(`  ${line}\n`);
    expect(help).not.toContain(' --file <path|-> [');
    expect(credentials.usage).toHaveLength(8);
  });

  it('an unknown subcommand names all five', async () => {
    const result = await run(['stats', 'work-router']);
    expect(result).toMatchObject({ code: 2, stdout: '' });
    expect(result.message).toBe("unknown credentials command 'stats' (expected: ls, search, stat, get, set)");
  });
});

describe('hyper credentials docs', () => {
  it('the docs page exists and is in the navigation', () => {
    const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
    const page = read('docs/cli/commands/credentials.mdx');
    for (const command of ['hyper credentials ls', 'hyper credentials search', 'hyper credentials stat', 'hyper credentials get', 'hyper credentials set']) {
      expect(page, command).toContain(command);
    }
    const navigation = JSON.stringify(JSON.parse(read('docs/docs.json')));
    expect(navigation).toContain('cli/commands/credentials');
    expect(read('docs/cli/index.mdx')).toContain('| `hyper credentials` |');
    expect(read('docs/cli/commands/integrations.mdx')).toContain('](/cli/commands/credentials)');
  });
});

describe('hyper credentials: further rules', () => {
  it('search prints the table and the JSON that ls prints', async () => {
    fetchMock.mockImplementation(async () => response(listing([ROW, BACKUP], { filters_applied: true })));
    await run(['ls']);
    const lsTable = stdoutChunks.join('');
    await run(['ls', '--json'], 'json');
    const lsJson = stdoutChunks.join('');
    await run(['search', 'work']);
    expect(stdoutChunks.join('')).toBe(lsTable);
    await run(['search', 'work', '--json'], 'json');
    expect(stdoutChunks.join('')).toBe(lsJson);
  });

  it('search with a tag and no query sends the tag alone', async () => {
    fetchMock.mockImplementation(async () => response(listing([ROW], { filters_applied: true })));
    await run(['search', '--tag', 'purpose=mail']);
    expect(requests()).toEqual([`GET ${API}/connections?provider=password&tag=purpose%3Dmail`]);
  });

  it('get without --field prints the whole object once', async () => {
    fetchMock.mockImplementation(async () => response(ANSWER));
    const result = await run(['get', 'work-router']);
    expect(result.stdout).toBe(`${JSON.stringify(OBJECT, null, 2)}\n`);
    expect(result.stderr).toBe('');
  });

  it('set reads the document from stdin with --file -', async () => {
    fetchMock.mockImplementation(routing(async () => response({ detail: 'Connection name not found' }, 404), async () => response({ connection: ROW })));
    const result = await run(['set', 'work-router', '--file', '-', '--tag', 'purpose=mail']);
    expect(result).toMatchObject({ code: 0, stdout: 'created work-router  pw-1\n' });
    expect(stdin.reads).toBe(1);
    expect(readFile).not.toHaveBeenCalled();
    expect(sentBody(1)).toEqual({ credentials: DOCUMENT.credentials, connection_config: {}, label: 'work-router', tags: { purpose: 'mail' } });
  });
});
