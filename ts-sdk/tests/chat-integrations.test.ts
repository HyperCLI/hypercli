import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { buildChatIntegrationConfig, normalizeSlackRelayBaseUrl, type ChatIntegration } from '../src/index.js';
import * as browser from '../src/browser.js';

it('exports the same chat configuration builder for Node and browser clients', () => {
  expect(browser.buildChatIntegrationConfig).toBe(buildChatIntegrationConfig);
});

it('normalizes Slack relay aliases and rejects non-HTTP URLs', () => {
  expect(normalizeSlackRelayBaseUrl(' https://api.agents.hypercli.com/agents?q=1#test ')).toBe('https://api.hypercli.com');
  expect(normalizeSlackRelayBaseUrl('https://api.agents.dev.hypercli.com/')).toBe('https://api.dev.hypercli.com');
  expect(normalizeSlackRelayBaseUrl('http://localhost:9000/path')).toBe('http://localhost:9000');
  expect(() => normalizeSlackRelayBaseUrl('ftp://example.com')).toThrow('http or https');
});

const fixtures = JSON.parse(readFileSync(new URL('../../rs-sdk/tests/fixtures/chat-integrations.json', import.meta.url), 'utf8'));
for (const axis of ['urlAuthorities', 'urlPaths']) {
  for (const integration of ['buzz', 'teams', 'telegram'] as const) {
    for (const valid of [true, false]) {
      for (const value of fixtures[axis][valid ? 'valid' : 'invalid']) {
        it(`${integration} ${axis} ${JSON.stringify(value)} valid=${valid}`, () => {
          const template = fixtures.valid.find((test: any) => test.integration === integration
            && (integration !== 'telegram' || test.values.TELEGRAM_MODE === 'webhook'));
          const values = { ...template.values };
          const url = `${integration === 'buzz' ? 'wss' : 'https'}://${axis === 'urlAuthorities' ? `${value}/` : `example.com${value}`}`;
          values[integration === 'buzz' ? 'BUZZ_RELAY_URL' : integration === 'teams' ? 'TEAMS_TRUSTED_SERVICE_BASES' : 'TELEGRAM_WEBHOOK_URL']
            = integration === 'teams' ? JSON.stringify([url]) : url;
          if (valid && (integration !== 'teams' || url.endsWith('/'))) expect(() => buildChatIntegrationConfig(integration, values)).not.toThrow();
          else expect(() => buildChatIntegrationConfig(integration, values)).toThrow();
        });
      }
    }
  }
}
for (const test of fixtures.valid) {
  it(test.name, () => {
    const input = structuredClone(test.values);
    expect(buildChatIntegrationConfig(test.integration, input)).toEqual(test.expected);
    expect(input).toEqual(test.values);
  });
}
for (const test of fixtures.invalid) {
  it(test.name, () => {
    expect(() => buildChatIntegrationConfig(test.integration as ChatIntegration, test.values)).toThrow();
    try { buildChatIntegrationConfig(test.integration, test.values); }
    catch (error) { expect(String(error)).not.toContain('synthetic-private'); }
  });
}
