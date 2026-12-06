/** Bounded, inert semantic HTML projections for Artifact and third-party previews. */

export const HTML_PREVIEW_MAX_BYTES = 256 * 1024;
export const HTML_PREVIEW_MAX_DEPTH = 32;
export const HTML_PREVIEW_MAX_NODES = 4096;
export const HTML_PREVIEW_MAX_ACTIONS = 64;

const HTML_TAGS = new Set([
  'article', 'header', 'footer', 'section', 'div', 'span', 'main', 'aside', 'nav',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'strong', 'em', 'small', 'ul', 'ol', 'li',
  'dl', 'dt', 'dd', 'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot',
  'tr', 'th', 'td', 'pre', 'code', 'blockquote', 'figure', 'figcaption', 'hr', 'br',
  'details', 'summary', 'time', 'button', 'input', 'textarea', 'label',
]);
const SVG_TAGS = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'title', 'desc',
]);
const ALLOWED_TAGS = new Set([...HTML_TAGS, ...SVG_TAGS]);
const VOID_TAGS = new Set(['br', 'hr', 'input', 'col']);
const ALLOWED_ACTIONS = new Set(['reply', 'multi-select', 'text', 'dismiss']);
const GLOBAL_ATTRIBUTES = new Set([
  'class', 'id', 'title', 'role', 'aria-label', 'aria-labelledby', 'aria-describedby', 'aria-live',
  'aria-pressed', 'aria-expanded', 'aria-hidden', 'aria-checked', 'aria-current', 'aria-invalid',
  'aria-busy', 'tabindex',
]);
const TAG_ATTRIBUTES: Readonly<Record<string, ReadonlySet<string>>> = {
  button: new Set(['type', 'disabled', 'data-action', 'data-option-id']),
  input: new Set(['type', 'disabled', 'readonly', 'required', 'placeholder', 'maxlength', 'data-option-id', 'data-text-input']),
  textarea: new Set(['disabled', 'readonly', 'required', 'placeholder', 'maxlength', 'rows', 'cols', 'data-text-input']),
  details: new Set(['open']),
  time: new Set(['datetime']),
  ol: new Set(['start', 'reversed']),
  th: new Set(['colspan', 'rowspan', 'scope']),
  td: new Set(['colspan', 'rowspan']),
  svg: new Set(['viewbox', 'width', 'height']),
  path: new Set(['d']),
  rect: new Set(['x', 'y', 'width', 'height', 'rx', 'ry']),
  circle: new Set(['cx', 'cy', 'r']),
  ellipse: new Set(['cx', 'cy', 'rx', 'ry']),
  line: new Set(['x1', 'y1', 'x2', 'y2']),
  polyline: new Set(['points']),
  polygon: new Set(['points']),
  text: new Set(['x', 'y', 'text-anchor', 'dominant-baseline', 'alignment-baseline']),
};
const NUMERIC_ATTRIBUTES = new Set([
  'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height',
]);
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function fail(detail: string): never {
  throw new TypeError(`Invalid HTML preview: ${detail}`);
}

function validUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0) return false;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

export function escapeHtml(value: unknown): string {
  let text: string;
  if (typeof value === 'string') text = value;
  else {
    try { text = JSON.stringify(value) ?? String(value); } catch { text = String(value); }
  }
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function readTag(html: string, start: number): { content: string; end: number } {
  let quote = '';
  for (let index = start + 1; index < html.length; index++) {
    const char = html[index];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '>') return { content: html.slice(start + 1, index), end: index + 1 };
  }
  return fail('unterminated tag or quote');
}

interface ParsedTag {
  readonly name: string;
  readonly closing: boolean;
  readonly selfClosing: boolean;
  readonly attributes: readonly { name: string; value: string }[];
}

function parseTag(content: string): ParsedTag {
  const closingMatch = /^\/([a-zA-Z][a-zA-Z0-9]*)\s*$/.exec(content);
  if (closingMatch) return { name: closingMatch[1].toLowerCase(), closing: true, selfClosing: false, attributes: [] };
  const nameMatch = /^([a-zA-Z][a-zA-Z0-9]*)/.exec(content);
  if (!nameMatch) fail(`bad tag <${content}>`);
  const name = nameMatch[1].toLowerCase();
  const result: { name: string; value: string }[] = [];
  let index = nameMatch[0].length;
  let selfClosing = false;
  while (index < content.length) {
    if (!/\s/.test(content[index]) && content[index] !== '/') fail(`attributes must be separated from <${name}>`);
    while (/\s/.test(content[index] ?? '')) index++;
    if (index >= content.length) break;
    if (content[index] === '/') {
      index++;
      while (/\s/.test(content[index] ?? '')) index++;
      if (index !== content.length) fail(`unexpected content after self-closing <${name}>`);
      selfClosing = true;
      break;
    }
    const match = /^[a-zA-Z][a-zA-Z0-9_:-]*/.exec(content.slice(index));
    if (!match) fail(`bad attribute in <${name}>`);
    const attributeName = match[0].toLowerCase();
    if (result.some(attribute => attribute.name === attributeName)) fail(`duplicate attribute ${attributeName}`);
    index += match[0].length;
    let value = '';
    if (content[index] === '=') {
      index++;
      const quote = content[index];
      if (quote !== '"' && quote !== "'") fail(`attribute ${attributeName} must use a quoted value`);
      const end = content.indexOf(quote, index + 1);
      if (end < 0) fail(`unterminated quoted attribute ${attributeName}`);
      value = content.slice(index + 1, end);
      index = end + 1;
      if (index < content.length && !/\s|\//.test(content[index])) fail(`attribute ${attributeName} needs trailing whitespace`);
    } else if (index < content.length && !/\s|\//.test(content[index])) {
      fail(`bad attribute ${attributeName}`);
    }
    result.push({ name: attributeName, value });
  }
  return { name, closing: false, selfClosing, attributes: result };
}

function finiteNumber(value: string): boolean {
  return NUMBER.test(value) && Number.isFinite(Number(value)) && Math.abs(Number(value)) <= 1_000_000;
}

function validateTag(tag: ParsedTag): { action?: string; textControl: boolean } {
  const { name, attributes, closing, selfClosing } = tag;
  if (!ALLOWED_TAGS.has(name)) fail(`tag <${name}> is not allowed`);
  if (closing) {
    if (VOID_TAGS.has(name)) fail(`void tag <${name}> cannot have a closing tag`);
    return { textControl: false };
  }
  if (selfClosing && HTML_TAGS.has(name) && !VOID_TAGS.has(name)) fail(`HTML tag <${name}> cannot be self-closing`);
  const allowedForTag = TAG_ATTRIBUTES[name];
  for (const attribute of attributes) {
    const { name: attributeName, value } = attribute;
    if (attributeName.startsWith('on') || attributeName === 'style' || attributeName === 'nonce' ||
        attributeName === 'src' || attributeName === 'srcset' || attributeName === 'srcdoc' ||
        attributeName === 'href' || attributeName === 'xlink:href' || attributeName === 'action' ||
        attributeName === 'formaction' || attributeName === 'form' || attributeName === 'poster' ||
        attributeName === 'data' || attributeName === 'target' || attributeName === 'rel' || attributeName === 'download') {
      fail(`attribute ${attributeName} is not allowed`);
    }
    if (!GLOBAL_ATTRIBUTES.has(attributeName) && !allowedForTag?.has(attributeName)) {
      fail(`attribute ${attributeName} is not allowed on <${name}>`);
    }
    if (!validUnicode(value)) fail(`attribute ${attributeName} contains invalid Unicode or NUL`);
    if (attributeName === 'class' && (value.length > 512 || !/^[a-zA-Z0-9_ -]*$/.test(value))) {
      fail('class contains unsupported characters');
    }
    if (attributeName === 'id' && !/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(value)) fail('id has an invalid value');
    if (attributeName === 'tabindex' && value !== '0' && value !== '-1') fail('tabindex must be 0 or -1');
    if (NUMERIC_ATTRIBUTES.has(attributeName) && !finiteNumber(value)) fail(`${attributeName} must be a bounded number`);
    if ((attributeName === 'colspan' || attributeName === 'rowspan') &&
        (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100)) fail(`${attributeName} is out of range`);
    if (attributeName === 'scope' && !['col', 'row', 'colgroup', 'rowgroup'].includes(value)) fail('scope is invalid');
    if (attributeName === 'viewbox') {
      const parts = value.trim().split(/[\s,]+/);
      if (parts.length !== 4 || parts.some(part => !finiteNumber(part)) || Number(parts[2]) <= 0 || Number(parts[3]) <= 0) {
        fail('viewBox must contain four numbers and positive dimensions');
      }
    }
    if (attributeName === 'points' && (!/^[0-9eE+.,\-\s]*$/.test(value) || !value.trim())) fail('points contains unsupported characters');
    if (attributeName === 'd' && (!/^[MmZzLlHhVvCcSsQqTtAaEe0-9.,+\-\s]*$/.test(value) || !value.trim())) {
      fail('path data contains unsupported characters');
    }
    if (attributeName === 'text-anchor' && !['start', 'middle', 'end'].includes(value)) fail('text-anchor is invalid');
    if ((attributeName === 'dominant-baseline' || attributeName === 'alignment-baseline') &&
        !['auto', 'middle', 'central', 'hanging', 'text-top', 'text-bottom'].includes(value)) fail('text baseline is invalid');
    if ((attributeName === 'data-action' || attributeName === 'data-option-id' || attributeName === 'data-text-input') &&
        !allowedForTag?.has(attributeName)) fail(`${attributeName} is not allowed on <${name}>`);
  }

  const get = (attribute: string) => attributes.find(candidate => candidate.name === attribute)?.value;
  const has = (attribute: string) => attributes.some(candidate => candidate.name === attribute);
  const action = get('data-action');
  if (action !== undefined) {
    if (name !== 'button' || !ALLOWED_ACTIONS.has(action)) fail(`action ${action} is not allowed`);
    if (get('type') !== 'button') fail('action buttons must use type="button"');
  }
  if (name === 'button' && action === undefined) fail('buttons require a fixed data-action');
  if (name === 'button' && get('type') !== 'button') fail('buttons must use type="button"');
  if (action === 'reply' && !get('data-option-id')) fail('reply requires data-option-id');
  if (action !== 'reply' && name === 'button' && has('data-option-id')) fail('only reply buttons may carry data-option-id');
  const optionId = get('data-option-id');
  if (optionId !== undefined && [...optionId].some(character => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f;
  })) fail('option IDs cannot contain controls');

  let textControl = false;
  if (name === 'input') {
    const type = get('type');
    if (type !== 'text' && type !== 'checkbox') fail('only text and checkbox inputs are allowed');
    if (type === 'text') {
      if (!has('data-text-input') || get('data-text-input') !== '') fail('text inputs require data-text-input');
      if (has('data-option-id')) fail('text inputs cannot carry option IDs');
      textControl = true;
    } else {
      if (!get('data-option-id')) fail('multi-select checkboxes require data-option-id');
      if (has('data-text-input')) fail('checkboxes cannot be text inputs');
    }
  }
  if (name === 'textarea') {
    if (!has('data-text-input') || get('data-text-input') !== '') fail('textarea requires data-text-input');
    textControl = true;
  }
  if (has('data-text-input') && name !== 'input' && name !== 'textarea') fail('data-text-input belongs on text controls');
  return { action, textControl };
}

/** Validate a complete preview or composable fragment without browser parsing ambiguity. */
export function assertInertHtml(html: string): string {
  if (typeof html !== 'string' || !html.trim()) fail('preview must be nonblank');
  if (!validUnicode(html)) fail('preview contains invalid Unicode or NUL');
  if (new TextEncoder().encode(html).byteLength > HTML_PREVIEW_MAX_BYTES) fail('preview exceeds 256 KiB');
  const open: string[] = [];
  let index = 0;
  let nodes = 0;
  let actions = 0;
  let textControls = 0;
  while (index < html.length) {
    const start = html.indexOf('<', index);
    if (start < 0) break;
    const next = html[start + 1];
    if (next === '!' || next === '?' || next === undefined) fail('comments, doctypes and processing instructions are not allowed');
    if (next !== '/' && !/[a-zA-Z]/.test(next)) fail('text contains an invalid < sequence; use &lt;');
    const { content, end } = readTag(html, start);
    const tag = parseTag(content);
    const { action, textControl } = validateTag(tag);
    if (tag.closing) {
      if (open.pop() !== tag.name) fail(`unexpected closing tag ${tag.name}`);
    } else {
      nodes++;
      actions += action === undefined ? 0 : 1;
      textControls += textControl ? 1 : 0;
      if (nodes > HTML_PREVIEW_MAX_NODES) fail('preview contains too many elements');
      if (actions > HTML_PREVIEW_MAX_ACTIONS) fail('preview contains too many actions');
      if (textControls > 1) fail('preview supports exactly one text-answer control');
      if (!tag.selfClosing && !VOID_TAGS.has(tag.name)) {
        open.push(tag.name);
        if (open.length > HTML_PREVIEW_MAX_DEPTH) fail(`preview exceeds depth ${HTML_PREVIEW_MAX_DEPTH}`);
      }
    }
    index = end;
  }
  if (open.length) fail(`unclosed tag ${open[open.length - 1]}`);
  return html;
}

export interface HtmlSectionInput {
  readonly title?: unknown;
  readonly body: string;
  readonly className?: 'section' | 'grid' | 'metrics' | 'chart' | 'table' | 'note' | 'warning' | 'actions' | 'facts';
}

export function htmlSection(input: HtmlSectionInput): string {
  return `<section class="artifact-${input.className ?? 'section'}">${
    input.title === undefined ? '' : `<h2>${escapeHtml(input.title)}</h2>`}${input.body}</section>`;
}

export function htmlMetric(input: { label: unknown; value: unknown; detail?: unknown }): string {
  return `<div class="artifact-metric"><span>${escapeHtml(input.label)}</span><strong>${escapeHtml(input.value)}</strong>${
    input.detail === undefined ? '' : `<small>${escapeHtml(input.detail)}</small>`}</div>`;
}

export function htmlList(items: readonly unknown[], ordered = false): string {
  const tag = ordered ? 'ol' : 'ul';
  return `<${tag}>${items.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</${tag}>`;
}

export interface HtmlTableInput {
  readonly caption?: unknown;
  readonly columns: readonly { key: string; label: unknown }[];
  readonly rows: readonly Record<string, unknown>[];
}

export function htmlTable(input: HtmlTableInput): string {
  if (input.columns.length === 0) fail('table requires at least one column');
  const header = input.columns.map(column => `<th scope="col">${escapeHtml(column.label)}</th>`).join('');
  const body = input.rows.map(row => `<tr>${input.columns.map(column => `<td>${escapeHtml(row[column.key])}</td>`).join('')}</tr>`).join('');
  return `<table>${input.caption === undefined ? '' : `<caption>${escapeHtml(input.caption)}</caption>`}<thead><tr>${header}</tr></thead><tbody>${body}</tbody></table>`;
}

export interface HtmlScenarioChartInput {
  readonly scenarios: readonly { id: string; label: unknown; points: readonly { x: unknown; y: number }[] }[];
  readonly xLabel: unknown;
  readonly yLabel: unknown;
  readonly caveat?: unknown;
}

/** Static clustered bars with real positive/negative geometry and accessible literals. */
export function htmlScenarioChart(input: HtmlScenarioChartInput): string {
  if (!input.scenarios.length || new Set(input.scenarios.map(scenario => scenario.id)).size !== input.scenarios.length ||
      input.scenarios.some(scenario => !scenario.points.length || scenario.points.some(point => !Number.isFinite(point.y)))) {
    fail('scenario chart requires unique scenarios with finite points');
  }
  const values = input.scenarios.flatMap(scenario => scenario.points.map(point => point.y));
  let low = Math.min(0, ...values);
  let high = Math.max(0, ...values);
  if (low === high) { low = -1; high = 1; }
  const range = high - low;
  const width = 640, height = 260, padX = 32, top = 24, bottom = 48;
  const plotWidth = width - padX * 2;
  const plotHeight = height - top - bottom;
  const yFor = (value: number) => top + ((high - value) / range) * plotHeight;
  const baseline = yFor(0);
  const pointCount = Math.max(...input.scenarios.map(scenario => scenario.points.length));
  const slot = plotWidth / pointCount;
  const groupWidth = Math.max(2, (slot - 8) / input.scenarios.length);
  const groups = input.scenarios.map((scenario, scenarioIndex) => {
    const bars = scenario.points.map((point, pointIndex) => {
      const x = padX + pointIndex * slot + scenarioIndex * groupWidth + 4;
      const valueY = yFor(point.y);
      const rectY = point.y >= 0 ? valueY : baseline;
      const barHeight = Math.abs(baseline - valueY);
      const title = `${String(scenario.label)}: ${String(point.x)}, ${point.y}`;
      return `<rect x="${x.toFixed(2)}" y="${rectY.toFixed(2)}" width="${Math.max(1, groupWidth - 2).toFixed(2)}" height="${barHeight.toFixed(2)}" rx="2" class="artifact-bar"><title>${escapeHtml(title)}</title></rect>`;
    }).join('');
    return `<g class="artifact-series artifact-series-${scenarioIndex % 6}"><title>${escapeHtml(scenario.label)}</title>${bars}</g>`;
  }).join('');
  const firstPoints = input.scenarios.reduce((longest, scenario) => scenario.points.length > longest.length ? scenario.points : longest, input.scenarios[0].points);
  const ticks = firstPoints.map((point, pointIndex) => {
    const x = padX + pointIndex * slot + slot / 2;
    return `<text x="${x.toFixed(2)}" y="${height - 12}" text-anchor="middle" class="artifact-tick">${escapeHtml(point.x)}</text>`;
  }).join('');
  const axis = `<line x1="${padX}" y1="${baseline.toFixed(2)}" x2="${width - padX}" y2="${baseline.toFixed(2)}" class="artifact-axis" />`;
  const description = `${String(input.yLabel)} by ${String(input.xLabel)}`;
  return `<figure class="artifact-chart"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(description)}">${axis}${groups}${ticks}</svg><figcaption>${escapeHtml(description)}${
    input.caveat === undefined ? '' : ` · ${escapeHtml(input.caveat)}`}</figcaption></figure>`;
}

export interface HtmlPreviewOption { readonly id: string; readonly label: string }
export type HtmlPreviewInteraction =
  | { readonly kind: 'reply'; readonly options: readonly HtmlPreviewOption[] }
  | { readonly kind: 'multi-select'; readonly options: readonly HtmlPreviewOption[] }
  | { readonly kind: 'text'; readonly label: string; readonly placeholder?: string; readonly maxLength?: number };

/** Fixed, formless action markup. The envelope interaction remains authoritative. */
export function htmlActions(interaction: HtmlPreviewInteraction, dismissLabel = 'Dismiss'): string {
  let body: string;
  if (interaction.kind === 'reply') {
    body = interaction.options.map(option => `<button type="button" data-action="reply" data-option-id="${escapeHtml(option.id)}">${escapeHtml(option.label)}</button>`).join('');
  } else if (interaction.kind === 'multi-select') {
    body = interaction.options.map(option => `<label class="artifact-choice"><input type="checkbox" data-option-id="${escapeHtml(option.id)}" /> <span>${escapeHtml(option.label)}</span></label>`).join('') +
      '<button type="button" data-action="multi-select">Submit selection</button>';
  } else {
    body = `<label class="artifact-text-answer"><span>${escapeHtml(interaction.label)}</span><textarea rows="3" data-text-input${
      interaction.placeholder === undefined ? '' : ` placeholder="${escapeHtml(interaction.placeholder)}"`}${
      interaction.maxLength === undefined ? '' : ` maxlength="${interaction.maxLength}"`}></textarea></label><button type="button" data-action="text">Send note</button>`;
  }
  const dismiss = `<button type="button" data-action="dismiss">${escapeHtml(dismissLabel)}</button>`;
  return assertInertHtml(`<div class="artifact-actions">${body}${dismiss}</div>`);
}

export function htmlDocument(input: { title?: unknown; subtitle?: unknown; body: string }): string {
  const header = input.title === undefined && input.subtitle === undefined ? '' : `<header>${
    input.title === undefined ? '' : `<h1>${escapeHtml(input.title)}</h1>`}${
    input.subtitle === undefined ? '' : `<p>${escapeHtml(input.subtitle)}</p>`}</header>`;
  return assertInertHtml(`<article class="artifact-document">${header}${input.body}</article>`);
}
