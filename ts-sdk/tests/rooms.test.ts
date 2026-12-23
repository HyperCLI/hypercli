import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { formatRoomPrompt, SessionsAPI, unrollRoomPrompt, type RoomUpdateOptions } from '../src/sessions.js';
import { HTTPClient } from '../src/http.js';

const ROOM_ID = '2f5d8a10-97c3-4a1e-8b4d-9a2f6c0e7d31';
const AGENT_A = '3f6c9a20-1b4d-4e5f-8a7c-2d0e9f1b3a45';
const AGENT_B = '8d1f2b34-56a7-48b9-9c01-d23e4f5a6b7c';
const OWNER_ID = '81c2f4e6-7a8b-49c0-b1d2-3e4f5a6b7c8d';

it('reads exact parent and child participant access and rejects invalid projections', async () => {
  const child = JSON.parse(readFileSync(new URL('../../rs-sdk/tests/fixtures/room-access.json', import.meta.url), 'utf8'));
  const [owner, agent] = child.participants;
  const parent = { ...child, session_id: null, participants: [{ ...owner, access: 'room', can_post: false },
    { ...agent, access: 'room', can_read: false, session_grant_id: null }] };
  const get = vi.fn().mockResolvedValueOnce(parent).mockResolvedValueOnce(child);
  const api = new SessionsAPI({ get });
  expect(await api.listRoomParticipants(child.room_id.replaceAll('-', ''))).toEqual(parent);
  expect(await api.listRoomSessionParticipants(child.session_id)).toEqual(child);
  await expect(api.listRoomParticipants('bad/path')).rejects.toThrow(TypeError);
  expect(get.mock.calls).toEqual([[`/rooms/${child.room_id}/participants`],
    [`/sessions/${child.session_id}/room/participant-access`]]);
  get.mockResolvedValueOnce({ ...parent, room_id: AGENT_A });
  await expect(api.listRoomParticipants(child.room_id)).rejects.toThrow(TypeError);
  for (const bad of [null, { ...child, session_id: AGENT_A }, { ...child, participants: [owner, owner] },
    ...[{ can_read: 1 }, { room_role: 'admin' }, { session_grant_id: null }, { handle: '' }]
      .map(change => ({ ...child, participants: [{ ...agent, ...change }] }))]) {
    get.mockResolvedValueOnce(bad);
    await expect(api.listRoomSessionParticipants(child.session_id)).rejects.toThrow(TypeError);
  }
  const denied = new Error('Forbidden');
  get.mockRejectedValueOnce(denied);
  await expect(api.listRoomSessionParticipants(child.session_id)).rejects.toBe(denied);
});

it('addresses grant issue and revoke by the same exact period and session', async () => {
  const post = vi.fn().mockResolvedValueOnce({ id: AGENT_B, revoked_at: null }).mockResolvedValueOnce({ id: AGENT_B, revoked_at: 'closed' });
  const api = new SessionsAPI({ post, get: vi.fn() });
  expect((await api.issueMember('sessions', ROOM_ID, AGENT_B, { subject_type: 'agent', subject_id: AGENT_A, member_grant_id: OWNER_ID })).revoked_at).toBeNull();
  expect((await api.revokeMember('sessions', ROOM_ID, AGENT_B)).revoked_at).toBe('closed');
  expect(post.mock.calls).toEqual([
    [`/sessions/${ROOM_ID}/grants/${AGENT_B}`, { subject_type: 'agent', subject_id: AGENT_A, member_grant_id: OWNER_ID }],
    [`/sessions/${ROOM_ID}/grants/${AGENT_B}/revoke`],
  ]);
});
const USER_B = '4b2d9c81-3e5f-4a7b-9c0d-1e2f3a4b5c6d';

it('appoints a room admin only for a human member with the current period, and otherwise still refuses people', async () => {
  const post = vi.fn().mockResolvedValue({ id: AGENT_B, role: 'admin', revoked_at: null });
  const api = new SessionsAPI({ post, get: vi.fn() });
  const admin = (extra: Record<string, unknown> = {}) => ({ subject_type: 'user', subject_id: USER_B, member_grant_id: OWNER_ID, ...extra });
  expect((await api.issueMember('rooms', ROOM_ID, AGENT_B, { ...admin(), role: 'admin' })).role).toBe('admin');
  expect(post.mock.calls).toEqual([[
    `/rooms/${ROOM_ID}/grants/${AGENT_B}`,
    { subject_type: 'user', subject_id: USER_B, member_grant_id: OWNER_ID, role: 'admin' },
  ]]);
  for (const invalid of [
    admin({ role: 'admin', member_grant_id: undefined }),
    admin({ role: 'admin', member_grant_id: ' ' }),
    admin({ role: 'admin', subject_type: 'agent' }),
    admin({ role: 'moderator' }),
    admin(),
    admin({ role: 'member', member_grant_id: undefined }),
  ]) {
    await expect(api.issueMember('rooms', ROOM_ID, AGENT_B, invalid as never)).rejects.toThrow(TypeError);
  }
  await expect(api.issueMember('sessions', ROOM_ID, AGENT_B, { ...admin(), role: 'admin' } as never)).rejects.toThrow('admin appointment');
  expect(post).toHaveBeenCalledTimes(1);
});

it('uses the current room period for child access and demotion, preserving the admission binding', async () => {
  const post = vi.fn().mockResolvedValue({ member_grant_id: OWNER_ID, role: 'member' });
  const api = new SessionsAPI({ get: vi.fn(), post });
  const subject = { subject_type: 'user', subject_id: USER_B, member_grant_id: AGENT_B } as const;
  expect((await api.issueMember('sessions', USER_B, ROOM_ID, subject)).member_grant_id).toBe(OWNER_ID);
  expect((await api.issueMember('rooms', ROOM_ID, AGENT_A, { ...subject, role: 'member' })).member_grant_id).toBe(OWNER_ID);
  expect(post.mock.calls).toEqual([
    [`/sessions/${USER_B}/grants/${ROOM_ID}`, subject],
    [`/rooms/${ROOM_ID}/grants/${AGENT_A}`, { ...subject, role: 'member' }],
  ]);
});

it('keeps unjoined child summaries separate from joined and legacy children', async () => {
  const summary = { id: AGENT_A, room_id: ROOM_ID, title: 'Triage', has_access: false };
  const legacy = { id: USER_B, room_id: ROOM_ID, title: null, token_limit: null, agent_turn_limit: 25 };
  const page = { items: [summary, legacy, { ...legacy, id: AGENT_B, has_access: true }], next_cursor: null };
  const get = vi.fn().mockResolvedValueOnce({ ...roomRow(), viewer_role: 'admin' }).mockResolvedValueOnce(page);
  const api = new SessionsAPI({ get });
  expect((await api.getRoom(ROOM_ID)).viewer_role).toBe('admin');
  expect(await api.listRoomSessions(ROOM_ID)).toStrictEqual(page);
});

it('adds an agent through the chat route and rejects mismatched or incomplete receipts', async () => {
  const receipt = { session_id: ROOM_ID, agent_id: AGENT_A, member_grant_id: OWNER_ID, grant_id: AGENT_B };
  const post = vi.fn().mockResolvedValueOnce(receipt);
  const api = new SessionsAPI({ get: vi.fn(), post });
  expect(await api.addRoomAgent(ROOM_ID, AGENT_A)).toEqual(receipt);
  expect(post).toHaveBeenCalledExactlyOnceWith(`/sessions/${ROOM_ID}/room/agents`, { agent_id: AGENT_A },
    { retries: 1, redirect: 'error' });
  for (const patch of [{ session_id: AGENT_B }, { agent_id: USER_B }, { grant_id: '' }, { member_grant_id: null }]) {
    post.mockResolvedValueOnce({ ...receipt, ...patch });
    await expect(api.addRoomAgent(ROOM_ID, AGENT_A)).rejects.toThrow('receipt');
  }
});

/** Mirror of the backend `RoomRecord` (`agents/backend/agents/session_room_routes.py`). */
function roomRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ROOM_ID, room_id: OWNER_ID, session_id: ROOM_ID,
    kind: 'room',
    title: 'Build triage',
    purpose: 'Investigate CI failures.',
    style: 'Concise technical discussion.',
    rules: ['Respond with new information only.'],
    owner_id: OWNER_ID,
    agents: [
      { agent_id: AGENT_A, name: 'Atlas', internal_session_id: 'claude-9f2e' },
      { agent_id: AGENT_B, name: 'Maya', internal_session_id: null },
    ],
    users: [
      { user_id: OWNER_ID, name: 'Dmitry', role: 'owner' },
      { user_id: USER_B, name: 'Grace Hopper', role: 'user' },
    ],
    token_limit: null,
    agent_turn_limit: 25,
    configured_agent_turn_limit: null, configured_token_limit:null,
    status: 'live',
    setup_revision: 3,
    created_at: '2026-11-12T10:00:00Z',
    updated_at: '2026-11-12T10:00:00Z',
    ...overrides,
  };
}

function messageRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: ROOM_ID,
    message_id: 'msg-1',
    seq: 7,
    epoch_id: 'epoch-1',
    sender_id: OWNER_ID,
    sender_kind: 'user',
    sender_name: 'Dmitry',
    body: 'Can you look at the build failure?',
    reply_to: null,
    created_at: '2026-11-12T10:05:00Z',
    fanout: { [AGENT_A]: true, [AGENT_B]: false },
    ...overrides,
  };
}

describe('user-authored room drafts', () => {
  it('matches shared 084 formatting and lossless reopen vectors', () => {
    const fixtures = JSON.parse(readFileSync(new URL('../../rs-sdk/tests/fixtures/room-prompt.json', import.meta.url), 'utf8'));
    for (const { draft, prompt, raw } of fixtures) {
      if (draft) expect(formatRoomPrompt(draft)).toBe(prompt);
      const reopened = unrollRoomPrompt(prompt);
      expect('prompt' in reopened).toBe(!!raw);
      expect(formatRoomPrompt(reopened)).toBe(prompt);
    }
  });

  it.each(['\0', '\ud800', '\udfff'])('rejects invalid text before formatting or dispatch: %j', async text => {
    const post = vi.fn(), patch = vi.fn();
    const api = new SessionsAPI({ get: vi.fn(), post, patch });
    expect(() => formatRoomPrompt({ rules: [text] })).toThrow(/Room/);
    expect(() => unrollRoomPrompt(text)).toThrow(/Room/);
    await expect(api.createRoom([], { prompt: text })).rejects.toThrow(/Room/);
    await expect(api.createRoom([AGENT_A], { firstMessage: text })).rejects.toThrow(/Room/);
    await expect(api.updateRoom('p', { style: text })).rejects.toThrow(/Room/);
    await expect(api.createRoomSession('p', [], { title: text })).rejects.toThrow(/Room/);
    await expect(api.createRoomSession('p', [AGENT_A], { firstMessage: text })).rejects.toThrow(/Room/);
    expect(post).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });
  it('distinguishes omitted raw input from an explicit empty prompt', () => {
    const text: string = formatRoomPrompt({ prompt: undefined, purpose: 'actual text' });
    expect(text).toBe('## Purpose\nactual text');
    expect(formatRoomPrompt({ prompt: '', style: undefined })).toBe('');
    // @ts-expect-error The two input modes must also be exclusive for typed callers.
    expect(() => formatRoomPrompt({ prompt: '', purpose: 'actual text' })).toThrow(/prompt/);
    // @ts-expect-error Only strings are valid raw Markdown.
    expect(() => formatRoomPrompt({ prompt: null })).toThrow(/prompt/);
  });

  it.each([{ prompt: 'raw', style: '' }, { prompt: '', rules: [] }, { prompt: 42 }])(
    'rejects malformed or mixed raw input from JS: %j', input => {
      expect(() => formatRoomPrompt(JSON.parse(JSON.stringify(input)))).toThrow(/prompt/);
    },
  );

  it('preserves the bytes when a literal heading also matches a canonical separator', () => {
    const text = formatRoomPrompt({ purpose: 'One\n\n## Style\nTwo' });
    expect(text).toBe(formatRoomPrompt({ purpose: 'One', style: 'Two' }));
    expect(formatRoomPrompt(unrollRoomPrompt(text))).toBe(text);
  });

  it('orders only populated sections and retains user text inside them', () => {
    const text = '## Purpose\n調査\n\n  notes\n\n## Style\nBrief\n\n## Rules\n- One\n- Two';
    const draft = { purpose: '調査\n\n  notes', style: 'Brief', rules: ['One', 'Two'] };
    expect(formatRoomPrompt({ ...draft, purpose: '調査\r\n\r\n  notes', rules: 'One\r\n \r\nTwo' })).toBe(text);
    expect(unrollRoomPrompt(text)).toEqual(draft);
    expect(formatRoomPrompt({ purpose: ' ', rules: ['\t'], style: 'Brief' })).toBe('## Style\nBrief');
    expect(formatRoomPrompt({ purpose: '\n', style: '', rules: [] })).toBe('');
    expect(formatRoomPrompt(unrollRoomPrompt(''))).toBe('');
  });

  it.each([
    '  # Raw\r\n## Purpose\r\nx\r\n', '## Rules\n1. One', '## Rules\n- One\ncontinuation',
    '## Purpose\nx\n\n## Purpose\ny', '## Style\nx\n\n## Purpose\ny', '## Purpose\nx\n## Style\ny',
    '## Purpose\nx\n\n## Other\ny', '## Purpose\n```\n\n## Style\ny\n```', '## Purpose\nx\n',
  ])('keeps noncanonical or ambiguous Markdown raw: %j', prompt => {
    expect(unrollRoomPrompt(prompt)).toEqual({ prompt });
    expect(formatRoomPrompt({ prompt })).toBe(prompt);
  });
});

describe('explicit room creation and readback', () => {
  it('preserves conflicts in current-child and participant receipts without merging', async () => {
    const row = roomRow({ prompt: '', prompt_conflict: true, purpose: 'old' });
    const api = new SessionsAPI({ get: vi.fn().mockResolvedValue(row), post: vi.fn().mockResolvedValue(row) });
    for (const result of [await api.getRoomSession(ROOM_ID), await api.addParticipant(ROOM_ID, USER_B),
      await api.addParticipantByEmail(ROOM_ID, 'a@example.com')]) {
      expect(result).toMatchObject({ prompt: '', promptConflict: true, purpose: 'old' });
    }
  });

  it('sends only supplied child guidance, preserving explicit legacy inputs and zero', async () => {
    const post = vi.fn().mockResolvedValue({ token_limit: 0, agent_turn_limit: null });
    const api = new SessionsAPI({ get: vi.fn(), post });
    for (const extra of [{}, { purpose: '', rules: ['one'] }]) {
      await api.createRoomSession('p', [AGENT_A], { tokenLimit: 0, ...extra });
      expect(post.mock.lastCall?.[1]).toEqual({ agents: [AGENT_A], title: null, token_limit: 0, agent_turn_limit: null, ...extra });
    }
  });
  afterEach(() => vi.unstubAllGlobals());

  describe.each(['create', 'get', 'update', 'list'])('%s Room parent', operation => {
    async function read(fields: Record<string, unknown>) {
      const row = { id: OWNER_ID, session_id: null, token_limit: null, agent_turn_limit: null, ...fields };
      const api = new SessionsAPI({
        get: vi.fn().mockResolvedValue(operation === 'list' ? { items: [row], next_cursor: 'more' } : row),
        post: vi.fn().mockResolvedValue(row), patch: vi.fn().mockResolvedValue(row),
      });
      if (operation === 'create') return api.createRoom();
      if (operation === 'get') return api.getRoom(OWNER_ID);
      if (operation === 'update') return api.updateRoom(OWNER_ID, { title: 'Edited' });
      const page = await api.listRooms();
      expect(page.next_cursor).toBe('more');
      return page.items[0];
    }

    it('keeps exact Markdown and supplies missing legacy fields', async () => {
      expect((await read({ prompt: '', prompt_conflict: false })).prompt_conflict).toBe(false);
      await expect(read({ prompt_conflict: 1 })).rejects.toThrow(/conflict/);
      await expect(read({ prompt: '\0' })).rejects.toThrow(/prompt/);
      const prompt = '## Purpose\nx\r\n  ';
      const room = await read({ prompt });
      expect(room.rules.join('\n')).toBe('');
      expect(room).toMatchObject({ prompt, purpose: '', style: '' });
      const legacy = { purpose: 'One', style: 'Two', rules: ['Three'] };
      expect(await read({ ...legacy, prompt: '' })).toMatchObject({ ...legacy, prompt: '' });
      expect(await read(legacy)).not.toHaveProperty('prompt');
    });

    it.each([null, 42])('rejects invalid prompt %j', async prompt => {
      await expect(read({ prompt })).rejects.toThrow(/prompt/);
    });
  });

  it('sends one prompt without legacy defaults, reads it from a child, and clears explicitly', async () => {
    const prompt = '  ## Literal\r\n\n- text  \n';
    const parent = { id: OWNER_ID, session_id: ROOM_ID, token_limit: null, agent_turn_limit: null, prompt };
    const http = {
      get: vi.fn().mockResolvedValue(roomRow({ prompt, purpose: undefined, style: undefined, rules: undefined })),
      post: vi.fn().mockResolvedValue(parent), patch: vi.fn().mockResolvedValue({ ...parent, prompt: '' }),
    };
    const api = new SessionsAPI(http);
    expect((await api.createRoom([AGENT_A], { prompt, title: 'Title' })).prompt).toBe(prompt);
    expect(http.post).toHaveBeenCalledExactlyOnceWith('/rooms', {
      title: 'Title', prompt, agents: [AGENT_A], token_limit: null, agent_turn_limit: null,
    }, { retries: 1, redirect: 'error' });
    expect((await api.getRoomSession(ROOM_ID)).prompt).toBe(prompt);
    await api.updateRoom(OWNER_ID, { prompt: '', tokenLimit: 0 });
    expect(http.patch).toHaveBeenCalledExactlyOnceWith(`/rooms/${OWNER_ID}`, { prompt: '', token_limit: 0 });
  });

  it('refuses competing brief inputs instead of losing edits', async () => {
    const http = { get: vi.fn(), post: vi.fn(), patch: vi.fn() };
    const api = new SessionsAPI(http);
    await expect(api.createRoom([], { prompt: '', purpose: 'x' })).rejects.toThrow(/prompt/);
    await expect(api.updateRoomParent(OWNER_ID, { prompt: 'x', rules: null })).rejects.toThrow(/prompt/);
    const childOptions = { title: 'Child', prompt: 'x' };
    await expect(api.createRoomSession(OWNER_ID, [AGENT_A], childOptions)).rejects.toThrow(/parent Room/);
    expect(http.post).not.toHaveBeenCalled();
    expect(http.patch).not.toHaveBeenCalled();
  });

  it('deletes a room to its terminal tombstone and requires a writable client', async () => {
    const row = { id: ROOM_ID, title: null, purpose: '', style: '', rules: [], created_at: '2026-11-12T10:00:00Z',
      token_limit: null, agent_turn_limit: null, status: 'deleted' };
    const del = vi.fn().mockResolvedValue(row);
    const api = new SessionsAPI({ get: vi.fn(), delete: del });
    const room = await api.deleteRoom(ROOM_ID);
    expect(room.status).toBe('deleted');
    expect(del).toHaveBeenCalledExactlyOnceWith(`/rooms/${ROOM_ID}`, undefined, { singleTransmission: true, expectedStatus: 200 });
    await expect(new SessionsAPI({ get: vi.fn() }).deleteRoom(ROOM_ID)).rejects.toThrow('writable');
  });

  it('posts the documented create body and reads the default policy back', async () => {
    const receipt = {token_limit:null,agent_turn_limit:null,id: OWNER_ID, session_id: ROOM_ID, title: "Build triage", purpose:"Investigate CI failures.", rules:[], style:"", status:"live", created_at:"2026-11-12T10:00:00Z"};
    const fetch = vi.fn(async () => new Response(JSON.stringify(receipt), { status: 201 }));
    vi.stubGlobal('fetch', fetch);
    const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'caller-key'));
    const room = await api.createRoom([AGENT_A, AGENT_B], {
      title: 'Build triage', purpose: 'Investigate CI failures.',
      style: 'Concise technical discussion.', rules: ['Respond with new information only.'],
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://example.test/agents/rooms', {
      method: 'POST', headers: { Authorization: 'Bearer caller-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Build triage', purpose: 'Investigate CI failures.',
        style: 'Concise technical discussion.', rules: ['Respond with new information only.'],
        agents: [AGENT_A, AGENT_B], token_limit: null, agent_turn_limit: null,
      }),
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect(room).toEqual(receipt);
  });

  it('sends the documented defaults when no brief is supplied', async () => {
    const http = { get: vi.fn(), post: vi.fn().mockResolvedValue({ id: OWNER_ID, session_id: ROOM_ID, token_limit:null,agent_turn_limit:null }) };
    await new SessionsAPI(http).createRoom([AGENT_A]);
    expect(http.post).toHaveBeenCalledExactlyOnceWith('/rooms', {
      title: null, purpose: '', style: '', rules: [],
      agents: [AGENT_A], token_limit: null, agent_turn_limit: null,
    }, {retries:1, redirect:'error'});
  });

  it('preserves explicit policy knobs, including the disable sentinel 0', async () => {
    const http = {
      get: vi.fn(),
      post: vi.fn().mockResolvedValue({ id: OWNER_ID, session_id: ROOM_ID, token_limit:null,agent_turn_limit:null }),
    };
    const room = await new SessionsAPI(http).createRoom([AGENT_A], { tokenLimit: 100000, agentTurnLimit: 0 });
    expect(http.post).toHaveBeenCalledWith('/rooms', expect.objectContaining({ token_limit: 100000, agent_turn_limit: 0 }), {retries:1, redirect:'error'});
    expect(room.session_id).toBe(ROOM_ID);
  });

  it('sends verbatim firstMessage on room and child creation only when provided', async () => {
    const created = { id: OWNER_ID, title: null, purpose: '', style: '', rules: [], status: 'live',
      created_at: '2026-11-01T10:00:00Z', session_id: ROOM_ID, agent_turn_limit: null, token_limit: null };
    const child = { id: ROOM_ID, room_id: OWNER_ID, title: null, token_limit: null, agent_turn_limit: null };
    const post = vi.fn().mockResolvedValueOnce(created).mockResolvedValueOnce(child);
    const api = new SessionsAPI({ get: vi.fn(), post });
    const verbatim = '  \tFirst message text\r\n  ';

    await api.createRoom([AGENT_A], { firstMessage: verbatim });
    await api.createRoomSession(OWNER_ID, [AGENT_A], { firstMessage: '   ' });

    expect(post).toHaveBeenNthCalledWith(1, '/rooms', expect.objectContaining({
      agents: [AGENT_A], firstMessage: verbatim,
    }), { retries: 1, redirect: 'error' });
    expect(post).toHaveBeenNthCalledWith(2, `/rooms/${OWNER_ID}/sessions`, expect.objectContaining({
      agents: [AGENT_A], firstMessage: '   ',
    }), { retries: 1, redirect: 'error' });
  });

  it('accepts an empty parent with no initial session', async () => {
    const parent={id:OWNER_ID,title:null,purpose:'',style:'',rules:[],status:'live',created_at:'2026-11-01T10:00:00Z',session_id:null,agent_turn_limit:null,token_limit:null};
    expect(await new SessionsAPI({get:vi.fn(),post:vi.fn().mockResolvedValue(parent)}).createRoom()).toEqual(parent);
  });
  it('rejects a legacy receipt or a parent passed off as the child', async () => {
    for (const reply of [{id: ROOM_ID}, {id: ROOM_ID, session_id: ROOM_ID}]) {
      const http = { get: vi.fn(), post: vi.fn().mockResolvedValue(reply) };
      await expect(new SessionsAPI(http).createRoom([AGENT_A])).rejects.toThrow('Invalid room creation receipt');
    }
  });

  it('rejects reads that drop required policy facts rather than defaulting them', async () => {
    const { agent_turn_limit: omittedTurns, setup_revision: omittedRevision, ...without } = roomRow();
    expect(omittedTurns).toBe(25);
    expect(omittedRevision).toBe(3);
    const http = { get: vi.fn().mockResolvedValue(without) };
    await expect(new SessionsAPI(http).getRoomSession(ROOM_ID)).rejects.toThrow('Invalid room record response');
  });
});

describe('room read and owner updates', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads one room over GET with the exact path', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({id:OWNER_ID,title:'parent',purpose:'',style:'',rules:[],status:'live',created_at:'2026-11-01T00:00:00Z',agent_turn_limit:0,token_limit:null}), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'caller-key'));
    const room = await api.getRoom('room/odd id?#%');
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://example.test/agents/rooms/room%2Fodd%20id%3F%23%25', {
      method: 'GET', headers: { Authorization: 'Bearer caller-key', 'Content-Type': 'application/json' },
      body: undefined, signal: expect.any(AbortSignal),
    });
    expect(room.id).toBe(OWNER_ID);
  });

  it.each([' 文 ', null])('renames only the addressed room or session with %j', async title => {
    const stored = title?.trim() ?? null;
    const http = { get: vi.fn(), patch: vi.fn()
      .mockResolvedValueOnce(roomRow({ id: 'r/id', title: stored }))
      .mockResolvedValueOnce({ id: 's/id', summary_text: stored }) };
    const api = new SessionsAPI(http);
    expect((await api.renameRoom('r/id', title)).title).toBe(stored);
    expect((await api.renameSession('s/id', title)).summaryText).toBe(stored);
    expect(http.patch.mock.calls).toEqual([
      ['/rooms/r%2Fid', { title }], ['/sessions/s%2Fid', { title }],
    ]);
  });

  it('patches only supplied fields and maps them to the snake_case wire', async () => {
    const http = {
      get: vi.fn(),
      patch: vi.fn().mockResolvedValue(roomRow({ title: 'New focus', status: 'archived', setup_revision: 4 })),
    };
    const room = await new SessionsAPI(http).updateRoom(ROOM_ID, { title: 'New focus', status: 'archived' });
    expect(http.patch).toHaveBeenCalledExactlyOnceWith(`/rooms/${ROOM_ID}`, {
      title: 'New focus', status: 'archived',
    });
    expect(room.title).toBe('New focus');
    expect(room.status).toBe('archived');

  });

  it.each<[RoomUpdateOptions, Record<string, unknown>]>([
    [{ prompt: '' }, { prompt: '' }],
    [{ prompt: '  # Title\r\n' }, { prompt: '  # Title\r\n' }],
    [{ purpose: null }, { purpose: null }],
    [{ rules: [] }, { rules: [] }],
    [{ tokenLimit: null }, { token_limit: null }],
    [{ agentTurnLimit: 5 }, { agent_turn_limit: 5 }],
    [{}, {}],
  ])('update %j clears or sets exactly the supplied knob', async (patch, wire) => {
    const http = { get: vi.fn(), patch: vi.fn().mockResolvedValue(roomRow()) };
    await new SessionsAPI(http).updateRoom(ROOM_ID, patch);
    expect(http.patch).toHaveBeenCalledWith(`/rooms/${ROOM_ID}`, wire);
  });

  it('keeps the read-only client guard for writes', async () => {
    const api = new SessionsAPI({ get: vi.fn() });
    await expect(api.createRoom([AGENT_A])).rejects.toThrow('Room creation requires a writable HTTP client');
    await expect(api.updateRoom(ROOM_ID, { title: 'x' })).rejects.toThrow('Room updates require a writable HTTP client');
    await expect(api.createRoomMessage(ROOM_ID, 'hello')).rejects.toThrow('Room messages require a writable HTTP client');
    await expect(api.addParticipant(ROOM_ID, USER_B)).rejects.toThrow('Room participants require a writable HTTP client');
  });

  it('owner-adds a participant and maps the refreshed roster back', async () => {
    const http = { get: vi.fn(), post: vi.fn().mockResolvedValue(roomRow()) };
    const room = await new SessionsAPI(http).addParticipant(ROOM_ID, USER_B);
    expect(http.post).toHaveBeenCalledExactlyOnceWith(`/sessions/${ROOM_ID}/room/participants`, { user_id: USER_B }, { retries: 1, redirect: 'error' });
    expect('users' in room && room.users).toEqual([
      { userId: OWNER_ID, name: 'Dmitry', role: 'owner' },
      { userId: USER_B, name: 'Grace Hopper', role: 'user' },
    ]);
  });

  it('accepts a limited participant receipt when an admin adds someone else without joining', async () => {
    const row = { id: ROOM_ID, room_id: OWNER_ID, title: 'Triage', has_access: false };
    const post = vi.fn().mockResolvedValue(row);
    const api = new SessionsAPI({ get: vi.fn(), post });
    for (const id of [ROOM_ID, ROOM_ID.toUpperCase(), ROOM_ID.replaceAll('-', '')]) {
      expect(await api.addParticipant(id, USER_B, AGENT_B)).toStrictEqual(row);
      expect(await api.addParticipantByEmail(id, 'person@example.org', AGENT_B)).toStrictEqual(row);
    }
    await expect(api.addParticipant(AGENT_A, USER_B)).rejects.toThrow('receipt');
    await expect(api.addParticipantByEmail(AGENT_A, 'person@example.org')).rejects.toThrow('receipt');
    post.mockResolvedValueOnce({ ...row, room_id: ROOM_ID.toUpperCase() });
    await expect(api.addParticipant(ROOM_ID, USER_B)).rejects.toThrow('receipt');
  });

  const pending = { invitation_id: AGENT_A, room_id: OWNER_ID, session_ids: [ROOM_ID], status: 'pending',
    created_at: '2026-01-01T00:00:00Z', expires_at: '2026-01-08T00:00:00Z', email_sent: false, email_status: 'unavailable' };
  it('creates only a pending invitation and reads both lists and detail without consent', async () => {
    const post = vi.fn().mockResolvedValue({ ...pending, secret: 'not public' });
    const page = { invitations: [pending] };
    const get = vi.fn().mockResolvedValueOnce(page).mockResolvedValueOnce(page).mockResolvedValueOnce(pending);
    const api = new SessionsAPI({ get, post });
    const target = { user_id: USER_B, session_ids: [ROOM_ID] };
    expect(await api.inviteRoomMember(OWNER_ID, target)).toEqual(pending);
    expect(await api.listRoomInvitations(OWNER_ID)).toEqual(page);
    expect(await api.listMyRoomInvitations()).toEqual(page);
    expect(await api.getRoomInvitation(AGENT_A)).toEqual(pending);
    expect(get.mock.calls).toEqual([[`/rooms/${OWNER_ID}/invitations`], ['/room-invitations'], [`/room-invitations/${AGENT_A}`]]);
    expect(post).toHaveBeenCalledExactlyOnceWith(`/rooms/${OWNER_ID}/invitations`, target, { retries: 1, redirect: 'error' });
  });

  const accepted = { ...pending, status: 'accepted', member_grant_id: AGENT_B,
    session_grants: [{ session_id: ROOM_ID, grant_id: USER_B }] };
  it('addresses explicit decisions and owner actions separately', async () => {
    const post = vi.fn().mockResolvedValueOnce(accepted)
      .mockResolvedValueOnce({ ...pending, status: 'declined' }).mockResolvedValueOnce({ ...pending, status: 'cancelled' })
      .mockResolvedValueOnce({ ...pending, email_status: 'test_mode', email_sent: null });
    const api = new SessionsAPI({ get: vi.fn(), post });
    expect(await api.acceptRoomInvitation(AGENT_A)).toEqual(accepted);
    expect((await api.declineRoomInvitation(AGENT_A)).status).toBe('declined');
    expect((await api.cancelRoomInvitation(OWNER_ID, AGENT_A)).status).toBe('cancelled');
    expect((await api.resendRoomInvitation(OWNER_ID, AGENT_A)).email_sent).toBeNull();
    expect(post.mock.calls.map(([url]) => url)).toEqual([
      `/room-invitations/${AGENT_A}/accept`, `/room-invitations/${AGENT_A}/decline`,
      `/rooms/${OWNER_ID}/invitations/${AGENT_A}/cancel`, `/rooms/${OWNER_ID}/invitations/${AGENT_A}/resend`,
    ]);
  });

  it('checks the exact unordered selected set on create and rejects grants before acceptance', async () => {
    const post = vi.fn().mockResolvedValueOnce({ ...pending, session_ids: [USER_B, ROOM_ID] });
    const api = new SessionsAPI({ get: vi.fn(), post });
    await api.inviteRoomMember(OWNER_ID, { user_id: USER_B, session_ids: [ROOM_ID, USER_B] });
    for (const bad of [{ status: 'expired' }, { session_ids: [] }, { session_ids: [USER_B] },
      { session_ids: [ROOM_ID, ROOM_ID] }, { member_grant_id: AGENT_B }, { session_grants: accepted.session_grants }]) {
      post.mockResolvedValueOnce({ ...pending, ...bad });
      await expect(api.inviteRoomMember(OWNER_ID, { user_id: USER_B, session_ids: [ROOM_ID] })).rejects.toThrow();
    }
  });

  it.each([pending, { ...accepted, invitation_id: USER_B }, { ...accepted, member_grant_id: null },
    { ...accepted, session_grants: undefined }, { ...accepted, session_grants: [] },
    { ...accepted, session_grants: [{ session_id: ROOM_ID, grant_id: 'invalid' }] },
    { ...accepted, session_grants: [{ session_id: OWNER_ID, grant_id: USER_B }] },
    { ...accepted, session_grants: [...accepted.session_grants, ...accepted.session_grants] },
    { ...accepted, session_ids: [ROOM_ID, OWNER_ID], session_grants: [
      ...accepted.session_grants, { session_id: OWNER_ID, grant_id: USER_B }] },
  ])('refuses an unconfirmed acceptance %j', async row => {
    const api = new SessionsAPI({ get: vi.fn(), post: vi.fn().mockResolvedValue(row) });
    await expect(api.acceptRoomInvitation(AGENT_A)).rejects.toThrow();
  });

  it('rejects unexpected mutation status and wrong IDs', async () => {
    const post = vi.fn().mockResolvedValue({ ...pending, status: 'expired' });
    const api = new SessionsAPI({ get: vi.fn(), post });
    await expect(api.declineRoomInvitation(AGENT_A)).rejects.toThrow();
    await expect(api.cancelRoomInvitation(OWNER_ID, AGENT_A)).rejects.toThrow();
    await expect(api.resendRoomInvitation(OWNER_ID, AGENT_A)).rejects.toThrow();
    post.mockResolvedValue(pending);
    await expect(api.resendRoomInvitation(OWNER_ID, USER_B)).rejects.toThrow();
    await expect(api.resendRoomInvitation(USER_B, AGENT_A)).rejects.toThrow();
  });

  it('refuses invitation bypass and malformed targets before dispatch', async () => {
    const post = vi.fn();
    const api = new SessionsAPI({ get: vi.fn(), post });
    await expect(api.issueMember('rooms', OWNER_ID, ROOM_ID, { subject_type: 'user', subject_id: USER_B })).rejects.toThrow('inviteRoomMember');
    await expect(api.inviteRoomMember(OWNER_ID, { user_id: USER_B, session_ids: ['..'] })).rejects.toThrow();
    await expect(api.inviteRoomMember(OWNER_ID, { user_id: USER_B, session_ids: [ROOM_ID, ROOM_ID.toUpperCase()] })).rejects.toThrow();
    await expect(api.inviteRoomMember(OWNER_ID, { user_id: USER_B, email: 'a@example.test' } as never)).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it.each([{ room_id: ROOM_ID }, { status: 'joined' }, { session_ids: null }, { email_sent: 'false' }, { email_status: 'delivered' }])(
    'rejects malformed invitation receipt %j', async (invalid) => {
      const post = vi.fn().mockResolvedValue({ ...pending, ...invalid });
      await expect(new SessionsAPI({ get: vi.fn(), post }).inviteRoomMember(OWNER_ID, { email: 'rae@example.com', session_ids: pending.session_ids }))
        .rejects.toThrow('Invalid room invitation receipt');
    },
  );

  it('never drops a blank period or accepts a different child receipt', async () => {
    const post = vi.fn().mockResolvedValue(roomRow());
    const api = new SessionsAPI({ get: vi.fn(), post });
    await expect(api.addParticipantByEmail(ROOM_ID, 'rae@example.com', ' ')).rejects.toThrow('member grant ID');
    expect(post).not.toHaveBeenCalled();
    await expect(api.addParticipantByEmail(AGENT_B, 'rae@example.com')).rejects.toThrow('Invalid participant receipt');
  });

  it('owner-adds a participant by email and maps the refreshed roster back', async () => {
    const http = { get: vi.fn(), post: vi.fn().mockResolvedValue(roomRow()) };
    const room = await new SessionsAPI(http).addParticipantByEmail(ROOM_ID, '  rae@example.com  ');
    expect(http.post).toHaveBeenCalledExactlyOnceWith(`/sessions/${ROOM_ID}/room/participants`, { email: 'rae@example.com' }, { retries: 1, redirect: 'error' });
    expect('users' in room && room.users).toEqual([
      { userId: OWNER_ID, name: 'Dmitry', role: 'owner' },
      { userId: USER_B, name: 'Grace Hopper', role: 'user' },
    ]);
  });

  it('encodes odd room ids on the participants route', async () => {
    const http = { get: vi.fn(), post: vi.fn().mockResolvedValue(roomRow()) };
    await new SessionsAPI(http).addParticipant('room/odd id?#%', USER_B);
    expect(http.post).toHaveBeenCalledWith(
      '/sessions/room%2Fodd%20id%3F%23%25/room/participants', { user_id: USER_B },
      { retries: 1, redirect: 'error' },
    );
  });

  it('preserves session availability independently of the visible agent roster', async () => {
    const survivor = { agent_id: AGENT_B, name: 'Maya', available: true };
    const get = vi.fn()
      .mockResolvedValueOnce(roomRow({ has_unavailable_agents: true, agents: [
        { agent_id: AGENT_A, name: 'Agent', available: false, internal_session_id: 'native-a' }, survivor,
      ] }))
      .mockResolvedValueOnce(roomRow({ has_unavailable_agents: true, agents: [survivor] }));
    const api = new SessionsAPI({ get });
    expect((await api.getRoomSession(ROOM_ID)).agents).toEqual([
      { agentId: AGENT_A, name: 'Agent', available: false, internalSessionId: 'native-a' },
      { agentId: AGENT_B, name: 'Maya', available: true, internalSessionId: null },
    ]);
    expect((await api.getRoomSession(ROOM_ID)).hasUnavailableAgents).toBe(true);
  });

  it('reads a room from a backend that predates the human roster', async () => {
    const { users: _omitted, ...withoutUsers } = roomRow();
    const http = { get: vi.fn().mockResolvedValue(withoutUsers) };
    const room = await new SessionsAPI(http).getRoomSession(ROOM_ID);
    expect(room.users).toEqual([]);
    expect(room.agents).toHaveLength(2);
    expect(room.hasUnavailableAgents).toBeUndefined();
    expect(room.agents[0].available).toBeUndefined();
  });
});

describe('canonical room messages', () => {
  it.each([AGENT_A, AGENT_B])('checks delayed receipt %s against the ID sent before options changed', async receiptId => {
    let respond!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>(resolve => { respond = resolve; }));
    vi.stubGlobal('fetch', fetch);
    try {
      const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'caller-key'));
      const options = { messageId: AGENT_A };
      const pending = api.createRoomMessage(ROOM_ID, 'hello', options);
      expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({
        body: JSON.stringify({ body: 'hello', message_id: AGENT_A }),
      }));
      options.messageId = AGENT_B;
      respond(Response.json(messageRow({ message_id: receiptId })));
      if (receiptId === AGENT_A) await expect(pending).resolves.toMatchObject({ messageId: AGENT_A });
      else await expect(pending).rejects.toThrow('Outcome unknown');
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('posts the body and optional reply, reading fanout evidence back', async () => {
    const http = { get: vi.fn(), post: vi.fn().mockResolvedValue(messageRow({ reply_to: 'msg-0' })) };
    const message = await new SessionsAPI(http).createRoomMessage(
      ROOM_ID, 'Can you look at the build failure?', { replyTo: 'msg-0' },
    );
    expect(http.post).toHaveBeenCalledExactlyOnceWith(`/sessions/${ROOM_ID}/room/messages`, {
      body: 'Can you look at the build failure?', reply_to: 'msg-0',
    }, { retries: 1, redirect: 'error' });
    expect(message).toEqual({
      sessionId: ROOM_ID, messageId: 'msg-1', seq: 7, epochId: 'epoch-1',
      senderId: OWNER_ID, senderKind: 'user', senderName: 'Dmitry',
      body: 'Can you look at the build failure?', replyTo: 'msg-0',
      mentions: [],
      createdAt: '2026-11-12T10:05:00Z', fanout: { [AGENT_A]: true, [AGENT_B]: false },
    });
  });

  it('omits reply_to when no reply is supplied', async () => {
    const http = { get: vi.fn(), post: vi.fn().mockResolvedValue(messageRow()) };
    await new SessionsAPI(http).createRoomMessage(ROOM_ID, 'hello');
    expect(http.post).toHaveBeenCalledWith(`/sessions/${ROOM_ID}/room/messages`, { body: 'hello' }, { retries: 1, redirect: 'error' });
  });

  it('encodes odd room ids without touching the message body', async () => {
    const http = { get: vi.fn(), post: vi.fn().mockResolvedValue(messageRow({session_id:'room/odd id?#%'})) };
    await new SessionsAPI(http).createRoomMessage('room/odd id?#%', 'hello');
    expect(http.post).toHaveBeenCalledWith('/sessions/room%2Fodd%20id%3F%23%25/room/messages', { body: 'hello' }, { retries: 1, redirect: 'error' });
  });

  it('propagates server rejection rather than inventing a message', async () => {
    const error = new Error('422 room archived');
    const http = { get: vi.fn(), post: vi.fn().mockRejectedValue(error) };
    await expect(new SessionsAPI(http).createRoomMessage(ROOM_ID, 'hello')).rejects.toBe(error);
  });
});

describe('room message mentions and attachment ids', () => {
  it('sends mentions and attachment ids only when supplied, and reads mentions back', async () => {
    const http = { get: vi.fn(), post: vi.fn().mockResolvedValue(messageRow({ mentions: [AGENT_A] })) };
    const message = await new SessionsAPI(http).createRoomMessage(
      ROOM_ID, 'Atlas, look at this.', { mentions: [AGENT_A], attachmentIds: ['att-1'] },
    );
    expect(http.post).toHaveBeenCalledExactlyOnceWith(`/sessions/${ROOM_ID}/room/messages`, {
      body: 'Atlas, look at this.', mentions: [AGENT_A], attachment_ids: ['att-1'],
    }, { retries: 1, redirect: 'error' });
    expect(message.mentions).toEqual([AGENT_A]);
  });

  it('omits mentions and attachment_ids when none are supplied, defaulting mentions to []', async () => {
    const http = { get: vi.fn(), post: vi.fn().mockResolvedValue(messageRow()) };
    const message = await new SessionsAPI(http).createRoomMessage(ROOM_ID, 'hello');
    expect(http.post).toHaveBeenCalledWith(`/sessions/${ROOM_ID}/room/messages`, { body: 'hello' }, { retries: 1, redirect: 'error' });
    expect(message.mentions).toEqual([]);
  });
});

function attachmentRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    attachment_id: 'att-1',
    name: 'report.pdf',
    mime_type: 'application/pdf',
    size: 3,
    deliveries: [
      { agent_id: AGENT_A, delivered: true, reason: null },
      { agent_id: AGENT_B, delivered: false, reason: 'agent offline' },
    ],
    ...overrides,
  };
}

describe('room attachments', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('posts raw octet-stream bytes with query name and mime type, and parses deliveries', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(attachmentRow()), { status: 201 }));
    vi.stubGlobal('fetch', fetch);
    const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'caller-key'));
    const attachment = await api.uploadRoomAttachment('r1', new Uint8Array([1, 2, 3]), 'report.pdf', 'application/pdf');
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://example.test/agents/sessions/r1/room/attachments?name=report.pdf&mime_type=application%2Fpdf', {
      method: 'POST',
      headers: { Authorization: 'Bearer caller-key', 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array([1, 2, 3]), redirect:'error',
      signal: expect.any(AbortSignal),
    });
    expect(attachment).toEqual({
      attachmentId: 'att-1', name: 'report.pdf', mimeType: 'application/pdf', size: 3,
      deliveries: [
        { agentId: AGENT_A, delivered: true, reason: null },
        { agentId: AGENT_B, delivered: false, reason: 'agent offline' },
      ],
    });
  });

  it('rejects a malformed attachment payload instead of fabricating one', async () => {
    const http = {
      get: vi.fn(),
      postRaw: vi.fn().mockResolvedValue({ attachment_id: 'att-1', name: 'report.pdf', mime_type: 'application/pdf', size: 1 }),
    };
    const outcome = await new SessionsAPI(http).uploadRoomAttachment('r1', new Uint8Array([1]), 'report.pdf', 'application/pdf')
      .then(() => null, (error: unknown) => error);
    expect(outcome).toBeInstanceOf(TypeError);
    expect(outcome).toHaveProperty('message', 'Invalid room attachment response');
  });

  it('forwards the caller signal on the single raw upload attempt', async () => {
    const signal = new AbortController().signal;
    const http = { get: vi.fn(), postRaw: vi.fn().mockResolvedValue(attachmentRow()) };
    const bytes = new Uint8Array([1, 2, 3]);
    await new SessionsAPI(http).uploadRoomAttachment('r1', bytes, 'report.pdf', 'application/pdf', { signal });
    expect(http.postRaw).toHaveBeenCalledExactlyOnceWith(
      '/sessions/r1/room/attachments?name=report.pdf&mime_type=application%2Fpdf',
      bytes, 'application/octet-stream', { signal, retries: 1, redirect:'error' },
    );
  });

  it('keeps the writable-client guard for attachments', async () => {
    const api = new SessionsAPI({ get: vi.fn() });
    await expect(api.uploadRoomAttachment('r1', new Uint8Array([1]), 'report.pdf', 'application/pdf'))
      .rejects.toThrow('Room attachments require a writable HTTP client');
  });
});

describe('room reactions', () => {
  const reactionMeta = {
    reactions: {
      'unicode:👍': {
        count: 1,
        actors: { [`user:${OWNER_ID}`]: { isBot: false, receipt: null } },
        actorsComplete: true,
      },
    },
    reactionSupport: 'supported',
    reactionsComplete: true,
    reactionUpdatedAt: '2026-11-12T10:06:00.000000Z',
  };
  const reactionResponse = { message_id: 'msg-1', meta: reactionMeta };
  const parsedReaction = {
    messageId: 'msg-1',
    meta: {
      reactions: {
        'unicode:👍': {
          count: 1,
          actors: { [`user:${OWNER_ID}`]: { isBot: false, receipt: null } },
          actorsComplete: true,
        },
      },
      reactionSupport: 'supported',
      reactionsComplete: true,
      reactionUpdatedAt: '2026-11-12T10:06:00.000000Z',
    },
  };

  it('posts an emoji reaction and returns the refreshed session meta', async () => {
    const http = { get: vi.fn(), post: vi.fn().mockResolvedValue(reactionResponse) };
    const result = await new SessionsAPI(http).addRoomReaction('r1', 'msg-1', '👍');
    expect(http.post).toHaveBeenCalledExactlyOnceWith('/sessions/r1/room/messages/msg-1/reactions', { emoji: '👍' });
    expect(result).toEqual(parsedReaction);
  });

  it('removes an emoji reaction over DELETE with the emoji as a query parameter', async () => {
    const http = { get: vi.fn(), delete: vi.fn().mockResolvedValue(reactionResponse) };
    const result = await new SessionsAPI(http).removeRoomReaction('r1', 'msg-1', '👍');
    expect(http.delete).toHaveBeenCalledExactlyOnceWith('/sessions/r1/room/messages/msg-1/reactions?emoji=%F0%9F%91%8D');
    expect(result).toEqual(parsedReaction);
  });

  it('keeps the writable-client guards for reactions', async () => {
    const api = new SessionsAPI({ get: vi.fn() });
    await expect(api.addRoomReaction('r1', 'msg-1', '👍')).rejects.toThrow('Room reactions require a writable HTTP client');
    await expect(api.removeRoomReaction('r1', 'msg-1', '👍')).rejects.toThrow('Room reactions require a writable HTTP client');
  });
});

it('edits only the selected session override and reads configured/effective receipt', async () => {
  const receipt = {agent_turn_limit:null, token_limit:0, effective_agent_turn_limit:3, effective_token_limit:0};
  const http = {get:vi.fn().mockResolvedValue(receipt), patch:vi.fn().mockResolvedValue(receipt)};
  const api = new SessionsAPI(http);
  expect(await api.updateSessionBudgets(ROOM_ID,{token_limit:0})).toEqual(receipt);
  expect(http.patch).toHaveBeenCalledWith(`/sessions/${ROOM_ID}/budgets`,{token_limit:0});
  await api.updateSessionBudgets(ROOM_ID,{agent_turn_limit:null});
  expect(http.patch).toHaveBeenLastCalledWith(`/sessions/${ROOM_ID}/budgets`,{agent_turn_limit:null});
  expect(await api.getSessionBudgets(ROOM_ID)).toEqual(receipt);
});

function resetAfterCommit() {
  return new TypeError('fetch failed', { cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }) });
}

it('POST with explicit retries recovers from the simulated lost receipt', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(resetAfterCommit()).mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetch);
  try {
    const http = new HTTPClient('https://example.test/agents', 'test');
    await expect(http.post('/control', {}, { retries: 2, backoff: 0 })).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  ['ID', (api: SessionsAPI) => api.addParticipant(ROOM_ID, USER_B)],
  ['email', (api: SessionsAPI) => api.addParticipantByEmail(ROOM_ID, 'rae@example.com', AGENT_B)],
] as const)('propagates receipt loss after one participant POST by %s', async (_, add) => {
  const reset = resetAfterCommit();
  const fetch = vi.fn().mockRejectedValue(reset);
  vi.stubGlobal('fetch', fetch);
  try {
    const api = new SessionsAPI(new HTTPClient('https://example.test/agents', 'test'));
    await expect(add(api)).rejects.toBe(reset);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `https://example.test/agents/sessions/${ROOM_ID}/room/participants`,
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    );
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  ['/rooms', (api: SessionsAPI) => api.createRoom()],
  [`/rooms/${OWNER_ID}/sessions`, (api: SessionsAPI) => api.createRoomSession(OWNER_ID, [AGENT_A])],
  [`/sessions/${ROOM_ID}/room/messages`, (api: SessionsAPI) => api.createRoomMessage(ROOM_ID, 'hello')],
  [`/sessions/${ROOM_ID}/room/attachments?name=report.pdf&mime_type=application%2Fpdf`,
    (api: SessionsAPI) => api.uploadRoomAttachment(ROOM_ID, new Uint8Array([1]), 'report.pdf', 'application/pdf')],
] as const)('sends exactly one POST to %s and reports unknown outcome after receipt loss', async (path, create) => {
  const reset = resetAfterCommit();
  const committed: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    committed.push(`${init.method} ${url}`);
    throw reset;
  });
  try {
    await expect(create(new SessionsAPI(new HTTPClient('https://example.test/agents', 'test'))))
      .rejects.toMatchObject({ message: expect.stringContaining('Outcome unknown'), cause: reset });
    expect(committed).toEqual([`POST https://example.test/agents${path}`]);
  } finally { vi.unstubAllGlobals(); }
});
it.each([undefined,false,-1,0.5,'0'])('rejects invalid configured nullable budget %j', async value => {
  const row=roomRow({configured_token_limit:value});
  if(value===undefined)delete row.configured_token_limit;
  await expect(new SessionsAPI({get:vi.fn().mockResolvedValue(row)}).getRoomSession(ROOM_ID)).rejects.toThrow();
});

it.each([307,308])('does not follow HTTP %i for a room write', async status => {
  const {createServer} = await import('node:http');
  const received:string[]=[];
  const server=createServer((req,res)=>{
    received.push(req.method+' '+req.url);
    if(req.url==='/replayed')res.writeHead(200); else res.writeHead(status,{location:'/replayed'});
    res.end('{}');
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const port=(server.address() as {port:number}).port;
    const http=new HTTPClient(`http://127.0.0.1:${port}`,'test');
    await http.post('/control',{});
    expect(received.splice(0)).toEqual(['POST /control','POST /replayed']);
    const api=new SessionsAPI(http);
    for(const send of [()=>api.createRoom(),()=>api.createRoomSession(OWNER_ID,[AGENT_A]),
      ()=>api.createRoomMessage(ROOM_ID,'body'),()=>api.uploadRoomAttachment(ROOM_ID,new Uint8Array([1]),'file','text/plain')]) {
      await expect(send()).rejects.toThrow('Outcome unknown');
      expect(received.splice(0)).toEqual([expect.stringMatching(/^POST \/(rooms|sessions)/)]);
    }
  } finally {server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

it.each(['same UUIDs', 'different session', 'missing session', 'different message', 'missing message'])('correlates room acceptance: %s', async scenario => {
  const session = ROOM_ID.replace(/-/g,'').toUpperCase();
  const id = AGENT_A.replace(/-/g,'').toUpperCase();
  const row = messageRow({session_id: ROOM_ID, message_id: AGENT_A});
  if (scenario === 'different session') row.session_id = OWNER_ID;
  if (scenario === 'different message') row.message_id = AGENT_B;
  if (scenario === 'missing session') delete row.session_id;
  if (scenario === 'missing message') delete row.message_id;
  const http = {get:vi.fn(), post:vi.fn().mockResolvedValue(row)};
  const result = new SessionsAPI(http).createRoomMessage(session,'hello',{messageId:id});
  if (scenario === 'same UUIDs') await expect(result).resolves.toMatchObject({sessionId:ROOM_ID,messageId:AGENT_A});
  else await expect(result).rejects.toThrow('Outcome unknown');
  expect(http.post).toHaveBeenCalledExactlyOnceWith(`/sessions/${session}/room/messages`,{body:'hello',message_id:id},{retries:1,redirect:'error'});
});
