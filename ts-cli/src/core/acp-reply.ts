/** Text of one ACP content block (or block array); non-text blocks fold to ''. */
export function acpContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(acpContentText).join('');
  if (content && typeof content === 'object') {
    const block = content as { type?: unknown; text?: unknown };
    if (block.type === 'text' && typeof block.text === 'string') return block.text;
  }
  return '';
}

/** Resume may notify during connect. A fresh ID is known only after session/new returns. */
export function plaintextReply(selected: string | null | undefined, deliver: (text: string) => void) {
  let early: { sessionId: string; text: string }[] | undefined;
  return {
    onUpdate({ sessionId, update }: { sessionId: string; update: { sessionUpdate?: string; content?: unknown } }) {
      if (typeof sessionId !== 'string' || !sessionId.trim() || (!early && sessionId !== selected)) return;
      if (update?.sessionUpdate !== 'agent_message_chunk') return;
      const text = acpContentText(update.content);
      if (!text) return;
      if (early) early.push({ sessionId, text });
      else deliver(text);
    },
    beginNew() {
      early = [];
    },
    confirm(id: string) {
      if (!early) return;
      selected = id;
      const buffered = early;
      early = undefined;
      for (const chunk of buffered) {
        if (chunk.sessionId === selected) deliver(chunk.text);
      }
    },
    finish() {
      selected = undefined;
      early = undefined;
    },
  };
}
