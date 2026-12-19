/**
 * Parser for the workspaces `/tomd` Markdown document shape: a YAML
 * frontmatter block between `---` fences carrying typed file metadata, then
 * a Markdown body. The frontmatter writer is the tomd pipeline's own emitter
 * (agents/workspaces `_frontmatter_scalar`): scalars are double-quoted
 * strings, booleans, numbers, or `null`; lists/objects are inline JSON. This
 * parser is dependency-free and scoped to that emitted shape (plus block
 * `- item` lists for robustness) so the SDK stays yaml-free.
 */

export interface WorkspaceTomdFrontmatter {
  fileId?: string;
  path?: string;
  version?: number;
  index?: number;
  partCount?: number;
  state?: string;
  keywords?: string[];
  summary?: string;
  sizeBytes?: number;
  contentType?: string;
  etag?: string;
  lastModified?: string;
  createdAt?: string;
  updatedAt?: string;
  downloadCommand?: string;
  detectedType?: string;
  docType?: string;
  enriched?: boolean;
  language?: string;
  longSummary?: string;
  pageCount?: number;
  title?: string;
  /** Keys not mapped above, kept verbatim (snake_case) so new backend keys never break parsing. */
  extra: Record<string, unknown>;
}

export interface WorkspaceTomdDocument {
  frontmatter: WorkspaceTomdFrontmatter;
  /** The Markdown body after the closing frontmatter fence. */
  body: string;
  /**
   * The body minus the sections the tomd pipeline generates from the same
   * frontmatter (`## Keywords`, `## Summary`, `## Long Summary`,
   * `## Section Summaries`) — they duplicate a metadata header, so rich
   * previews render this instead. Everything else, including `## Full Text`,
   * is kept.
   */
  contentBody: string;
}

const KNOWN_KEYS: Record<string, keyof WorkspaceTomdFrontmatter> = {
  file_id: 'fileId',
  path: 'path',
  version: 'version',
  index: 'index',
  part_count: 'partCount',
  state: 'state',
  keywords: 'keywords',
  summary: 'summary',
  size_bytes: 'sizeBytes',
  content_type: 'contentType',
  etag: 'etag',
  last_modified: 'lastModified',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
  download_command: 'downloadCommand',
  detected_type: 'detectedType',
  doc_type: 'docType',
  enriched: 'enriched',
  language: 'language',
  long_summary: 'longSummary',
  page_count: 'pageCount',
  title: 'title',
};

const GENERATED_SECTION_TITLES = new Set(['keywords', 'summary', 'long summary', 'section summaries']);

function isLineTerminator(character: string): boolean {
  return character === '\n' || character === '\r' || character === '\u2028' || character === '\u2029';
}

// `/^(```+|~~~+)/` on a trimmed line: a run of at least three backticks or
// tildes at the start, normalized to three of the same character.
function tomdFence(strippedLine: string): string | null {
  const fenceChar = strippedLine[0];
  if (fenceChar !== '`' && fenceChar !== '~') return null;
  let run = 0;
  while (strippedLine[run] === fenceChar) run += 1;
  if (run < 3) return null;
  return fenceChar.repeat(3);
}

// `/^(#{1,6})\s+(.*?)\s*#*\s*$/`: one to six hashes, whitespace, then the
// title with its trailing whitespace, one hash run, and more whitespace
// removed. A title may not contain a line terminator.
function tomdHeading(line: string): [number, string] | null {
  if (line[0] !== '#') return null;
  let level = 0;
  while (level < 6 && line[level] === '#') level += 1;
  if (level === 0 || line[level] === undefined || line[level].trim() !== '') return null;
  let i = level;
  while (i < line.length && line[i].trim() === '') i += 1;
  let title = line.slice(i).trimEnd();
  if (title.endsWith('#')) {
    let cut = title.length;
    while (cut > 0 && title[cut - 1] === '#') cut -= 1;
    title = title.slice(0, cut).trimEnd();
  }
  for (const character of title) {
    if (isLineTerminator(character)) return null;
  }
  return [level, title];
}

// `/^\s*-\s+(.*)$/`: leading whitespace, a dash, at least one whitespace
// character, then the rest of the line (which may not contain a line
// terminator, so CRLF tails do not parse as list items).
function tomdListItem(line: string): string | null {
  let i = 0;
  while (i < line.length && line[i].trim() === '') i += 1;
  if (line[i] !== '-') return null;
  i += 1;
  if (line[i] === undefined || line[i].trim() !== '') return null;
  while (i < line.length && line[i].trim() === '') i += 1;
  const rest = line.slice(i);
  for (const character of rest) {
    if (isLineTerminator(character)) return null;
  }
  return rest;
}

// `/-?\d+(\.\d+)?/` anchored: an optional minus, ASCII digits, an optional
// dot and more ASCII digits.
function isTomdNumber(value: string): boolean {
  const body = value.startsWith('-') ? value.slice(1) : value;
  if (!body) return false;
  const isDigits = (part: string) => {
    if (!part) return false;
    for (const character of part) {
      if (character < '0' || character > '9') return false;
    }
    return true;
  };
  const dot = body.indexOf('.');
  if (dot === -1) return isDigits(body);
  return dot > 0 && isDigits(body.slice(0, dot)) && isDigits(body.slice(dot + 1));
}

// `/^["']|["']$/g`: at most one leading and one trailing quote character.
function stripOneQuotePair(value: string): string {
  let start = 0;
  let end = value.length;
  if (start < end && (value[start] === '"' || value[start] === "'")) start += 1;
  if (end > start && (value[end - 1] === '"' || value[end - 1] === "'")) end -= 1;
  return value.slice(start, end);
}

// `/\n{3,}/g`: every run of three or more newlines becomes one blank line.
function collapseNewlineRuns(value: string): string {
  let out = '';
  let i = 0;
  while (i < value.length) {
    if (value[i] === '\n') {
      let runEnd = i;
      while (value[runEnd] === '\n') runEnd += 1;
      out += runEnd - i >= 3 ? '\n\n' : value.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    out += value[i];
    i += 1;
  }
  return out;
}

function stripTrailingCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

// `/^(\r?\n)+/`: the leading run of CRLF or LF newlines.
function stripLeadingNewlines(value: string): string {
  let i = 0;
  while (i < value.length) {
    if (value[i] === '\r' && value[i + 1] === '\n') i += 2;
    else if (value[i] === '\n') i += 1;
    else break;
  }
  return value.slice(i);
}

/**
 * Split a `/tomd` Markdown document into typed frontmatter and body.
 * Missing or unterminated frontmatter is not an error: the whole input is
 * treated as the body with an empty frontmatter.
 */
export function parseWorkspaceTomd(markdown: string): WorkspaceTomdDocument {
  const { data, body } = splitFrontmatter(typeof markdown === 'string' ? markdown : '');
  return {
    frontmatter: toFrontmatter(data),
    body,
    contentBody: stripWorkspaceTomdGeneratedSections(body),
  };
}

/**
 * Remove the tomd-generated `## Keywords` / `## Summary` / `## Long Summary`
 * / `## Section Summaries` sections (each runs until the next level-1/2
 * heading). Headings inside fenced code blocks are left alone.
 */
export function stripWorkspaceTomdGeneratedSections(body: string): string {
  const lines = body.split('\n');
  const out: string[] = [];
  let skipping = false;
  let fence: string | null = null;
  for (const line of lines) {
    const fenceMatch = tomdFence(line.trim());
    if (fenceMatch !== null) {
      fence = fence === null ? fenceMatch : fence === fenceMatch ? null : fence;
    }
    if (fence === null) {
      const heading = tomdHeading(line);
      if (heading && heading[0] <= 2) {
        skipping = GENERATED_SECTION_TITLES.has(heading[1].toLowerCase());
      }
    }
    if (!skipping) out.push(line);
  }
  return collapseNewlineRuns(out.join('\n')).trim();
}

function splitFrontmatter(markdown: string): { data: Record<string, unknown>; body: string } {
  const empty = { data: {}, body: markdown };
  const firstBreak = markdown.indexOf('\n');
  const firstLine = stripTrailingCarriageReturn(firstBreak === -1 ? markdown : markdown.slice(0, firstBreak));
  if (firstLine.trim() !== '---') return empty;
  let pos = firstBreak + 1;
  while (pos < markdown.length) {
    const nextBreak = markdown.indexOf('\n', pos);
    const line = stripTrailingCarriageReturn(nextBreak === -1 ? markdown.slice(pos) : markdown.slice(pos, nextBreak));
    if (line.trim() === '---') {
      const raw = markdown.slice(firstBreak + 1, pos);
      const rest = nextBreak === -1 ? '' : markdown.slice(nextBreak + 1);
      return { data: parseFrontmatterBlock(raw), body: stripLeadingNewlines(rest) };
    }
    if (nextBreak === -1) break;
    pos = nextBreak + 1;
  }
  // Unterminated fence: treat the whole document as body.
  return empty;
}

function parseFrontmatterBlock(raw: string): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  let listKey: string | null = null;
  for (const line of raw.split('\n')) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const listItem = tomdListItem(line);
    if (listItem !== null && listKey) {
      const items = Array.isArray(data[listKey]) ? (data[listKey] as unknown[]) : [];
      items.push(parseFrontmatterScalar(listItem.trim()));
      data[listKey] = items;
      continue;
    }
    const separator = line.indexOf(':');
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    if (!key) continue;
    const value = line.slice(separator + 1).trim();
    if (!value) {
      data[key] = [];
      listKey = key;
      continue;
    }
    listKey = null;
    data[key] = parseFrontmatterScalar(value);
  }
  return data;
}

function parseFrontmatterScalar(value: string): unknown {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1);
  }
  if (value.startsWith('[') || value.startsWith('{')) {
    try {
      return JSON.parse(value);
    } catch {
      if (value.startsWith('[') && value.endsWith(']')) {
        return value
          .slice(1, -1)
          .split(',')
          .map((item) => stripOneQuotePair(item.trim()))
          .filter(Boolean);
      }
      return value;
    }
  }
  const lowered = value.toLowerCase();
  if (lowered === 'true') return true;
  if (lowered === 'false') return false;
  if (lowered === 'null') return null;
  if (isTomdNumber(value)) return Number(value);
  return value;
}

function toFrontmatter(data: Record<string, unknown>): WorkspaceTomdFrontmatter {
  const frontmatter: WorkspaceTomdFrontmatter = { extra: {} };
  for (const [key, value] of Object.entries(data)) {
    const mapped = KNOWN_KEYS[key];
    if (mapped) {
      (frontmatter as unknown as Record<string, unknown>)[mapped] = value;
    } else {
      frontmatter.extra[key] = value;
    }
  }
  return frontmatter;
}
