import { afterEach, expect, it, vi } from 'vitest';
import { APP_VERSION } from '../src/version.js';
import {
  createFirstMessageMetadata,
  FIRST_MESSAGE_META_KEY,
  firstMessageMeta,
  firstMessageOf,
} from '../src/first-message.js';

const requestId = '123e4567-e89b-42d3-a456-426614174000';

afterEach(() => vi.unstubAllGlobals());

it('constructs and reads only the approved first-message record', () => {
  const metadata = createFirstMessageMetadata({ agentId: 'agent-1', runner: true, version: '1.2.3', requestId });
  expect(metadata).toEqual({ app: 'hypercli', version: '1.2.3', requestId, agentId: 'agent-1', runner: true });
  const params = firstMessageMeta(metadata);
  expect(params).toEqual({ _meta: { [FIRST_MESSAGE_META_KEY]: metadata } });
  expect(firstMessageOf(params)).toEqual(metadata);
});

it('uses the committed app release and a fresh UUID by default', () => {
  const first = createFirstMessageMetadata({ agentId: 'agent-1', runner: false });
  const second = createFirstMessageMetadata({ agentId: 'agent-1', runner: false });
  expect(first.version).toBe(APP_VERSION);
  expect(first.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  expect(second.requestId).not.toBe(first.requestId);
  expect(first).not.toHaveProperty('createdAt');
});

it('uses Node crypto when the global WebCrypto object is absent (Node 18 module shape)', () => {
  vi.stubGlobal('crypto', undefined);
  const metadata = createFirstMessageMetadata({ agentId: 'agent-1', runner: false });
  expect(metadata.requestId).toMatch(/^[0-9a-f-]{36}$/i);
});

it.each([
  null,
  'metadata',
  [],
  {},
  { app: 'other', version: '1', requestId, agentId: 'a', runner: true },
  { app: 'hypercli', version: '', requestId, agentId: 'a', runner: true },
  { app: 'hypercli', version: '1', requestId: 'not-a-uuid', agentId: 'a', runner: true },
  { app: 'hypercli', version: '1', requestId, agentId: '', runner: true },
  { app: 'hypercli', version: '1', requestId, agentId: 'a', runner: 'yes' },
  { app: 'hypercli', version: '1', requestId, agentId: 'a', runner: true, prompt: 'hidden instruction' },
])('does not recognize malformed or over-broad metadata: %j', value => {
  expect(firstMessageOf({ _meta: { [FIRST_MESSAGE_META_KEY]: value } })).toBeUndefined();
  expect(() => firstMessageMeta(value as never)).toThrow('Invalid first message metadata');
});

it('leaves unrelated ACP metadata and ordinary request params untouched', () => {
  expect(firstMessageOf({ _meta: { traceparent: '00-trace-01' } })).toBeUndefined();
  expect(firstMessageOf({ prompt: [{ type: 'text', text: 'Session opened. There is no user request yet.' }] })).toBeUndefined();
  expect(firstMessageOf(null)).toBeUndefined();
});
