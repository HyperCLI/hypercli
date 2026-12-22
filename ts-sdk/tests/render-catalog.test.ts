import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { Renders } from '../src/renders.js';
import { HTTPClient } from '../src/http.js';
import { APIError } from '../src/errors.js';
import receipts from '../../rs-sdk/tests/fixtures/render-receipts.json';

describe('render catalog transport', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('validates submission receipts once on every route and keeps reads tolerant', async () => {
    const calls: string[] = [];
    const access = 'GET /agents/flow/access';
    let included: boolean | undefined;
    let receipt = receipts[0];
    const server = createServer((req, res) => {
      req.resume();
      const call = `${req.method} ${req.url}`;
      calls.push(call);
      if (req.method === 'GET') {
        res.end(JSON.stringify(call === access ? { render: included } : {}));
      } else {
        res.statusCode = receipt.status;
        res.end(receipt.body);
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const renders = new Renders(new HTTPClient(base, 'synthetic'));
      const submit = () => renders.submit('family', 'template');
      const flow = () => renders.flow('text-to-image', {});
      for (const [decision, run, path] of [
        [true, submit, '/agents/flow/catalog'],
        [false, submit, '/api/renders'],
        [true, flow, '/agents/flow/text-to-image'],
        [false, flow, '/api/flow/text-to-image'],
        [undefined, () => renders.create({}), '/api/renders'],
      ] as const) {
        included = decision;
        for (receipt of receipts) {
          calls.length = 0;
          if (receipt.expected) {
            expect((await run()).renderId).toBe(receipt.expected);
          } else if (receipt.status >= 400) {
            await expect(run()).rejects.toMatchObject({ statusCode: receipt.status });
          } else {
            await expect(run()).rejects.toMatchObject({
              message: 'Invalid render receipt; submission outcome unknown',
            });
          }
          expect(calls).toEqual([...(included === undefined ? [] : [access]), `POST ${path}`]);
        }
      }
      included = true;
      expect((await renders.get('historical')).renderId).toBe('');
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it.each([
    [301, true], [302, true], [303, true], [307, true], [308, true],
    [307, false], [300, false], [421, false],
  ] as const)('rejects HTTP %i on submission routes (Location=%s)', async (status, location) => {
    const calls: string[] = [];
    let included: boolean | undefined;
    const access = 'GET /agents/flow/access';
    const server = createServer((req, res) => {
      req.resume();
      const call = `${req.method} ${req.url}`;
      calls.push(call);
      res.setHeader('Content-Type', 'application/json');
      if (call === access && included !== undefined) {
        res.end(JSON.stringify({ render: included }));
        return;
      }
      if (req.url !== '/target') {
        res.statusCode = status;
        // Fetch passes 300 through to the JSON handler even with redirect: 'error'.
        if (location) res.setHeader('Location', '/target');
      }
      res.end(JSON.stringify({ render: false, id: 'unexpected', state: 'pending' }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const renders = new Renders(new HTTPClient(base, ''));
      const submit = () => renders.submit('qwen21', 'sample');
      const flow = () => renders.flow('text-to-image', {});
      async function rejected(run: () => Promise<unknown>, ...expected: string[]) {
        calls.length = 0;
        const result = run();
        if (status === 300 || status === 421) await expect(result).rejects.toMatchObject({ statusCode: status });
        else await expect(result).rejects.toThrow();
        expect(calls).toEqual(expected);
      }
      // GETs keep ordinary fetch semantics, including possible 421 retries.
      if (status !== 421) {
        await rejected(submit, access);
        await rejected(flow, access);
      }
      included = true;
      await rejected(submit, access, 'POST /agents/flow/catalog');
      await rejected(flow, access, 'POST /agents/flow/text-to-image');
      included = false;
      await rejected(submit, access, 'POST /api/renders');
      await rejected(flow, access, 'POST /api/flow/text-to-image');
      await rejected(() => renders.create({}), 'POST /api/renders');
      if (!location && status !== 421) await rejected(() => renders.catalog(), 'GET /agents/flow/catalog');
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it.each([false, true])('real transport attempts each submission once (included=%s)', async (included) => {
    const posts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === 'GET') return Response.json({ render: included });
      posts.push(url);
      throw Object.assign(new Error('connection reset after acceptance'), { cause: { code: 'ECONNRESET' } });
    }));
    const renders = new Renders(new HTTPClient('https://unit.invalid', 'unit'));
    await expect(renders.submit('qwen21', 'sample')).rejects.toThrow('connection reset');
    await expect(renders.flow('text-to-image', { prompt: '42' })).rejects.toThrow('connection reset');
    await expect(renders.create({})).rejects.toThrow('connection reset');
    expect(posts).toEqual([
      `https://unit.invalid${included ? '/agents/flow/catalog' : '/api/renders'}`,
      `https://unit.invalid${included ? '/agents/flow' : '/api/flow'}/text-to-image`,
      'https://unit.invalid/api/renders',
    ]);
  });

  it('preserves GET transport retry', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockRejectedValueOnce(Object.assign(new Error('reset'), { cause: { code: 'ECONNRESET' } }))
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal('fetch', fetcher);
    const result = new Renders(new HTTPClient('https://unit.invalid', 'unit')).catalog();
    await vi.runAllTimersAsync();
    expect(await result).toEqual({});
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([new APIError(403, 'denied'), new APIError(404, 'missing'), {}, { render: 'true' }])(
    'never submits when entitlement discovery fails: %s', async (reply) => {
      const http = {
        get: vi.fn(async () => { if (reply instanceof Error) throw reply; return reply; }),
        post: vi.fn(),
      };
      await expect(new Renders(http as unknown as HTTPClient).submit('qwen21', 'sample')).rejects.toBeInstanceOf(Error);
      expect(http.post).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])('uses the same catalog and unchanged inputs (subscription=%s)', async (subscription) => {
    const catalog = { qwen21: { templates: { sample: { inputs: { prompt: { type: 'STRING' } } } } } };
    const http = {
      get: vi.fn(async (path: string) => path === '/agents/flow/access'
        ? { render: subscription } : catalog),
      post: vi.fn(async () => ({ id: 'render-1', state: 'pending' })),
    };
    const renders = new Renders(http as unknown as HTTPClient);
    expect(await renders.catalog()).toEqual(catalog);
    expect(http.get).toHaveBeenCalledExactlyOnceWith('/agents/flow/catalog');
    const inputs = { prompt: '42', seed: 0, images: { file_id: 'owned' } };
    await renders.submit('qwen21', 'sample', inputs);
    const [path, body] = http.post.mock.calls[0] as unknown as [string, any];
    expect(path).toBe(subscription ? '/agents/flow/catalog' : '/api/renders');
    expect(subscription ? body : body.params).toEqual({ family: 'qwen21', template: 'sample', inputs });
  });
});
