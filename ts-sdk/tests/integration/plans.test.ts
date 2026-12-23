import { expect, it } from 'vitest';
import { HyperCLI } from '../../src/client.js';

it('should list plans on the live API', async () => {
  const client = new HyperCLI({ apiKey: 'hyper_api_test_key' });
  const plans = await client.agent.plans();

  expect(Array.isArray(plans)).toBe(true);
  expect(plans.length).toBeGreaterThan(0);
  expect(plans[0]).toHaveProperty('id');
  expect(plans[0]).toHaveProperty('name');
});
