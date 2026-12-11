import { afterEach, expect, it, vi } from 'vitest';
import { APP_VERSION } from '../src/version.js';
import {
  createSessionOpeningMetadata,
  SESSION_OPENING_META_KEY,
  sessionOpeningMeta,
  sessionOpeningOf,
} from '../src/session-opening.js';

const requestId = '123e4567-e89b-42d3-a456-426614174000';

afterEach(() => vi.unstubAllGlobals());

it('constructs and reads only the approved session-opening record', () => {
  const opening = createSessionOpeningMetadata({ agentId: 'agent-1', runner: true, version: '1.2.3', requestId });
  expect(opening).toEqual({ app: 'hypercli', version: '1.2.3', requestId, agentId: 'agent-1', runner: true });
  const params = sessionOpeningMeta(opening);
  expect(params).toEqual({ _meta: { [SESSION_OPENING_META_KEY]: opening } });
  expect(sessionOpeningOf(params)).toEqual(opening);
});

it('uses the committed app release and a fresh UUID by default', () => {
  const first = createSessionOpeningMetadata({ agentId: 'agent-1', runner: false });
  const second = createSessionOpeningMetadata({ agentId: 'agent-1', runner: false });
  expect(first.version).toBe(APP_VERSION);
  expect(first.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  expect(second.requestId).not.toBe(first.requestId);
  expect(first).not.toHaveProperty('createdAt');
});

it('uses Node crypto when the global WebCrypto object is absent (Node 18 module shape)', () => {
  vi.stubGlobal('crypto', undefined);
  const opening = createSessionOpeningMetadata({ agentId: 'agent-1', runner: false });
  expect(opening.requestId).toMatch(/^[0-9a-f-]{36}$/i);
});

it.each([
  null,
  'opening',
  [],
  {},
  { app: 'other', version: '1', requestId, agentId: 'a', runner: true },
  { app: 'hypercli', version: '', requestId, agentId: 'a', runner: true },
  { app: 'hypercli', version: '1', requestId: 'not-a-uuid', agentId: 'a', runner: true },
  { app: 'hypercli', version: '1', requestId, agentId: '', runner: true },
  { app: 'hypercli', version: '1', requestId, agentId: 'a', runner: 'yes' },
  { app: 'hypercli', version: '1', requestId, agentId: 'a', runner: true, prompt: 'hidden instruction' },
])('does not recognize malformed or over-broad metadata: %j', value => {
  expect(sessionOpeningOf({ _meta: { [SESSION_OPENING_META_KEY]: value } })).toBeUndefined();
  expect(() => sessionOpeningMeta(value as never)).toThrow('Invalid session opening metadata');
});

it('leaves unrelated ACP metadata and ordinary request params untouched', () => {
  expect(sessionOpeningOf({ _meta: { traceparent: '00-trace-01' } })).toBeUndefined();
  expect(sessionOpeningOf({ prompt: [{ type: 'text', text: 'Session opened. There is no user request yet.' }] })).toBeUndefined();
  expect(sessionOpeningOf(null)).toBeUndefined();
});
