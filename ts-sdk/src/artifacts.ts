/** Product artifact v1 authoring and presentation parsing.
 *
 * The envelope remains exactly {v:1,title?,data,interaction?}. These dependency-free
 * value objects perform no I/O and carry no credential, grant, callback, transport,
 * or viewer state. Display scope/capability fields are inert prose, never authority.
 * Backend and Hyper-ACP remain publication and resolution authorities.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type ArtifactData = Readonly<Record<string, unknown>>;

export interface ReplyOption {
  readonly id: string;
  readonly label: string;
}

export interface ReplyInteractionDictionary {
  kind: 'reply';
  options: { id: string; label: string }[];
}

export interface MultiSelectInteractionDictionary {
  kind: 'multi-select';
  options: { id: string; label: string }[];
}

export interface TextInteractionDictionary {
  kind: 'text';
  label: string;
  maxLength?: number;
  placeholder?: string;
}

export type ArtifactInteractionDictionary =
  | ReplyInteractionDictionary
  | MultiSelectInteractionDictionary
  | TextInteractionDictionary;

export interface ArtifactDictionary {
  v: 1;
  title?: string;
  data: Record<string, unknown>;
  interaction?: ArtifactInteractionDictionary | JsonValue;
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
  if (Object.keys(input).some(key => !keys.includes(key)) || Object.getOwnPropertySymbols(input).length > 0) invalid(detail);
  return input;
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

function nonblank(value: unknown, detail: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) invalid(detail);
  validUnicode(value, detail);
  return value;
}

function optionalString(data: Record<string, unknown>, key: string): void {
  if (data[key] !== undefined && typeof data[key] !== 'string') invalid(`${key} must be a string`);
}

function numberField(data: Record<string, unknown>, key: string, integer = false, minimum?: number): number {
  const value = data[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || (integer && !Number.isInteger(value)) ||
      (minimum !== undefined && value < minimum)) invalid(`${key} has an invalid number`);
  return value;
}

function stringArray(value: unknown, detail: string, nonempty = false): readonly string[] {
  if (!Array.isArray(value) || (nonempty && value.length === 0) ||
      value.some(item => typeof item !== 'string' || item.trim().length === 0)) invalid(detail);
  for (const item of value as string[]) validUnicode(item, detail);
  return value as readonly string[];
}

function stringArrayField(data: Record<string, unknown>, key: string, nonempty = false): readonly string[] {
  return stringArray(data[key], `${key} must contain ${nonempty ? 'one or more' : 'only'} nonblank strings`, nonempty);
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
      invalid('arrays must be dense JSON arrays within the depth limit');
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

const FORBIDDEN_URL_KEYS = new Set([
  'password', 'passwd', 'secret', 'secrets', 'token', 'tokens', 'accesstoken', 'refreshtoken', 'authtoken',
  'credential', 'credentials', 'grant', 'grants', 'session', 'sessions', 'sessionid', 'sessionref',
  'state', 'code', 'usercode', 'devicecode', 'clientsecret', 'callback', 'callbackurl', 'redirecturi',
  'jwt', 'apikey', 'key', 'auth', 'authorization', 'signature', 'xamzsignature', 'sig', 'ticket', 'proof',
]);

function forbiddenUrlKey(key: string): boolean {
  const lower = key.toLowerCase();
  const normalized = lower.replace(/[^a-z0-9]/g, '');
  return FORBIDDEN_URL_KEYS.has(normalized) || lower.split(/[^a-z0-9]+/).some(part => FORBIDDEN_URL_KEYS.has(part));
}

function httpsUrl(value: unknown, detail: string): string {
  if (typeof value !== 'string') invalid(detail);
  let destination: URL;
  try {
    destination = new URL(value);
  } catch {
    return invalid(detail);
  }
  if (destination.protocol !== 'https:' || destination.username || destination.password) invalid(detail);
  const parameters = [new URLSearchParams(destination.search), new URLSearchParams(destination.hash.replace(/^#/, ''))];
  if (parameters.some(query => [...query.keys()].some(forbiddenUrlKey))) {
    invalid(`${detail}: credential, grant, session, callback, and transport parameters are forbidden`);
  }
  return value;
}

function validateOptions(value: readonly ReplyOption[], maximum = 8): readonly ReplyOption[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > maximum) invalid(`interaction requires one to ${maximum} options`);
  const ids = new Set<string>();
  for (const input of value) {
    const option = closed(input, ['id', 'label'], 'interaction options contain only id and label');
    const id = nonblank(option.id, 'interaction option IDs must be nonblank strings');
    nonblank(option.label, 'interaction option labels must be nonblank strings');
    if (ids.has(id)) invalid('interaction option IDs must be unique');
    ids.add(id);
  }
  return value;
}

/** The closed single-choice authored reply. Option order and exact IDs are significant. */
export class ReplyInteraction {
  readonly kind = 'reply' as const;
  readonly options: readonly ReplyOption[];

  constructor(options: readonly ReplyOption[]) {
    validateOptions(options);
    this.options = Object.freeze(options.map(option => Object.freeze({ id: option.id, label: option.label })));
    Object.freeze(this);
  }

  toJSON(): ReplyInteractionDictionary {
    return { kind: 'reply', options: this.options.map(option => ({ id: option.id, label: option.label })) };
  }
}

/** Independent authored choices. Resolution option IDs are unique and canonicalized by the server. */
export class MultiSelectInteraction {
  readonly kind = 'multi-select' as const;
  readonly options: readonly ReplyOption[];

  constructor(options: readonly ReplyOption[]) {
    validateOptions(options);
    this.options = Object.freeze(options.map(option => Object.freeze({ id: option.id, label: option.label })));
    Object.freeze(this);
  }

  /** Validate a complete selection and emit its canonical authored-order IDs. */
  canonicalOptionIds(optionIds: readonly string[]): string[] {
    if (!Array.isArray(optionIds) || optionIds.length === 0 || optionIds.some(id => typeof id !== 'string' || id.trim().length === 0) ||
        new Set(optionIds).size !== optionIds.length) invalid('multi-select answer requires nonempty unique option IDs');
    for (const id of optionIds) validUnicode(id, 'multi-select answer IDs must contain valid Unicode');
    const selected = new Set(optionIds);
    if ([...selected].some(id => !this.options.some(option => option.id === id))) invalid('multi-select answer is outside the offered options');
    return this.options.filter(option => selected.has(option.id)).map(option => option.id);
  }

  toJSON(): MultiSelectInteractionDictionary {
    return { kind: 'multi-select', options: this.options.map(option => ({ id: option.id, label: option.label })) };
  }
}

export interface TextInteractionInput {
  readonly label: string;
  readonly maxLength?: number;
  readonly placeholder?: string;
}

/** A bounded authored text answer. The effective limit is 240 even when omitted on the wire. */
export class TextInteraction {
  static readonly defaultMaxLength = 240 as const;
  readonly kind = 'text' as const;
  readonly label: string;
  readonly maxLength: number;
  readonly placeholder?: string;
  private readonly authoredMaxLength?: number;

  constructor(input: TextInteractionInput) {
    const value = closed(input, ['label', 'maxLength', 'placeholder'], 'text interaction contains only label, maxLength, and placeholder');
    this.label = nonblank(value.label, 'text interaction label must be nonblank');
    if (Object.hasOwn(value, 'maxLength')) {
      const maximum = numberField(value, 'maxLength', true, 1);
      if (maximum > TextInteraction.defaultMaxLength) invalid('text maxLength must be from 1 to 240');
      this.authoredMaxLength = maximum;
    }
    this.maxLength = this.authoredMaxLength ?? TextInteraction.defaultMaxLength;
    if (Object.hasOwn(value, 'placeholder')) {
      if (typeof value.placeholder !== 'string') invalid('text placeholder must be a string');
      validUnicode(value.placeholder, 'text placeholder must contain valid Unicode');
      this.placeholder = value.placeholder;
    }
    Object.freeze(this);
  }

  /** Apply the product answer rule: ECMAScript trim, valid Unicode, and effective code-point bound. */
  normalizeAnswer(value: string): string {
    if (typeof value !== 'string') invalid('text answer must be a string');
    const answer = value.trim();
    if (!answer || [...answer].length > this.maxLength) invalid('text answer exceeds its effective nonblank bound');
    validUnicode(answer, 'text answer must contain valid Unicode');
    return answer;
  }

  toJSON(): TextInteractionDictionary {
    return {
      kind: 'text',
      label: this.label,
      ...(this.authoredMaxLength !== undefined ? { maxLength: this.authoredMaxLength } : {}),
      ...(this.placeholder !== undefined ? { placeholder: this.placeholder } : {}),
    };
  }
}

export type ArtifactInteraction = ReplyInteraction | MultiSelectInteraction | TextInteraction;

/** Raw future interaction JSON retained by tolerant parsing, never an active control model. */
export class InertInteraction {
  private readonly value: unknown;

  /** @internal Use parseArtifact; strict Artifact.fromJSON never constructs this value. */
  constructor(value: unknown) {
    this.value = copyJson(value, 2, true);
    Object.freeze(this);
  }

  toJSON(): JsonValue {
    return copyJson(this.value, 2, false) as JsonValue;
  }
}

export type ArtifactInteractionValue = ArtifactInteraction | InertInteraction;

export interface ArtifactEnvelopeOptions {
  readonly title?: string;
  readonly interaction?: ArtifactInteraction;
}

export interface ArtifactTitleOptions {
  readonly title?: string;
}

/** Generic evidence/reply and readable unknown or malformed fallback data. */
export class Artifact {
  readonly v = 1 as const;
  readonly data: ArtifactData;
  readonly title?: string;
  readonly interaction?: ArtifactInteractionValue;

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
      const interaction = envelope.interaction;
      if (!(interaction instanceof ReplyInteraction || interaction instanceof MultiSelectInteraction ||
          interaction instanceof TextInteraction || interaction instanceof InertInteraction)) {
        invalid('interaction must be a supported interaction value object');
      }
      this.interaction = interaction;
    }
  }

  /** Strict v1 decoding. Unknown data types remain generic; malformed known data/interactions throw. */
  static fromJSON(value: unknown): Artifact {
    return decodeArtifact(value, false) as Artifact;
  }

  /** Return a new plain dictionary; class and presentation fields never leak. */
  toJSON(): ArtifactDictionary {
    return {
      v: 1,
      ...(this.title !== undefined ? { title: this.title } : {}),
      data: copyJson(this.data, 2, false) as Record<string, unknown>,
      ...(this.interaction !== undefined ? { interaction: this.interaction.toJSON() } : {}),
    };
  }
}

function rejectInteraction(options: ArtifactTitleOptions | undefined): void {
  if (options && (options as ArtifactEnvelopeOptions).interaction !== undefined) {
    invalid('this evidence-only class does not accept an interaction');
  }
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
    if (operation.piped_stdin !== undefined && typeof operation.piped_stdin !== 'boolean') invalid('exec piped_stdin must be a boolean');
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

export interface ConnectionRequestArtifactInput {
  readonly provider: string;
  readonly can: readonly string[];
  readonly cannot: readonly string[];
  readonly reason?: string;
}

function connectionRequestData(input: ConnectionRequestArtifactInput): Record<string, unknown> {
  const data = record(input, 'connection-request data must be an object');
  nonblank(data.provider, 'connection-request provider must be nonblank');
  for (const key of ['can', 'cannot'] as const) stringArrayField(data, key, true);
  optionalString(data, 'reason');
  return typedData('hypercli.connection-request', data, ['provider', 'can', 'cannot', 'reason']);
}

/** Existing connect-an-app data; its scope prose grants no access. */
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

export interface IntegrationRequestArtifactInput {
  readonly provider: string;
  readonly purpose: string;
  readonly can: readonly string[];
  readonly cannot: readonly string[];
}

/** Purpose-rich authoring specialization; the shared wire type remains connection-request. */
export class IntegrationRequestArtifact extends ConnectionRequestArtifact {
  static readonly dataType = ConnectionRequestArtifact.dataType;

  constructor(data: IntegrationRequestArtifactInput, options: ArtifactTitleOptions = {}) {
    const value = closed(data, ['provider', 'purpose', 'can', 'cannot'], 'integration-request contains provider, purpose, can, and cannot');
    super({ provider: value.provider as string, reason: nonblank(value.purpose, 'purpose must be nonblank'),
      can: value.can as readonly string[], cannot: value.cannot as readonly string[] }, options);
  }

  get purpose(): string { return this.reason ?? ''; }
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
  get rows(): readonly Readonly<Record<string, unknown>>[] { return this.data.rows as readonly Readonly<Record<string, unknown>>[]; }
}

export type ExcerptFormat = 'plain' | 'code' | 'diff';

export interface ExcerptArtifactInput {
  readonly text: string;
  readonly format?: ExcerptFormat;
  readonly path?: string;
  readonly [key: string]: unknown;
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
  get format(): ExcerptFormat { return (this.data.format as ExcerptFormat | undefined) ?? 'plain'; }
  get path(): string | undefined { return this.data.path as string | undefined; }
}

export interface LinkArtifactInput {
  readonly url: string;
  readonly description?: string;
  readonly [key: string]: unknown;
}

function linkData(input: LinkArtifactInput): Record<string, unknown> {
  const data = record(input, 'link data must be an object');
  httpsUrl(data.url, 'link url must be a credential-free absolute HTTPS URL');
  optionalString(data, 'description');
  return typedData('hypercli.link', data);
}

/** An inert HTTPS reference. Construction and serialization perform no I/O. */
export class LinkArtifact extends Artifact {
  static readonly dataType = 'hypercli.link' as const;

  constructor(data: LinkArtifactInput, options: ArtifactEnvelopeOptions = {}) {
    super(linkData(data), options);
  }

  get url(): string { return this.data.url as string; }
  get description(): string | undefined { return this.data.description as string | undefined; }
}

/* Closed inventory schemas and shared inert evidence structures. */
export interface ArtifactFact { readonly label: string; readonly value: unknown }
export interface SourceLink {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly publisher?: string;
  readonly description?: string;
  readonly retrievedAt?: string;
}
export interface ArtifactLink { readonly label: string; readonly url: string }
/** Display-only access descriptions, never grants or raw OAuth scope mappings. */
export interface DisplayScope {
  readonly resources: readonly string[];
  readonly read: readonly string[];
  readonly write: readonly string[];
  readonly exclusions: readonly string[];
}
export interface CheckEntry { readonly label: string; readonly status: 'passed' | 'failed' | 'pending' | 'unknown'; readonly detail?: string }
export interface ChecklistItem { readonly id: string; readonly label: string; readonly checked: boolean }
export interface ExcerptData { readonly text: string; readonly format?: 'plain' | 'code' | 'diff'; readonly path?: string }
export interface PatchSummary { readonly path: string; readonly text: string; readonly added: number; readonly removed: number; readonly context: number }
export interface DraftCommunication { readonly recipient: string; readonly subject: string; readonly body: string }
export interface ProviderChoice { readonly id: string; readonly label: string; readonly description?: string; readonly resources: readonly string[]; readonly handoffUrl?: string }
export interface ScopeCapability { readonly id: string; readonly label: string; readonly description?: string }
export interface RecipeStep { readonly type: string; readonly title: string }

type Schema =
  | { readonly kind: 'json' | 'boolean' | 'time' | 'url' }
  | { readonly kind: 'string'; readonly nonblank?: boolean }
  | { readonly kind: 'number'; readonly integer?: boolean; readonly minimum?: number; readonly maximum?: number }
  | { readonly kind: 'literal'; readonly values: readonly unknown[] }
  | { readonly kind: 'union'; readonly options: readonly Schema[] }
  | { readonly kind: 'array'; readonly item: Schema; readonly nonempty?: boolean; readonly uniqueKey?: string }
  | ObjectSchema;

interface ObjectSchema {
  readonly kind: 'object';
  readonly fields: Readonly<Record<string, Schema>>;
  readonly optional?: readonly string[];
  readonly validate?: (data: Record<string, unknown>) => void;
}

const J: Schema = { kind: 'json' };
const S: Schema = { kind: 'string', nonblank: true };
const TEXT: Schema = { kind: 'string' };
const BOOLEAN: Schema = { kind: 'boolean' };
const TIME: Schema = { kind: 'time' };
const SAFE_URL: Schema = { kind: 'url' };
const integer = (minimum = 0, maximum?: number): Schema => ({ kind: 'number', integer: true, minimum, maximum });
const number = (minimum?: number): Schema => ({ kind: 'number', minimum });
const literal = (...values: readonly unknown[]): Schema => ({ kind: 'literal', values });
const union = (...options: readonly Schema[]): Schema => ({ kind: 'union', options });
const array = (item: Schema, nonempty = false, uniqueKey?: string): Schema => ({ kind: 'array', item, nonempty, uniqueKey });
const object = (fields: Readonly<Record<string, Schema>>, optional: readonly string[] = []): ObjectSchema => ({ kind: 'object', fields, optional });
const model = (fields: Readonly<Record<string, Schema>>, optional: readonly string[] = [], validate?: ObjectSchema['validate']): ObjectSchema =>
  ({ kind: 'object', fields, optional, validate });

const FACT = object({ label: S, value: J });
const LINK = object({ label: S, url: SAFE_URL });
const SOURCE = object({ id: S, label: S, url: SAFE_URL, publisher: S, description: TEXT, retrievedAt: TIME },
  ['publisher', 'description', 'retrievedAt']);
const SCOPE = object({ resources: array(S), read: array(S), write: array(S), exclusions: array(S) });
const CHECK = object({ label: S, status: literal('passed', 'failed', 'pending', 'unknown'), detail: TEXT }, ['detail']);
const TASK = object({ id: S, label: S, checked: BOOLEAN });
const EXCERPT = object({ text: TEXT, format: literal('plain', 'code', 'diff'), path: S }, ['format', 'path']);
const PATCH = object({ path: S, text: TEXT, added: integer(), removed: integer(), context: integer() });
const DRAFT = object({ recipient: S, subject: TEXT, body: TEXT });
const PROVIDER_CHOICE = object({ id: S, label: S, description: TEXT, resources: array(S), handoffUrl: SAFE_URL },
  ['description', 'handoffUrl']);
const SCOPE_CAPABILITY = object({ id: S, label: S, description: TEXT }, ['description']);

function validateTime(value: unknown, path: string): void {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !Number.isFinite(Date.parse(value))) invalid(`${path} must be an RFC 3339 timestamp`);
}

function validateSchema(value: unknown, schema: Schema, path: string): void {
  switch (schema.kind) {
    case 'json': return;
    case 'string':
      if (typeof value !== 'string' || (schema.nonblank && value.trim().length === 0)) invalid(`${path} must be ${schema.nonblank ? 'nonblank' : 'a'} string`);
      return;
    case 'boolean':
      if (typeof value !== 'boolean') invalid(`${path} must be boolean`);
      return;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value) || (schema.integer && !Number.isInteger(value)) ||
          (schema.minimum !== undefined && value < schema.minimum) ||
          (schema.maximum !== undefined && value > schema.maximum)) invalid(`${path} has an invalid number`);
      return;
    case 'time': return validateTime(value, path);
    case 'url':
      httpsUrl(value, `${path} must be credential-free HTTPS without secret/transport parameters`);
      return;
    case 'literal':
      if (!schema.values.includes(value)) invalid(`${path} has an unsupported literal`);
      return;
    case 'union':
      for (const option of schema.options) {
        try {
          validateSchema(value, option, path);
          return;
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
        }
      }
      return invalid(`${path} does not match any allowed shape`);
    case 'array': {
      if (!Array.isArray(value) || (schema.nonempty && value.length === 0)) invalid(`${path} must be ${schema.nonempty ? 'a nonempty' : 'an'} array`);
      const unique = new Set<unknown>();
      value.forEach((item, index) => {
        validateSchema(item, schema.item, `${path}[${index}]`);
        if (schema.uniqueKey) {
          const key = (item as Record<string, unknown>)[schema.uniqueKey];
          if (unique.has(key)) invalid(`${path} ${schema.uniqueKey} values must be unique`);
          unique.add(key);
        }
      });
      return;
    }
    case 'object': {
      const input = record(value, `${path} must be an object`);
      const fields = Object.keys(schema.fields);
      closed(input, fields, `${path} has unknown fields`);
      for (const key of fields) {
        if (!Object.hasOwn(input, key)) {
          if (!schema.optional?.includes(key)) invalid(`${path}.${key} is required`);
          continue;
        }
        validateSchema(input[key], schema.fields[key], `${path}.${key}`);
      }
      schema.validate?.(input);
      return;
    }
  }
}

const NON_INERT_KEYS = new Set([
  'secret', 'secrets', 'secretvalue', 'password', 'passwords', 'token', 'tokens', 'accesstoken', 'refreshtoken', 'authtoken',
  'credential', 'credentials', 'credentialvalue', 'credentialform', 'formvalues', 'grant', 'grants', 'grantid', 'granttoken',
  'session', 'sessionid', 'sessionref', 'sessionreference', 'localpath', 'localpaths', 'cwd',
  'callback', 'callbacks', 'callbackurl', 'handler', 'handlerid', 'transport', 'transportstate',
  'viewstate', 'viewerstate', 'selected', 'selection', 'currentpage', 'zoom', 'autoplay', 'isplaying', 'expanded',
  'activetab', 'vault', 'vaultid', 'devicecode',
]);

function assertInertCatalogKeys(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) assertInertCatalogKeys(item);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    const normalized = key.replace(/[-_]/g, '').toLowerCase();
    if (NON_INERT_KEYS.has(normalized) || /^on[A-Z]/.test(key)) invalid(`${key} is not inert catalog content`);
    assertInertCatalogKeys(item);
  }
}

abstract class CatalogArtifact<T extends object> extends Artifact {
  declare readonly data: ArtifactData & Readonly<T>;

  constructor(type: string, input: T, options: ArtifactEnvelopeOptions, schema: ObjectSchema) {
    const data = record(input, `${type} data must be an object`);
    assertInertCatalogKeys(data);
    validateSchema(data, schema, type);
    super(typedData(type, data), options);
  }
}

export interface Assumption { readonly name: string; readonly value: unknown; readonly certainty: 'actual' | 'estimated' | 'user-supplied'; readonly source?: SourceLink }
export interface AssumptionsArtifactInput {
  readonly values: readonly Assumption[];
  readonly asOf?: string;
  readonly scope?: DisplayScope;
  readonly sources?: readonly SourceLink[];
}
const ASSUMPTIONS = model({
  values: array(object({ name: S, value: J, certainty: literal('actual', 'estimated', 'user-supplied'), source: SOURCE }, ['source']), true),
  asOf: TIME, scope: SCOPE, sources: array(SOURCE, false, 'id'),
}, ['asOf', 'scope', 'sources'], data => {
  const values = data.values as readonly Assumption[];
  const sources = [...((data.sources as readonly SourceLink[] | undefined) ?? []), ...values.flatMap(value => value.source ? [value.source] : [])];
  if (new Set(sources.map(source => source.id)).size !== sources.length) invalid('source IDs must be unique within assumptions');
});
export class AssumptionsArtifact extends CatalogArtifact<AssumptionsArtifactInput> {
  static readonly dataType = 'hypercli.assumptions' as const;
  constructor(data: AssumptionsArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(AssumptionsArtifact.dataType, data, options, ASSUMPTIONS); }
}

export interface ActivityStep { readonly id: string; readonly label: string; readonly state: 'pending' | 'active' | 'complete' | 'failed'; readonly detail?: string }
export interface ActivityProgressArtifactInput { readonly steps: readonly ActivityStep[]; readonly result?: unknown }
const ACTIVITY_PROGRESS = model({
  steps: array(object({ id: S, label: S, state: literal('pending', 'active', 'complete', 'failed'), detail: TEXT }, ['detail']), true, 'id'),
  result: J,
}, ['result']);
export class ActivityProgressArtifact extends CatalogArtifact<ActivityProgressArtifactInput> {
  static readonly dataType = 'hypercli.activity-progress' as const;
  constructor(data: ActivityProgressArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ActivityProgressArtifact.dataType, data, options, ACTIVITY_PROGRESS); }
}

export interface RecoveryArtifactInput {
  readonly failure: string;
  readonly retainedFacts: readonly ArtifactFact[];
  readonly asOf: string;
  readonly recoveryLabels: readonly string[];
  readonly cacheCutoff?: string;
  readonly handoffUrl?: string;
}
const RECOVERY = model({ failure: S, retainedFacts: array(FACT), asOf: TIME, recoveryLabels: array(S, true), cacheCutoff: TIME, handoffUrl: SAFE_URL },
  ['cacheCutoff', 'handoffUrl']);
export class RecoveryArtifact extends CatalogArtifact<RecoveryArtifactInput> {
  static readonly dataType = 'hypercli.recovery' as const;
  constructor(data: RecoveryArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(RecoveryArtifact.dataType, data, options, RECOVERY); }
}

export interface ScopedDraftPermissionArtifactInput {
  readonly reason: string;
  readonly repository: string;
  readonly branch: string;
  readonly draftCount: number;
  readonly oneTimeScope: DisplayScope;
  readonly exclusions: readonly string[];
  readonly noWriteAlternative: string;
}
const SCOPED_DRAFT_PERMISSION = model({ reason: S, repository: S, branch: S, draftCount: integer(1), oneTimeScope: SCOPE,
  exclusions: array(S), noWriteAlternative: S });
export class ScopedDraftPermissionArtifact extends CatalogArtifact<ScopedDraftPermissionArtifactInput> {
  static readonly dataType = 'hypercli.scoped-draft-permission' as const;
  constructor(data: ScopedDraftPermissionArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ScopedDraftPermissionArtifact.dataType, data, options, SCOPED_DRAFT_PERMISSION); }
}

export interface ActionApprovalArtifactInput {
  readonly action: string;
  readonly count: number;
  readonly recipients: readonly string[];
  readonly content: string;
  readonly timing: string;
  readonly sideEffects: readonly string[];
}
const ACTION_APPROVAL = model({ action: S, count: integer(1), recipients: array(S), content: TEXT, timing: S, sideEffects: array(S, true) });
export class ActionApprovalArtifact extends CatalogArtifact<ActionApprovalArtifactInput> {
  static readonly dataType = 'hypercli.action-approval' as const;
  constructor(data: ActionApprovalArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ActionApprovalArtifact.dataType, data, options, ACTION_APPROVAL); }
}

export interface RecurringActionApprovalArtifactInput {
  readonly action: string;
  readonly cadence: string;
  readonly timeZone: string;
  readonly perRunScope: DisplayScope;
  readonly nextRun?: string;
  readonly never: readonly string[];
  readonly oneTimeAlternative: string;
  readonly pauseRevokeGuidance: string;
}
const RECURRING_ACTION_APPROVAL = model({ action: S, cadence: S, timeZone: S, perRunScope: SCOPE, nextRun: TIME,
  never: array(S, true), oneTimeAlternative: S, pauseRevokeGuidance: S }, ['nextRun']);
export class RecurringActionApprovalArtifact extends CatalogArtifact<RecurringActionApprovalArtifactInput> {
  static readonly dataType = 'hypercli.recurring-action-approval' as const;
  constructor(data: RecurringActionApprovalArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(RecurringActionApprovalArtifact.dataType, data, options, RECURRING_ACTION_APPROVAL); }
}

export interface CompletionReceiptArtifactInput {
  readonly object: string;
  readonly result: string;
  readonly checks: readonly CheckEntry[];
  readonly nonEffects: readonly string[];
  readonly scopeUsed?: DisplayScope;
  readonly inspectionLinks: readonly ArtifactLink[];
  readonly permissionUsed?: string;
}
const COMPLETION_RECEIPT = model({ object: S, result: S, checks: array(CHECK), nonEffects: array(S, true),
  scopeUsed: SCOPE, inspectionLinks: array(LINK), permissionUsed: S }, ['scopeUsed', 'permissionUsed']);
export class CompletionReceiptArtifact extends CatalogArtifact<CompletionReceiptArtifactInput> {
  static readonly dataType = 'hypercli.completion-receipt' as const;
  constructor(data: CompletionReceiptArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(CompletionReceiptArtifact.dataType, data, options, COMPLETION_RECEIPT); }
}

export interface FindingsSummaryArtifactInput {
  readonly finding: string;
  readonly supportingFacts: readonly ArtifactFact[];
  readonly sources: readonly SourceLink[];
  readonly scope?: DisplayScope;
  readonly asOf?: string;
}
const FINDINGS_SUMMARY = model({ finding: S, supportingFacts: array(FACT, true), sources: array(SOURCE, true, 'id'), scope: SCOPE, asOf: TIME },
  ['scope', 'asOf']);
export class FindingsSummaryArtifact extends CatalogArtifact<FindingsSummaryArtifactInput> {
  static readonly dataType = 'hypercli.findings-summary' as const;
  constructor(data: FindingsSummaryArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(FindingsSummaryArtifact.dataType, data, options, FINDINGS_SUMMARY); }
}

export interface ChartPoint { readonly x: string | number; readonly y: number }
export interface ChartScenario { readonly id: string; readonly label: string; readonly points: readonly ChartPoint[] }
export interface ScenarioChartArtifactInput {
  readonly scenarios: readonly ChartScenario[];
  readonly xLabel: string;
  readonly yLabel: string;
  readonly assumptions: readonly string[];
  readonly caveat: string;
}
const SCENARIO_CHART = model({
  scenarios: array(object({ id: S, label: S, points: array(object({ x: union(S, number()), y: number() }), true) }), true, 'id'),
  xLabel: S, yLabel: S, assumptions: array(S), caveat: S,
});
export class ScenarioChartArtifact extends CatalogArtifact<ScenarioChartArtifactInput> {
  static readonly dataType = 'hypercli.scenario-chart' as const;
  constructor(data: ScenarioChartArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ScenarioChartArtifact.dataType, data, options, SCENARIO_CHART); }
}

export interface ComparisonChange { readonly label: string; readonly before: unknown; readonly after: unknown }
export interface BeforeAfterComparisonArtifactInput {
  readonly current: readonly ArtifactFact[];
  readonly proposed: readonly ArtifactFact[];
  readonly estimatedImpact: readonly ArtifactFact[];
  readonly changes: readonly ComparisonChange[];
}
const BEFORE_AFTER_COMPARISON = model({ current: array(FACT), proposed: array(FACT), estimatedImpact: array(FACT),
  changes: array(object({ label: S, before: J, after: J }), true) });
export class BeforeAfterComparisonArtifact extends CatalogArtifact<BeforeAfterComparisonArtifactInput> {
  static readonly dataType = 'hypercli.before-after-comparison' as const;
  constructor(data: BeforeAfterComparisonArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(BeforeAfterComparisonArtifact.dataType, data, options, BEFORE_AFTER_COMPARISON); }
}

export interface ResearchClaim { readonly text: string; readonly citationIds: readonly string[] }
export interface ResearchArtifactInput { readonly synthesis: string; readonly claims: readonly ResearchClaim[]; readonly sources: readonly SourceLink[] }
const RESEARCH = model({ synthesis: TEXT, claims: array(object({ text: S, citationIds: array(S, true) }), true), sources: array(SOURCE, true, 'id') }, [], data => {
  const sourceIds = new Set((data.sources as readonly SourceLink[]).map(source => source.id));
  for (const claim of data.claims as readonly ResearchClaim[]) {
    if (claim.citationIds.some(id => !sourceIds.has(id))) invalid('claim citationIds must name offered sources');
  }
});
export class ResearchArtifact extends CatalogArtifact<ResearchArtifactInput> {
  static readonly dataType = 'hypercli.research' as const;
  constructor(data: ResearchArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ResearchArtifact.dataType, data, options, RESEARCH); }
}

export interface DocumentPreviewArtifactInput {
  readonly documentId: string;
  readonly name: string;
  readonly previewFacts: readonly ArtifactFact[];
  readonly content: string;
  readonly source?: SourceLink;
  readonly externalUrl?: string;
}
const DOCUMENT_PREVIEW = model({ documentId: S, name: S, previewFacts: array(FACT), content: TEXT, source: SOURCE, externalUrl: SAFE_URL },
  ['source', 'externalUrl']);
export class DocumentPreviewArtifact extends CatalogArtifact<DocumentPreviewArtifactInput> {
  static readonly dataType = 'hypercli.document-preview' as const;
  constructor(data: DocumentPreviewArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(DocumentPreviewArtifact.dataType, data, options, DOCUMENT_PREVIEW); }
}

export interface ChecklistArtifactInput { readonly tasks: readonly ChecklistItem[]; readonly updatedBy?: string; readonly updatedAt?: string }
const CHECKLIST = model({ tasks: array(TASK, true, 'id'), updatedBy: S, updatedAt: TIME }, ['updatedBy', 'updatedAt']);
export class ChecklistArtifact extends CatalogArtifact<ChecklistArtifactInput> {
  static readonly dataType = 'hypercli.checklist' as const;
  constructor(data: ChecklistArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ChecklistArtifact.dataType, data, options, CHECKLIST); }
  get completionCount(): number { return this.data.tasks.filter(task => task.checked).length; }
}

export type PatchArtifactInput = PatchSummary;
export class PatchArtifact extends CatalogArtifact<PatchArtifactInput> {
  static readonly dataType = 'hypercli.patch' as const;
  constructor(data: PatchArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(PatchArtifact.dataType, data, options, PATCH); }
}

export interface PullRequestArtifactInput {
  readonly title: string;
  readonly number: number;
  readonly repository: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly draft: boolean;
  readonly url?: string;
  readonly checks: readonly CheckEntry[];
  readonly reviewStatus?: string;
  readonly additions: number;
  readonly deletions: number;
  readonly scope?: DisplayScope;
}
const PULL_REQUEST = model({ title: S, number: integer(1), repository: S, sourceBranch: S, targetBranch: S, draft: BOOLEAN,
  url: SAFE_URL, checks: array(CHECK), reviewStatus: S, additions: integer(), deletions: integer(), scope: SCOPE },
['url', 'reviewStatus', 'scope']);
export class PullRequestArtifact extends CatalogArtifact<PullRequestArtifactInput> {
  static readonly dataType = 'hypercli.pull-request' as const;
  constructor(data: PullRequestArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(PullRequestArtifact.dataType, data, options, PULL_REQUEST); }
}

export interface FileExportArtifactInput {
  readonly filename: string;
  readonly mediaType: string;
  readonly url: string;
  readonly sizeBytes?: number;
  readonly textFallback?: string;
}
const FILE_EXPORT = model({ filename: S, mediaType: S, url: SAFE_URL, sizeBytes: integer(), textFallback: TEXT }, ['sizeBytes', 'textFallback']);
export class FileExportArtifact extends CatalogArtifact<FileExportArtifactInput> {
  static readonly dataType = 'hypercli.file-export' as const;
  constructor(data: FileExportArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(FileExportArtifact.dataType, data, options, FILE_EXPORT); }
}

export interface CiInvestigationArtifactInput {
  readonly runId: string;
  readonly runStatus: string;
  readonly likelyCause: string;
  readonly failedEvidence: readonly ExcerptData[];
  readonly proposedPatch?: PatchSummary;
  readonly reviewLinks: readonly ArtifactLink[];
}
const CI_INVESTIGATION = model({ runId: S, runStatus: S, likelyCause: S, failedEvidence: array(EXCERPT, true),
  proposedPatch: PATCH, reviewLinks: array(LINK) }, ['proposedPatch']);
export class CiInvestigationArtifact extends CatalogArtifact<CiInvestigationArtifactInput> {
  static readonly dataType = 'hypercli.ci-investigation' as const;
  constructor(data: CiInvestigationArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(CiInvestigationArtifact.dataType, data, options, CI_INVESTIGATION); }
}

export interface TimelineEvent { readonly at: string; readonly label: string; readonly detail?: string }
export interface IncidentTimelineArtifactInput {
  readonly events: readonly TimelineEvent[];
  readonly mitigationResult?: string;
  readonly readiness: readonly ChecklistItem[];
  readonly blockedGate?: string;
}
const INCIDENT_TIMELINE = model({ events: array(object({ at: TIME, label: S, detail: TEXT }, ['detail']), true),
  mitigationResult: S, readiness: array(TASK, true, 'id'), blockedGate: S }, ['mitigationResult', 'blockedGate']);
export class IncidentTimelineArtifact extends CatalogArtifact<IncidentTimelineArtifactInput> {
  static readonly dataType = 'hypercli.incident-timeline' as const;
  constructor(data: IncidentTimelineArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(IncidentTimelineArtifact.dataType, data, options, INCIDENT_TIMELINE); }
}

export interface CashRunwayArtifactInput {
  readonly currency: string;
  readonly cash: number;
  readonly netBurn: number;
  readonly netBurnRunwayMonths: number;
  readonly cashOnlyFloorMonths: number;
  readonly calculation: string;
  readonly excludedEvents: readonly string[];
  readonly sources: readonly SourceLink[];
  readonly averagingAssumptions: readonly string[];
}
const CASH_RUNWAY = model({ currency: S, cash: number(), netBurn: number(), netBurnRunwayMonths: number(0), cashOnlyFloorMonths: number(0),
  calculation: S, excludedEvents: array(S), sources: array(SOURCE, true, 'id'), averagingAssumptions: array(S, true) });
export class CashRunwayArtifact extends CatalogArtifact<CashRunwayArtifactInput> {
  static readonly dataType = 'hypercli.cash-runway' as const;
  constructor(data: CashRunwayArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(CashRunwayArtifact.dataType, data, options, CASH_RUNWAY); }
}

export interface InvoiceEntry {
  readonly id: string;
  readonly customer: string;
  readonly amount: number;
  readonly currency: string;
  readonly dueDate?: string;
  readonly status?: string;
  readonly source?: SourceLink;
}
export interface ReceivablesDraftArtifactInput { readonly invoices: readonly InvoiceEntry[]; readonly drafts: readonly DraftCommunication[] }
const RECEIVABLES_DRAFT = model({
  invoices: array(object({ id: S, customer: S, amount: number(), currency: S, dueDate: S, status: S, source: SOURCE },
    ['dueDate', 'status', 'source']), true, 'id'),
  drafts: array(DRAFT, true),
}, [], data => {
  const sources = (data.invoices as readonly InvoiceEntry[]).flatMap(invoice => invoice.source ? [invoice.source] : []);
  if (new Set(sources.map(source => source.id)).size !== sources.length) invalid('source IDs must be unique within receivables');
});
export class ReceivablesDraftArtifact extends CatalogArtifact<ReceivablesDraftArtifactInput> {
  static readonly dataType = 'hypercli.receivables-draft' as const;
  constructor(data: ReceivablesDraftArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ReceivablesDraftArtifact.dataType, data, options, RECEIVABLES_DRAFT); }
}

const recipeSequence = (sequence: readonly string[]) => (data: Record<string, unknown>): void => {
  const steps = data.steps as readonly RecipeStep[];
  if (steps.length !== sequence.length || steps.some((step, index) => step.type !== sequence[index])) {
    invalid(`recipe steps must follow exactly: ${sequence.join(' -> ')}`);
  }
};
export interface DevOpsRecipeArtifactInput { readonly steps: readonly RecipeStep[] }
const DEVOPS_RECIPE = model({ steps: array(object({ type: S, title: S }), true) }, [], recipeSequence([
  'hypercli.connection-request', 'hypercli.findings-summary', 'hypercli.ci-investigation',
  'hypercli.scoped-draft-permission', 'hypercli.pull-request', 'hypercli.completion-receipt',
]));
export class DevOpsRecipeArtifact extends CatalogArtifact<DevOpsRecipeArtifactInput> {
  static readonly dataType = 'hypercli.devops-recipe' as const;
  constructor(data: DevOpsRecipeArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(DevOpsRecipeArtifact.dataType, data, options, DEVOPS_RECIPE); }
}

export interface FinanceRecipeArtifactInput { readonly steps: readonly RecipeStep[] }
const FINANCE_RECIPE = model({ steps: array(object({ type: S, title: S }), true) }, [], recipeSequence([
  'hypercli.connection-request', 'hypercli.findings-summary', 'hypercli.scenario-chart', 'hypercli.receivables-draft', 'hypercli.action-approval',
]));
export class FinanceRecipeArtifact extends CatalogArtifact<FinanceRecipeArtifactInput> {
  static readonly dataType = 'hypercli.finance-recipe' as const;
  constructor(data: FinanceRecipeArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(FinanceRecipeArtifact.dataType, data, options, FINANCE_RECIPE); }
}

export interface ConnectionSequenceArtifactInput {
  readonly provider: string;
  readonly purpose: string;
  readonly requester: string;
  readonly resources: readonly string[];
  readonly scope: DisplayScope;
  readonly exclusions: readonly string[];
  readonly handoffUrl?: string;
  readonly manualUrl?: string;
}
const CONNECTION_SEQUENCE = model({ provider: S, purpose: S, requester: S, resources: array(S, true), scope: SCOPE,
  exclusions: array(S), handoffUrl: SAFE_URL, manualUrl: SAFE_URL }, ['handoffUrl', 'manualUrl']);
export class ConnectionSequenceArtifact extends CatalogArtifact<ConnectionSequenceArtifactInput> {
  static readonly dataType = 'hypercli.connection-sequence' as const;
  constructor(data: ConnectionSequenceArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ConnectionSequenceArtifact.dataType, data, options, CONNECTION_SEQUENCE); }
}

export interface IntegrationPickerArtifactInput {
  readonly goal: string;
  readonly providers: readonly ProviderChoice[];
  readonly publicLinks: readonly ArtifactLink[];
  readonly uploadAlternative?: string;
}
const INTEGRATION_PICKER = model({ goal: S, providers: array(PROVIDER_CHOICE, true, 'id'), publicLinks: array(LINK), uploadAlternative: S },
  ['uploadAlternative']);
export class IntegrationPickerArtifact extends CatalogArtifact<IntegrationPickerArtifactInput> {
  static readonly dataType = 'hypercli.integration-picker' as const;
  constructor(data: IntegrationPickerArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(IntegrationPickerArtifact.dataType, data, options, INTEGRATION_PICKER); }
}

export interface OAuthHandoffArtifactInput {
  readonly provider: string;
  readonly purpose: string;
  readonly authorizationUrl: string;
  readonly scope: DisplayScope;
  readonly originalTask: string;
  readonly returnLabel?: string;
}
const OAUTH_HANDOFF = model({ provider: S, purpose: S, authorizationUrl: SAFE_URL, scope: SCOPE, originalTask: S, returnLabel: S }, ['returnLabel']);
export class OAuthHandoffArtifact extends CatalogArtifact<OAuthHandoffArtifactInput> {
  static readonly dataType = 'hypercli.oauth-handoff' as const;
  constructor(data: OAuthHandoffArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(OAuthHandoffArtifact.dataType, data, options, OAUTH_HANDOFF); }
}

export interface DeviceCodeSignInArtifactInput {
  readonly provider: string;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly scope: DisplayScope;
  readonly expiresAt?: string;
}
const DEVICE_CODE_SIGN_IN = model({ provider: S, userCode: S, verificationUrl: SAFE_URL, scope: SCOPE, expiresAt: TIME }, ['expiresAt']);
export class DeviceCodeSignInArtifact extends CatalogArtifact<DeviceCodeSignInArtifactInput> {
  static readonly dataType = 'hypercli.device-code-sign-in' as const;
  constructor(data: DeviceCodeSignInArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(DeviceCodeSignInArtifact.dataType, data, options, DEVICE_CODE_SIGN_IN); }
}

export interface CredentialHandoffArtifactInput {
  readonly provider: string;
  readonly purpose: string;
  readonly can: readonly string[];
  readonly cannot: readonly string[];
  readonly handoffUrl: string;
}
const CREDENTIAL_HANDOFF = model({ provider: S, purpose: S, can: array(S, true), cannot: array(S, true), handoffUrl: SAFE_URL });
/** Shared C05/R05/B05 model. No form values, vault, session, or credential material exist here. */
export class CredentialHandoffArtifact extends CatalogArtifact<CredentialHandoffArtifactInput> {
  static readonly dataType = 'hypercli.credential-request' as const;
  constructor(data: CredentialHandoffArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(CredentialHandoffArtifact.dataType, data, options, CREDENTIAL_HANDOFF); }
}

export interface ScopePickerArtifactInput {
  readonly required: readonly ScopeCapability[];
  readonly optional: readonly ScopeCapability[];
  readonly defaultSelectedIds: readonly string[];
  readonly alwaysExcluded: readonly string[];
}
const SCOPE_PICKER = model({ required: array(SCOPE_CAPABILITY), optional: array(SCOPE_CAPABILITY), defaultSelectedIds: array(S), alwaysExcluded: array(S) }, [], data => {
  const required = data.required as readonly ScopeCapability[];
  const optional = data.optional as readonly ScopeCapability[];
  const ids = [...required, ...optional].map(capability => capability.id);
  if (ids.length === 0 || new Set(ids).size !== ids.length) invalid('scope capabilities must be nonempty and unique across required and optional');
  const offered = new Set(ids);
  const defaults = data.defaultSelectedIds as readonly string[];
  if (new Set(defaults).size !== defaults.length || defaults.some(id => !offered.has(id)) || required.some(capability => !defaults.includes(capability.id))) {
    invalid('defaultSelectedIds must be unique, offered, and include every required capability');
  }
});
export class ScopePickerArtifact extends CatalogArtifact<ScopePickerArtifactInput> {
  static readonly dataType = 'hypercli.scope-picker' as const;
  constructor(data: ScopePickerArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ScopePickerArtifact.dataType, data, options, SCOPE_PICKER); }
}

export interface SecretUseReceiptArtifactInput {
  readonly authenticationLocation: string;
  readonly credentialDisposition: 'used' | 'discarded' | 'used-and-discarded';
  readonly allowed: readonly string[];
  readonly excluded: readonly string[];
  readonly inspectionLinks: readonly ArtifactLink[];
  readonly revocationGuidance?: string;
}
const SECRET_USE_RECEIPT = model({ authenticationLocation: S, credentialDisposition: literal('used', 'discarded', 'used-and-discarded'),
  allowed: array(S, true), excluded: array(S), inspectionLinks: array(LINK), revocationGuidance: S }, ['revocationGuidance']);
export class SecretUseReceiptArtifact extends CatalogArtifact<SecretUseReceiptArtifactInput> {
  static readonly dataType = 'hypercli.secret-use-receipt' as const;
  constructor(data: SecretUseReceiptArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(SecretUseReceiptArtifact.dataType, data, options, SECRET_USE_RECEIPT); }
}

export interface IncrementalAuthorizationArtifactInput { readonly reason: string; readonly currentScope: DisplayScope; readonly additionalScope: DisplayScope }
const INCREMENTAL_AUTHORIZATION = model({ reason: S, currentScope: SCOPE, additionalScope: SCOPE });
export class IncrementalAuthorizationArtifact extends CatalogArtifact<IncrementalAuthorizationArtifactInput> {
  static readonly dataType = 'hypercli.incremental-authorization' as const;
  constructor(data: IncrementalAuthorizationArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(IncrementalAuthorizationArtifact.dataType, data, options, INCREMENTAL_AUTHORIZATION); }
}

export interface ExpiredConnectionArtifactInput {
  readonly provider: string;
  readonly failure: string;
  readonly retainedFacts: readonly ArtifactFact[];
  readonly attribution: readonly SourceLink[];
  readonly asOf: string;
  readonly reconnectScope: DisplayScope;
}
const EXPIRED_CONNECTION = model({ provider: S, failure: S, retainedFacts: array(FACT), attribution: array(SOURCE, true, 'id'),
  asOf: TIME, reconnectScope: SCOPE });
export class ExpiredConnectionArtifact extends CatalogArtifact<ExpiredConnectionArtifactInput> {
  static readonly dataType = 'hypercli.expired-connection' as const;
  constructor(data: ExpiredConnectionArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ExpiredConnectionArtifact.dataType, data, options, EXPIRED_CONNECTION); }
}

export interface RevokeConnectionArtifactInput {
  readonly provider: string;
  readonly identity: string;
  readonly resources: readonly string[];
  readonly stoppedReads: readonly string[];
  readonly retainedExcerpts: readonly ExcerptData[];
  readonly providerSignOutUrl?: string;
}
const REVOKE_CONNECTION = model({ provider: S, identity: S, resources: array(S, true), stoppedReads: array(S, true),
  retainedExcerpts: array(EXCERPT, true), providerSignOutUrl: SAFE_URL }, ['providerSignOutUrl']);
export class RevokeConnectionArtifact extends CatalogArtifact<RevokeConnectionArtifactInput> {
  static readonly dataType = 'hypercli.revoke-connection' as const;
  constructor(data: RevokeConnectionArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(RevokeConnectionArtifact.dataType, data, options, REVOKE_CONNECTION); }
}

export interface ConnectionResourceHealth {
  readonly id: string;
  readonly identity?: string;
  readonly health: 'healthy' | 'degraded' | 'expired' | 'disconnected' | 'unknown';
  readonly asOf?: string;
}
export interface ConnectionAccountHealth { readonly id: string; readonly label: string; readonly workspace?: string; readonly resources: readonly ConnectionResourceHealth[] }
export interface ConnectionHealthArtifactInput { readonly accounts: readonly ConnectionAccountHealth[]; readonly diagnosis?: string }
const CONNECTION_HEALTH = model({ accounts: array(object({ id: S, label: S, workspace: S,
  resources: array(object({ id: S, identity: S, health: literal('healthy', 'degraded', 'expired', 'disconnected', 'unknown'), asOf: TIME },
    ['identity', 'asOf']), true, 'id') }, ['workspace']), true, 'id'), diagnosis: S }, ['diagnosis']);
export class ConnectionHealthArtifact extends CatalogArtifact<ConnectionHealthArtifactInput> {
  static readonly dataType = 'hypercli.connection-health' as const;
  constructor(data: ConnectionHealthArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ConnectionHealthArtifact.dataType, data, options, CONNECTION_HEALTH); }
}

export interface ParticipantDisplay { readonly id: string; readonly displayName: string }
export interface UserAddedArtifactInput {
  readonly participant: ParticipantDisplay;
  readonly role: string;
  readonly room: string;
  readonly at: string;
  readonly composition?: string;
}
const USER_ADDED = model({ participant: object({ id: S, displayName: S }), role: S, room: S, at: TIME, composition: S }, ['composition']);
export class UserAddedArtifact extends CatalogArtifact<UserAddedArtifactInput> {
  static readonly dataType = 'hypercli.user-added' as const;
  constructor(data: UserAddedArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(UserAddedArtifact.dataType, data, options, USER_ADDED); }
}

export interface AgentAddedArtifactInput {
  readonly agent: ParticipantDisplay;
  readonly event: 'joined' | 'removed';
  readonly room: string;
  readonly role: string;
  readonly at: string;
  readonly capabilities: readonly string[];
  readonly providerGrants: readonly string[];
  readonly removalScope?: string;
}
const AGENT_ADDED = model({ agent: object({ id: S, displayName: S }), event: literal('joined', 'removed'), room: S, role: S, at: TIME,
  capabilities: array(S), providerGrants: array(S), removalScope: S }, ['removalScope']);
export class AgentAddedArtifact extends CatalogArtifact<AgentAddedArtifactInput> {
  static readonly dataType = 'hypercli.agent-added' as const;
  constructor(data: AgentAddedArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(AgentAddedArtifact.dataType, data, options, AGENT_ADDED); }
}

export interface ApprovalNeededArtifactInput {
  readonly requester: string;
  readonly action: string;
  readonly artifactId?: string;
  readonly artifactRev?: number;
  readonly expiresAt?: string;
  readonly details: readonly ArtifactFact[];
}
const APPROVAL_NEEDED = model({ requester: S, action: S, artifactId: S, artifactRev: integer(1), expiresAt: TIME, details: array(FACT, true) },
  ['artifactId', 'artifactRev', 'expiresAt']);
export class ApprovalNeededArtifact extends CatalogArtifact<ApprovalNeededArtifactInput> {
  static readonly dataType = 'hypercli.approval-needed' as const;
  constructor(data: ApprovalNeededArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ApprovalNeededArtifact.dataType, data, options, APPROVAL_NEEDED); }
}

export interface AccessGrantedArtifactInput {
  readonly grantor: string;
  readonly grantee: string;
  readonly subject: string;
  readonly resource: string;
  readonly scope: DisplayScope;
  readonly grantedAt: string;
  readonly expiresAt?: string;
  readonly exclusions: readonly string[];
}
const ACCESS_GRANTED = model({ grantor: S, grantee: S, subject: S, resource: S, scope: SCOPE, grantedAt: TIME,
  expiresAt: TIME, exclusions: array(S) }, ['expiresAt']);
/** Attributed display activity only; no grant ID, credential, or mutation capability. */
export class AccessGrantedArtifact extends CatalogArtifact<AccessGrantedArtifactInput> {
  static readonly dataType = 'hypercli.access-granted' as const;
  constructor(data: AccessGrantedArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(AccessGrantedArtifact.dataType, data, options, ACCESS_GRANTED); }
}

export interface ConnectionCompleteArtifactInput {
  readonly provider: string;
  readonly identity: string;
  readonly resources: readonly string[];
  readonly scope: DisplayScope;
  readonly receiptFacts: readonly ArtifactFact[];
  readonly continueLabel?: string;
}
const CONNECTION_COMPLETE = model({ provider: S, identity: S, resources: array(S, true), scope: SCOPE,
  receiptFacts: array(FACT, true), continueLabel: S }, ['continueLabel']);
export class ConnectionCompleteArtifact extends CatalogArtifact<ConnectionCompleteArtifactInput> {
  static readonly dataType = 'hypercli.connection-complete' as const;
  constructor(data: ConnectionCompleteArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ConnectionCompleteArtifact.dataType, data, options, CONNECTION_COMPLETE); }
}

export interface WebsiteRoute { readonly prefix: string; readonly port?: number; readonly auth: boolean }
export interface WebsiteArtifactInput { readonly url: string; readonly description?: string; readonly textFallback?: string; readonly route?: WebsiteRoute }
const WEBSITE = model({ url: SAFE_URL, description: TEXT, textFallback: TEXT,
  route: object({ prefix: S, port: integer(1, 65535), auth: BOOLEAN }, ['port']) }, ['description', 'textFallback', 'route']);
export class WebsiteArtifact extends CatalogArtifact<WebsiteArtifactInput> {
  static readonly dataType = 'hypercli.website' as const;
  constructor(data: WebsiteArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(WebsiteArtifact.dataType, data, options, WEBSITE); }
}

export interface ImageArtifactInput { readonly url: string; readonly alt: string; readonly width?: number; readonly height?: number; readonly downloadUrl?: string }
const IMAGE = model({ url: SAFE_URL, alt: S, width: integer(1), height: integer(1), downloadUrl: SAFE_URL }, ['width', 'height', 'downloadUrl']);
export class ImageArtifact extends CatalogArtifact<ImageArtifactInput> {
  static readonly dataType = 'hypercli.image' as const;
  constructor(data: ImageArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ImageArtifact.dataType, data, options, IMAGE); }
}

export interface VideoCaption { readonly label: string; readonly language: string; readonly url: string }
export interface VideoArtifactInput {
  readonly url: string;
  readonly description: string;
  /** Absence means unknown; false means explicitly no audio, true means known audio. */
  readonly audio?: boolean;
  readonly durationSeconds?: number;
  readonly mediaType?: string;
  readonly captions?: readonly VideoCaption[];
  readonly posterUrl?: string;
  readonly downloadUrl?: string;
}
const VIDEO = model({ url: SAFE_URL, description: S, audio: BOOLEAN, durationSeconds: number(0), mediaType: S,
  captions: array(object({ label: S, language: S, url: SAFE_URL })), posterUrl: SAFE_URL, downloadUrl: SAFE_URL },
['audio', 'durationSeconds', 'mediaType', 'captions', 'posterUrl', 'downloadUrl']);
export class VideoArtifact extends CatalogArtifact<VideoArtifactInput> {
  static readonly dataType = 'hypercli.video' as const;
  constructor(data: VideoArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(VideoArtifact.dataType, data, options, VIDEO); }
}

export interface PdfArtifactInput { readonly url: string; readonly textFallback: string; readonly pageCount?: number; readonly downloadUrl?: string }
const PDF = model({ url: SAFE_URL, textFallback: TEXT, pageCount: integer(1), downloadUrl: SAFE_URL }, ['pageCount', 'downloadUrl']);
export class PdfArtifact extends CatalogArtifact<PdfArtifactInput> {
  static readonly dataType = 'hypercli.pdf' as const;
  constructor(data: PdfArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(PdfArtifact.dataType, data, options, PDF); }
}

/** Canonical data.type constructor registry. IntegrationRequest shares connection-request and is not registered twice. */
export interface ArtifactTypeRegistration {
  readonly dataType: string;
  readonly fromData: (data: Record<string, unknown>, options?: ArtifactEnvelopeOptions) => Artifact;
}

type RegisteredConstructor = {
  readonly dataType: string;
  new (data: never, options?: never): Artifact;
};

const REGISTERED_CONSTRUCTORS = [
  HostRequestArtifact, ConnectionRequestArtifact, TableArtifact, ExcerptArtifact, LinkArtifact,
  AssumptionsArtifact, ActivityProgressArtifact, RecoveryArtifact, ScopedDraftPermissionArtifact,
  ActionApprovalArtifact, RecurringActionApprovalArtifact, CompletionReceiptArtifact, FindingsSummaryArtifact,
  ScenarioChartArtifact, BeforeAfterComparisonArtifact, ResearchArtifact, DocumentPreviewArtifact,
  ChecklistArtifact, PatchArtifact, PullRequestArtifact, FileExportArtifact, CiInvestigationArtifact,
  IncidentTimelineArtifact, CashRunwayArtifact, ReceivablesDraftArtifact, DevOpsRecipeArtifact, FinanceRecipeArtifact,
  ConnectionSequenceArtifact, IntegrationPickerArtifact, OAuthHandoffArtifact, DeviceCodeSignInArtifact,
  CredentialHandoffArtifact, ScopePickerArtifact, SecretUseReceiptArtifact, IncrementalAuthorizationArtifact,
  ExpiredConnectionArtifact, RevokeConnectionArtifact, ConnectionHealthArtifact, UserAddedArtifact,
  AgentAddedArtifact, ApprovalNeededArtifact, AccessGrantedArtifact, ConnectionCompleteArtifact,
  WebsiteArtifact, ImageArtifact, VideoArtifact, PdfArtifact,
] as unknown as readonly RegisteredConstructor[];

export const ARTIFACT_REGISTRY: Readonly<Record<string, ArtifactTypeRegistration>> = Object.freeze(Object.fromEntries(
  REGISTERED_CONSTRUCTORS.map(Model => [Model.dataType, Object.freeze({
    dataType: Model.dataType,
    fromData: (data: Record<string, unknown>, options: ArtifactEnvelopeOptions = {}) => new Model(data as never, options as never),
  })]),
));

function strictInteraction(value: unknown): ArtifactInteraction {
  const input = record(value, 'interaction must be an object');
  if (input.kind === 'reply') {
    closed(input, ['kind', 'options'], 'reply interaction contains only kind and options');
    return new ReplyInteraction(input.options as readonly ReplyOption[]);
  }
  if (input.kind === 'multi-select') {
    closed(input, ['kind', 'options'], 'multi-select interaction contains only kind and options');
    return new MultiSelectInteraction(input.options as readonly ReplyOption[]);
  }
  if (input.kind === 'text') {
    closed(input, ['kind', 'label', 'maxLength', 'placeholder'], 'text interaction has invalid fields');
    return new TextInteraction({ label: input.label as string, ...(Object.hasOwn(input, 'maxLength') ? { maxLength: input.maxLength as number } : {}),
      ...(Object.hasOwn(input, 'placeholder') ? { placeholder: input.placeholder as string } : {}) });
  }
  return invalid('unsupported interaction');
}

/** Read-side gate used by sessions: only the same closed shapes as strict parsing activate controls. */
export function isSupportedArtifactInteraction(value: unknown): boolean {
  try {
    strictInteraction(value);
    return true;
  } catch {
    return false;
  }
}

function constructData(data: Record<string, unknown>, options: ArtifactEnvelopeOptions, tolerant: boolean): Artifact {
  const type = data.type;
  const registration = typeof type === 'string' && Object.hasOwn(ARTIFACT_REGISTRY, type) ? ARTIFACT_REGISTRY[type] : undefined;
  if (!registration) return new Artifact(data, options);
  const { type: _type, ...input } = data;
  try {
    return registration.fromData(input, options);
  } catch (error) {
    if (!tolerant || !(error instanceof TypeError)) throw error;
    return new Artifact(data, options);
  }
}

function decodeArtifact(value: unknown, tolerant: boolean): Artifact | null {
  try {
    const copied = copyJson(value, 1, true);
    const envelope = record(copied, 'v1 artifact must be an object');
    closed(envelope, ['v', 'title', 'data', 'interaction'], 'v1 envelope contains only v, title, data, and interaction');
    if (envelope.v !== 1 || !isRecord(envelope.data)) invalid('only v1 artifact dictionaries with object data are supported');
    if (envelope.title !== undefined && typeof envelope.title !== 'string') invalid('title must be a string');
    let interaction: ArtifactInteractionValue | undefined;
    if (Object.hasOwn(envelope, 'interaction')) {
      try {
        interaction = strictInteraction(envelope.interaction);
      } catch (error) {
        if (!tolerant || !(error instanceof TypeError)) throw error;
        interaction = new InertInteraction(envelope.interaction);
      }
    }
    // Existing host/connection evidence cards never acquire generic reply authority.
    if (interaction && ['hypercli.host-request', 'hypercli.connection-request'].includes(envelope.data.type as string) &&
        !(interaction instanceof InertInteraction)) interaction = new InertInteraction(interaction.toJSON());
    const options = {
      ...(envelope.title !== undefined ? { title: envelope.title } : {}),
      ...(interaction !== undefined ? { interaction } : {}),
    } as ArtifactEnvelopeOptions;
    return constructData(envelope.data, options, tolerant);
  } catch (error) {
    if (tolerant && error instanceof TypeError) {
      // Only an independently valid generic dictionary can remain readable.
      if (isRecord(value) && value.v === 1 && isRecord(value.data) &&
          Object.keys(value).every(key => ['v', 'title', 'data', 'interaction'].includes(key)) &&
          Object.getOwnPropertySymbols(value).length === 0 &&
          (value.title === undefined || typeof value.title === 'string')) {
        try {
          const data = copyJson(value.data, 2, true) as Record<string, unknown>;
          let interaction: ArtifactInteractionValue | undefined;
          if (Object.hasOwn(value, 'interaction')) {
            try {
              interaction = strictInteraction(value.interaction);
            } catch {
              interaction = new InertInteraction(value.interaction);
            }
          }
          return new Artifact(data, { ...(value.title !== undefined ? { title: value.title } : {}),
            ...(interaction !== undefined ? { interaction } : {}) } as ArtifactEnvelopeOptions);
        } catch {
          return null;
        }
      }
      return null;
    }
    throw error;
  }
}

/** Tolerant v1 envelope parser. Unsupported interaction JSON round-trips only as InertInteraction. */
export function parseArtifact(value: unknown): Artifact | null {
  return decodeArtifact(value, true);
}

/** Parse a data dictionary for presentation. Unknown/malformed registered types become generic Artifact. */
export function parseArtifactData(value: unknown): Artifact | null {
  if (!isRecord(value)) return null;
  try {
    const data = copyJson(value, 2, true) as Record<string, unknown>;
    return constructData(data, {}, true);
  } catch {
    return null;
  }
}

/* B06 link derivation is an adapter, not a wire subtype or artifact authority. */
export type DerivedLinkArtifact = WebsiteArtifact | ImageArtifact | VideoArtifact | PdfArtifact;

export interface ObservedLinkMetadata {
  /** Already-observed response content type, used only for non-obvious hypercli.app links. */
  readonly contentType?: string;
  /** Explicit known audio hint. Absence remains unknown and is never serialized as no-audio. */
  readonly audio?: boolean;
}

export type LinkDerivation =
  | { readonly status: 'ready'; readonly url: string; readonly artifact: DerivedLinkArtifact }
  | { readonly status: 'website-needs-content-type'; readonly url: string; readonly artifact: WebsiteArtifact };

export interface LinkTextDerivationOptions {
  /** Exact authored URL or canonical URL.href keys; metadata is never requested by the SDK. */
  readonly observations?: Readonly<Record<string, ObservedLinkMetadata>>;
}

const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|avif)$/i;
const VIDEO_PATH = /\.(?:mp4|webm|mov)$/i;
const PDF_PATH = /\.pdf$/i;
const CONTENT_TYPE: Readonly<Record<string, 'image' | 'video' | 'pdf' | 'website'>> = Object.freeze({
  'image/png': 'image', 'image/jpeg': 'image', 'image/gif': 'image', 'image/webp': 'image', 'image/avif': 'image',
  'video/mp4': 'video', 'video/webm': 'video', 'video/quicktime': 'video',
  'application/pdf': 'pdf', 'text/html': 'website', 'application/xhtml+xml': 'website',
});

function trimLinkPunctuation(value: string): string {
  let result = value.replace(/[.,;:!?]+$/g, '');
  for (const [closing, opening] of [[')', '('], [']', '['], ['}', '{']] as const) {
    while (result.endsWith(closing) && [...result].filter(character => character === closing).length >
        [...result].filter(character => character === opening).length) result = result.slice(0, -1);
  }
  return result;
}

function observationFor(options: LinkTextDerivationOptions, authored: string, canonical: string): ObservedLinkMetadata {
  const observations = options.observations;
  if (!observations) return {};
  if (Object.hasOwn(observations, authored) && isRecord(observations[authored])) return observations[authored] as ObservedLinkMetadata;
  if (Object.hasOwn(observations, canonical) && isRecord(observations[canonical])) return observations[canonical] as ObservedLinkMetadata;
  return {};
}

/** Derive one inert preview model from a safe link, without network or artifact identity manufacture. */
export function deriveLinkArtifact(value: string, observed: ObservedLinkMetadata = {}): LinkDerivation | null {
  let url: URL;
  try {
    httpsUrl(value, 'derived link must be credential-free and token-free HTTPS');
    url = new URL(value);
  } catch {
    return null;
  }
  const path = url.pathname;
  const kind = IMAGE_PATH.test(path) ? 'image' : VIDEO_PATH.test(path) ? 'video' : PDF_PATH.test(path) ? 'pdf' : undefined;
  const hypercliHost = url.hostname === 'hypercli.app' || url.hostname.endsWith('.hypercli.app');
  if (!kind && !hypercliHost) return null;
  // Only non-obvious hypercli.app links may use already-observed content metadata.
  const contentType = !kind && hypercliHost && typeof observed.contentType === 'string'
    ? observed.contentType.split(';', 1)[0].trim().toLowerCase() : '';
  const effectiveKind = kind ?? (contentType && Object.hasOwn(CONTENT_TYPE, contentType) ? CONTENT_TYPE[contentType] : undefined);
  if (!effectiveKind && hypercliHost && !contentType) {
    return {
      status: 'website-needs-content-type', url: value,
      artifact: new WebsiteArtifact({ url: value, textFallback: value }),
    };
  }
  if (!effectiveKind) return null;
  if (effectiveKind === 'website') {
    return { status: 'ready', url: value, artifact: new WebsiteArtifact({ url: value, textFallback: value }) };
  }
  if (effectiveKind === 'image') {
    return { status: 'ready', url: value, artifact: new ImageArtifact({ url: value, alt: `Image link: ${value}` }) };
  }
  if (effectiveKind === 'pdf') {
    // Empty literal fallback honestly means no extracted PDF text was observed.
    return { status: 'ready', url: value, artifact: new PdfArtifact({ url: value, textFallback: '' }) };
  }
  return {
    status: 'ready', url: value,
    artifact: new VideoArtifact({
      url: value,
      description: `Video link: ${value}`,
      ...(typeof observed.audio === 'boolean' ? { audio: observed.audio } : {}),
    }),
  };
}

/** Parse at most four safe unique links in first-observed order, preserving the first authored spelling. */
export function deriveLinkArtifactsFromText(text: string, options: LinkTextDerivationOptions = {}): LinkDerivation[] {
  if (typeof text !== 'string') return [];
  const results: LinkDerivation[] = [];
  const seen = new Set<string>();
  const matcher = /https:\/\/[^\s<>"']+/gi;
  for (const match of text.matchAll(matcher)) {
    const authored = trimLinkPunctuation(match[0]);
    let canonical: string;
    try {
      canonical = new URL(authored).href;
    } catch {
      continue;
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const result = deriveLinkArtifact(authored, observationFor(options, authored, canonical));
    if (result) results.push(result);
    if (results.length === 4) break;
  }
  return results;
}
