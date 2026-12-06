/** Authoring helpers for the implemented product artifact v1 dictionaries.
 *
 * These classes validate and serialize caller input only. Backend and Hyper-ACP
 * remain the publication authorities. No transport, credential, rendering, or
 * live-request state belongs to these value objects.
 */

export type ArtifactData = Readonly<Record<string, unknown>>;

export interface ReplyOption {
  readonly id: string;
  readonly label: string;
}

export interface ReplyInteractionDictionary {
  kind: 'reply';
  options: { id: string; label: string }[];
}

export interface ArtifactDictionary {
  v: 1;
  title?: string;
  data: Record<string, unknown>;
  interaction?: ReplyInteractionDictionary;
}

export interface ArtifactEnvelopeOptions {
  readonly title?: string;
  readonly interaction?: ReplyInteraction;
}

export interface ArtifactTitleOptions {
  readonly title?: string;
}

export type HostRequestOperation =
  | { readonly kind: 'connect'; readonly port: number }
  | {
      readonly kind: 'exec';
      readonly argv: readonly string[];
      readonly cwd?: string;
      readonly timeout?: number;
      readonly piped_stdin?: boolean;
    };

export interface HostRequestArtifactInput {
  readonly requestId: string;
  readonly host: { readonly handle: string };
  readonly operation: HostRequestOperation;
}

export interface ConnectionRequestArtifactInput {
  readonly provider: string;
  readonly can: readonly string[];
  readonly cannot: readonly string[];
  readonly reason?: string;
}

export interface TableColumn {
  readonly key: string;
  readonly label: string;
}

export interface TableArtifactInput {
  readonly columns: readonly TableColumn[];
  readonly rows: readonly Record<string, unknown>[];
  readonly [key: string]: unknown;
}

export type ExcerptFormat = 'plain' | 'code' | 'diff';

export interface ExcerptArtifactInput {
  readonly text: string;
  readonly format?: ExcerptFormat;
  readonly path?: string;
  readonly [key: string]: unknown;
}

export interface LinkArtifactInput {
  readonly url: string;
  readonly description?: string;
  readonly [key: string]: unknown;
}

function invalid(detail: string): never {
  throw new TypeError(`Invalid artifact: ${detail}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function record(value: unknown, detail: string): Record<string, unknown> {
  if (!isRecord(value)) invalid(detail);
  return value;
}

function closed(value: unknown, keys: readonly string[], detail: string): Record<string, unknown> {
  const input = record(value, detail);
  if (Object.keys(input).some(key => !keys.includes(key))) invalid(detail);
  return input;
}

function nonblank(value: unknown, detail: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) invalid(detail);
  validUnicode(value, detail);
  return value;
}

function validUnicode(value: string, detail: string): void {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) invalid(detail);
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) invalid(detail);
  }
}

/** Clone JSON exactly, rejecting values JSON.stringify would silently change. */
function copyJson(value: unknown, depth: number, freeze: boolean): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    validUnicode(value, 'strings must contain valid Unicode');
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid('numbers must be finite');
    return value;
  }
  if (Array.isArray(value)) {
    if (depth > 32 || Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length > 0) {
      invalid('arrays must be dense JSON arrays');
    }
    const copy = value.map(item => copyJson(item, depth + 1, freeze));
    return freeze ? Object.freeze(copy) : copy;
  }
  if (isRecord(value)) {
    if (depth > 32) invalid('container depth exceeds 32');
    if (Object.getOwnPropertySymbols(value).length > 0) invalid('symbol keys are not JSON');
    const copy: Record<string, unknown> = Object.fromEntries(Object.entries(value).map(([key, item]) => {
      validUnicode(key, 'member names must contain valid Unicode');
      return [key, copyJson(item, depth + 1, freeze)];
    }));
    return freeze ? Object.freeze(copy) : copy;
  }
  return invalid('data must contain only JSON values');
}

function typedData(type: string, value: unknown, keys?: readonly string[]): Record<string, unknown> {
  const input = keys ? closed(value, keys, `${type} has unknown or invalid fields`) : record(value, `${type} data must be an object`);
  if (Object.hasOwn(input, 'type')) invalid('data.type is supplied by the constructor');
  return Object.fromEntries([['type', type], ...Object.entries(input)]);
}

function rejectInteraction(options: ArtifactTitleOptions | undefined): void {
  if (options && (options as ArtifactEnvelopeOptions).interaction !== undefined) {
    invalid('this evidence-only class does not accept an interaction');
  }
}

/** The closed authored reply interaction. Option order and exact IDs are significant. */
export class ReplyInteraction {
  readonly kind = 'reply' as const;
  readonly options: readonly ReplyOption[];

  constructor(options: readonly ReplyOption[]) {
    if (!Array.isArray(options) || options.length < 1 || options.length > 8) {
      invalid('reply requires one to eight options');
    }
    const ids = new Set<string>();
    const copied = options.map(value => {
      const option = closed(value, ['id', 'label'], 'reply options contain only id and label');
      const id = nonblank(option.id, 'reply option IDs must be nonblank strings');
      const label = nonblank(option.label, 'reply option labels must be nonblank strings');
      if (ids.has(id)) invalid('reply option IDs must be unique');
      ids.add(id);
      return Object.freeze({ id, label });
    });
    this.options = Object.freeze(copied);
    Object.freeze(this);
  }

  toJSON(): ReplyInteractionDictionary {
    return {
      kind: 'reply',
      options: this.options.map(option => ({ id: option.id, label: option.label })),
    };
  }
}

/** A generic evidence dictionary or authored reply. Unknown data types remain representable. */
export class Artifact {
  readonly v = 1 as const;
  readonly data: ArtifactData;
  readonly title?: string;
  readonly interaction?: ReplyInteraction;

  constructor(data: Record<string, unknown>, options: ArtifactEnvelopeOptions = {}) {
    const envelope = closed(options, ['title', 'interaction'], 'envelope options contain only title and interaction');
    if (!isRecord(data)) invalid('data must be an object');
    this.data = copyJson(data, 2, true) as ArtifactData;
    if (envelope.title !== undefined) {
      if (typeof envelope.title !== 'string') invalid('title must be a string');
      validUnicode(envelope.title, 'title must contain valid Unicode');
      this.title = envelope.title;
    }
    if (envelope.interaction !== undefined) {
      if (!(envelope.interaction instanceof ReplyInteraction)) invalid('interaction must be a ReplyInteraction');
      this.interaction = envelope.interaction;
    }
  }

  /** Return a new plain dictionary; no class, transport, or presentation fields leak. */
  toJSON(): ArtifactDictionary {
    return {
      v: 1,
      ...(this.title !== undefined ? { title: this.title } : {}),
      data: copyJson(this.data, 2, false) as Record<string, unknown>,
      ...(this.interaction !== undefined ? { interaction: this.interaction.toJSON() } : {}),
    };
  }
}

function hostRequestData(input: HostRequestArtifactInput): Record<string, unknown> {
  const data = record(input, 'host-request data must be an object');
  const requestId = nonblank(data.requestId, 'host-request requestId must be nonblank');
  if ([...requestId].length > 128) invalid('host-request requestId exceeds 128 characters');
  const host = closed(data.host, ['handle'], 'host-request host contains only handle');
  nonblank(host.handle, 'host-request host.handle must be nonblank');
  const operation = record(data.operation, 'host-request operation must be an object');
  if (operation.kind === 'connect') {
    closed(operation, ['kind', 'port'], 'connect operation contains only kind and port');
    if (!Number.isInteger(operation.port) || (operation.port as number) < 1 || (operation.port as number) > 65535) {
      invalid('connect port must be an integer from 1 to 65535');
    }
  } else if (operation.kind === 'exec') {
    closed(operation, ['kind', 'argv', 'cwd', 'timeout', 'piped_stdin'], 'exec operation has unknown fields');
    if (!Array.isArray(operation.argv) || operation.argv.length < 1 || operation.argv.length > 256 ||
        typeof operation.argv[0] !== 'string' || operation.argv[0].length === 0 ||
        operation.argv.some(argument => typeof argument !== 'string' || argument.includes('\0'))) {
      invalid('exec argv must contain one to 256 literal strings with a nonempty executable');
    }
    if (operation.cwd !== undefined && typeof operation.cwd !== 'string') invalid('exec cwd must be a string');
    if (operation.timeout !== undefined &&
        (!Number.isInteger(operation.timeout) || (operation.timeout as number) < 1 || (operation.timeout as number) > 300)) {
      invalid('exec timeout must be an integer from 1 to 300');
    }
    if (operation.piped_stdin !== undefined && typeof operation.piped_stdin !== 'boolean') {
      invalid('exec piped_stdin must be a boolean');
    }
  } else invalid('host-request operation kind must be connect or exec');
  return typedData('hypercli.host-request', data, ['requestId', 'host', 'operation']);
}

/** Inert publication data for the separate live host_request authority flow. */
export class HostRequestArtifact extends Artifact {
  static readonly dataType = 'hypercli.host-request' as const;

  constructor(data: HostRequestArtifactInput, options: ArtifactTitleOptions = {}) {
    super(hostRequestData(data), options);
    rejectInteraction(options);
  }

  get requestId(): string { return this.data.requestId as string; }
  get handle(): string { return (this.data.host as { handle: string }).handle; }
  get operation(): HostRequestOperation { return this.data.operation as HostRequestOperation; }
}

function connectionRequestData(input: ConnectionRequestArtifactInput): Record<string, unknown> {
  const data = record(input, 'connection-request data must be an object');
  nonblank(data.provider, 'connection-request provider must be nonblank');
  for (const key of ['can', 'cannot'] as const) {
    const list = data[key];
    if (!Array.isArray(list) || list.length === 0 || list.some(item => typeof item !== 'string' || item.trim().length === 0)) {
      invalid(`connection-request ${key} must be a nonempty list of nonblank strings`);
    }
  }
  if (data.reason !== undefined && typeof data.reason !== 'string') invalid('connection-request reason must be a string');
  return typedData('hypercli.connection-request', data, ['provider', 'can', 'cannot', 'reason']);
}

/** A connect-an-app request; its prose grants no scope, credential, or connection. */
export class ConnectionRequestArtifact extends Artifact {
  static readonly dataType = 'hypercli.connection-request' as const;

  constructor(data: ConnectionRequestArtifactInput, options: ArtifactTitleOptions = {}) {
    super(connectionRequestData(data), options);
    rejectInteraction(options);
  }

  get provider(): string { return this.data.provider as string; }
  get can(): readonly string[] { return this.data.can as readonly string[]; }
  get cannot(): readonly string[] { return this.data.cannot as readonly string[]; }
  get reason(): string | undefined { return this.data.reason as string | undefined; }
}

function tableData(input: TableArtifactInput): Record<string, unknown> {
  const data = record(input, 'table data must be an object');
  if (!Array.isArray(data.columns) || data.columns.length < 1 || data.columns.length > 8 || !Array.isArray(data.rows)) {
    invalid('table requires one to eight columns and an array of rows');
  }
  const keys = new Set<string>();
  for (const value of data.columns) {
    const column = closed(value, ['key', 'label'], 'table columns contain only key and label');
    const key = nonblank(column.key, 'table column keys must be nonblank strings');
    nonblank(column.label, 'table column labels must be nonblank strings');
    if (keys.has(key)) invalid('table column keys must be unique');
    keys.add(key);
  }
  if (data.rows.some(row => !isRecord(row))) invalid('table rows must be objects');
  return typedData('hypercli.table', data);
}

export class TableArtifact extends Artifact {
  static readonly dataType = 'hypercli.table' as const;

  constructor(data: TableArtifactInput, options: ArtifactEnvelopeOptions = {}) {
    super(tableData(data), options);
  }

  get columns(): readonly TableColumn[] { return this.data.columns as readonly TableColumn[]; }
  get rows(): readonly Readonly<Record<string, unknown>>[] {
    return this.data.rows as readonly Readonly<Record<string, unknown>>[];
  }
}

function excerptData(input: ExcerptArtifactInput): Record<string, unknown> {
  const data = record(input, 'excerpt data must be an object');
  if (typeof data.text !== 'string') invalid('excerpt text must be a string');
  if (data.format !== undefined && data.format !== 'plain' && data.format !== 'code' && data.format !== 'diff') {
    invalid('excerpt format must be plain, code, or diff');
  }
  if (data.path !== undefined) nonblank(data.path, 'excerpt path must be a nonblank string');
  return typedData('hypercli.excerpt', data);
}

export class ExcerptArtifact extends Artifact {
  static readonly dataType = 'hypercli.excerpt' as const;

  constructor(data: ExcerptArtifactInput, options: ArtifactEnvelopeOptions = {}) {
    super(excerptData(data), options);
  }

  get text(): string { return this.data.text as string; }
  /** Effective display format; serialization retains whether format was supplied. */
  get format(): ExcerptFormat { return (this.data.format as ExcerptFormat | undefined) ?? 'plain'; }
  get path(): string | undefined { return this.data.path as string | undefined; }
}

function linkData(input: LinkArtifactInput): Record<string, unknown> {
  const data = record(input, 'link data must be an object');
  if (typeof data.url !== 'string') invalid('link url must be a string');
  let destination: URL;
  try {
    destination = new URL(data.url);
  } catch {
    return invalid('link url must be a valid absolute URL');
  }
  if (destination.protocol !== 'https:' || destination.username || destination.password) {
    invalid('link url must be credential-free HTTPS');
  }
  if (data.description !== undefined && typeof data.description !== 'string') invalid('link description must be a string');
  return typedData('hypercli.link', data);
}

/** An inert HTTPS reference. Constructing and serializing it perform no I/O. */
export class LinkArtifact extends Artifact {
  static readonly dataType = 'hypercli.link' as const;

  constructor(data: LinkArtifactInput, options: ArtifactEnvelopeOptions = {}) {
    super(linkData(data), options);
  }

  /** The exact authored string, not a normalized URL serialization. */
  get url(): string { return this.data.url as string; }
  get description(): string | undefined { return this.data.description as string | undefined; }
}
