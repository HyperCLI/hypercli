import { describe, expect, it, vi } from 'vitest';
import { WorkspacesAPI, type Workspace } from '../src/workspaces.js';

function workspaceOf(data: Partial<Workspace>): Workspace {
  return {
    id: data.id ?? 'workspace-1',
    name: data.name ?? '',
    slug: data.slug ?? '',
    description: data.description ?? null,
    displayName: data.displayName ?? null,
    displaySlug: data.displaySlug ?? null,
    role: data.role ?? null,
    createdAt: data.createdAt ?? null,
    updatedAt: data.updatedAt ?? null,
  };
}

describe('Workspaces ensureWorkspace matcher parity', () => {
  it('consults the custom matcher before slug and name comparisons', async () => {
    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const listed: Workspace[] = [workspaceOf({ id: 'w-existing', name: 'Team Docs' })];
    const list = vi.spyOn(api, 'list').mockResolvedValue(listed);
    try {
      // The listed entry shares neither the requested name nor the slug; only
      // the custom predicate can produce an existing-match result.
      const result = await api.ensureWorkspace({
        name: 'fresh-name',
        slug: 'fresh-slug',
        match: candidate => candidate.id === 'w-existing',
      });
      expect(result).toEqual({ workspace: listed[0], created: false });
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      list.mockRestore();
    }
  });

  it('falls through to slug and name when the matcher declines', async () => {
    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const listed: Workspace[] = [workspaceOf({ id: 'w-by-slug', name: 'Other', slug: 'wanted-slug' })];
    const list = vi.spyOn(api, 'list').mockResolvedValue(listed);
    try {
      const result = await api.ensureWorkspace({ name: 'fresh-name', slug: 'wanted-slug', match: () => false });
      expect(result).toEqual({ workspace: listed[0], created: false });
    } finally {
      list.mockRestore();
    }
  });
});
