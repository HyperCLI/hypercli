import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveWorkspacesApiBase, parseWorkspaceTomd, WorkspacesAPI } from '../src/workspaces.js';
import type {
  WorkspaceAccessEntry,
  WorkspaceAccessSnapshot,
  WorkspaceAccessVisibility,
} from '../src/index.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Workspaces SDK', () => {
  it('derives workspace API base from agents API base', () => {
    expect(deriveWorkspacesApiBase('https://api.agents.dev.hypercli.com/agents')).toBe(
      'https://api.agents.dev.hypercli.com/workspaces',
    );
  });

  it('creates workspaces with bearer auth', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'workspace-1', name: 'Demo Workspace', slug: 'demo' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const workspace = await api.create({ name: 'Demo Workspace', slug: 'demo' }, { userId: 'user-1' });

    expect(workspace.slug).toBe('demo');
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer key' }),
      body: JSON.stringify({ name: 'Demo Workspace', slug: 'demo' }),
    });
    vi.unstubAllGlobals();
  });

  it('gets workspaces by reference and normalizes workspace metadata', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'workspace-1',
          name: 'Team Knowledge',
          slug: 'team-knowledge',
          display_name: 'Team Docs',
          display_slug: 'team-docs',
          description: 'Shared runbooks',
          role: 'admin',
          created_at: '2026-07-20T10:00:00Z',
          updated_at: '2026-07-21T11:00:00Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const workspace = await api.get('team knowledge', { agentId: 'agent-1' });

    expect(workspace).toMatchObject({
      displayName: 'Team Docs',
      displaySlug: 'team-docs',
      role: 'admin',
      createdAt: '2026-07-20T10:00:00Z',
      updatedAt: '2026-07-21T11:00:00Z',
    });
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/team%20knowledge');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'GET',
      headers: expect.objectContaining({ Authorization: 'Bearer key' }),
    });
    expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty('X-Agent-Id');
    vi.unstubAllGlobals();
  });

  it('builds the admin access directory from only the workspace and grants routes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-22T12:00:00.000Z'));
    const grantPayload = [
      {
        id: 'agent-admin',
        workspace_id: 'workspace-1',
        subject_type: 'agent',
        subject_id: 'shared-id',
        role: 'admin',
        display_name: 'Research Agent',
        display_slug: 'research-a',
        expires_at: '2026-09-01T00:00:00Z',
        revoked_at: null,
      },
      {
        id: 'agent-viewer',
        workspace_id: 'workspace-1',
        subject_type: 'agent',
        subject_id: 'shared-id',
        role: 'viewer',
        display_name: '',
        display_slug: 'research-b',
        expires_at: '2026-08-01T00:00:00Z',
        revoked_at: null,
      },
      {
        id: 'user-contributor',
        workspace_id: 'workspace-1',
        subject_type: 'user',
        subject_id: 'shared-id',
        role: 'contributor',
        display_name: 'Alice',
        display_slug: 'alice',
        expires_at: null,
        revoked_at: null,
      },
      {
        id: 'user-viewer',
        workspace_id: 'workspace-1',
        subject_type: 'user',
        subject_id: 'shared-id',
        role: 'viewer',
        display_name: 'Alicia',
        display_slug: 'alice',
        expires_at: '2026-10-01T00:00:00Z',
        revoked_at: null,
      },
      {
        id: 'revoked',
        workspace_id: 'workspace-1',
        subject_type: 'agent',
        subject_id: 'revoked-agent',
        role: 'admin',
        expires_at: null,
        revoked_at: '2026-07-20T00:00:00Z',
      },
      {
        id: 'expired',
        workspace_id: 'workspace-1',
        subject_type: 'user',
        subject_id: 'expired-user',
        role: 'admin',
        expires_at: '2026-07-21T00:00:00Z',
        revoked_at: null,
      },
      {
        id: 'boundary',
        workspace_id: 'workspace-1',
        subject_type: 'user',
        subject_id: 'boundary-user',
        role: 'admin',
        expires_at: '2026-07-22T12:00:00.000Z',
        revoked_at: null,
      },
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'workspace-1', name: 'Team', slug: 'team', role: 'admin' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(grantPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const snapshot: WorkspaceAccessSnapshot = await api.accessSnapshot('team knowledge/#1');
    const visibility: WorkspaceAccessVisibility = snapshot.visibility;
    const entries: WorkspaceAccessEntry[] | null = snapshot.entries;

    expect(visibility).toBe('all-direct-access');
    expect(snapshot.currentRole).toBe('admin');
    expect(snapshot.capturedAt).toBe('2026-07-22T12:00:00.000Z');
    expect(snapshot.grants?.map((grant) => grant.id)).toEqual(grantPayload.map((grant) => grant.id));
    expect(entries?.map((entry) => [entry.subjectType, entry.subjectId])).toEqual([
      ['agent', 'shared-id'],
      ['user', 'shared-id'],
    ]);
    expect(entries?.[0]).toMatchObject({
      workspaceId: 'workspace-1',
      role: 'admin',
      displayName: 'Research Agent',
      displaySlug: null,
    });
    expect(entries?.[0]?.grants.map((grant) => grant.id)).toEqual(['agent-admin', 'agent-viewer']);
    expect(entries?.[0]?.grants[0]).toBe(snapshot.grants?.[0]);
    expect(entries?.[1]).toMatchObject({
      workspaceId: 'workspace-1',
      role: 'contributor',
      displayName: null,
      displaySlug: 'alice',
    });
    expect(fetchMock.mock.calls.map(([url, options]) => [url, options.method])).toEqual([
      ['http://workspaces.test/workspaces/team%20knowledge%2F%231', 'GET'],
      ['http://workspaces.test/workspaces/team%20knowledge%2F%231/grants', 'GET'],
    ]);
  });

  it.each(['viewer', 'contributor'] as const)(
    'does not request grants for a %s workspace role',
    async (role) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-07-22T12:00:00.000Z'));
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ id: 'workspace-1', name: 'Team', slug: 'team', role }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      vi.stubGlobal('fetch', fetchMock);

      const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
      const snapshot = await api.accessSnapshot('team');

      expect(snapshot).toMatchObject({
        currentRole: role,
        visibility: 'current-access-only',
        capturedAt: '2026-07-22T12:00:00.000Z',
        entries: null,
        grants: null,
      });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/team');
    },
  );

  it('rejects invalid grant expiration timestamps', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'workspace-1', name: 'Team', slug: 'team', role: 'admin' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: 'invalid-expiration',
              workspace_id: 'workspace-1',
              subject_type: 'agent',
              subject_id: 'agent-1',
              role: 'viewer',
              expires_at: 'not-a-timestamp',
              revoked_at: null,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });

    await expect(api.accessSnapshot('team')).rejects.toThrow(
      'Invalid expiration timestamp for workspace grant invalid-expiration: not-a-timestamp',
    );
  });

  it('rejects a malformed grants payload instead of returning an empty directory', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'workspace-1', name: 'Team', slug: 'team', role: 'admin' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ grants: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });

    await expect(api.accessSnapshot('team')).rejects.toThrow('Workspace grants response must be an array.');
  });

  it('projects admin agent associations and rejects the projection for non-admins', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-22T12:00:00.000Z'));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'workspace-1', name: 'Team', slug: 'team', role: 'admin' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: 'agent-1-admin',
              workspace_id: 'workspace-1',
              subject_type: 'agent',
              subject_id: 'agent-1',
              role: 'admin',
              expires_at: '2026-09-01T00:00:00Z',
              revoked_at: null,
            },
            {
              id: 'agent-1-viewer',
              workspace_id: 'workspace-1',
              subject_type: 'agent',
              subject_id: 'agent-1',
              role: 'viewer',
              expires_at: '2026-08-01T00:00:00Z',
              revoked_at: null,
            },
            {
              id: 'agent-2-viewer',
              workspace_id: 'workspace-1',
              subject_type: 'agent',
              subject_id: 'agent-2',
              role: 'viewer',
              expires_at: null,
              revoked_at: null,
            },
            {
              id: 'agent-2-contributor',
              workspace_id: 'workspace-1',
              subject_type: 'agent',
              subject_id: 'agent-2',
              role: 'contributor',
              expires_at: '2026-10-01T00:00:00Z',
              revoked_at: null,
            },
            {
              id: 'user-admin',
              workspace_id: 'workspace-1',
              subject_type: 'user',
              subject_id: 'user-1',
              role: 'admin',
              expires_at: null,
              revoked_at: null,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'workspace-2', name: 'Viewer', slug: 'viewer', role: 'viewer' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });

    await expect(api.listAgentAssociations('team')).resolves.toEqual([
      {
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        role: 'admin',
        expiresAt: '2026-09-01T00:00:00Z',
      },
      {
        workspaceId: 'workspace-1',
        agentId: 'agent-2',
        role: 'contributor',
        expiresAt: null,
      },
    ]);
    await expect(api.listAgentAssociations('viewer')).rejects.toThrow(
      'Workspace agent associations are available only to Workspace admins.',
    );
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'http://workspaces.test/workspaces/team',
      'http://workspaces.test/workspaces/team/grants',
      'http://workspaces.test/workspaces/viewer',
    ]);
  });

  it('lists agent associations for admin members', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-22T12:00:00.000Z'));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'workspace-1', name: 'Team', slug: 'team', role: 'admin' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: 'agent-viewer',
              workspace_id: 'workspace-1',
              subject_type: 'agent',
              subject_id: 'agent-1',
              role: 'viewer',
              expires_at: null,
              revoked_at: null,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });

    await expect(api.listAgentAssociations('team')).resolves.toEqual([
      {
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        role: 'viewer',
        expiresAt: null,
      },
    ]);
  });

  it('ensures a workspace by returning an existing match without creating', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([{ id: 'workspace-general', name: 'General', slug: 'general' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });

    await expect(api.ensureWorkspace({ name: 'General', slug: 'general' })).resolves.toEqual({
      workspace: expect.objectContaining({ id: 'workspace-general', slug: 'general' }),
      created: false,
    });
    expect(fetchMock.mock.calls.map(([, options]) => options.method)).toEqual(['GET']);
  });

  it('ensures a workspace by creating when no match exists', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'workspace-general', name: 'General', slug: 'general' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });

    await expect(api.ensureWorkspace({ name: 'General', slug: 'general' })).resolves.toEqual({
      workspace: expect.objectContaining({ id: 'workspace-general', slug: 'general' }),
      created: true,
    });
    expect(fetchMock.mock.calls.map(([url, options]) => [url, options.method])).toEqual([
      ['http://workspaces.test/workspaces', 'GET'],
      ['http://workspaces.test/workspaces', 'POST'],
    ]);
  });

  it('recovers an ensured workspace after a concurrent create conflict', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Workspace slug already exists' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 'workspace-general', name: 'General', slug: 'general' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    vi.stubGlobal('fetch', fetchMock);
    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });

    await expect(api.ensureWorkspace({ name: 'General', slug: 'general' })).resolves.toEqual({
      workspace: expect.objectContaining({ id: 'workspace-general', slug: 'general' }),
      created: false,
    });
    expect(fetchMock.mock.calls.map(([, options]) => options.method)).toEqual(['GET', 'POST', 'GET']);
  });

  it('accepts a workspace invite by grant id and maps the grant response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'grant-1',
          workspace_id: 'workspace-1',
          subject_type: 'user',
          subject_id: 'user-1',
          role: 'contributor',
          display_name: null,
          display_slug: null,
          is_owner: false,
          expires_at: null,
          revoked_at: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const grant = await api.acceptInvite('grant/#1');

    expect(grant).toMatchObject({
      id: 'grant-1',
      workspaceId: 'workspace-1',
      subjectType: 'user',
      subjectId: 'user-1',
      role: 'contributor',
    });
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/invites/accept/grant%2F%231');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer key' }),
    });
    expect(fetchMock.mock.calls[0][1].body).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('surfaces invite acceptance failures as API errors', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Workspace grant not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Workspace invite has expired' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Workspace invite already accepted' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }));
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });

    await expect(api.acceptInvite('missing-grant')).rejects.toMatchObject({
      statusCode: 404,
      detail: 'Workspace grant not found',
    });
    await expect(api.acceptInvite('expired-grant')).rejects.toMatchObject({
      statusCode: 409,
      detail: 'Workspace invite has expired',
    });
    await expect(api.acceptInvite('accepted-grant')).rejects.toMatchObject({
      statusCode: 409,
      detail: 'Workspace invite already accepted',
    });
    vi.unstubAllGlobals();
  });

  it('preserves plain-text and structured API error details', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('Workspace service unavailable', { status: 503, statusText: 'Service Unavailable' }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: [{ loc: ['body', 'name'], msg: 'Required' }] }), {
        status: 422,
        headers: { 'Content-Type': 'application/json' },
      }));
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });

    await expect(api.list()).rejects.toMatchObject({
      statusCode: 503,
      detail: 'Workspace service unavailable',
    });
    await expect(api.create({ name: '' })).rejects.toMatchObject({
      statusCode: 422,
      detail: '[{"loc":["body","name"],"msg":"Required"}]',
    });
    vi.unstubAllGlobals();
  });

  it('does not replay workspace mutations after transient transport failures', async () => {
    const transportError = Object.assign(new Error('Request timed out'), { name: 'AbortError' });
    const fetchMock = vi.fn().mockRejectedValue(transportError);
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });

    await expect(api.create({ name: 'Demo Workspace' })).rejects.toBe(transportError);
    expect(fetchMock).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it('searches workspaces through the backend search endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([{ id: 'workspace-1', name: 'Team Knowledge', slug: 'team-knowledge' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const workspaces = await api.search('launch handoff', { userId: 'user-1' });

    expect(workspaces[0]?.slug).toBe('team-knowledge');
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/search?q=launch+handoff&vector=true');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'GET',
      headers: expect.objectContaining({ Authorization: 'Bearer key' }),
    });
    vi.unstubAllGlobals();
  });

  it('can search files with vector search disabled explicitly', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            id: 'file-1',
            workspace_id: 'workspace-1',
            path: 'docs/brief.md',
            display_name: 'brief.md',
            current_version_id: 'version-1',
            file_state: 'processed',
            upload_status: 'uploaded',
            processing_state: 'processed',
            match_reasons: ['keyword'],
            keyword_score: 0.8,
            vector_score: null,
            score: 0.8,
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const page = await api.searchFiles('demo', 'brief', { userId: 'user-1' }, { vector: false });

    expect(page.results[0]?.path).toBe('docs/brief.md');
    expect(page.results[0]?.matchReasons).toEqual(['keyword']);
    expect(page.results[0]?.vectorScore).toBeNull();
    expect(page.nextCursor).toBeNull();
    expect(page.hasMore).toBe(false);
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/demo/files/search?q=brief&vector=false');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'GET',
      headers: expect.objectContaining({ Authorization: 'Bearer key' }),
    });
    vi.unstubAllGlobals();
  });

  it('omits the vector flag by default and tolerates rows missing vector_score', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            id: 'file-1',
            workspace_id: 'workspace-1',
            path: 'docs/brief.md',
            display_name: 'brief.md',
            current_version_id: 'version-1',
            file_state: 'processed',
            upload_status: 'uploaded',
            processing_state: 'processed',
            match_reasons: ['keyword'],
            keyword_score: 0.8,
            score: 0.8,
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const page = await api.searchFiles('demo', 'brief');

    expect(page.results[0]?.keywordScore).toBe(0.8);
    expect(page.results[0]?.vectorScore).toBeNull();
    expect(page.nextCursor).toBeNull();
    expect(page.hasMore).toBe(false);
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/demo/files/search?q=brief');
    vi.unstubAllGlobals();
  });

  it('opts into vector scoring when explicitly requested', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            id: 'file-1',
            workspace_id: 'workspace-1',
            path: 'docs/brief.md',
            display_name: 'brief.md',
            current_version_id: 'version-1',
            file_state: 'processed',
            upload_status: 'uploaded',
            processing_state: 'processed',
            match_reasons: ['semantic'],
            keyword_score: 0,
            vector_score: 0.42,
            score: 0.42,
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const page = await api.searchFiles('demo', 'brief', {}, { vector: true });

    expect(page.results[0]?.vectorScore).toBe(0.42);
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/demo/files/search?q=brief&vector=true');
    vi.unstubAllGlobals();
  });

  it('serializes cursor, limit, and pathPrefix into the search query string', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const page = await api.searchFiles('demo', 'brief', {}, { cursor: 'cur-1', limit: 25, pathPrefix: 'docs/reports' });

    expect(page.results).toEqual([]);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://workspaces.test/workspaces/demo/files/search?q=brief&cursor=cur-1&limit=25&path_prefix=docs%2Freports',
    );
    vi.unstubAllGlobals();
  });

  it('surfaces next cursor and has-more from envelope search responses', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [
            {
              id: 'file-1',
              workspace_id: 'workspace-1',
              path: 'docs/brief.md',
              display_name: 'brief.md',
              current_version_id: 'version-1',
              file_state: 'processed',
              upload_status: 'uploaded',
              processing_state: 'processed',
              match_reasons: ['keyword'],
              keyword_score: 0.8,
              vector_score: 0.42,
              score: 0.9,
            },
          ],
          next_cursor: 'cur-2',
          has_more: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const page = await api.searchFiles('demo', 'brief', {}, { cursor: 'cur-1', limit: 1 });

    expect(page.results[0]?.path).toBe('docs/brief.md');
    expect(page.results[0]?.score).toBe(0.9);
    expect(page.nextCursor).toBe('cur-2');
    expect(page.hasMore).toBe(true);
    vi.unstubAllGlobals();
  });

  it('updates and deletes workspaces', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'workspace-1', name: 'Renamed', slug: 'renamed' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const workspace = await api.update('demo', { name: 'Renamed', slug: 'renamed' }, { userId: 'user-1' });
    await expect(api.delete('renamed', { userId: 'user-1' })).resolves.toBeUndefined();

    expect(workspace.slug).toBe('renamed');
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/demo');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'PATCH',
      body: JSON.stringify({ name: 'Renamed', slug: 'renamed' }),
    });
    expect(fetchMock.mock.calls[1][0]).toBe('http://workspaces.test/workspaces/renamed');
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'DELETE' });
    vi.unstubAllGlobals();
  });

  it('creates and updates grants with display and expiry fields', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'grant-1',
            workspace_id: 'workspace-1',
            subject_type: 'agent',
            subject_id: 'agent-1',
            role: 'viewer',
            display_name: 'Research Agent',
            display_slug: 'research-agent',
            is_owner: true,
            expires_at: '2026-08-01T00:00:00Z',
            revoked_at: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'grant-1',
            workspace_id: 'workspace-1',
            subject_type: 'agent',
            subject_id: 'agent-1',
            role: 'admin',
            display_name: 'Research Agent',
            display_slug: 'research-agent',
            is_owner: false,
            expires_at: null,
            revoked_at: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const created = await api.grant(
      'team knowledge',
      {
        subjectType: 'agent',
        subjectId: 'agent-1',
        role: 'viewer',
        displayName: 'Research Agent',
        displaySlug: 'research-agent',
        expiresAt: '2026-08-01T00:00:00Z',
      },
      { userId: 'user-1' },
    );
    const updated = await api.updateGrant(
      'team knowledge',
      'grant/#1',
      { role: 'admin', expiresAt: null },
      { userId: 'user-1' },
    );

    expect(created).toMatchObject({
      displayName: 'Research Agent',
      displaySlug: 'research-agent',
      isOwner: true,
      expiresAt: '2026-08-01T00:00:00Z',
    });
    expect(updated).toMatchObject({ role: 'admin', isOwner: false, expiresAt: null });
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/team%20knowledge/grants');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      subject_type: 'agent',
      subject_id: 'agent-1',
      role: 'viewer',
      display_name: 'Research Agent',
      display_slug: 'research-agent',
      expires_at: '2026-08-01T00:00:00Z',
    });
    expect(fetchMock.mock.calls[1][0]).toBe(
      'http://workspaces.test/workspaces/team%20knowledge/grants/grant%2F%231',
    );
    expect(fetchMock.mock.calls[1][1]).toMatchObject({
      method: 'PATCH',
      body: JSON.stringify({ role: 'admin', expires_at: null }),
    });
    expect(fetchMock.mock.calls[1][1].headers).not.toHaveProperty('X-User-Id');
    vi.unstubAllGlobals();
  });

  it('invites a user subject by email without sending a subject id', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'grant-2',
          workspace_id: 'workspace-1',
          subject_type: 'user',
          subject_id: 'email:bob@example.com',
          subject_email: 'bob@example.com',
          role: 'contributor',
          expires_at: null,
          revoked_at: null,
          email_sent: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const grant = await api.grant('team knowledge', {
      subjectType: 'user',
      subjectEmail: 'bob@example.com',
      role: 'contributor',
    });

    expect(grant.subjectId).toBe('email:bob@example.com');
    expect(grant.subjectEmail).toBe('bob@example.com');
    expect(grant.emailSent).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/team%20knowledge/grants');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      subject_type: 'user',
      subject_email: 'bob@example.com',
      role: 'contributor',
    });
    vi.unstubAllGlobals();
  });

  it('keeps subject_email and email_sent absent fields honest on id grants', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'grant-3',
          workspace_id: 'workspace-1',
          subject_type: 'user',
          subject_id: 'user-9',
          role: 'viewer',
          expires_at: null,
          revoked_at: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const grant = await api.grant('team knowledge', { subjectType: 'user', subjectId: 'user-9' });

    expect(grant.subjectEmail).toBeNull();
    expect(grant.emailSent).toBe(false);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      subject_type: 'user',
      subject_id: 'user-9',
      role: 'viewer',
    });
    vi.unstubAllGlobals();
  });

  it('updates the caller display alias through the display route', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'grant-4',
          workspace_id: 'workspace-1',
          subject_type: 'user',
          subject_id: 'user-9',
          role: 'contributor',
          display_name: 'Team Docs',
          display_slug: 'team-docs',
          expires_at: null,
          revoked_at: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const grant = await api.updateDisplay('team knowledge', {
      displayName: 'Team Docs',
      displaySlug: 'team-docs',
    });

    expect(grant.displayName).toBe('Team Docs');
    expect(grant.displaySlug).toBe('team-docs');
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/team%20knowledge/display');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'PATCH',
      body: JSON.stringify({ display_name: 'Team Docs', display_slug: 'team-docs' }),
    });
    vi.unstubAllGlobals();
  });

  it('lists and revokes workspace grants', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: 'grant-1',
              workspace_id: 'workspace-1',
              subject_type: 'agent',
              subject_id: 'agent-1',
              role: 'viewer',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });

    await expect(api.listGrants('demo', { userId: 'user-1' })).resolves.toMatchObject([
      { id: 'grant-1', subjectType: 'agent', subjectId: 'agent-1', role: 'viewer' },
    ]);
    await expect(api.revokeGrant('demo', 'grant-1', { userId: 'user-1' })).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/demo/grants');
    expect(fetchMock.mock.calls[1][0]).toBe('http://workspaces.test/workspaces/demo/grants/grant-1');
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'DELETE' });
    vi.unstubAllGlobals();
  });

  it('registers files and fetches manifests', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'file-1',
            workspace_id: 'workspace-1',
            path: 'projects/example/report.pdf',
            display_name: 'report.pdf',
            current_version_id: 'version-1',
            file_state: 'uploaded',
            upload_status: 'uploaded',
            processing_state: 'pending',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            workspace_id: 'workspace-1',
            workspace_name: 'Demo Workspace',
            workspace_slug: 'demo',
            snapshot_id: 'snapshot-1',
            base_path: '/home/node/shared/demo',
            markdown_files: [
              {
                file_id: 'file-1',
                path: 'projects/example/report.pdf',
                version: 1,
                part_count: 1,
                state: 'processed',
                keywords: ['handoff'],
                summary: 'Report summary.',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const file = await api.registerFile(
      'demo',
      { path: 'projects/example/report.pdf', sourceSha256: 'a'.repeat(64), keywords: ['handoff'] },
      { userId: 'user-1' },
    );
    const manifest = await api.manifest('demo', { agentId: 'agent-1' });

    expect(file.processingState).toBe('pending');
    expect(manifest.markdownFiles[0]?.path).toBe('projects/example/report.pdf');
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/demo/files');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ keywords: ['handoff'] });
    expect(fetchMock.mock.calls[1][0]).toBe('http://workspaces.test/workspaces/demo/manifest');
    vi.unstubAllGlobals();
  });

  it('uploads files with multipart form data and bearer auth', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'file-1',
          workspace_id: 'workspace-1',
          path: 'docs/source.md',
          display_name: 'source.md',
          current_version_id: 'version-1',
          file_state: 'uploaded',
          upload_status: 'uploaded',
          processing_state: 'pending',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const file = await api.uploadFile(
      'demo',
      new Blob(['hello'], { type: 'text/markdown' }),
      { path: 'docs/source.md', filename: 'source.md' },
      { userId: 'user-1' },
    );

    expect(file.path).toBe('docs/source.md');
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/upload');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer key' }),
    });
    expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty('Content-Type');
    expect(fetchMock.mock.calls[0][1].body).toBeInstanceOf(FormData);
    expect(timeoutSpy.mock.calls.some(([, delay]) => delay === 120000)).toBe(true);
    timeoutSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it('gets and waits for processed workspace files', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'file-1',
            workspace_id: 'workspace-1',
            path: 'docs/source.md',
            display_name: 'source.md',
            current_version_id: 'version-1',
            file_state: 'processed',
            upload_status: 'uploaded',
            processing_state: 'processed',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const file = await api.waitUntilProcessed(
      'demo',
      'docs/source.md',
      { agentId: 'agent-1' },
      { timeoutMs: 100, pollIntervalMs: 0 },
    );

    expect(file.fileState).toBe('processed');
    expect(file.processingState).toBe('processed');
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/demo/files/docs/source.md');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'GET',
      headers: expect.objectContaining({ Authorization: 'Bearer key' }),
    });
    vi.unstubAllGlobals();
  });

  it('lists and deletes workspace files', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: 'file-1',
              workspace_id: 'workspace-1',
              path: 'docs/source.md',
              display_name: 'source.md',
              current_version_id: 'version-1',
              file_state: 'uploaded',
              upload_status: 'uploaded',
              processing_state: 'pending',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });

    await expect(api.listFiles('demo', { agentId: 'agent-1' })).resolves.toHaveLength(1);
    await expect(api.deleteFile('demo', 'docs/source.md', { userId: 'user-1' })).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/demo/files');
    expect(fetchMock.mock.calls[1][0]).toBe('http://workspaces.test/workspaces/demo/files/docs/source.md');
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: 'DELETE' });
    vi.unstubAllGlobals();
  });

  it('updates compact workspace file fields', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'file-1',
          workspace_id: 'workspace-1',
          path: 'docs/source.md',
          display_name: 'customer-pricing-brief.md',
          current_version_id: 'version-1',
          file_state: 'processed',
          upload_status: 'uploaded',
          processing_state: 'processed',
          keywords: ['pricing', 'retention'],
          summary: 'Pricing retention guidance.',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const file = await api.updateFile('demo', 'docs/source.md', {
      displayName: 'customer-pricing-brief.md',
      keywords: ['pricing', 'retention'],
      summary: 'Pricing retention guidance.',
    });

    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/demo/files/docs/source.md');
    expect(fetchMock.mock.calls[0][1]?.method).toBe('PATCH');
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      display_name: 'customer-pricing-brief.md',
      keywords: ['pricing', 'retention'],
      summary: 'Pricing retention guidance.',
    });
    expect(file.keywords).toEqual(['pricing', 'retention']);
    expect(file.summary).toBe('Pricing retention guidance.');
    vi.unstubAllGlobals();
  });

  it('encodes workspace, grant, and file path segments', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    await api.revokeGrant('team knowledge', 'grant/#1');
    await api.deleteFile('team knowledge', 'docs/research #1?.md');

    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://workspaces.test/workspaces/team%20knowledge/grants/grant%2F%231',
    );
    expect(fetchMock.mock.calls[1][0]).toBe(
      'http://workspaces.test/workspaces/team%20knowledge/files/docs/research%20%231%3F.md',
    );
    vi.unstubAllGlobals();
  });

  it('renders a single-file Markdown file with front matter', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          workspace_id: 'workspace-1',
          workspace_name: 'Demo Workspace',
          workspace_slug: 'demo',
          snapshot_id: 'snapshot-1',
          base_path: '/home/node/shared/demo',
            markdown_files: [
              {
                file_id: 'file-1',
                path: 'docs/source.md',
                version: 1,
                part_count: 1,
                keywords: ['handoff', 'launch'],
                summary: 'Launch handoff notes.',
                state: 'processed',
              },
            ],
          }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
      .mockResolvedValueOnce(
        new Response(
          '---\npath: "docs/source.md"\nkeywords: ["handoff","launch"]\nsummary: "Launch handoff notes."\ndownload_command: "hyper workspaces download demo/docs/source.md --raw"\n---\n\n# Source\n',
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const result = await api.markdownFile('demo', 'docs/source.md', { agentId: 'agent-1' });

    expect(result.markdownFile.path).toBe('docs/source.md');
    expect(result.markdown).toContain('path: "docs/source.md"');
    expect(result.markdown).toContain('keywords: ["handoff","launch"]');
    expect(result.markdown).toContain('summary: "Launch handoff notes."');
    expect(result.markdown).toContain('download_command: "hyper workspaces download demo/docs/source.md --raw"');
    expect(fetchMock.mock.calls[1][0]).toBe('http://workspaces.test/workspaces/tomd');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ workspace: 'demo', path: 'docs/source.md', index: 1 });
    vi.unstubAllGlobals();
  });

  it('downloads file bytes through the backend download endpoint', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([35, 32, 83, 111, 117, 114, 99, 101]), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const result = await api.downloadFileBytes('demo', 'docs/source.md', {}, { raw: true });

    expect(fetchMock.mock.calls[0][0]).toBe('http://workspaces.test/workspaces/download');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ workspace: 'demo', path: 'docs/source.md', raw: true, index: 1 });
    expect(result.path).toBe('docs/source.md');
    expect(result.name).toBe('source.md');
    expect(Array.from(result.content)).toEqual([35, 32, 83, 111, 117, 114, 99, 101]);
    vi.unstubAllGlobals();
  });
});

describe('parseWorkspaceTomd', () => {
  const tomdDocument = [
    '---',
    'file_id: "file-123"',
    'path: "docs/report.pdf"',
    'version: 2',
    'part_count: 1',
    'state: "processed"',
    'keywords: ["pricing","handoff"]',
    'summary: "Quarterly pricing handoff."',
    'size_bytes: 48213',
    'content_type: "application/pdf"',
    'etag: "\\"etag-test\\""',
    'last_modified: "2026-07-09T12:34:56+00:00"',
    'created_at: "2026-07-01T09:00:00+00:00"',
    'updated_at: "2026-07-09T12:35:00+00:00"',
    'download_command: "hyper workspaces download demo/docs/report.pdf --raw"',
    'detected_type: "pdf"',
    'doc_type: "report"',
    'enriched: true',
    'language: "en"',
    'long_summary: "A longer generated summary."',
    'page_count: 12',
    'title: "Q3 Pricing Report"',
    'section_summaries: [{"heading":"Intro","summary":"Overview."}]',
    'warnings: []',
    'future_backend_key: "preserved"',
    '---',
    '',
    '## Keywords',
    '',
    '- pricing',
    '- handoff',
    '',
    '## Summary',
    '',
    'Quarterly pricing handoff.',
    '',
    '## Long Summary',
    '',
    'A longer generated summary.',
    '',
    '## Section Summaries',
    '',
    '### Intro',
    '',
    'Overview.',
    '',
    '## Full Text',
    '',
    '# Report',
    '',
    'The full extracted text.',
    '',
  ].join('\n');

  it('parses a real-shaped document into typed frontmatter and body', () => {
    const { frontmatter, body } = parseWorkspaceTomd(tomdDocument);
    expect(frontmatter.fileId).toBe('file-123');
    expect(frontmatter.path).toBe('docs/report.pdf');
    expect(frontmatter.version).toBe(2);
    expect(frontmatter.partCount).toBe(1);
    expect(frontmatter.state).toBe('processed');
    expect(frontmatter.keywords).toEqual(['pricing', 'handoff']);
    expect(frontmatter.summary).toBe('Quarterly pricing handoff.');
    expect(frontmatter.sizeBytes).toBe(48213);
    expect(frontmatter.contentType).toBe('application/pdf');
    expect(frontmatter.etag).toBe('"etag-test"');
    expect(frontmatter.createdAt).toBe('2026-07-01T09:00:00+00:00');
    expect(frontmatter.updatedAt).toBe('2026-07-09T12:35:00+00:00');
    expect(frontmatter.downloadCommand).toBe('hyper workspaces download demo/docs/report.pdf --raw');
    expect(frontmatter.enriched).toBe(true);
    expect(frontmatter.pageCount).toBe(12);
    expect(frontmatter.title).toBe('Q3 Pricing Report');
    expect(frontmatter.language).toBe('en');
    expect(frontmatter.longSummary).toBe('A longer generated summary.');
    expect(frontmatter.extra.section_summaries).toEqual([{ heading: 'Intro', summary: 'Overview.' }]);
    expect(frontmatter.extra.warnings).toEqual([]);
    expect(body).toContain('## Full Text');
    expect(body).not.toContain('file_id');
  });

  it('passes unknown keys through verbatim', () => {
    const { frontmatter } = parseWorkspaceTomd(tomdDocument);
    expect(frontmatter.extra.future_backend_key).toBe('preserved');
  });

  it('strips the generated sections from contentBody but keeps Full Text', () => {
    const { body, contentBody } = parseWorkspaceTomd(tomdDocument);
    expect(body).toContain('## Keywords');
    expect(contentBody).not.toContain('## Keywords');
    expect(contentBody).not.toContain('## Summary');
    expect(contentBody).not.toContain('## Long Summary');
    expect(contentBody).not.toContain('## Section Summaries');
    expect(contentBody).not.toContain('Overview.');
    expect(contentBody).toContain('## Full Text');
    expect(contentBody).toContain('The full extracted text.');
  });

  it('treats plain markdown as body with empty frontmatter', () => {
    const { frontmatter, body, contentBody } = parseWorkspaceTomd('# Hello\n\nSome text.\n');
    expect(frontmatter.extra).toEqual({});
    expect(frontmatter.title).toBeUndefined();
    expect(body).toBe('# Hello\n\nSome text.\n');
    expect(contentBody).toBe('# Hello\n\nSome text.');
  });

  it('treats an unterminated fence as body without throwing', () => {
    const markdown = '---\ntitle: "Draft"\n# Never closed\n';
    const { frontmatter, body } = parseWorkspaceTomd(markdown);
    expect(frontmatter.extra).toEqual({});
    expect(body).toBe(markdown);
  });

  it('leaves generated-looking headings inside code fences alone', () => {
    const markdown = '---\ntitle: "T"\n---\n\n```md\n## Summary\nnot a section\n```\n\n## Full Text\n\nBody.\n';
    const { contentBody } = parseWorkspaceTomd(markdown);
    expect(contentBody).toContain('## Summary');
    expect(contentBody).toContain('## Full Text');
  });

  it('parses block list items under an empty-valued key as whole item strings', () => {
    const markdown = [
      '---',
      'file_id: "file-9"',
      'keywords:',
      '  - alpha',
      '  - beta',
      '---',
      '',
      '## Full Text',
      '',
      'Body text.',
      '',
    ].join('\n');
    const { frontmatter } = parseWorkspaceTomd(markdown);
    expect(frontmatter.keywords).toEqual(['alpha', 'beta']);
  });

  it('parses a one-character list item and ignores a bare dash without throwing', () => {
    const markdown = [
      '---',
      'keywords:',
      '  - a',
      '-',
      '  - beta',
      '---',
      '',
      'Body.',
    ].join('\n');
    const { frontmatter } = parseWorkspaceTomd(markdown);
    expect(frontmatter.keywords).toEqual(['a', 'beta']);
  });
});

describe('WorkspacesAPI.tomdDocument', () => {
  it('returns the manifest entry plus the parsed tomd document', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            workspace_id: 'workspace-1',
            workspace_name: 'Demo Workspace',
            workspace_slug: 'demo',
            snapshot_id: 'snapshot-1',
            base_path: '/home/node/shared/demo',
            markdown_files: [
              {
                file_id: 'file-1',
                path: 'docs/source.md',
                version: 1,
                part_count: 1,
                keywords: ['handoff'],
                summary: 'Launch handoff notes.',
                state: 'processed',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          [
            '---',
            'path: "docs/source.md"',
            'version: 1',
            'keywords: ["handoff"]',
            'summary: "Launch handoff notes."',
            'enriched: false',
            '---',
            '',
            '## Summary',
            '',
            'Launch handoff notes.',
            '',
            '## Full Text',
            '',
            '# Source',
            '',
          ].join('\n'),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const api = new WorkspacesAPI('key', { apiBase: 'http://workspaces.test/workspaces' });
    const result = await api.tomdDocument('demo', 'docs/source.md', { agentId: 'agent-1' });

    expect(result.markdownFile.path).toBe('docs/source.md');
    expect(result.markdown).toContain('path: "docs/source.md"');
    expect(result.frontmatter.path).toBe('docs/source.md');
    expect(result.frontmatter.version).toBe(1);
    expect(result.frontmatter.keywords).toEqual(['handoff']);
    expect(result.frontmatter.enriched).toBe(false);
    expect(result.body).toContain('## Full Text');
    expect(result.contentBody).not.toContain('## Summary');
    expect(result.contentBody).toContain('# Source');
    vi.unstubAllGlobals();
  });
});
