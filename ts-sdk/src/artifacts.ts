/** Product artifact v1 authoring and presentation parsing.
 *
 * The envelope remains exactly {v:1,title?,data,interaction?}. These dependency-free
 * value objects perform no I/O and carry no credential, grant, callback, transport,
 * or viewer state. Display scope/capability fields are inert prose, never authority.
 * Backend and Hyper-ACP remain publication and resolution authorities.
 */
import { escapeHtml, htmlDocument, htmlList, htmlScenarioChart, htmlSection, htmlTable } from './html-preview.js';
import type { GPUMetrics as GpuMetric, SystemMetrics as SystemMetric } from './job-codecs.js';
export type { GPUMetrics as GpuMetric, SystemMetrics as SystemMetric } from './job-codecs.js';
export {
  assertInertHtml, escapeHtml, htmlActions, htmlDocument, htmlList, htmlMetric, htmlScenarioChart, htmlSection, htmlTable,
  HTML_PREVIEW_MAX_ACTIONS, HTML_PREVIEW_MAX_BYTES, HTML_PREVIEW_MAX_DEPTH, HTML_PREVIEW_MAX_NODES,
} from './html-preview.js';
export type { HtmlPreviewInteraction, HtmlPreviewOption } from './html-preview.js';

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

function numberField(data: Record<string, unknown>, key: string, integer = false, minimum?: number): number {
  const value = data[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || (integer && !Number.isInteger(value)) ||
      (minimum !== undefined && value < minimum)) invalid(`${key} has an invalid number`);
  return value;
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

function isAsciiAlphanumericLower(character: string): boolean {
  return (character >= 'a' && character <= 'z') || (character >= '0' && character <= '9');
}

// `replace(/[^a-z0-9]/g, '')`: keep only lowercase ASCII letters and digits.
function keepAlphanumeric(value: string): string {
  let out = '';
  for (const character of value) {
    if (isAsciiAlphanumericLower(character)) out += character;
  }
  return out;
}

// `split(/[^a-z0-9]+/)`: maximal separator runs split the value, with empty
// leading/trailing parts for runs at either edge.
function splitAlphanumericRuns(value: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  while (i < value.length) {
    if (isAsciiAlphanumericLower(value[i])) {
      i += 1;
      continue;
    }
    let runEnd = i;
    while (runEnd < value.length && !isAsciiAlphanumericLower(value[runEnd])) runEnd += 1;
    parts.push(value.slice(start, i));
    start = runEnd;
    i = runEnd;
  }
  parts.push(value.slice(start));
  return parts;
}

function forbiddenUrlKey(key: string): boolean {
  const lower = key.toLowerCase();
  const normalized = keepAlphanumeric(lower);
  return FORBIDDEN_URL_KEYS.has(normalized) || splitAlphanumericRuns(lower).some(part => FORBIDDEN_URL_KEYS.has(part));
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
  const parameters = [new URLSearchParams(destination.search), new URLSearchParams(destination.hash.startsWith('#') ? destination.hash.slice(1) : destination.hash)];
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

  /** Inert semantic HTML projection, separate from publication and interaction. */
  htmlPreview(): string {
    return htmlDocument({
      body: htmlSection({ title: 'Data', body: `<pre>${escapeHtml(JSON.stringify(this.data, null, 2))}</pre>` }),
    });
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
  validateSchema(input, HOST_MODEL, 'hypercli.host-request');
  return typedData('hypercli.host-request', input);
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
  validateSchema(input, CONNECTION_MODEL, 'hypercli.connection-request');
  return typedData('hypercli.connection-request', input);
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
  validateSchema(input, TABLE_MODEL, 'hypercli.table');
  return typedData('hypercli.table', input);
}

export class TableArtifact extends Artifact {
  static readonly dataType = 'hypercli.table' as const;

  constructor(data: TableArtifactInput, options: ArtifactEnvelopeOptions = {}) {
    super(tableData(data), options);
  }

  htmlPreview(): string {
    return htmlDocument({
      body: htmlTable({ columns: this.columns, rows: this.rows, caption: this.title }),
    });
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
  validateSchema(input, EXCERPT_MODEL, 'hypercli.excerpt');
  return typedData('hypercli.excerpt', input);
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
  validateSchema(input, LINK_MODEL, 'hypercli.link');
  return typedData('hypercli.link', input);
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
  readonly id?: string;
  readonly label: string;
  readonly url?: string;
  readonly publisher?: string;
  readonly description?: string;
  readonly retrievedAt?: string;
}
export interface ArtifactLink { readonly label: string; readonly url: string }
/** Sparse display-only access descriptions; omitted arrays stay omitted on the wire. */
export interface DisplayScope {
  readonly resources?: readonly string[];
  readonly read?: readonly string[];
  readonly write?: readonly string[];
  readonly exclusions?: readonly string[];
}
export interface CheckEntry { readonly label: string; readonly status: 'passed' | 'failed' | 'pending' | 'unknown'; readonly detail?: string }
export interface ChecklistItem { readonly id?: string; readonly label: string; readonly checked: boolean }
export interface ExcerptData { readonly text: string; readonly format?: 'plain' | 'code' | 'diff'; readonly path?: string }
/** Patch counts are presentation-derived; authors supply only display path and literal text. */
export interface PatchSummary { readonly path: string; readonly text: string }
export interface DraftCommunication { readonly recipient: string; readonly subject: string; readonly body: string }
export interface ProviderChoice { readonly id: string; readonly label: string; readonly description?: string; readonly resources: readonly string[]; readonly handoffUrl?: string }
export interface ScopeCapability { readonly id: string; readonly label: string; readonly description?: string }
export interface RecipeStep { readonly type: string; readonly title: string; readonly description?: string; readonly role?: string }
export interface RecipeAlternative { readonly name: string; readonly steps: readonly RecipeStep[] }

type Schema =
  | { readonly kind: 'json' | 'boolean' | 'time' | 'url' }
  | { readonly kind: 'dictionary'; readonly value: Schema }
  | { readonly kind: 'string'; readonly nonblank?: boolean; readonly noNul?: boolean }
  | { readonly kind: 'number'; readonly integer?: boolean; readonly minimum?: number; readonly maximum?: number }
  | { readonly kind: 'literal'; readonly values: readonly unknown[] }
  | { readonly kind: 'union'; readonly options: readonly Schema[] }
  | { readonly kind: 'array'; readonly item: Schema; readonly nonempty?: boolean; readonly uniqueKey?: string; readonly maxItems?: number }
  | ObjectSchema;

interface ObjectSchema {
  readonly kind: 'object';
  readonly fields: Readonly<Record<string, Schema>>;
  readonly optional?: readonly string[];
  readonly validate?: (data: Record<string, unknown>) => void;
  /** Existing table/excerpt/link models alone retain additional inert display facts. */
  readonly open?: boolean;
  /** Hyper-ACP owns direct construction through host_request; no direct example is emitted. */
  readonly hostOwned?: boolean;
  /** Schema-local override for cross-linked or exact-sequence examples. */
  readonly example?: Record<string, unknown>;
}

const J: Schema = { kind: 'json' };
const S: Schema = { kind: 'string', nonblank: true };
const TEXT: Schema = { kind: 'string' };
const NUL_FREE_TEXT: Schema = { kind: 'string', noNul: true };
const BOOLEAN: Schema = { kind: 'boolean' };
const TIME: Schema = { kind: 'time' };
const SAFE_URL: Schema = { kind: 'url' };
const integer = (minimum = 0, maximum?: number): Schema => ({ kind: 'number', integer: true, minimum, maximum });
const number = (minimum?: number): Schema => ({ kind: 'number', minimum });
const literal = (...values: readonly unknown[]): Schema => ({ kind: 'literal', values });
const union = (...options: readonly Schema[]): Schema => ({ kind: 'union', options });
const array = (item: Schema, nonempty = false, uniqueKey?: string, maxItems?: number): Schema =>
  ({ kind: 'array', item, nonempty, uniqueKey, maxItems });
type SchemaMetadata = Pick<ObjectSchema, 'open' | 'hostOwned' | 'example'>;
const object = (fields: Readonly<Record<string, Schema>>, optional: readonly string[] = [], metadata: SchemaMetadata = {}): ObjectSchema =>
  ({ kind: 'object', fields, optional, ...metadata });
const model = (fields: Readonly<Record<string, Schema>>, optional: readonly string[] = [], validate?: ObjectSchema['validate'], metadata: SchemaMetadata = {}): ObjectSchema =>
  ({ kind: 'object', fields, optional, validate, ...metadata });

const FACT = object({ label: S, value: J });
const LINK = object({ label: S, url: SAFE_URL });
const SOURCE = object({ id: S, label: S, url: SAFE_URL, publisher: S, description: TEXT, retrievedAt: TIME },
  ['id', 'url', 'publisher', 'description', 'retrievedAt']);
const SCOPE = object({ resources: array(S), read: array(S), write: array(S), exclusions: array(S) },
  ['resources', 'read', 'write', 'exclusions']);
const CHECK = object({ label: S, status: literal('passed', 'failed', 'pending', 'unknown'), detail: TEXT }, ['detail']);
const TASK = object({ id: S, label: S, checked: BOOLEAN }, ['id']);
const EXCERPT = object({ text: TEXT, format: literal('plain', 'code', 'diff'), path: S }, ['format', 'path']);
const PATCH = object({ path: S, text: TEXT });
const PROVIDER_CHOICE = object({ id: S, label: S, description: TEXT, resources: array(S), handoffUrl: SAFE_URL },
  ['description', 'handoffUrl']);
const SCOPE_CAPABILITY = object({ id: S, label: S, description: TEXT }, ['description']);
const RECIPE_STEP = object({ type: S, title: S, description: TEXT, role: S }, ['description', 'role']);
const RECIPE_ALTERNATIVE = object({ name: S, steps: array(RECIPE_STEP, true) });

const HOST_MODEL = model({
  requestId: S,
  host: object({ handle: S }),
  operation: union(
    object({ kind: literal('connect'), port: integer(1, 65535) }),
    object({ kind: literal('exec'), argv: array(TEXT, true, undefined, 256), cwd: TEXT,
      timeout: integer(1, 300), piped_stdin: BOOLEAN }, ['cwd', 'timeout', 'piped_stdin']),
  ),
}, [], data => {
  if ([...data.requestId as string].length > 128) invalid('host requestId exceeds 128 code points');
  const operation = data.operation as HostRequestOperation;
  if (operation.kind === 'exec' && (operation.argv[0].length === 0 || operation.argv.some(argument => argument.includes('\0')))) {
    invalid('host exec requires a nonempty executable and NUL-free arguments');
  }
}, { hostOwned: true });
const CONNECTION_MODEL = model({ provider: S, can: array(S, true), cannot: array(S, true), reason: TEXT }, ['reason']);
const TABLE_MODEL = model({
  columns: array(object({ key: S, label: S }), true, 'key', 8),
  rows: array({ kind: 'dictionary', value: J }),
}, [], undefined, { open: true });
const EXCERPT_MODEL = model({ text: TEXT, format: literal('plain', 'code', 'diff'), path: S }, ['format', 'path'], undefined, { open: true });
const LINK_MODEL = model({ url: SAFE_URL, description: TEXT }, ['description'], undefined, { open: true });

function validateTime(value: unknown, path: string): void {
  if (typeof value !== 'string') invalid(`${path} must be an RFC 3339 timestamp`);
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!match) invalid(`${path} must be an RFC 3339 timestamp`);
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText), month = Number(monthText), day = Number(dayText);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const validTime = Number(hourText) <= 23 && Number(minuteText) <= 59 && Number(secondText) <= 59;
  const validOffset = offsetHourText === undefined || Number(offsetHourText) <= 23 && Number(offsetMinuteText) <= 59;
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1] || !validTime || !validOffset) {
    invalid(`${path} must be a calendar-valid RFC 3339 timestamp`);
  }
}

function validateSchema(value: unknown, schema: Schema, path: string): void {
  switch (schema.kind) {
    case 'json': return;
    case 'dictionary': {
      const input = record(value, `${path} must be an object`);
      for (const [key, item] of Object.entries(input)) validateSchema(item, schema.value, `${path}.${key}`);
      return;
    }
    case 'string':
      if (typeof value !== 'string' || (schema.nonblank && value.trim().length === 0)) invalid(`${path} must be ${schema.nonblank ? 'nonblank' : 'a'} string`);
      if (schema.noNul && value.includes('\0')) invalid(`${path} must not contain NUL`);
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
      if (!Array.isArray(value) || (schema.nonempty && value.length === 0) ||
          (schema.maxItems !== undefined && value.length > schema.maxItems)) invalid(`${path} has an invalid item count`);
      const unique = new Set<unknown>();
      value.forEach((item, index) => {
        validateSchema(item, schema.item, `${path}[${index}]`);
        if (schema.uniqueKey) {
          const key = (item as Record<string, unknown>)[schema.uniqueKey];
          if (key !== undefined) {
            if (unique.has(key)) invalid(`${path} ${schema.uniqueKey} values must be unique`);
            unique.add(key);
          }
        }
      });
      return;
    }
    case 'object': {
      const input = record(value, `${path} must be an object`);
      const fields = Object.keys(schema.fields);
      if (!schema.open) closed(input, fields, `${path} has unknown fields`);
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

abstract class CatalogArtifact<T extends object> extends Artifact {
  declare readonly data: ArtifactData & Readonly<T>;

  constructor(type: string, input: T, options: ArtifactEnvelopeOptions, schema: ObjectSchema) {
    const data = record(input, `${type} data must be an object`);
    validateSchema(data, schema, type);
    super(typedData(type, data), options);
  }
}

export interface Assumption {
  readonly name: string;
  readonly value: unknown;
  readonly certainty: 'actual' | 'estimated' | 'user-supplied';
  readonly source?: SourceLink;
  readonly sourceId?: string;
}
export interface AssumptionsArtifactInput {
  readonly values: readonly Assumption[];
  readonly asOf?: string;
  readonly scope?: DisplayScope;
  readonly sources?: readonly SourceLink[];
}
const ASSUMPTIONS = model({
  values: array(object({ name: S, value: J, certainty: literal('actual', 'estimated', 'user-supplied'), source: SOURCE, sourceId: S },
    ['source', 'sourceId']), true),
  asOf: TIME, scope: SCOPE, sources: array(SOURCE, false, 'id'),
}, ['asOf', 'scope', 'sources'], data => {
  const values = data.values as readonly Assumption[];
  const central = (data.sources as readonly SourceLink[] | undefined) ?? [];
  const sources = [...central, ...values.flatMap(value => value.source ? [value.source] : [])].filter(source => source.id !== undefined);
  if (new Set(sources.map(source => source.id)).size !== sources.length) invalid('source definition IDs must be unique within assumptions');
  const centralIds = new Set(central.map(source => source.id).filter(id => id !== undefined));
  for (const value of values) {
    if (value.source !== undefined && value.sourceId !== undefined) invalid('assumption source and sourceId are mutually exclusive');
    if (value.sourceId !== undefined && !centralIds.has(value.sourceId)) invalid('assumption sourceId must name a central source');
  }
});
export class AssumptionsArtifact extends CatalogArtifact<AssumptionsArtifactInput> {
  static readonly dataType = 'hypercli.assumptions' as const;
  constructor(data: AssumptionsArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(AssumptionsArtifact.dataType, data, options, ASSUMPTIONS); }
}

export interface ActivityStep { readonly id?: string; readonly label: string; readonly state: 'pending' | 'active' | 'complete' | 'failed'; readonly detail?: string }
export interface ActivityProgressArtifactInput { readonly steps: readonly ActivityStep[]; readonly result?: unknown }
const ACTIVITY_PROGRESS = model({
  steps: array(object({ id: S, label: S, state: literal('pending', 'active', 'complete', 'failed'), detail: TEXT }, ['id', 'detail']), true, 'id'),
  result: J,
}, ['result']);
export class ActivityProgressArtifact extends CatalogArtifact<ActivityProgressArtifactInput> {
  static readonly dataType = 'hypercli.activity-progress' as const;
  constructor(data: ActivityProgressArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ActivityProgressArtifact.dataType, data, options, ACTIVITY_PROGRESS); }

  htmlPreview(): string {
    return htmlDocument({
      body: htmlList(this.data.steps.map(step => `${step.label} — ${step.state}${step.detail ? ` · ${step.detail}` : ''}`), true),
    });
  }
}

export interface RecoveryArtifactInput {
  readonly failure: string;
  readonly retainedFacts: readonly ArtifactFact[];
  readonly asOf?: string;
  readonly recoveryLabels: readonly string[];
  readonly cacheCutoff?: string;
  readonly handoffUrl?: string;
}
const RECOVERY = model({ failure: S, retainedFacts: array(FACT), asOf: TIME, recoveryLabels: array(S, true), cacheCutoff: TIME, handoffUrl: SAFE_URL },
  ['asOf', 'cacheCutoff', 'handoffUrl']);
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

export interface ChartPoint { readonly x: string | number; readonly y: number; readonly displayLabel?: string; readonly valueLabel?: string }
export interface ChartScenario { readonly id: string; readonly label: string; readonly points: readonly ChartPoint[] }
export interface SelectedChartEndpoint {
  readonly scenarioId: string;
  readonly pointIndex: number;
  readonly render: 'label' | 'value' | 'label-and-value';
}
export interface ScenarioChartArtifactInput {
  readonly scenarios: readonly ChartScenario[];
  readonly xLabel: string;
  readonly yLabel: string;
  readonly assumptions: readonly string[];
  readonly caveat: string;
  /** Presentation-only endpoint disclosure, never a product answer or recalculation. */
  readonly selectedEndpoint?: SelectedChartEndpoint;
}
const SCENARIO_CHART = model({
  scenarios: array(object({ id: S, label: S,
    points: array(object({ x: union(S, number()), y: number(), displayLabel: S, valueLabel: S }, ['displayLabel', 'valueLabel']), true) }), true, 'id'),
  xLabel: S, yLabel: S, assumptions: array(S), caveat: S,
  selectedEndpoint: object({ scenarioId: S, pointIndex: integer(), render: literal('label', 'value', 'label-and-value') }),
}, ['selectedEndpoint'], data => {
  if (!data.selectedEndpoint) return;
  const selected = data.selectedEndpoint as SelectedChartEndpoint;
  const scenario = (data.scenarios as readonly ChartScenario[]).find(candidate => candidate.id === selected.scenarioId);
  if (!scenario || selected.pointIndex >= scenario.points.length) invalid('selectedEndpoint must name an offered scenario and point');
});
export class ScenarioChartArtifact extends CatalogArtifact<ScenarioChartArtifactInput> {
  static readonly dataType = 'hypercli.scenario-chart' as const;
  constructor(data: ScenarioChartArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ScenarioChartArtifact.dataType, data, options, SCENARIO_CHART); }

  htmlPreview(): string {
    const chart = htmlScenarioChart({
      scenarios: this.data.scenarios, xLabel: this.data.xLabel, yLabel: this.data.yLabel, caveat: this.data.caveat,
    });
    const assumptions = htmlSection({ title: 'Assumptions', body: htmlList(this.data.assumptions) });
    return htmlDocument({ body: chart + assumptions });
  }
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
  const sources = data.sources as readonly SourceLink[];
  if (sources.some(source => source.id === undefined)) invalid('research sources require IDs for citations');
  const sourceIds = new Set(sources.map(source => source.id));
  for (const claim of data.claims as readonly ResearchClaim[]) {
    if (claim.citationIds.some(id => !sourceIds.has(id))) invalid('claim citationIds must name offered sources');
  }
});
export class ResearchArtifact extends CatalogArtifact<ResearchArtifactInput> {
  static readonly dataType = 'hypercli.research' as const;
  constructor(data: ResearchArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ResearchArtifact.dataType, data, options, RESEARCH); }
}

export interface DocumentPreviewArtifactInput {
  readonly documentId?: string;
  readonly name: string;
  readonly previewFacts?: readonly ArtifactFact[];
  readonly content: string;
  readonly source?: SourceLink;
  readonly externalUrl?: string;
}
const DOCUMENT_PREVIEW = model({ documentId: S, name: S, previewFacts: array(FACT), content: TEXT, source: SOURCE, externalUrl: SAFE_URL },
  ['documentId', 'previewFacts', 'source', 'externalUrl']);
export class DocumentPreviewArtifact extends CatalogArtifact<DocumentPreviewArtifactInput> {
  static readonly dataType = 'hypercli.document-preview' as const;
  constructor(data: DocumentPreviewArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(DocumentPreviewArtifact.dataType, data, options, DOCUMENT_PREVIEW); }

  htmlPreview(): string {
    return htmlDocument({
      body: htmlSection({ title: 'Preview', body: `<pre>${escapeHtml(this.data.content)}</pre>` }),
    });
  }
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
  readonly context?: readonly ArtifactFact[];
  readonly proposedPatch?: PatchSummary;
  readonly reviewLinks: readonly ArtifactLink[];
}
const CI_INVESTIGATION = model({ runId: S, runStatus: S, likelyCause: S, failedEvidence: array(EXCERPT, true),
  context: array(FACT), proposedPatch: PATCH, reviewLinks: array(LINK) }, ['context', 'proposedPatch']);
export class CiInvestigationArtifact extends CatalogArtifact<CiInvestigationArtifactInput> {
  static readonly dataType = 'hypercli.ci-investigation' as const;
  constructor(data: CiInvestigationArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(CiInvestigationArtifact.dataType, data, options, CI_INVESTIGATION); }
}

export interface TimelineEvent { readonly at?: string; readonly label: string; readonly detail?: string; readonly tone?: 'neutral' | 'alert' | 'good' }
export interface IncidentTimelineArtifactInput {
  readonly events: readonly TimelineEvent[];
  readonly mitigationResult?: string;
  readonly readiness: readonly ChecklistItem[];
  readonly blockedGate?: string;
}
const INCIDENT_TIMELINE = model({ events: array(object({ at: TIME, label: S, detail: TEXT, tone: literal('neutral', 'alert', 'good') }, ['at', 'detail', 'tone']), true),
  mitigationResult: S, readiness: array(TASK, true, 'id'), blockedGate: S }, ['mitigationResult', 'blockedGate']);
export class IncidentTimelineArtifact extends CatalogArtifact<IncidentTimelineArtifactInput> {
  static readonly dataType = 'hypercli.incident-timeline' as const;
  constructor(data: IncidentTimelineArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(IncidentTimelineArtifact.dataType, data, options, INCIDENT_TIMELINE); }
}

export interface CashRunwayArtifactInput {
  readonly currency: string;
  readonly cash: number;
  readonly netBurn: number;
  readonly netBurnRunwayMonths?: number;
  readonly cashOnlyFloorMonths?: number;
  readonly calculation: string;
  readonly excludedEvents?: readonly string[];
  readonly sources?: readonly SourceLink[];
  readonly averagingAssumptions?: readonly string[];
  readonly runwayStatus?: 'finite' | 'no-net-burn' | 'unknown';
  readonly noNetBurnReason?: string;
}
const CASH_RUNWAY = model({ currency: S, cash: number(), netBurn: number(), netBurnRunwayMonths: number(0), cashOnlyFloorMonths: number(0),
  calculation: S, excludedEvents: array(S), sources: array(SOURCE, false, 'id'), averagingAssumptions: array(S),
  runwayStatus: literal('finite', 'no-net-burn', 'unknown'), noNetBurnReason: S },
['netBurnRunwayMonths', 'cashOnlyFloorMonths', 'excludedEvents', 'sources', 'averagingAssumptions', 'runwayStatus', 'noNetBurnReason'], data => {
  const netBurn = data.netBurn as number;
  if (netBurn <= 0) {
    if (data.netBurnRunwayMonths !== undefined || data.cashOnlyFloorMonths !== undefined) invalid('nonpositive burn has no finite runway fields');
    if (data.runwayStatus !== undefined && data.runwayStatus !== 'no-net-burn') invalid('nonpositive burn requires no-net-burn status when stated');
  } else if (data.runwayStatus === 'no-net-burn') invalid('positive burn cannot claim no-net-burn status');
});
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
  readonly sourceId?: string;
}
export interface ReceivablesDraft extends DraftCommunication { readonly invoiceId: string }
export interface ReceivablesDraftArtifactInput {
  readonly invoices: readonly InvoiceEntry[];
  readonly drafts: readonly ReceivablesDraft[];
  readonly sources?: readonly SourceLink[];
}
const RECEIVABLES_DRAFT_ENTRY = object({ recipient: S, subject: TEXT, body: TEXT, invoiceId: S });
const RECEIVABLES_DRAFT = model({
  invoices: array(object({ id: S, customer: S, amount: number(), currency: S, dueDate: S, status: S, sourceId: S },
    ['dueDate', 'status', 'sourceId']), true, 'id'),
  drafts: array(RECEIVABLES_DRAFT_ENTRY, true),
  sources: array(SOURCE, false, 'id'),
}, ['sources'], data => {
  const invoiceIds = new Set((data.invoices as readonly InvoiceEntry[]).map(invoice => invoice.id));
  for (const draft of data.drafts as readonly ReceivablesDraft[]) {
    if (!invoiceIds.has(draft.invoiceId)) invalid('draft invoiceId must name an offered invoice');
  }
  const sourceIds = new Set(((data.sources as readonly SourceLink[] | undefined) ?? []).map(source => source.id).filter(id => id !== undefined));
  for (const invoice of data.invoices as readonly InvoiceEntry[]) {
    if (invoice.sourceId !== undefined && !sourceIds.has(invoice.sourceId)) invalid('invoice sourceId must name a central source');
  }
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
  const alternatives = data.alternatives as readonly RecipeAlternative[] | undefined;
  if (!alternatives) return;
  if (new Set(alternatives.map(alternative => alternative.name)).size !== alternatives.length) invalid('recipe alternative names must be unique');
  for (const alternative of alternatives) {
    if (alternative.steps.some(step => !sequence.includes(step.type))) invalid('recipe alternatives may reference only known recipe steps');
  }
};
const DEVOPS_SEQUENCE = ['hypercli.connection-request', 'hypercli.findings-summary', 'hypercli.ci-investigation',
  'hypercli.scoped-draft-permission', 'hypercli.pull-request', 'hypercli.completion-receipt'] as const;
export interface DevOpsRecipeArtifactInput { readonly steps: readonly RecipeStep[]; readonly alternatives?: readonly RecipeAlternative[] }
const DEVOPS_RECIPE = model({ steps: array(RECIPE_STEP, true), alternatives: array(RECIPE_ALTERNATIVE) }, ['alternatives'], recipeSequence(DEVOPS_SEQUENCE));
export class DevOpsRecipeArtifact extends CatalogArtifact<DevOpsRecipeArtifactInput> {
  static readonly dataType = 'hypercli.devops-recipe' as const;
  constructor(data: DevOpsRecipeArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(DevOpsRecipeArtifact.dataType, data, options, DEVOPS_RECIPE); }
}

const FINANCE_SEQUENCE = ['hypercli.connection-request', 'hypercli.findings-summary', 'hypercli.scenario-chart',
  'hypercli.receivables-draft', 'hypercli.action-approval'] as const;
export interface FinanceRecipeArtifactInput { readonly steps: readonly RecipeStep[]; readonly alternatives?: readonly RecipeAlternative[] }
const FINANCE_RECIPE = model({ steps: array(RECIPE_STEP, true), alternatives: array(RECIPE_ALTERNATIVE) }, ['alternatives'], recipeSequence(FINANCE_SEQUENCE));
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
  /** Agent-authored assertions only; never live integration state. */
  readonly connectedIdentity?: string;
  readonly authorizer?: string;
  readonly receiptFacts?: readonly ArtifactFact[];
}
const CONNECTION_SEQUENCE = model({ provider: S, purpose: S, requester: S, resources: array(S, true), scope: SCOPE,
  exclusions: array(S), handoffUrl: SAFE_URL, manualUrl: SAFE_URL, connectedIdentity: S, authorizer: S, receiptFacts: array(FACT) },
['handoffUrl', 'manualUrl', 'connectedIdentity', 'authorizer', 'receiptFacts']);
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
function integrationPickerOptions(input: IntegrationPickerArtifactInput, options: ArtifactEnvelopeOptions): ArtifactEnvelopeOptions {
  const data = record(input, 'integration-picker data must be an object');
  if (!Array.isArray(data.providers)) invalid('integration-picker providers must be an array');
  const derived = new ReplyInteraction(data.providers.map(input => {
    const provider = record(input, 'provider choice must be an object');
    return { id: nonblank(provider.id, 'provider ID must be nonblank'), label: nonblank(provider.label, 'provider label must be nonblank') };
  }));
  if (options.interaction === undefined) return { ...options, interaction: derived };
  if (!(options.interaction instanceof ReplyInteraction)) invalid('integration-picker interaction must be ReplyInteraction');
  const supplied = options.interaction.options;
  if (supplied.length !== derived.options.length || supplied.some((option, index) =>
    option.id !== derived.options[index].id || option.label !== derived.options[index].label)) {
    invalid('integration-picker reply options must exactly match provider IDs and labels');
  }
  return options;
}
export class IntegrationPickerArtifact extends CatalogArtifact<IntegrationPickerArtifactInput> {
  static readonly dataType = 'hypercli.integration-picker' as const;
  constructor(data: IntegrationPickerArtifactInput, options: ArtifactEnvelopeOptions = {}) {
    super(IntegrationPickerArtifact.dataType, data, integrationPickerOptions(data, options), INTEGRATION_PICKER);
  }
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
  /** Only optional capability IDs; required IDs are included centrally, never duplicated here. */
  readonly defaultSelectedIds?: readonly string[];
  readonly alwaysExcluded: readonly string[];
}
const SCOPE_PICKER = model({ required: array(SCOPE_CAPABILITY), optional: array(SCOPE_CAPABILITY), defaultSelectedIds: array(S), alwaysExcluded: array(S) },
  ['defaultSelectedIds'], data => {
    const required = data.required as readonly ScopeCapability[];
    const optional = data.optional as readonly ScopeCapability[];
    const ids = [...required, ...optional].map(capability => capability.id);
    if (ids.length === 0 || new Set(ids).size !== ids.length) invalid('scope capabilities must be nonempty and unique across required and optional');
    const optionalIds = new Set(optional.map(capability => capability.id));
    const defaults = (data.defaultSelectedIds as readonly string[] | undefined) ?? [];
    if (new Set(defaults).size !== defaults.length || defaults.some(id => !optionalIds.has(id))) {
      invalid('defaultSelectedIds must be unique and name only offered optional capabilities');
    }
  });
function scopePickerOptions(input: ScopePickerArtifactInput, options: ArtifactEnvelopeOptions): ArtifactEnvelopeOptions {
  const data = record(input, 'scope-picker data must be an object');
  if (!Array.isArray(data.required) || !Array.isArray(data.optional)) invalid('scope-picker capabilities must be arrays');
  const derived = new MultiSelectInteraction([...data.required, ...data.optional].map(input => {
    const capability = record(input, 'scope capability must be an object');
    return { id: nonblank(capability.id, 'capability ID must be nonblank'), label: nonblank(capability.label, 'capability label must be nonblank') };
  }));
  if (options.interaction === undefined) return { ...options, interaction: derived };
  if (!(options.interaction instanceof MultiSelectInteraction)) invalid('scope-picker interaction must be MultiSelectInteraction');
  const supplied = options.interaction.options;
  if (supplied.length !== derived.options.length || supplied.some((option, index) =>
    option.id !== derived.options[index].id || option.label !== derived.options[index].label)) {
    invalid('scope-picker multi-select options must exactly match capability IDs and labels');
  }
  return options;
}
export class ScopePickerArtifact extends CatalogArtifact<ScopePickerArtifactInput> {
  static readonly dataType = 'hypercli.scope-picker' as const;
  constructor(data: ScopePickerArtifactInput, options: ArtifactEnvelopeOptions = {}) {
    super(ScopePickerArtifact.dataType, data, scopePickerOptions(data, options), SCOPE_PICKER);
  }

  /** Required IDs plus optional defaults in authored interaction order. */
  defaultOptionIds(): string[] {
    const selected = [
      ...this.data.required.map(capability => capability.id),
      ...(this.data.defaultSelectedIds ?? []),
    ];
    if (selected.length === 0) return [];
    return (this.interaction as MultiSelectInteraction).canonicalOptionIds(selected);
  }
}

export interface SecretUseReceiptArtifactInput {
  readonly authenticationLocation: string;
  readonly credentialDisposition: 'used' | 'discarded' | 'used-and-discarded';
  readonly allowed: readonly string[];
  readonly excluded: readonly string[];
  readonly inspectionLinks: readonly ArtifactLink[];
  readonly revocationGuidance?: string;
  readonly accountAlias?: string;
}
const SECRET_USE_RECEIPT = model({ authenticationLocation: S, credentialDisposition: literal('used', 'discarded', 'used-and-discarded'),
  allowed: array(S, true), excluded: array(S), inspectionLinks: array(LINK), revocationGuidance: S, accountAlias: S },
['revocationGuidance', 'accountAlias']);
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
  readonly asOf?: string;
  readonly reconnectScope: DisplayScope;
}
const EXPIRED_CONNECTION = model({ provider: S, failure: S, retainedFacts: array(FACT), attribution: array(SOURCE, true, 'id'),
  asOf: TIME, reconnectScope: SCOPE }, ['asOf']);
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
  readonly id?: string;
  readonly identity?: string;
  readonly health: 'healthy' | 'degraded' | 'expired' | 'disconnected' | 'unknown' | 'wrong-account';
  readonly asOf?: string;
  readonly activeIdentity?: string;
  readonly requiredIdentity?: string;
}
export interface ConnectionAccountHealth { readonly id?: string; readonly label: string; readonly workspace?: string; readonly resources: readonly ConnectionResourceHealth[] }
export interface ConnectionHealthArtifactInput { readonly accounts: readonly ConnectionAccountHealth[]; readonly diagnosis?: string }
const CONNECTION_HEALTH = model({ accounts: array(object({ id: S, label: S, workspace: S,
  resources: array(object({ id: S, identity: S, health: literal('healthy', 'degraded', 'expired', 'disconnected', 'unknown', 'wrong-account'),
    asOf: TIME, activeIdentity: S, requiredIdentity: S }, ['id', 'identity', 'asOf', 'activeIdentity', 'requiredIdentity']), true, 'id') },
  ['id', 'workspace']), true, 'id'), diagnosis: S }, ['diagnosis']);
export class ConnectionHealthArtifact extends CatalogArtifact<ConnectionHealthArtifactInput> {
  static readonly dataType = 'hypercli.connection-health' as const;
  constructor(data: ConnectionHealthArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(ConnectionHealthArtifact.dataType, data, options, CONNECTION_HEALTH); }
}

export interface ParticipantDisplay { readonly id?: string; readonly displayName: string }
export interface UserAddedArtifactInput {
  readonly participant: ParticipantDisplay;
  readonly role: string;
  readonly room: string;
  readonly at?: string;
  readonly composition?: string;
  readonly actor?: string;
  readonly consequence?: string;
}
const USER_ADDED = model({ participant: object({ id: S, displayName: S }, ['id']), role: S, room: S, at: TIME,
  composition: S, actor: S, consequence: S }, ['at', 'composition', 'actor', 'consequence']);
export class UserAddedArtifact extends CatalogArtifact<UserAddedArtifactInput> {
  static readonly dataType = 'hypercli.user-added' as const;
  constructor(data: UserAddedArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(UserAddedArtifact.dataType, data, options, USER_ADDED); }
}

export interface AgentAddedArtifactInput {
  readonly agent: ParticipantDisplay;
  readonly event: 'joined' | 'removed';
  readonly room: string;
  readonly role: string;
  readonly at?: string;
  readonly capabilities: readonly string[];
  readonly providerGrants: readonly string[];
  readonly removalScope?: string;
  readonly actor?: string;
  readonly consequence?: string;
}
const AGENT_ADDED = model({ agent: object({ id: S, displayName: S }, ['id']), event: literal('joined', 'removed'), room: S, role: S, at: TIME,
  capabilities: array(S), providerGrants: array(S), removalScope: S, actor: S, consequence: S },
['at', 'removalScope', 'actor', 'consequence']);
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
  ['artifactId', 'artifactRev', 'expiresAt'], data => {
    if (Object.hasOwn(data, 'artifactId') !== Object.hasOwn(data, 'artifactRev')) invalid('approval artifactId and artifactRev require both or neither');
  });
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
  readonly grantedAt?: string;
  readonly expiresAt?: string;
  readonly exclusions: readonly string[];
}
const ACCESS_GRANTED = model({ grantor: S, grantee: S, subject: S, resource: S, scope: SCOPE, grantedAt: TIME,
  expiresAt: TIME, exclusions: array(S) }, ['grantedAt', 'expiresAt']);
/** Attributed display activity only; no grant ID, credential, or mutation capability. */
export class AccessGrantedArtifact extends CatalogArtifact<AccessGrantedArtifactInput> {
  static readonly dataType = 'hypercli.access-granted' as const;
  constructor(data: AccessGrantedArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(AccessGrantedArtifact.dataType, data, options, ACCESS_GRANTED); }
}

export interface ConnectionCompleteArtifactInput {
  readonly provider: string;
  readonly identity?: string;
  readonly resources: readonly string[];
  readonly scope: DisplayScope;
  readonly receiptFacts: readonly ArtifactFact[];
  readonly continueLabel?: string;
}
const CONNECTION_COMPLETE = model({ provider: S, identity: S, resources: array(S, true), scope: SCOPE,
  receiptFacts: array(FACT, true), continueLabel: S }, ['identity', 'continueLabel']);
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

export interface ImageArtifactInput {
  readonly url: string;
  readonly alt: string;
  readonly width?: number;
  readonly height?: number;
  readonly sizeBytes?: number;
  readonly mediaType?: string;
  readonly downloadUrl?: string;
}
const IMAGE = model({ url: SAFE_URL, alt: S, width: integer(1), height: integer(1), sizeBytes: integer(), mediaType: S, downloadUrl: SAFE_URL },
  ['width', 'height', 'sizeBytes', 'mediaType', 'downloadUrl']);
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
  readonly sizeBytes?: number;
}
const VIDEO = model({ url: SAFE_URL, description: S, audio: BOOLEAN, durationSeconds: number(0), mediaType: S,
  captions: array(object({ label: S, language: S, url: SAFE_URL })), posterUrl: SAFE_URL, downloadUrl: SAFE_URL, sizeBytes: integer() },
['audio', 'durationSeconds', 'mediaType', 'captions', 'posterUrl', 'downloadUrl', 'sizeBytes']);
export class VideoArtifact extends CatalogArtifact<VideoArtifactInput> {
  static readonly dataType = 'hypercli.video' as const;
  constructor(data: VideoArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(VideoArtifact.dataType, data, options, VIDEO); }
}

export interface PdfArtifactInput {
  readonly url: string;
  readonly textFallback: string;
  readonly pageCount?: number;
  readonly downloadUrl?: string;
  readonly sizeBytes?: number;
}
const PDF = model({ url: SAFE_URL, textFallback: TEXT, pageCount: integer(1), downloadUrl: SAFE_URL, sizeBytes: integer() },
  ['pageCount', 'downloadUrl', 'sizeBytes']);
export class PdfArtifact extends CatalogArtifact<PdfArtifactInput> {
  static readonly dataType = 'hypercli.pdf' as const;
  constructor(data: PdfArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(PdfArtifact.dataType, data, options, PDF); }
}

/** Credential-free job presentation data. State remains open to future backend values. */
export interface JobDescriptor {
  readonly jobId: string;
  readonly state: string;
  readonly image: string;
  readonly gpuType: string;
  readonly gpuCount: number;
  readonly region: string;
  readonly runtimeSeconds: number;
  readonly elapsedSeconds: number;
  readonly timeLeftSeconds: number;
  readonly pricePerHour: number;
  readonly interruptible: boolean;
  readonly hostname?: string;
  readonly createdAt?: string;
  readonly startedAt?: string;
}

export interface JobLaunchArtifactInput {
  readonly job: JobDescriptor;
  readonly command: string;
  readonly dryRun: boolean;
}

export interface VllmRecipeArtifactInput {
  readonly job?: JobDescriptor;
  readonly image: string;
  readonly model: string;
  readonly servedName: string;
  readonly port: number;
  readonly gpuType: string;
  readonly gpuCount: number;
  readonly region: string;
  readonly runtimeSeconds: number;
  readonly interruptible: boolean;
  readonly args: readonly string[];
  readonly steps: readonly RecipeStep[];
}

export interface GpuMetricHistorySample {
  readonly at: string;
  readonly gpus: readonly {
    readonly index: number;
    readonly utilization: number;
    readonly memoryPercent: number;
    readonly powerDraw: number;
  }[];
}

export interface JobStatusMetrics {
  readonly gpus: readonly GpuMetric[];
  readonly system?: SystemMetric;
  readonly smiRaw?: string;
  readonly history?: readonly GpuMetricHistorySample[];
}

/** Sparse observed vLLM counters/gauges; absence never means zero. */
export interface VllmJobStatus {
  readonly model: string;
  readonly running?: number;
  readonly waiting?: number;
  readonly kvCacheUsagePercent?: number;
  readonly promptTokens?: number;
  readonly generationTokens?: number;
  readonly successfulRequests?: number;
}

export interface JobStatusArtifactInput {
  readonly job: JobDescriptor;
  readonly capturedAt: string;
  readonly metrics?: JobStatusMetrics;
  readonly vllm?: VllmJobStatus;
  /** Presentation hints only; Jobs remains the operation authority. */
  readonly canCancel: boolean;
  readonly canExtend: boolean;
  readonly canViewLogs: boolean;
}

/** Focused vLLM scheduler/usage evidence; detailed GPU tables stay on JobStatusArtifact. */
export interface VllmStatusArtifactInput {
  readonly job: JobDescriptor;
  readonly capturedAt: string;
  readonly vllm: VllmJobStatus;
  /** Mean utilization of the GPUs actually observed in this capture, when supplied. */
  readonly gpuUtilizationPercent?: number;
  /** Mean used/total memory percentage across observed GPUs with a known nonzero total. */
  readonly gpuMemoryPercent?: number;
  readonly canCancel: boolean;
  readonly canExtend: boolean;
  readonly canViewLogs: boolean;
}

const JOB_DESCRIPTOR = model({
  jobId: S, state: S, image: S, gpuType: S, gpuCount: integer(1), region: TEXT,
  runtimeSeconds: integer(), elapsedSeconds: integer(), timeLeftSeconds: integer(),
  pricePerHour: number(0), interruptible: BOOLEAN, hostname: S, createdAt: TIME, startedAt: TIME,
}, ['hostname', 'createdAt', 'startedAt']);
const JOB_LAUNCH = model({ job: JOB_DESCRIPTOR, command: NUL_FREE_TEXT, dryRun: BOOLEAN });
const VLLM_RECIPE = model({
  job: JOB_DESCRIPTOR, image: S, model: S, servedName: S, port: integer(1, 65535),
  gpuType: S, gpuCount: integer(1), region: TEXT, runtimeSeconds: integer(1), interruptible: BOOLEAN,
  args: array(NUL_FREE_TEXT), steps: array(RECIPE_STEP, true),
}, ['job']);
const GPU_METRIC = object({
  index: integer(), name: TEXT, utilization: number(), memoryUsed: number(0), memoryTotal: number(0),
  temperature: number(), powerDraw: number(0),
});
const SYSTEM_METRIC = object({
  cpuPercent: number(), cpuCores: number(0), cpuUnixPercent: number(), memoryUsed: number(0), memoryLimit: number(0),
});
const GPU_METRIC_HISTORY = object({
  at: TIME,
  gpus: array(object({ index: integer(), utilization: number(), memoryPercent: number(), powerDraw: number(0) })),
});
const VLLM_JOB_STATUS = object({
  model: S, running: integer(), waiting: integer(), kvCacheUsagePercent: number(0),
  promptTokens: integer(), generationTokens: integer(), successfulRequests: integer(),
}, ['running', 'waiting', 'kvCacheUsagePercent', 'promptTokens', 'generationTokens', 'successfulRequests']);
const JOB_STATUS = model({
  job: JOB_DESCRIPTOR,
  capturedAt: TIME,
  metrics: object({
    gpus: array(GPU_METRIC), system: SYSTEM_METRIC, smiRaw: TEXT, history: array(GPU_METRIC_HISTORY),
  }, ['system', 'smiRaw', 'history']),
  vllm: VLLM_JOB_STATUS,
  canCancel: BOOLEAN,
  canExtend: BOOLEAN,
  canViewLogs: BOOLEAN,
}, ['metrics', 'vllm']);
const VLLM_STATUS = model({
  job: JOB_DESCRIPTOR,
  capturedAt: TIME,
  vllm: VLLM_JOB_STATUS,
  gpuUtilizationPercent: number(0),
  gpuMemoryPercent: number(0),
  canCancel: BOOLEAN,
  canExtend: BOOLEAN,
  canViewLogs: BOOLEAN,
}, ['gpuUtilizationPercent', 'gpuMemoryPercent']);

export class JobLaunchArtifact extends CatalogArtifact<JobLaunchArtifactInput> {
  static readonly dataType = 'hypercli.job-launch' as const;
  constructor(data: JobLaunchArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(JobLaunchArtifact.dataType, data, options, JOB_LAUNCH); }
}

export class VllmRecipeArtifact extends CatalogArtifact<VllmRecipeArtifactInput> {
  static readonly dataType = 'hypercli.vllm-recipe' as const;
  constructor(data: VllmRecipeArtifactInput, options: ArtifactEnvelopeOptions = {}) { super(VllmRecipeArtifact.dataType, data, options, VLLM_RECIPE); }
}

// A fetched SDK observation can be used to author a status artifact. Its
// receipt time belongs to the fetch, not the artifact's closed wire format.
function statusArtifactData<T extends JobStatusArtifactInput | VllmStatusArtifactInput>(data: T): T {
  if (!isRecord(data) || !isRecord(data.vllm) || !Object.hasOwn(data.vllm, 'fetchedAt')) return data;
  if (Object.getOwnPropertySymbols(data).length || Object.getOwnPropertySymbols(data.vllm).length) {
    invalid('symbol keys are not JSON');
  }
  const { fetchedAt, ...vllm } = data.vllm;
  validateTime(fetchedAt, 'vllm.fetchedAt');
  return { ...data, vllm };
}

export class JobStatusArtifact extends CatalogArtifact<JobStatusArtifactInput> {
  static readonly dataType = 'hypercli.job-status' as const;
  constructor(data: JobStatusArtifactInput, options: ArtifactEnvelopeOptions = {}) {
    super(JobStatusArtifact.dataType, statusArtifactData(data), options, JOB_STATUS);
  }
}

export class VllmStatusArtifact extends CatalogArtifact<VllmStatusArtifactInput> {
  static readonly dataType = 'hypercli.vllm-status' as const;
  constructor(data: VllmStatusArtifactInput, options: ArtifactEnvelopeOptions = {}) {
    super(VllmStatusArtifact.dataType, statusArtifactData(data), options, VLLM_STATUS);
  }
}

/** Canonical registry entries carry exact JSON Schema and constructor-validated full v1 examples. */
export interface ArtifactTypeRegistration {
  readonly dataType: string;
  readonly schema: Readonly<Record<string, unknown>>;
  readonly authoring: 'direct' | 'host_request';
  readonly example?: ArtifactDictionary;
  readonly note?: string;
  readonly fromData: (data: Record<string, unknown>, options?: ArtifactEnvelopeOptions) => Artifact;
}

type RegisteredConstructor = {
  readonly dataType: string;
  new (data: never, options?: never): Artifact;
};

const REGISTERED_MODELS = [
  [HostRequestArtifact, HOST_MODEL], [ConnectionRequestArtifact, CONNECTION_MODEL], [TableArtifact, TABLE_MODEL],
  [ExcerptArtifact, EXCERPT_MODEL], [LinkArtifact, LINK_MODEL],
  [AssumptionsArtifact, ASSUMPTIONS], [ActivityProgressArtifact, ACTIVITY_PROGRESS], [RecoveryArtifact, RECOVERY],
  [ScopedDraftPermissionArtifact, SCOPED_DRAFT_PERMISSION], [ActionApprovalArtifact, ACTION_APPROVAL],
  [RecurringActionApprovalArtifact, RECURRING_ACTION_APPROVAL], [CompletionReceiptArtifact, COMPLETION_RECEIPT],
  [FindingsSummaryArtifact, FINDINGS_SUMMARY], [ScenarioChartArtifact, SCENARIO_CHART],
  [BeforeAfterComparisonArtifact, BEFORE_AFTER_COMPARISON], [ResearchArtifact, RESEARCH], [DocumentPreviewArtifact, DOCUMENT_PREVIEW],
  [ChecklistArtifact, CHECKLIST], [PatchArtifact, PATCH], [PullRequestArtifact, PULL_REQUEST], [FileExportArtifact, FILE_EXPORT],
  [CiInvestigationArtifact, CI_INVESTIGATION], [IncidentTimelineArtifact, INCIDENT_TIMELINE], [CashRunwayArtifact, CASH_RUNWAY],
  [ReceivablesDraftArtifact, RECEIVABLES_DRAFT], [DevOpsRecipeArtifact, DEVOPS_RECIPE], [FinanceRecipeArtifact, FINANCE_RECIPE],
  [ConnectionSequenceArtifact, CONNECTION_SEQUENCE], [IntegrationPickerArtifact, INTEGRATION_PICKER],
  [OAuthHandoffArtifact, OAUTH_HANDOFF], [DeviceCodeSignInArtifact, DEVICE_CODE_SIGN_IN],
  [CredentialHandoffArtifact, CREDENTIAL_HANDOFF], [ScopePickerArtifact, SCOPE_PICKER], [SecretUseReceiptArtifact, SECRET_USE_RECEIPT],
  [IncrementalAuthorizationArtifact, INCREMENTAL_AUTHORIZATION], [ExpiredConnectionArtifact, EXPIRED_CONNECTION],
  [RevokeConnectionArtifact, REVOKE_CONNECTION], [ConnectionHealthArtifact, CONNECTION_HEALTH], [UserAddedArtifact, USER_ADDED],
  [AgentAddedArtifact, AGENT_ADDED], [ApprovalNeededArtifact, APPROVAL_NEEDED], [AccessGrantedArtifact, ACCESS_GRANTED],
  [ConnectionCompleteArtifact, CONNECTION_COMPLETE], [WebsiteArtifact, WEBSITE], [ImageArtifact, IMAGE],
  [VideoArtifact, VIDEO], [PdfArtifact, PDF], [JobLaunchArtifact, JOB_LAUNCH], [VllmRecipeArtifact, VLLM_RECIPE],
  [JobStatusArtifact, JOB_STATUS], [VllmStatusArtifact, VLLM_STATUS],
] as unknown as readonly (readonly [RegisteredConstructor, ObjectSchema])[];

const EXAMPLE_JOB_DESCRIPTOR: JobDescriptor = {
  jobId: 'job-example', state: 'running', image: 'vllm/vllm-openai:v0.32.0', gpuType: 'l40s', gpuCount: 1,
  region: 'us', runtimeSeconds: 3600, elapsedSeconds: 60, timeLeftSeconds: 3540, pricePerHour: 1.25,
  interruptible: true, hostname: 'job-example.hypercli.app', createdAt: '2026-01-01T00:00:00Z',
  startedAt: '2026-01-01T00:00:05Z',
};

const EXAMPLE_OVERRIDES: Readonly<Record<string, Record<string, unknown>>> = {
  'hypercli.job-launch': {
    job: EXAMPLE_JOB_DESCRIPTOR,
    command: 'vllm serve org/example --host 0.0.0.0 --port 8000 --served-model-name example --tensor-parallel-size 1',
    dryRun: true,
  },
  'hypercli.vllm-recipe': {
    job: EXAMPLE_JOB_DESCRIPTOR, image: 'vllm/vllm-openai:v0.35.0', model: 'org/example', servedName: 'example',
    port: 8000, gpuType: 'l40s', gpuCount: 1, region: 'us', runtimeSeconds: 3600, interruptible: true,
    args: ['--max-model-len', '8192'],
    steps: [
      { type: 'hypercli.job-launch', title: 'Launch the GPU job' },
      { type: 'hypercli.vllm-recipe', title: 'Serve the model with vLLM' },
      { type: 'hypercli.job-status', title: 'Inspect captured job metrics' },
    ],
  },
  'hypercli.job-status': {
    job: EXAMPLE_JOB_DESCRIPTOR,
    capturedAt: '2026-01-01T00:01:00Z',
    metrics: {
      gpus: [{ index: 0, name: 'L40S', utilization: 42, memoryUsed: 1024, memoryTotal: 4096, temperature: 55, powerDraw: 120 }],
      system: { cpuPercent: 12, cpuCores: 4, cpuUnixPercent: 48, memoryUsed: 2048, memoryLimit: 8192 },
      smiRaw: '0, L40S, 55, 42, 10, 4096, 1024, 3072, 120.0\n',
      history: [{ at: '2026-01-01T00:01:00Z', gpus: [{ index: 0, utilization: 42, memoryPercent: 25, powerDraw: 120 }] }],
    },
    vllm: {
      model: 'example', running: 1, waiting: 0, kvCacheUsagePercent: 1.5,
      promptTokens: 120, generationTokens: 30, successfulRequests: 2,
    },
    canCancel: true, canExtend: true, canViewLogs: true,
  },
  'hypercli.vllm-status': {
    job: EXAMPLE_JOB_DESCRIPTOR,
    capturedAt: '2026-01-01T00:01:00Z',
    vllm: {
      model: 'example', running: 1, waiting: 0, kvCacheUsagePercent: 1.5,
      promptTokens: 120, generationTokens: 30, successfulRequests: 2,
    },
    gpuUtilizationPercent: 42,
    gpuMemoryPercent: 25,
    canCancel: true, canExtend: true, canViewLogs: true,
  },
  'hypercli.research': {
    synthesis: 'Synthesis',
    claims: [{ text: 'Claim', citationIds: ['source-1'] }],
    sources: [{ id: 'source-1', label: 'Source', description: 'URL-less provenance' }],
  },
  'hypercli.receivables-draft': {
    invoices: [{ id: 'invoice-1', customer: 'Customer', amount: 100, currency: 'USD' }],
    drafts: [{ recipient: 'customer@example.test', subject: 'Invoice', body: 'Unsent body', invoiceId: 'invoice-1' }],
  },
  'hypercli.scope-picker': {
    required: [{ id: 'read', label: 'Read' }],
    optional: [{ id: 'comment', label: 'Comment' }],
    defaultSelectedIds: ['comment'],
    alwaysExcluded: ['Administration'],
  },
  'hypercli.devops-recipe': { steps: DEVOPS_SEQUENCE.map(type => ({ type, title: type })) },
  'hypercli.finance-recipe': { steps: FINANCE_SEQUENCE.map(type => ({ type, title: type })) },
};

function schemaToJsonSchema(schema: Schema): Record<string, unknown> {
  switch (schema.kind) {
    case 'json': return {};
    case 'dictionary': return { type: 'object', additionalProperties: schemaToJsonSchema(schema.value) };
    case 'string': {
      const patterns = [
        ...(schema.nonblank ? ['\\S'] : []),
        ...(schema.noNul ? ['^[^\\u0000]*$'] : []),
      ];
      return {
        type: 'string',
        ...(patterns.length === 1 ? { pattern: patterns[0] } : {}),
        ...(patterns.length > 1 ? { allOf: patterns.map(pattern => ({ pattern })) } : {}),
        ...(schema.nonblank ? { 'x-nonblank': true } : {}),
        ...(schema.noNul ? { 'x-no-nul': true } : {}),
      };
    }
    case 'boolean': return { type: 'boolean' };
    case 'time': return { type: 'string', format: 'date-time' };
    case 'url': return {
      type: 'string', format: 'uri', pattern: '^https://', 'x-url-policy': 'credential-free-https-no-secret-transport-parameters',
    };
    case 'number': return {
      type: schema.integer ? 'integer' : 'number',
      ...(schema.minimum !== undefined ? { minimum: schema.minimum } : {}),
      ...(schema.maximum !== undefined ? { maximum: schema.maximum } : {}),
    };
    case 'literal': return { enum: [...schema.values] };
    case 'union': return { oneOf: schema.options.map(schemaToJsonSchema) };
    case 'array': return {
      type: 'array', items: schemaToJsonSchema(schema.item),
      ...(schema.nonempty ? { minItems: 1 } : {}),
      ...(schema.maxItems !== undefined ? { maxItems: schema.maxItems } : {}),
      ...(schema.uniqueKey ? { 'x-unique-key': schema.uniqueKey } : {}),
    };
    case 'object': {
      const required = Object.keys(schema.fields).filter(key => !schema.optional?.includes(key));
      return {
        type: 'object',
        additionalProperties: schema.open === true,
        properties: Object.fromEntries(Object.entries(schema.fields).map(([key, value]) => [key, schemaToJsonSchema(value)])),
        ...(required.length > 0 ? { required } : {}),
      };
    }
  }
}

function exampleValue(schema: Schema, path: string): unknown {
  switch (schema.kind) {
    case 'json': return null;
    case 'dictionary': return {};
    case 'string': return schema.nonblank ? `${path.split('.').pop() || 'value'} example` : '';
    case 'boolean': return false;
    case 'time': return '2026-01-01T00:00:00Z';
    case 'url': return 'https://example.test/resource';
    case 'number': return schema.minimum ?? 0;
    case 'literal': return schema.values[0];
    case 'union': return exampleValue(schema.options[0], path);
    case 'array': return schema.nonempty ? [exampleValue(schema.item, `${path}[0]`)] : [];
    case 'object': return Object.fromEntries(Object.entries(schema.fields).flatMap(([key, value]) =>
      schema.optional?.includes(key) ? [] : [[key, exampleValue(value, `${path}.${key}`)]]));
  }
}

function registerModel(Model: RegisteredConstructor, modelSchema: ObjectSchema): ArtifactTypeRegistration {
  const fromData = (data: Record<string, unknown>, options: ArtifactEnvelopeOptions = {}) => {
    // Status constructors strip the SDK receipt when authoring, but it is never a wire field.
    if (modelSchema.fields.vllm === VLLM_JOB_STATUS && isRecord(data.vllm) && Object.hasOwn(data.vllm, 'fetchedAt')) {
      invalid(`${Model.dataType}.vllm has unknown fields`);
    }
    return new Model(data as never, options as never);
  };
  const hostOwned = modelSchema.hostOwned === true;
  const exampleData = EXAMPLE_OVERRIDES[Model.dataType] ?? modelSchema.example ?? exampleValue(modelSchema, Model.dataType) as Record<string, unknown>;
  // Protected-handoff examples demonstrate the real product's ordinary Not now
  // dismissal. The labeled handoff is never a hidden choose/reply authority.
  const exampleOptions: ArtifactEnvelopeOptions = Model.dataType === 'hypercli.credential-request'
    ? { interaction: new ReplyInteraction([{ id: 'handoff', label: 'Use protected handoff' }]) }
    : {};
  const inputSchema = schemaToJsonSchema(modelSchema);
  const schema = {
    ...inputSchema,
    properties: { type: { const: Model.dataType }, ...(inputSchema.properties as Record<string, unknown> | undefined) },
    required: ['type', ...((inputSchema.required as string[] | undefined) ?? [])],
  };
  return Object.freeze({
    dataType: Model.dataType,
    schema,
    authoring: hostOwned ? 'host_request' as const : 'direct' as const,
    ...(!hostOwned ? { example: fromData(exampleData, exampleOptions).toJSON() } : {}),
    ...(hostOwned ? { note: 'Hyper-ACP constructs this card inside host_request; agents never materialize it directly.' } : {}),
    fromData,
  });
}

export const ARTIFACT_REGISTRY: Readonly<Record<string, ArtifactTypeRegistration>> = Object.freeze(Object.fromEntries(
  REGISTERED_MODELS.map(([Model, schema]) => [Model.dataType, registerModel(Model, schema)]),
));

const INTERACTION_OPTIONS = object({ id: S, label: S });
const INTERACTION_SCHEMAS = {
  reply: object({ kind: literal('reply'), options: array(INTERACTION_OPTIONS, true, 'id', 8) }),
  'multi-select': object({ kind: literal('multi-select'), options: array(INTERACTION_OPTIONS, true, 'id', 8) }),
  text: object({ kind: literal('text'), label: S, maxLength: integer(1, 240), placeholder: TEXT }, ['maxLength', 'placeholder']),
};

const INTERACTION_EXAMPLES = {
  reply: new ReplyInteraction([{ id: 'include', label: 'Yes, include it' }]),
  'multi-select': new MultiSelectInteraction([
    { id: 'status', label: 'Current status' }, { id: 'risks', label: 'Open risks' }, { id: 'next', label: 'Next steps' },
  ]),
  text: new TextInteraction({ label: 'Anything else Atlas should know?', maxLength: 240, placeholder: 'Add context' }),
};

export interface ArtifactCatalogInteraction {
  readonly schema: Record<string, unknown>;
  readonly example: ArtifactInteractionDictionary;
  readonly artifactExample: ArtifactDictionary;
}
export interface ArtifactCatalogType {
  readonly schema: Readonly<Record<string, unknown>>;
  readonly authoring: 'direct' | 'host_request';
  readonly example?: ArtifactDictionary;
  readonly note?: string;
}
export interface ArtifactAuthoringCatalog {
  readonly schemaVersion: 1;
  readonly envelope: Record<string, unknown>;
  readonly interactions: Readonly<Record<string, ArtifactCatalogInteraction>>;
  readonly types: Readonly<Record<string, ArtifactCatalogType>>;
}

/** One dependency-free source for native-agent guidance and Hyper-ACP validation. */
export const ARTIFACT_AUTHORING_CATALOG: ArtifactAuthoringCatalog = Object.freeze({
  schemaVersion: 1,
  envelope: {
    type: 'object', additionalProperties: false, required: ['v', 'data'],
    properties: {
      v: { const: 1 }, title: { type: 'string' }, data: { type: 'object' },
      interaction: { oneOf: Object.values(INTERACTION_SCHEMAS).map(schemaToJsonSchema) },
    },
  },
  interactions: Object.fromEntries(Object.entries(INTERACTION_SCHEMAS).map(([kind, schema]) => {
    const interaction = INTERACTION_EXAMPLES[kind as keyof typeof INTERACTION_EXAMPLES];
    return [kind, {
      schema: schemaToJsonSchema(schema),
      example: interaction.toJSON(),
      artifactExample: new Artifact({ Purpose: 'Launch update' }, { interaction }).toJSON(),
    }];
  })),
  types: Object.fromEntries(Object.entries(ARTIFACT_REGISTRY).map(([type, registration]) => [type, {
    schema: registration.schema,
    authoring: registration.authoring,
    ...(registration.example ? { example: registration.example } : {}),
    ...(registration.note ? { note: registration.note } : {}),
  }])),
});

/** Stable pretty JSON used by the SDK package, generated catalog file, and ACP parity checks. */
export function artifactAuthoringCatalogJSON(): string {
  return `${JSON.stringify(ARTIFACT_AUTHORING_CATALOG, null, 2)}\n`;
}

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

const IMAGE_EXTENSIONS: ReadonlyArray<string> = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif'];
const VIDEO_EXTENSIONS: ReadonlyArray<string> = ['mp4', 'webm', 'mov'];
const CONTENT_TYPE: Readonly<Record<string, 'image' | 'video' | 'pdf' | 'website'>> = Object.freeze({
  'image/png': 'image', 'image/jpeg': 'image', 'image/gif': 'image', 'image/webp': 'image', 'image/avif': 'image',
  'video/mp4': 'video', 'video/webm': 'video', 'video/quicktime': 'video',
  'application/pdf': 'pdf', 'text/html': 'website', 'application/xhtml+xml': 'website',
});

// `/\.(?:png|jpe?g|…)$/i`: the path ends in a dot and the extension, case
// insensitively per character (a character matches when it equals the
// extension letter or its uppercase form).
function hasPathExtension(path: string, extensions: ReadonlyArray<string>): boolean {
  for (const extension of extensions) {
    if (path.length < extension.length + 1) continue;
    if (path[path.length - extension.length - 1] !== '.') continue;
    let matched = true;
    for (let k = 0; k < extension.length; k += 1) {
      const character = path[path.length - extension.length + k];
      if (character !== extension[k] && character !== extension[k].toUpperCase()) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

function pathArtifactKind(path: string): 'image' | 'video' | 'pdf' | undefined {
  if (hasPathExtension(path, IMAGE_EXTENSIONS)) return 'image';
  if (hasPathExtension(path, VIDEO_EXTENSIONS)) return 'video';
  if (hasPathExtension(path, ['pdf'])) return 'pdf';
  return undefined;
}

const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?']);

function trimLinkPunctuation(value: string): string {
  let end = value.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(value[end - 1])) end -= 1;
  let result = value.slice(0, end);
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
  const kind = pathArtifactKind(path);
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

function isUrlDelimiter(character: string): boolean {
  return character.trim() === '' || character === '<' || character === '>' || character === '"' || character === "'";
}

// `https://` matched case-insensitively per character (a character matches
// when it equals the literal letter or its uppercase form).
function matchesHttpsPrefix(text: string, at: number): boolean {
  const literal = 'https://';
  for (let k = 0; k < literal.length; k += 1) {
    const character = text[at + k];
    if (character !== literal[k] && character !== literal[k].toUpperCase()) return false;
  }
  return true;
}

// All `https://…` links, left to right, non-overlapping — the
// string-operation form of `/https:\/\/[^\s<>"']+/gi`: the prefix is case
// insensitive, and the link body is the run of characters after it that are
// neither whitespace nor `<`, `>`, `"`, `'`. A prefix whose body is empty
// does not match; the scan resumes one character past it.
function findHttpsLinks(text: string): string[] {
  const links: string[] = [];
  const prefixLength = 'https://'.length;
  let scan = 0;
  while (scan + prefixLength <= text.length) {
    let hit = -1;
    for (let at = scan; at + prefixLength <= text.length; at += 1) {
      if (matchesHttpsPrefix(text, at)) {
        hit = at;
        break;
      }
    }
    if (hit === -1) return links;
    let end = hit + prefixLength;
    while (end < text.length && !isUrlDelimiter(text[end])) end += 1;
    if (end === hit + prefixLength) {
      scan = hit + 1;
      continue;
    }
    links.push(text.slice(hit, end));
    scan = end;
  }
  return links;
}

/** Parse at most four safe unique links in first-observed order, preserving the first authored spelling. */
export function deriveLinkArtifactsFromText(text: string, options: LinkTextDerivationOptions = {}): LinkDerivation[] {
  if (typeof text !== 'string') return [];
  const results: LinkDerivation[] = [];
  const seen = new Set<string>();
  for (const link of findHttpsLinks(text)) {
    const authored = trimLinkPunctuation(link);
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
