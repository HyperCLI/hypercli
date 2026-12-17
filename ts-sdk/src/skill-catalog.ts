import { HTTPClient } from './http.js';
import { PERSONA_ID_PATTERN, assertPersonaId } from './personas.js';

export interface CatalogSkill {
  name: string;
  description: string;
  commands: string[];
  /** Authored catalog revision; a legacy catalog without one reads as `1`. */
  version: number;
  /** Whether the skill runs at first-run bootstrap; a legacy catalog reads as `false`. */
  firstrun: boolean;
  /** Unique safe skill names related to this skill; a legacy catalog reads as `[]`. */
  related_skills: string[];
  /** Optional persona ID scoping this skill; omitted on general skills. */
  persona?: string;
  /** The product MCP tool names this skill teaches; omitted on un-adopted skills. */
  tools?: string[];
  /** The first-run marker path (authored or default-derived); omitted on a legacy catalog. */
  firstrun_path?: string;
  /** sha256 of the exact served markdown bytes; omitted on a legacy catalog. */
  sha256?: string;
  /** Byte length of the served markdown; omitted on a legacy catalog. */
  bytes?: number;
}

export interface CatalogSkillArtifact {
  name: string;
  sha256: string;
  bytes: number;
}

export interface CatalogSkillDocument extends CatalogSkill {
  markdown: string;
  /** Declared artifacts with name (= rel-path), sha256 and size; absent when the skill declares none. */
  artifacts?: CatalogSkillArtifact[];
}

export interface SkillListOptions {
  /** Include skills scoped to this exact persona ID alongside general skills. */
  persona?: string;
}

/** A skill name: one safe token. */
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** One segment of a first-run marker path, mirroring the assembler and
 *  Backend grammars; the whole path is validated segment-wise below. */
const FIRSTRUN_PATH_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-';
const FIRSTRUN_PATH_SEGMENT_MAX_CHARS = 128;
const SHA256_CHARS = '0123456789abcdef';
const SKILL_NAME_FIRST_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const SKILL_NAME_CHARS = SKILL_NAME_FIRST_CHARS + '_-';

/** A skill/tool name as one safe token (the SKILL_NAME grammar), plain
 *  string operations. */
function isValidSkillName(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  if (!SKILL_NAME_FIRST_CHARS.includes(value[0]!)) return false;
  return [...value].every((char) => SKILL_NAME_CHARS.includes(char));
}

/** A clean relative marker path: no leading slash, no `.`/`..`/empty segment. */
function isValidFirstrunPath(value: string): boolean {
  if (value.length > 256 || value.startsWith('/')) return false;
  return value.split('/').every(
    (segment) =>
      segment.length > 0 &&
      segment !== '.' &&
      segment !== '..' &&
      segment.length <= FIRSTRUN_PATH_SEGMENT_MAX_CHARS &&
      [...segment].every((char) => FIRSTRUN_PATH_CHARS.includes(char)),
  );
}

/** An artifact rel-path: `/`-separated segments, each dot-joined safe names;
 *  no empty segment or leading, trailing or doubled dot, so a path can never
 *  spell a traversal. */
const ARTIFACT_PATH_RE =
  /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9][A-Za-z0-9_-]{0,63})*(?:\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9][A-Za-z0-9_-]{0,63})*)*$/;

function parseSkillMetadata(row: Record<string, unknown>, selfName: string): Pick<CatalogSkill, 'version' | 'firstrun' | 'related_skills' | 'persona'> {
  let version = 1;
  if (row.version !== undefined) {
    if (typeof row.version !== 'number' || !Number.isInteger(row.version) || row.version < 1) {
      throw new Error('Invalid skill version');
    }
    version = row.version;
  }
  let firstrun = false;
  if (row.firstrun !== undefined) {
    if (typeof row.firstrun !== 'boolean') {
      throw new Error('Invalid skill firstrun');
    }
    firstrun = row.firstrun;
  }
  const related: string[] = [];
  if (row.related_skills !== undefined) {
    if (!Array.isArray(row.related_skills)) {
      throw new Error('Invalid skill related_skills');
    }
    const seen = new Set<string>();
    for (const item of row.related_skills) {
      if (typeof item !== 'string' || !SKILL_NAME_RE.test(item) || item === selfName || seen.has(item)) {
        throw new Error('Invalid skill related_skills');
      }
      seen.add(item);
      related.push(item);
    }
  }
  const persona = row.persona;
  if (persona !== undefined && persona !== null) {
    if (typeof persona !== 'string' || persona.length > 64 || !PERSONA_ID_PATTERN.test(persona)) {
      throw new Error('Invalid skill persona');
    }
  }
  const tools = row.tools;
  if (tools !== undefined) {
    if (!Array.isArray(tools) || new Set(tools).size !== tools.length
      || !tools.every((item) => typeof item === 'string' && isValidSkillName(item))) {
      throw new Error('Invalid skill tools');
    }
  }
  const firstrunPath = row.firstrun_path;
  if (firstrunPath !== undefined) {
    if (typeof firstrunPath !== 'string' || !isValidFirstrunPath(firstrunPath)) {
      throw new Error('Invalid skill firstrun_path');
    }
  }
  const sha256 = row.sha256;
  if (sha256 !== undefined && (
    typeof sha256 !== 'string' || sha256.length !== 64
    || [...sha256].some((char) => !SHA256_CHARS.includes(char))
  )) {
    throw new Error('Invalid skill sha256');
  }
  const bytes = row.bytes;
  if (bytes !== undefined && (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 0)) {
    throw new Error('Invalid skill bytes');
  }
  const extra: Pick<CatalogSkill, 'tools' | 'firstrun_path' | 'sha256' | 'bytes'> = {};
  if (tools !== undefined) extra.tools = tools;
  if (firstrunPath !== undefined) extra.firstrun_path = firstrunPath;
  if (sha256 !== undefined) extra.sha256 = sha256;
  if (bytes !== undefined) extra.bytes = bytes;
  if (persona !== undefined && persona !== null) {
    return { version, firstrun, related_skills: related, persona, ...extra };
  }
  return { version, firstrun, related_skills: related, ...extra };
}

function catalogSkillFromData(value: unknown): CatalogSkill {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid skills document');
  }
  const row = value as Record<string, unknown>;
  const name = row.name;
  const description = row.description;
  const commands = row.commands;
  if (
    typeof name !== 'string' || !SKILL_NAME_RE.test(name) ||
    typeof description !== 'string' ||
    !Array.isArray(commands) || !commands.every((item) => typeof item === 'string')
  ) {
    throw new Error('Invalid skills document');
  }
  return {
    name,
    description,
    commands,
    ...parseSkillMetadata(row, name),
  };
}

/** Authenticated product catalog, independent of an Agent's native skill registry. */
export class SkillCatalog {
  constructor(private readonly http: HTTPClient) {}

  async list(options: SkillListOptions = {}): Promise<{ skills: CatalogSkill[] }> {
    const params = options.persona !== undefined ? { persona: assertPersonaId(options.persona) } : undefined;
    const listed = await this.http.get<{ skills: unknown[] }>('/skills', params, { redirect: 'error' });
    if (!listed || !Array.isArray(listed.skills)) {
      throw new Error('Invalid skills catalog');
    }
    return { skills: listed.skills.map(catalogSkillFromData) };
  }

  async get(name: string): Promise<CatalogSkillDocument> {
    if (!SKILL_NAME_RE.test(name)) {
      throw new Error('Invalid skill name');
    }
    const document = await this.http.get<Record<string, unknown>>(`/skills/${name}`, undefined, { redirect: 'error' });
    const base = catalogSkillFromData(document);
    if (typeof document.markdown !== 'string') {
      throw new Error('Invalid skills document');
    }
    return {
      ...base,
      markdown: document.markdown,
      ...(Array.isArray(document.artifacts) && document.artifacts.length > 0
        ? { artifacts: document.artifacts as CatalogSkillArtifact[] }
        : {}),
    };
  }

  /**
   * Fetch one declared artifact's raw body. The bytes come back exactly as
   * served — a byte-order mark or CRLF line endings are preserved — because
   * the digest metadata that makes the body verifiable (sha256, bytes)
   * travels in the skill document and covers those bytes. `sha256` is the
   * digest the backend repeats in its response headers for a cheap transport
   * cross-check; it is absent when the backend sent none.
   */
  async artifact(name: string, artifact: string): Promise<{ bytes: Uint8Array; sha256?: string }> {
    if (!SKILL_NAME_RE.test(name)) {
      throw new Error('Invalid skill name');
    }
    if (!ARTIFACT_PATH_RE.test(artifact)) {
      throw new Error('Invalid artifact path');
    }
    return this.http.getStream(`/skills/${name}/artifacts/${artifact}`, async response => {
      const transport = response.headers.get('x-skills-artifact-sha256');
      return {
        bytes: new Uint8Array(await response.arrayBuffer()),
        ...(transport ? { sha256: transport } : {}),
      };
    });
  }
}
