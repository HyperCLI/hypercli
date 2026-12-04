/**
 * Exact send-to-history correlation for ACP v1 prompts.
 *
 * The client plants a namespaced `_meta` marker on each `session/prompt`
 * request; ACP v1 reserves `_meta` for exactly this (Extensibility:
 * implementations MUST NOT assume anything about the values). The backend
 * already persists the request params verbatim inside the user history row's
 * frame, so the marker survives to the row with no backend change.
 *
 * Correlation is the exact marker match, never a content comparison. Rows
 * persisted without the marker (older clients, older rows) are preserved
 * untouched and simply never correlate.
 */

export const SEND_CORRELATION_NAMESPACE = 'hypercli';
export const SEND_CORRELATION_KEY = 'send_id';

/** The `_meta` object to merge into `session/prompt` request params. */
export function sendCorrelationMeta(correlationId: string): { _meta: Record<string, unknown> } {
  return { _meta: { [SEND_CORRELATION_NAMESPACE]: { [SEND_CORRELATION_KEY]: correlationId } } };
}

/** The persisted user-row frame shape the correlation reads; history rows
 * carry the frame at full fidelity under `acp`. */
interface CorrelationRow {
  role: string;
  acp: Record<string, unknown>;
}

/**
 * Return the one user history row planted with this exact correlation id, or
 * undefined. Malformed or marker-less rows never match and are never filtered.
 */
export function correlateSendToHistory<M extends CorrelationRow>(
  messages: readonly M[],
  correlationId: string,
): M | undefined {
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const params = message.acp['params'] as
      | { _meta?: Record<string, unknown> }
      | undefined;
    const marker = params?._meta?.[SEND_CORRELATION_NAMESPACE] as
      | Record<string, unknown>
      | undefined;
    if (marker?.[SEND_CORRELATION_KEY] === correlationId) return message;
  }
  return undefined;
}
