import { describe, expect, it } from 'vitest';
import * as root from '../src/index.js';
import * as browser from '../src/browser.js';
import {
  Artifact,
  ConnectionRequestArtifact,
  ExcerptArtifact,
  HostRequestArtifact,
  LinkArtifact,
  ReplyInteraction,
  TableArtifact,
  type HostRequestArtifactInput,
} from '../src/artifacts.js';

const reply = () => new ReplyInteraction([
  { id: 'fuzzy_yes', label: 'Yes' },
  { id: 'fuzzy_no', label: 'No' },
]);

const hostInput = (): HostRequestArtifactInput => ({
  requestId: 'request-1',
  host: { handle: 'mbp' },
  operation: { kind: 'connect', port: 5173 },
});

const connectionInput = () => ({
  provider: 'google-mail',
  can: ['Read messages in your inbox', 'Draft replies for you to approve'],
  cannot: ['Send mail without asking you', 'Delete messages'],
});

describe('Artifact and ReplyInteraction', () => {
  it('serializes generic evidence as an exact plain v1 dictionary', () => {
    const data = JSON.parse('{"zero":0,"empty":"","false":false,"null":null,"nested":{"value":[1,true]},"__proto__":{"literal":true}}') as Record<string, unknown>;
    const artifact = new Artifact(data, { title: 'Build result' });

    expect(artifact.toJSON()).toEqual({ v: 1, title: 'Build result', data });
    expect(JSON.parse(JSON.stringify(artifact))).toEqual({ v: 1, title: 'Build result', data });
    expect(Object.keys(artifact.toJSON())).toEqual(['v', 'title', 'data']);
    expect(Object.keys(artifact.toJSON().data)).toEqual(Object.keys(data));
    expect(Object.hasOwn(artifact.toJSON().data, '__proto__')).toBe(true);
    expect(artifact.interaction).toBeUndefined();
  });

  it('composes generic data with the exact authored reply interaction', () => {
    const artifact = new Artifact({}, { title: 'Do you like pizza?', interaction: reply() });

    expect(artifact.toJSON()).toEqual({
      v: 1,
      title: 'Do you like pizza?',
      data: {},
      interaction: {
        kind: 'reply',
        options: [{ id: 'fuzzy_yes', label: 'Yes' }, { id: 'fuzzy_no', label: 'No' }],
      },
    });
    expect(Object.keys(artifact.toJSON())).toEqual(['v', 'title', 'data', 'interaction']);
  });

  it('omits absent optional fields without manufacturing defaults', () => {
    expect(new Artifact({}).toJSON()).toEqual({ v: 1, data: {} });
    expect(new Artifact({}, { title: undefined, interaction: undefined }).toJSON()).toEqual({ v: 1, data: {} });
    expect(Object.keys(new Artifact({}).toJSON())).toEqual(['v', 'data']);
    expect(reply().toJSON()).not.toHaveProperty('grant');
    expect(reply().toJSON()).not.toHaveProperty('token');
    expect(reply().toJSON()).not.toHaveProperty('callback');
  });

  it('defensively copies and freezes authored JSON without changing its values', () => {
    const source = { nested: { count: 1 }, list: [1, { valid: true }] };
    const artifact = new Artifact(source);
    source.nested.count = 2;
    source.list[0] = 9;

    expect(Object.isFrozen(artifact.data)).toBe(true);
    expect(Object.isFrozen(artifact.data.nested)).toBe(true);
    expect(artifact.toJSON().data).toEqual({ nested: { count: 1 }, list: [1, { valid: true }] });

    const output = artifact.toJSON();
    (output.data.nested as { count: number }).count = 3;
    expect(artifact.toJSON().data).toEqual({ nested: { count: 1 }, list: [1, { valid: true }] });
  });

  it.each([
    null,
    [],
    { bad: undefined },
    { bad: Number.NaN },
    { bad: Number.POSITIVE_INFINITY },
    { bad: 1n },
    { bad: () => false },
    { bad: Symbol('not-json') },
    { bad: new Date(0) },
    { bad: new Map() },
    { bad: Array(1) },
    { bad: '\ud800' },
  ])('rejects non-JSON or changed data instead of silently normalizing it', data => {
    expect(() => new Artifact(data as never)).toThrow(TypeError);
  });

  it('enforces the v1 open-container depth starting at the artifact envelope', () => {
    const nested = (count: number) => {
      let value: unknown = 0;
      for (let index = 0; index < count; index++) value = { value };
      return value as Record<string, unknown>;
    };
    expect(() => new Artifact(nested(31))).not.toThrow();
    expect(() => new Artifact(nested(32))).toThrow(TypeError);
  });

  it.each([
    { title: 7 },
    { interaction: { kind: 'reply', options: [{ id: 'one', label: 'One' }] } },
    { grant: true },
    { token: 'not-an-envelope-field' },
    { credentials: {} },
    { look: 'table' },
  ])('rejects non-v1, authority, and view envelope options: %j', options => {
    expect(() => new Artifact({}, options as never)).toThrow(TypeError);
  });

  it('rejects invalid Unicode in member names and titles', () => {
    expect(() => new Artifact({ '\ud800': true })).toThrow(TypeError);
    expect(() => new Artifact({}, { title: '\ud800' })).toThrow(TypeError);
  });

  it('keeps reply options exact, ordered, unique, and defensively copied', () => {
    const options = [{ id: 'opaque:no/yes', label: 'No' }, { id: 'opaque:yes/no', label: 'Yes' }];
    const interaction = new ReplyInteraction(options);
    options[0].label = 'Changed';

    expect(interaction.toJSON().options).toEqual([
      { id: 'opaque:no/yes', label: 'No' },
      { id: 'opaque:yes/no', label: 'Yes' },
    ]);
    expect(Object.isFrozen(interaction)).toBe(true);
    expect(Object.isFrozen(interaction.options)).toBe(true);
    expect(Object.isFrozen(interaction.options[0])).toBe(true);
  });

  it.each([
    null,
    {},
    [],
    Array.from({ length: 9 }, (_, index) => ({ id: `id-${index}`, label: 'Label' })),
    [{ id: 'same', label: 'One' }, { id: 'same', label: 'Two' }],
    [{ id: ' \t ', label: 'One' }],
    [{ id: 'one', label: '   ' }],
    [{ id: '', label: 'One' }],
    [{ id: 'one', label: 'One', grant: true }],
    [{ id: 'one', label: 'One', token: 'no' }],
    [{ id: '\ud800', label: 'One' }],
  ])('rejects malformed or authority-bearing reply options: %j', options => {
    expect(() => new ReplyInteraction(options as never)).toThrow(TypeError);
  });
});

describe('HostRequestArtifact', () => {
  it('constructs the exact connect dictionary and typed accessors', () => {
    const artifact = new HostRequestArtifact(hostInput(), { title: 'Open port 5173' });

    expect(artifact).toBeInstanceOf(Artifact);
    expect(artifact.toJSON()).toEqual({
      v: 1,
      title: 'Open port 5173',
      data: { type: 'hypercli.host-request', requestId: 'request-1', host: { handle: 'mbp' }, operation: { kind: 'connect', port: 5173 } },
    });
    expect(Object.keys(artifact.toJSON().data)).toEqual(['type', 'requestId', 'host', 'operation']);
    expect(artifact.requestId).toBe('request-1');
    expect(artifact.handle).toBe('mbp');
    expect(artifact.operation).toEqual({ kind: 'connect', port: 5173 });
  });

  it('uses host wire names and preserves exec optional-field omission and order', () => {
    const complete = new HostRequestArtifact({
      requestId: 'exec-1',
      host: { handle: 'mbp' },
      operation: { kind: 'exec', argv: ['/usr/bin/git', 'status', '--short'], cwd: '/tmp', timeout: 30, piped_stdin: false },
    });
    expect(complete.toJSON().data.operation).toEqual({
      kind: 'exec', argv: ['/usr/bin/git', 'status', '--short'], cwd: '/tmp', timeout: 30, piped_stdin: false,
    });
    expect(Object.keys((complete.toJSON().data.operation as Record<string, unknown>))).toEqual([
      'kind', 'argv', 'cwd', 'timeout', 'piped_stdin',
    ]);

    const minimal = new HostRequestArtifact({
      requestId: 'exec-2', host: { handle: 'mbp' }, operation: { kind: 'exec', argv: ['/bin/echo', 'two words'] },
    });
    expect(minimal.toJSON().data.operation).toEqual({ kind: 'exec', argv: ['/bin/echo', 'two words'] });
    expect(minimal.toJSON().data.operation).not.toHaveProperty('timeout');
    expect(minimal.toJSON().data.operation).not.toHaveProperty('piped_stdin');
  });

  it.each([
    null,
    { ...hostInput(), requestId: ' ' },
    { ...hostInput(), requestId: 'x'.repeat(129) },
    { ...hostInput(), host: { handle: '' } },
    { ...hostInput(), host: { handle: 'mbp', token: 'no' } },
    { ...hostInput(), operation: { kind: 'connect', port: 0 } },
    { ...hostInput(), operation: { kind: 'connect', port: 65536 } },
    { ...hostInput(), operation: { kind: 'connect', port: 1.5 } },
    { ...hostInput(), operation: { kind: 'connect', port: 5173, grant: true } },
    { ...hostInput(), operation: { kind: 'exec', argv: [] } },
    { ...hostInput(), operation: { kind: 'exec', argv: [''] } },
    { ...hostInput(), operation: { kind: 'exec', argv: ['cmd', 1] } },
    { ...hostInput(), operation: { kind: 'exec', argv: ['cmd\0bad'] } },
    { ...hostInput(), operation: { kind: 'exec', argv: ['cmd'], timeout: 0 } },
    { ...hostInput(), operation: { kind: 'exec', argv: ['cmd'], timeout: 301 } },
    { ...hostInput(), operation: { kind: 'exec', argv: ['cmd'], piped_stdin: 'no' } },
    { ...hostInput(), operation: { kind: 'exec', argv: ['cmd'], cwd: null } },
    { ...hostInput(), operation: { kind: 'other' } },
    { ...hostInput(), token: 'not-a-data-field' },
  ])('rejects malformed host requests and authority fields: %j', data => {
    expect(() => new HostRequestArtifact(data as never)).toThrow(TypeError);
  });

  it('does not turn host evidence into an authored reply or a view model', () => {
    expect(() => new HostRequestArtifact(hostInput(), { interaction: reply() } as never)).toThrow(TypeError);
    expect(() => new HostRequestArtifact(hostInput(), { look: 'host' } as never)).toThrow(TypeError);
  });
});

describe('ConnectionRequestArtifact', () => {
  it('constructs the exact connect-an-app dictionary with optional reason omitted', () => {
    const artifact = new ConnectionRequestArtifact(connectionInput(), { title: 'Connect Gmail' });

    expect(artifact.toJSON()).toEqual({
      v: 1,
      title: 'Connect Gmail',
      data: { type: 'hypercli.connection-request', ...connectionInput() },
    });
    expect(artifact.provider).toBe('google-mail');
    expect(artifact.can).toEqual(connectionInput().can);
    expect(artifact.cannot).toEqual(connectionInput().cannot);
    expect(artifact.reason).toBeUndefined();
    expect(artifact.toJSON().data).not.toHaveProperty('reason');
  });

  it('preserves an explicitly empty reason and defensively copies scope prose', () => {
    const input = { ...connectionInput(), reason: '' };
    const artifact = new ConnectionRequestArtifact(input);
    input.can[0] = 'Changed';

    expect(artifact.reason).toBe('');
    expect(artifact.toJSON().data).toHaveProperty('reason', '');
    expect(artifact.can[0]).toBe('Read messages in your inbox');
  });

  it.each([
    { ...connectionInput(), provider: '' },
    { ...connectionInput(), provider: 7 },
    { ...connectionInput(), can: [] },
    { ...connectionInput(), cannot: [] },
    { ...connectionInput(), can: 'everything' },
    { ...connectionInput(), can: [''] },
    { ...connectionInput(), cannot: [1] },
    { ...connectionInput(), reason: 3 },
    { ...connectionInput(), credentials: { token: 'no' } },
  ])('rejects malformed connection requests and credential fields: %j', data => {
    expect(() => new ConnectionRequestArtifact(data as never)).toThrow(TypeError);
  });

  it('keeps connection evidence separate from generic replies and view metadata', () => {
    expect(() => new ConnectionRequestArtifact(connectionInput(), { interaction: reply() } as never)).toThrow(TypeError);
    expect(() => new ConnectionRequestArtifact(connectionInput(), { destination: 'Settings' } as never)).toThrow(TypeError);
  });
});

describe('TableArtifact', () => {
  it('preserves rows, literal cells, and extra facts while injecting data.type', () => {
    const artifact = new TableArtifact({
      columns: [{ key: 'empty', label: 'Empty' }, { key: 'zero', label: 'Zero' }],
      rows: [{ empty: '', zero: 0 }],
      Source: 'Local fixture',
      Nested: { false: false, null: null },
    });

    expect(artifact.toJSON()).toEqual({
      v: 1,
      data: {
        type: 'hypercli.table',
        columns: [{ key: 'empty', label: 'Empty' }, { key: 'zero', label: 'Zero' }],
        rows: [{ empty: '', zero: 0 }],
        Source: 'Local fixture',
        Nested: { false: false, null: null },
      },
    });
    expect(Object.keys(artifact.toJSON().data)).toEqual(['type', 'columns', 'rows', 'Source', 'Nested']);
    expect(artifact.columns.map(column => column.key)).toEqual(['empty', 'zero']);
    expect(artifact.rows).toEqual([{ empty: '', zero: 0 }]);
  });

  it('accepts empty rows and composes with authored replies', () => {
    const artifact = new TableArtifact({ columns: [{ key: 'result', label: 'Result' }], rows: [] }, { interaction: reply() });
    expect(artifact.toJSON().data).toEqual({
      type: 'hypercli.table', columns: [{ key: 'result', label: 'Result' }], rows: [],
    });
    expect(artifact.toJSON().interaction).toEqual(reply().toJSON());
  });

  it.each([
    { columns: [], rows: [] },
    { columns: Array.from({ length: 9 }, (_, index) => ({ key: `k${index}`, label: 'Label' })), rows: [] },
    { columns: [{ key: 'x', label: 'One' }, { key: 'x', label: 'Two' }], rows: [] },
    { columns: [{ key: ' ', label: 'One' }], rows: [] },
    { columns: [{ key: 'x', label: '' }], rows: [] },
    { columns: [{ key: 'x', label: 'One', grant: true }], rows: [] },
    { columns: [{ key: 'x', label: 'One' }], rows: {} },
    { columns: [{ key: 'x', label: 'One' }], rows: [null] },
    { columns: [{ key: 'x', label: 'One' }], rows: [['not', 'a', 'record']] },
    { type: 'hypercli.future', columns: [{ key: 'x', label: 'One' }], rows: [] },
    { type: 'hypercli.table', columns: [{ key: 'x', label: 'One' }], rows: [] },
  ])('rejects malformed table definitions or a caller-supplied type: %j', data => {
    expect(() => new TableArtifact(data as never)).toThrow(TypeError);
  });
});

describe('ExcerptArtifact', () => {
  it.each(['plain', 'code', 'diff'] as const)('serializes explicit %s format without normalizing text', format => {
    const text = '<img src=x>\nSecond line';
    const artifact = new ExcerptArtifact({ text, format, path: '/display-only/report.txt', Source: 'Test output' });
    expect(artifact.text).toBe(text);
    expect(artifact.format).toBe(format);
    expect(artifact.path).toBe('/display-only/report.txt');
    expect(artifact.toJSON().data).toEqual({
      type: 'hypercli.excerpt', text, format, path: '/display-only/report.txt', Source: 'Test output',
    });
  });

  it('has an effective plain default but omits format and path on the wire', () => {
    const artifact = new ExcerptArtifact({ text: '' });
    expect(artifact.format).toBe('plain');
    expect(artifact.toJSON()).toEqual({ v: 1, data: { type: 'hypercli.excerpt', text: '' } });
    expect(artifact.toJSON().data).not.toHaveProperty('format');
    expect(artifact.toJSON().data).not.toHaveProperty('path');
  });

  it.each([
    { text: 7 },
    { text: 'readable', format: 'html' },
    { text: 'readable', format: null },
    { text: 'readable', path: ' ' },
    { text: 'readable', path: 7 },
    { type: 'hypercli.excerpt', text: 'readable' },
  ])('rejects malformed excerpts and caller-supplied types: %j', data => {
    expect(() => new ExcerptArtifact(data as never)).toThrow(TypeError);
  });
});

describe('LinkArtifact', () => {
  it('preserves the exact HTTPS string, description, and extra facts without view metadata', () => {
    const url = 'https://example.test:8443/research/one?q=exact#evidence';
    const artifact = new LinkArtifact({ url, description: '', Retrieved: 'Just now' }, { interaction: reply() });

    expect(artifact.url).toBe(url);
    expect(artifact.description).toBe('');
    expect(artifact.toJSON()).toEqual({
      v: 1,
      data: { type: 'hypercli.link', url, description: '', Retrieved: 'Just now' },
      interaction: reply().toJSON(),
    });
    expect(artifact.toJSON()).not.toHaveProperty('destination');
    expect(artifact.toJSON().data).not.toHaveProperty('destination');
    expect(artifact.toJSON().data).not.toHaveProperty('look');
    expect(artifact.toJSON().data).not.toHaveProperty('facts');
  });

  it('omits an absent description and accepts an empty optional string only when supplied', () => {
    const artifact = new LinkArtifact({ url: 'https://example.test/source' });
    expect(artifact.toJSON().data).toEqual({ type: 'hypercli.link', url: 'https://example.test/source' });
    expect(artifact.toJSON().data).not.toHaveProperty('description');
  });

  it.each([
    { url: 7 },
    { url: 'not a URL' },
    { url: 'http://example.test/insecure' },
    { url: 'javascript:alert(1)' },
    { url: 'data:text/html,hello' },
    { url: 'https://user:password@example.test/private' },
    { url: 'https://user@example.test/private' },
    { url: 'https://example.test/source?access_token=secret' },
    { url: 'https://example.test/source#token=secret' },
    { url: 'https://example.test/source?jwt=placeholder' },
    { url: 'https://example.test/source?api_key=placeholder' },
    { url: 'https://example.test/source?apikey=placeholder' },
    { url: 'https://example.test/source?ApI.KeY=placeholder' },
    { url: 'https://example.test/source?key=placeholder' },
    { url: 'https://example.test/source?auth=placeholder' },
    { url: 'https://example.test/source?authorization=placeholder' },
    { url: 'https://example.test/source?signature=placeholder' },
    { url: 'https://example.test/source?X-Amz-Signature=placeholder' },
    { url: 'https://example.test/source?sig=placeholder' },
    { url: 'https://example.test/source#ticket=placeholder' },
    { url: 'https://example.test/source#proof=placeholder' },
    { url: 'https://example.test/source', description: 7 },
    { type: 'hypercli.link', url: 'https://example.test/source' },
  ])('rejects unsafe or malformed links: %j', data => {
    expect(() => new LinkArtifact(data as never)).toThrow(TypeError);
  });
});

describe('public entries', () => {
  it('exports the same dependency-free classes from root and browser entries', () => {
    expect(root.Artifact).toBe(Artifact);
    expect(root.ReplyInteraction).toBe(ReplyInteraction);
    expect(root.HostRequestArtifact).toBe(HostRequestArtifact);
    expect(root.ConnectionRequestArtifact).toBe(ConnectionRequestArtifact);
    expect(root.TableArtifact).toBe(TableArtifact);
    expect(root.ExcerptArtifact).toBe(ExcerptArtifact);
    expect(root.LinkArtifact).toBe(LinkArtifact);
    expect(browser.Artifact).toBe(Artifact);
    expect(browser.ReplyInteraction).toBe(ReplyInteraction);
    expect(browser.HostRequestArtifact).toBe(HostRequestArtifact);
    expect(browser.ConnectionRequestArtifact).toBe(ConnectionRequestArtifact);
    expect(browser.TableArtifact).toBe(TableArtifact);
    expect(browser.ExcerptArtifact).toBe(ExcerptArtifact);
    expect(browser.LinkArtifact).toBe(LinkArtifact);
  });
});
