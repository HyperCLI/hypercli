import { describe, expect, it } from 'vitest';
import { correlateSendToHistory, sendCorrelationMeta, SEND_CORRELATION_KEY, SEND_CORRELATION_NAMESPACE } from '../src/send-correlation.js';
import type { AcpSessionMessage } from '../src/sessions.js';

/**
 * Rows shaped exactly like the backend's persisted user history rows
 * (session_store.py: acp = frame; acp_sessions.py: user frames embed
 * "params": deepcopy(params) of the session/prompt request).
 */
function userRow(sendId?: string, text = 'same text', seq = 1): AcpSessionMessage {
  const frame: Record<string, unknown> = {
    type: 'user_message',
    protocolVersion: 1,
    blocks: [{ type: 'text', text }],
  };
  if (sendId !== undefined) {
    frame.params = { sessionId: 's', prompt: [{ type: 'text', text }], _meta: { [SEND_CORRELATION_NAMESPACE]: { [SEND_CORRELATION_KEY]: sendId } } };
  }
  return {
    sessionId: 's', seq, role: 'user', acp: frame,
    stopReason: null, createdAt: null, deliveredAt: null, completedAt: null,
    participantKind: 'user', participantId: null,
  };
}

function assistantRow(text = 'same text', seq = 2): AcpSessionMessage {
  return {
    sessionId: 's', seq, role: 'assistant',
    acp: { type: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } },
    stopReason: 'end_turn', createdAt: null, deliveredAt: null, completedAt: null,
    participantKind: 'agent', participantId: 'agent',
  };
}

describe('sendCorrelationMeta', () => {
  it('builds the namespaced _meta marker', () => {
    expect(sendCorrelationMeta('send-1')).toEqual({ _meta: { hypercli: { send_id: 'send-1' } } });
  });
});

describe('correlateSendToHistory', () => {
  it('returns the exact row planted with the correlation id', () => {
    const old = userRow(undefined, 'hello', 1);
    const mine = userRow('send-1', 'hello again', 2);
    expect(correlateSendToHistory([old, mine], 'send-1')).toBe(mine);
  });

  it('never matches a marker-less older row, whatever its content', () => {
    const old = userRow(undefined, 'hello');
    expect(correlateSendToHistory([old], 'send-1')).toBeUndefined();
  });

  it('matches only the exact id when two rows carry different markers', () => {
    const first = userRow('send-1', 'same text', 1);
    const second = userRow('send-2', 'same text', 2);
    expect(correlateSendToHistory([first, second], 'send-2')).toBe(second);
    expect(correlateSendToHistory([first, second], 'send-1')).toBe(first);
    expect(correlateSendToHistory([first, second], 'send-3')).toBeUndefined();
  });

  it('ignores identical content and only trusts the marker', () => {
    // Identical text and blocks: correlation must never dedupe or match by
    // content, only by the planted marker.
    const a = userRow('send-1', 'identical', 1);
    const b = userRow('send-2', 'identical', 2);
    expect(correlateSendToHistory([a, b], 'send-2')).toBe(b);
  });

  it('ignores assistant rows and malformed frames without throwing', () => {
    const assistant = assistantRow();
    const malformed = { sessionId: 's', seq: 3, role: 'user', acp: 'not an object' } as unknown as AcpSessionMessage;
    const marked = userRow('send-1', 'hi', 4);
    expect(correlateSendToHistory([assistant, malformed, marked], 'send-1')).toBe(marked);
    expect(correlateSendToHistory([assistant, malformed], 'send-1')).toBeUndefined();
  });

  it('does not mutate or filter the page it reads', () => {
    const rows = [userRow(undefined), userRow('send-1', 'x', 2)];
    const snapshot = [...rows];
    correlateSendToHistory(rows, 'send-1');
    expect(rows).toEqual(snapshot);
  });
});
