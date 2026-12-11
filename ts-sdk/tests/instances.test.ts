import { afterEach, describe, expect, it, vi } from 'vitest';
import { Instances } from '../src/instances.js';
import type { HTTPClient } from '../src/http.js';

describe('Instances API', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves constraints on GPU configs', async () => {
    const http = {
      get: vi.fn().mockResolvedValue({
        h200: {
          name: 'H200',
          description: 'NVIDIA H200 141GB SXM',
          configs: [
            {
              gpu_count: 8,
              cpu_cores: 192,
              memory_gb: 1536,
              storage_gb: 7680,
              regions: ['br'],
              constraints: { cpu_vendor: 'intel' },
            },
          ],
        },
      }),
    } as unknown as HTTPClient;

    const types = await new Instances(http).types(true);

    expect(types.h200.configs[0].constraints).toEqual({ cpu_vendor: 'intel' });
  });

  it.each([
    ['corrected spelling only', { interruptible: 1.5 }, 1.5],
    ['legacy spelling only', { interruptable: 2.5 }, 2.5],
    ['both spellings prefers corrected', { interruptible: 1.5, interruptable: 2.5 }, 1.5],
  ])('reads the interruptible listing price from %s', async (_label, wire, expected) => {
    const http = {
      get: vi.fn().mockImplementation((path: string) => {
        if (path === '/instances/pricing') return { h100_x1: { 'us-east-1': wire } };
        throw new Error(`unexpected path ${path}`);
      }),
    } as unknown as HTTPClient;

    const pricing = await new Instances(http).pricing(true);

    expect(pricing.h100_x1.tiers[0]).toEqual({ region: 'us-east-1', onDemand: null, interruptible: expected });
  });
});
