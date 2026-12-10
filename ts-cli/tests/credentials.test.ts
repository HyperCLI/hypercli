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
import { renderRootHelp } from '../src/core/help.js';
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

let stdoutChunks: string[];
let stderrChunks: string[];
let fetchMock: ReturnType<typeof vi.fn>;
let stdin: { reads: number; [Symbol.asyncIterator](): AsyncIterableIterator<Buffer> };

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
  stdin = {
    reads: 0,
    [Symbol.asyncIterator]() {
      stdin.reads += 1;
      return (async function * () { yield Buffer.from(JSON.stringify(DOCUMENT)); })()[Symbol.asyncIterator]();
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

  it('set requires --file', async () => {
    const result = await run(['set', 'work-router']);
    expect(result).toMatchObject({ code: 2, stdout: '' });
    expect(result.message).toBe('--file is required; use - for stdin');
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

describe('hyper credentials registry and help', () => {
  it('credentials is registered and in the root help', () => {
    expect(findGroup('credentials')).toBe(credentials);
    expect(renderRootHelp(GROUPS)).toContain('credentials');
  });
});

describe('hyper credentials docs', () => {
  it('the docs page exists and is in the navigation', () => {
    const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
    const page = read('docs/cli/commands/credentials.mdx');
    for (const command of ['hyper credentials ls', 'hyper credentials search', 'hyper credentials get', 'hyper credentials set']) {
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
