import { afterEach, describe, expect, it, vi } from 'vitest';
import { APIError } from '../src/errors.js';
import { Renders } from '../src/renders.js';

describe('Renders subscription routing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses /agents/flow when subscription flow is available', async () => {
    const calls: Array<[string, string, any?]> = [];
    const http = {
      get: async (path: string) => {
        calls.push(['get', path]);
        if (path === '/agents/flow/access') {
          return {
            render: true,
            auth_type: 'orchestra_key',
            capabilities: ['flows:*'],
            has_active_subscription: true,
          };
        }
        return { id: 'render-123', state: 'queued' };
      },
      post: async (path: string, body: any) => {
        calls.push(['post', path, body]);
        return { id: 'render-123', state: 'queued' };
      },
      delete: async (path: string) => {
        calls.push(['delete', path]);
        return { status: 'cancelled' };
      },
    };

    const renders = new Renders(http as any);
    const render = await renders.flow('text-to-image', { prompt: 'hello' });

    expect(render.renderId).toBe('render-123');
    expect(calls[0]).toEqual(['get', '/agents/flow/access']);
    expect(calls[1]).toEqual(['post', '/agents/flow/text-to-image', { prompt: 'hello' }]);
  });

  it('uses /agents/flow for scoped runtime keys without an orchestra subscription flag', async () => {
    const calls: Array<[string, string, any?]> = [];
    const http = {
      get: async (path: string) => {
        calls.push(['get', path]);
        if (path === '/agents/flow/access') {
          return {
            render: true,
            auth_type: 'api_key',
            capabilities: ['agents:none', 'flows:*', 'models:*', 'runtime=agent'],
            has_active_subscription: false,
          };
        }
        return { id: 'render-123', state: 'queued' };
      },
      post: async (path: string, body: any) => {
        calls.push(['post', path, body]);
        return { id: 'render-123', state: 'queued' };
      },
      delete: async (_path: string) => ({ status: 'cancelled' }),
    };

    const renders = new Renders(http as any);
    const render = await renders.flow('text-to-image', { prompt: 'hello' });

    expect(render.renderId).toBe('render-123');
    expect(calls[0]).toEqual(['get', '/agents/flow/access']);
    expect(calls[1]).toEqual(['post', '/agents/flow/text-to-image', { prompt: 'hello' }]);
  });

  it('preserves result fields and requires ordered owned media IDs', async () => {
    const calls: unknown[] = [];
    const renders = new Renders({
      get: async (path: string) => path.endsWith('/access') ? { render: true } :
        { id: 'r', result_file_id: 'f', result_url: 'link', error: 'details' },
      post: async (_: string, body: unknown) => { calls.push(body); return { id: 'r' }; },
    } as any);
    await expect(renders.imageToVideo({ prompt: 'x', fileIds: [] })).rejects.toThrow('file_ids');
    await expect(renders.speakingVideo({ prompt: 'x', fileIds: ['i'] })).rejects.toThrow('file_ids');
    await expect(renders.imageToImage({ prompt: 'x', fileIds: ['a','b','c','d'] })).rejects.toThrow('file_ids');
    await expect(renders.flow('image-to-video', { image_url: 'url', file_ids: ['i'] })).rejects.toThrow('file_ids');
    await renders.speakingVideo({ prompt: 'x', fileIds: ['i', 'a'] });
    expect(calls).toEqual([{ prompt: 'x', file_ids: ['i', 'a'] }]);
    expect(await renders.status('r')).toMatchObject({ resultFileId: 'f', resultUrl: 'link', error: 'details' });
  });

  it('never serializes result links or errors in a timeout', async () => {
    const renders = new Renders({ get: async (path: string) => path.endsWith('/access')
      ? { render: true } : { id: 'r', state: 'pending', result_url: 'https://test/SECRET', error: 'SECRET' } } as any);
    const timeout = renders.wait('r', { timeoutMs: 0, queueGraceMs: 0, pollIntervalMs: 0 });
    await expect(timeout).rejects.toThrow('did not complete within');
    await expect(timeout).rejects.not.toThrow('SECRET');
  });

  it.each(['./image.png', 'data:image/png;base64,xyz', 'bad id', 'a?sig=private'])(
    'rejects non-ID visual sources: %s', source => {
      expect(() => Renders.validateFlowMedia('image-to-video', { file_ids: [source] })).toThrow('file_ids');
    });

  it('refuses included audio without submitting or switching to paid', async () => {
    const calls: Array<[string, string, any?]> = [];
    const http = {
      get: async (path: string) => {
        calls.push(['get', path]);
        return {
          auth_type: 'user',
          render: true,
          capabilities: [],
          has_active_subscription: true,
        };
      },
      post: async (path: string, body: any) => {
        calls.push(['post', path, body]);
        return { id: 'render-audio', state: 'queued' };
      },
      delete: async (_path: string) => ({ status: 'cancelled' }),
    };

    const renders = new Renders(http as any);
    await expect(renders.audioToText({ fileIds: ['a'] })).rejects.toThrow('Voice');
    await expect(renders.textToSpeech({ text: 'Hello!' })).rejects.toThrow('Voice');
    expect(calls).toEqual([['get', '/agents/flow/access'], ['get', '/agents/flow/access']]);
  });

  it('routes audio flows to /api/flow when the credential has no flows capability', async () => {
    const posts: Array<[string, any]> = [];
    const http = {
      get: async (path: string) => {
        if (path === '/agents/flow/access') {
          return {
            render: false,
            auth_type: 'api_key',
            capabilities: ['models:*'],
            has_active_subscription: false,
          };
        }
        return { id: 'render-audio', state: 'queued' };
      },
      post: async (path: string, body: any) => {
        posts.push([path, body]);
        return { id: 'render-audio', state: 'queued' };
      },
      delete: async (_path: string) => ({ status: 'cancelled' }),
    };

    const renders = new Renders(http as any);
    await renders.audioToText({ fileIds: ['file-1'] });
    await renders.textToSpeech({ text: 'Hi' });

    expect(posts[0][0]).toBe('/api/flow/audio-to-text');
    expect(posts[0][1]).toMatchObject({ file_ids: ['file-1'] });
    expect(posts[1][0]).toBe('/api/flow/text-to-speech');
  });

  it.each([403, 404, 503])('never retries paid flow on subscription rejection %s', async (status) => {
    const calls: Array<[string, string, any?]> = [];
    let first = true;
    const http = {
      get: async (path: string) => {
        calls.push(['get', path]);
        return {
          auth_type: 'orchestra_key',
          render: true,
          capabilities: ['flows:*'],
          has_active_subscription: true,
        };
      },
      post: async (path: string, body: any) => {
        calls.push(['post', path, body]);
        if (path === '/agents/flow/text-to-image' && first) {
          first = false;
          throw new APIError(status, 'Rejected');
        }
        return { id: 'render-123', state: 'queued' };
      },
      delete: async (_path: string) => ({ status: 'cancelled' }),
    };

    const renders = new Renders(http as any);
    await expect(renders.flow('text-to-image', { prompt: 'hello' })).rejects.toBeInstanceOf(APIError);
    expect(calls[1]).toEqual(['post', '/agents/flow/text-to-image', { prompt: 'hello' }]);
    expect(calls).toHaveLength(2);
  });

  it('prefers subscription render routes for status operations', async () => {
    const calls: Array<[string, string, any?]> = [];
    const http = {
      get: async (path: string) => {
        calls.push(['get', path]);
        if (path === '/agents/flow/access') {
          return {
            render: true,
            auth_type: 'user',
            capabilities: [],
            has_active_subscription: true,
          };
        }
        if (path.endsWith('/status')) {
          return { id: 'render-123', state: 'running', progress: 0.5 };
        }
        return { id: 'render-123', state: 'queued' };
      },
      post: async (_path: string, _body: any) => ({ id: 'render-123', state: 'queued' }),
      delete: async (path: string) => {
        calls.push(['delete', path]);
        return { status: 'cancelled' };
      },
    };

    const renders = new Renders(http as any);
    await renders.get('render-123');
    await renders.status('render-123');
    await renders.cancel('render-123');

    expect(calls).toContainEqual(['get', '/agents/flow/renders/render-123']);
    expect(calls).toContainEqual(['get', '/agents/flow/renders/render-123/status']);
    expect(calls).toContainEqual(['delete', '/agents/flow/renders/render-123']);
  });

  it('uses fresh entitlement for flow-only keys without auth me', async () => {
    const calls: Array<[string, string, any?]> = [];
    const http = {
      get: async (path: string) => {
        calls.push(['get', path]);
        if (path === '/api/auth/me') {
          throw new APIError(403, 'Access denied');
        }
        if (path === '/agents/flow/access') return { render: true };
        if (path.endsWith('/status')) {
          return { id: 'render-123', state: 'running', progress: 0.5 };
        }
        return { id: 'render-123', state: 'queued' };
      },
      post: async (_path: string, _body: any) => ({ id: 'render-123', state: 'queued' }),
      delete: async (path: string) => {
        calls.push(['delete', path]);
        return { status: 'cancelled' };
      },
    };

    const renders = new Renders(http as any);
    await renders.get('render-123');
    await renders.status('render-123');
    await renders.cancel('render-123');

    expect(calls).toContainEqual(['get', '/agents/flow/renders/render-123']);
    expect(calls).toContainEqual(['get', '/agents/flow/renders/render-123/status']);
    expect(calls).toContainEqual(['delete', '/agents/flow/renders/render-123']);
  });

  it('waits through queue grace before timing out', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const http = {
      get: async (path: string) => {
        if (path === '/agents/flow/access') {
          return {
            render: true,
            auth_type: 'user',
            capabilities: [],
            has_active_subscription: true,
          };
        }
        const now = Date.now();
        if (now < 15000) {
          return { id: 'render-123', state: 'running', started_at: null };
        }
        return { id: 'render-123', state: 'completed', started_at: '1970-01-01T00:00:15Z' };
      },
      post: async (_path: string, _body: any) => ({ id: 'render-123', state: 'queued' }),
      delete: async (_path: string) => ({ status: 'cancelled' }),
    };

    const renders = new Renders(http as any);
    const waitPromise = renders.wait('render-123', {
      timeoutMs: 10000,
      pollIntervalMs: 5000,
      queueGraceMs: 10000,
      activeGraceMs: 5000,
    });

    await vi.runAllTimersAsync();
    const render = await waitPromise;

    expect(render.state).toBe('completed');
  });

  it('waits through recent active grace before timing out', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const http = {
      get: async (path: string) => {
        if (path === '/agents/flow/access') {
          return {
            render: true,
            auth_type: 'user',
            capabilities: [],
            has_active_subscription: true,
          };
        }
        const now = Date.now();
        if (now < 5000) {
          return { id: 'render-123', state: 'running', started_at: null };
        }
        if (now < 10000) {
          return { id: 'render-123', state: 'running', started_at: '1970-01-01T00:00:04Z' };
        }
        return { id: 'render-123', state: 'completed', started_at: '1970-01-01T00:00:04Z' };
      },
      post: async (_path: string, _body: any) => ({ id: 'render-123', state: 'queued' }),
      delete: async (_path: string) => ({ status: 'cancelled' }),
    };

    const renders = new Renders(http as any);
    const waitPromise = renders.wait('render-123', {
      timeoutMs: 5000,
      pollIntervalMs: 5000,
      queueGraceMs: 5000,
      activeGraceMs: 6000,
    });

    await vi.runAllTimersAsync();
    const render = await waitPromise;

    expect(render.state).toBe('completed');
  });
});
