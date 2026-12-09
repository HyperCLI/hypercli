import { HTTPClient } from './http.js';

export interface CatalogSkill {
  name: string;
  description: string;
  commands: string[];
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

/** A skill name: one safe token. */
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** An artifact rel-path: `/`-separated segments, each dot-joined safe names;
 *  no empty segment or leading, trailing or doubled dot, so a path can never
 *  spell a traversal. */
const ARTIFACT_PATH_RE =
  /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9][A-Za-z0-9_-]{0,63})*(?:\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9][A-Za-z0-9_-]{0,63})*)*$/;

/** Authenticated product catalog, independent of an Agent's native skill registry. */
export class SkillCatalog {
  constructor(private readonly http: HTTPClient) {}

  list(): Promise<{ skills: CatalogSkill[] }> {
    return this.http.get('/skills', undefined, { redirect: 'error' });
  }

  get(name: string): Promise<CatalogSkillDocument> {
    if (!SKILL_NAME_RE.test(name)) {
      throw new Error('Invalid skill name');
    }
    return this.http.get(`/skills/${name}`, undefined, { redirect: 'error' });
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
