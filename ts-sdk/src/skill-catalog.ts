import { HTTPClient } from './http.js';

export interface CatalogSkill {
  name: string;
  description: string;
  commands: string[];
}

export interface CatalogSkillDocument extends CatalogSkill {
  markdown: string;
}

/** Authenticated product catalog, independent of an Agent's native skill registry. */
export class SkillCatalog {
  constructor(private readonly http: HTTPClient) {}

  list(): Promise<{ skills: CatalogSkill[] }> {
    return this.http.get('/skills', undefined, { redirect: 'error' });
  }

  get(name: string): Promise<CatalogSkillDocument> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) {
      throw new Error('Invalid skill name');
    }
    return this.http.get(`/skills/${name}`, undefined, { redirect: 'error' });
  }
}
