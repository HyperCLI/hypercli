/**
 * Dynamic persona discovery and Backend-owned Agent context resolution.
 *
 * Every method calls the authenticated Agents Backend at request time. The
 * service assembles and verifies INDEX.md; this module never reads, writes, or
 * caches a local prompt projection.
 */
import type { HTTPClient, RequestOverrides } from './http.js';

export const PERSONA_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PERSONA_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
export const PERSONA_REVISION_PATTERN = /^persona-catalog-v1-[0-9a-f]{64}$/;
const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const AGENT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CANONICAL_PERSONA_SOURCES = ['SKILL.md', 'GUARDRAILS.md'] as const;
const LEGACY_PERSONA_SOURCES = ['PERSONA.md', 'GUARDRAIL.md'] as const;

export interface PersonaSourceDigest {
  sha256: string;
}

export interface PersonaCatalogEntry {
  /** Exact persona identifier (`name` in the published catalog schema). */
  id: string;
  /** Published schema name; identical to id. */
  name: string;
  description: string;
  artifact: string;
  schema: number;
  sources: Record<string, PersonaSourceDigest>;
  /** SHA-256 of the exact assembled INDEX.md bytes. */
  digest: string;
  revision: string;
  /** Authored catalog revision; defaults to `1` on legacy payloads. */
  version: number;
  /** Whether the persona runs at first-run bootstrap; defaults to `false` on legacy payloads. */
  firstrun: boolean;
  /** Unique safe skill names related to this persona; defaults to `[]` on legacy payloads. */
  related_skills: string[];
}

export interface PersonaCatalogMetadata {
  schema: number;
  revision: string;
  digest: string;
}

export interface PersonaCatalog {
  personas: PersonaCatalogEntry[];
  catalog: PersonaCatalogMetadata;
}

export interface PersonaArtifact extends PersonaCatalogEntry {
  /** Exact service-assembled INDEX.md Markdown, not a client-side concatenation. */
  markdown: string;
}

export interface PersonaResolveOptions extends RequestOverrides {
  /** Explicit Agent UUID. Omit only for an exactly bound Agent credential. */
  agentId?: string;
}

export type PersonaResolutionSource = 'persona' | 'canonical';

export interface PersonaResolution {
  agentId: string;
  userId: string;
  /** Canonical User.meta.profile Markdown, including an intentional empty string. */
  user: string;
  /** Selected assembled INDEX.md, or canonical Agent SOUL when selection is
   *  absent: null when no SOUL was ever authored, an empty string when one
   *  was authored empty. */
  soul: string | null;
  personaId: string | null;
  /** Current catalog revision for a selected persona; null for canonical SOUL. */
  revision: string | null;
  /** Effective INDEX.md SHA-256 for a selected persona; null for canonical SOUL. */
  digest: string | null;
  /** Authored catalog revision for a selected persona; null for canonical SOUL. */
  version: number | null;
  /** First-run bootstrap flag for a selected persona; null for canonical SOUL. */
  firstrun: boolean | null;
  /** Unique related skill names for a selected persona; null for canonical SOUL. */
  relatedSkills: string[] | null;
  source: PersonaResolutionSource;
}

export type PersonaErrorCode = 'agent_id_required' | 'persona_invalid_id' | 'persona_invalid';

/** A client-side selection/response failure; Backend HTTP failures remain APIError. */
export class PersonaError extends Error {
  constructor(public readonly code: PersonaErrorCode, message: string) {
    super(message);
    this.name = 'PersonaError';
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new PersonaError('persona_invalid', `Backend persona response has an invalid ${field}`);
  }
  return value;
}

function requiredDigest(value: unknown, field: string): string {
  const digest = requiredString(value, field);
  if (!PERSONA_DIGEST_PATTERN.test(digest)) {
    throw new PersonaError('persona_invalid', `Backend persona response has an invalid ${field}`);
  }
  return digest;
}

function requiredRevision(value: unknown, field: string): string {
  const revision = requiredString(value, field);
  if (!PERSONA_REVISION_PATTERN.test(revision)) {
    throw new PersonaError('persona_invalid', `Backend persona response has an invalid ${field}`);
  }
  return revision;
}

export function assertPersonaId(value: unknown): string {
  if (typeof value !== 'string' || value.length > 64 || !PERSONA_ID_PATTERN.test(value)) {
    throw new PersonaError('persona_invalid_id', 'persona id must be an exact lowercase hyphenated identifier');
  }
  return value;
}

function parsePersonaMetadata(
  data: Record<string, unknown>,
  label: string,
): { version: number; firstrun: boolean; related_skills: string[] } {
  let version = 1;
  if (data.version !== undefined) {
    if (typeof data.version !== 'number' || !Number.isInteger(data.version) || data.version < 1) {
      throw new PersonaError('persona_invalid', `Backend persona ${label} has an invalid version`);
    }
    version = data.version;
  }
  let firstrun = false;
  if (data.firstrun !== undefined) {
    if (typeof data.firstrun !== 'boolean') {
      throw new PersonaError('persona_invalid', `Backend persona ${label} has an invalid firstrun`);
    }
    firstrun = data.firstrun;
  }
  const related_skills: string[] = [];
  if (data.related_skills !== undefined) {
    if (!Array.isArray(data.related_skills)) {
      throw new PersonaError('persona_invalid', `Backend persona ${label} has invalid related_skills`);
    }
    const seen = new Set<string>();
    for (const item of data.related_skills) {
      if (typeof item !== 'string' || !SKILL_NAME_PATTERN.test(item) || seen.has(item)) {
        throw new PersonaError('persona_invalid', `Backend persona ${label} has invalid related_skills`);
      }
      seen.add(item);
      related_skills.push(item);
    }
  }
  return { version, firstrun, related_skills };
}

function personaCatalogEntryFromData(value: unknown): PersonaCatalogEntry {
  const data = record(value);
  if (!data) throw new PersonaError('persona_invalid', 'Backend persona entry must be an object');
  const name = assertPersonaId(data.name ?? data.id);
  if (data.id !== undefined && data.id !== name) {
    throw new PersonaError('persona_invalid', `Backend persona id/name mismatch for '${name}'`);
  }
  const description = requiredString(data.description, `description for '${name}'`);
  if (!description.trim() || description.length > 4096) {
    throw new PersonaError('persona_invalid', `Backend persona '${name}' has an invalid description`);
  }
  const artifact = requiredString(data.artifact, `artifact for '${name}'`);
  if (artifact !== `/personas/${name}/INDEX.md`) {
    throw new PersonaError('persona_invalid', `Backend persona '${name}' has an invalid artifact path`);
  }
  if (data.schema !== 1) {
    throw new PersonaError('persona_invalid', `Backend persona '${name}' has an unsupported schema`);
  }
  const rawSources = record(data.sources);
  const sortedKeys = rawSources ? Object.keys(rawSources).sort().join(',') : '';
  const sourcePaths = sortedKeys === 'GUARDRAILS.md,SKILL.md'
    ? CANONICAL_PERSONA_SOURCES
    : sortedKeys === 'GUARDRAIL.md,PERSONA.md'
      ? LEGACY_PERSONA_SOURCES
      : null;
  if (!rawSources || !sourcePaths) {
    throw new PersonaError('persona_invalid', `Backend persona '${name}' has invalid source digests`);
  }
  const sources: Record<string, PersonaSourceDigest> = {};
  for (const path of sourcePaths) {
    const source = record(rawSources[path]);
    if (!source) {
      throw new PersonaError('persona_invalid', `Backend persona '${name}' has invalid source '${path}'`);
    }
    sources[path] = { sha256: requiredDigest(source.sha256, `sources.${path}.sha256`) };
  }
  const metadata = parsePersonaMetadata(data, `'${name}'`);
  return {
    id: name,
    name,
    description,
    artifact,
    schema: 1,
    sources,
    digest: requiredDigest(data.digest, `digest for '${name}'`),
    revision: requiredRevision(data.revision, `revision for '${name}'`),
    ...metadata,
  };
}

export function personaCatalogFromData(value: unknown): PersonaCatalog {
  const data = record(value);
  const rawEntries = data?.personas;
  if (!Array.isArray(rawEntries)) {
    throw new PersonaError('persona_invalid', 'Backend persona catalog must contain a personas array');
  }
  const rawCatalog = record(data?.catalog);
  if (!rawCatalog || rawCatalog.schema !== 1) {
    throw new PersonaError('persona_invalid', 'Backend persona catalog is missing valid catalog metadata');
  }
  const catalog = {
    schema: 1,
    revision: requiredRevision(rawCatalog.revision, 'catalog.revision'),
    digest: requiredDigest(rawCatalog.digest, 'catalog.digest'),
  };
  if (catalog.revision !== `persona-catalog-v1-${catalog.digest}`) {
    throw new PersonaError('persona_invalid', 'Backend persona catalog revision/digest mismatch');
  }
  const personas = rawEntries.map(personaCatalogEntryFromData);
  const ids = new Set<string>();
  let previous = '';
  for (const persona of personas) {
    if (ids.has(persona.id)) {
      throw new PersonaError('persona_invalid', `Backend persona catalog contains duplicate id '${persona.id}'`);
    }
    if (previous && persona.id <= previous) {
      throw new PersonaError('persona_invalid', 'Backend persona catalog is not deterministically ordered');
    }
    if (persona.revision !== catalog.revision) {
      throw new PersonaError('persona_invalid', `Backend persona '${persona.id}' revision does not match its catalog`);
    }
    ids.add(persona.id);
    previous = persona.id;
  }
  return { personas, catalog };
}

export function personaArtifactFromData(value: unknown): PersonaArtifact {
  const data = record(value);
  if (!data) throw new PersonaError('persona_invalid', 'Backend persona artifact must be an object');
  // Backend and MCP publish the flat {...entry, markdown} shape.
  const entry = personaCatalogEntryFromData(data);
  const markdown = data.markdown;
  if (typeof markdown !== 'string') {
    throw new PersonaError('persona_invalid', `Backend persona '${entry.id}' is missing assembled Markdown`);
  }
  return { ...entry, markdown };
}

export function personaResolutionFromData(value: unknown, requestedAgentId?: string): PersonaResolution {
  const data = record(value);
  if (!data) throw new PersonaError('persona_invalid', 'Backend persona resolution must be an object');
  const agentId = requiredString(data.agent_id ?? data.agentId, 'resolution.agent_id');
  if (!AGENT_UUID_PATTERN.test(agentId)) {
    throw new PersonaError('persona_invalid', 'Backend persona resolution has an invalid agent_id');
  }
  const sameRequestedAgent = requestedAgentId === undefined || agentId === requestedAgentId || (
    AGENT_UUID_PATTERN.test(requestedAgentId) && agentId.toLowerCase() === requestedAgentId.toLowerCase()
  );
  if (!sameRequestedAgent) {
    throw new PersonaError(
      'persona_invalid',
      `Backend resolved Agent '${agentId}' for exact request '${requestedAgentId}'`,
    );
  }

  // The Backend owns the same canonical profile/null/legacy precedence as
  // GET /users/profile. Do not reconstruct USER from persona or Agent metadata.
  const rawUser = record(data.user);
  const userId = requiredString(rawUser?.id, 'resolution.user.id');
  const profile = rawUser?.profile;
  const soul = data.soul;
  if (typeof profile !== 'string' || (soul !== null && typeof soul !== 'string')) {
    throw new PersonaError('persona_invalid', 'Backend persona resolution must contain string or null SOUL and string USER');
  }

  const rawPersona = data.persona;
  if (rawPersona === null) {
    return {
      agentId,
      userId,
      user: profile,
      soul,
      personaId: null,
      revision: null,
      digest: null,
      version: null,
      firstrun: null,
      relatedSkills: null,
      source: 'canonical',
    };
  }
  const receipt = record(rawPersona);
  if (!receipt) throw new PersonaError('persona_invalid', 'Backend selected-persona receipt must be an object');
  const personaId = assertPersonaId(receipt.name);
  const metadata = parsePersonaMetadata(receipt, `receipt '${personaId}'`);
  return {
    agentId,
    userId,
    user: profile,
    soul,
    personaId,
    revision: requiredRevision(receipt.revision, 'resolution.persona.revision'),
    digest: requiredDigest(receipt.digest, 'resolution.persona.digest'),
    version: metadata.version,
    firstrun: metadata.firstrun,
    relatedSkills: metadata.related_skills,
    source: 'persona',
  };
}

export class PersonasAPI {
  constructor(private readonly http: HTTPClient) {}

  /** Read the current authorized discovery catalog through the Backend. */
  async list(options: RequestOverrides = {}): Promise<PersonaCatalog> {
    const data = await this.http.get('/personas', undefined, options);
    return personaCatalogFromData(data);
  }

  /** Read one exact ID and its current service-assembled INDEX.md through the Backend. */
  async get(id: string, options: RequestOverrides = {}): Promise<PersonaArtifact> {
    const exactId = assertPersonaId(id);
    const data = await this.http.get(`/personas/${encodeURIComponent(exactId)}`, undefined, options);
    const artifact = personaArtifactFromData(data);
    if (artifact.id !== exactId) {
      throw new PersonaError(
        'persona_invalid',
        `Backend returned persona '${artifact.id}' for exact request '${exactId}'`,
      );
    }
    return artifact;
  }

  /**
   * Resolve current USER + effective SOUL through the single Backend resolver.
   * It owns exact bound-Agent inference, owner authorization, metadata rereads,
   * canonical USER/SOUL precedence, and no-fallback error behavior.
   */
  async resolve(options: PersonaResolveOptions = {}): Promise<PersonaResolution> {
    const { agentId, ...overrides } = options;
    if (agentId !== undefined && (typeof agentId !== 'string' || agentId.trim().length === 0)) {
      throw new PersonaError('agent_id_required', 'agentId must not be blank');
    }
    const data = await this.http.get(
      '/personas/resolve',
      agentId === undefined ? undefined : { agent_id: agentId },
      overrides,
    );
    return personaResolutionFromData(data, agentId);
  }
}
