import { afterEach, expect, it, vi } from 'vitest';
import { requestWithRetry } from '../src/http.js';

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['POST', undefined, 1],
  ['PATCH', undefined, 1],
  ['PUT', undefined, 1],
  ['DELETE', undefined, 1],
  ['GET', undefined, 3],
  ['head', undefined, 3],
  ['POST', 2, 2],
] as const)('%s response lost after acceptance (retries: %s)', async (method, retries, attempts) => {
  const lost = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
  const accepted = vi.fn().mockRejectedValue(lost);
  vi.stubGlobal('fetch', accepted);
  await expect(requestWithRetry({
    method, url: 'https://unit.invalid/resource', retries, backoff: 0,
  })).rejects.toBe(lost);
  expect(accepted).toHaveBeenCalledTimes(attempts);
});
