/** User-authored Room settings, independent of session opening or routing. */
export interface RoomPromptDraft {
  purpose?: string;
  style?: string;
  /** One rule per line, or the legacy list of rules. */
  rules?: string | readonly string[];
}

function lines(text: string): string[] {
  return text.split(/\r\n?|\n/);
}

/** Format guided fields for preview/save, or pass raw Markdown through verbatim. */
export function formatRoomPrompt(draft: RoomPromptDraft | { prompt: string }): string {
  if ('prompt' in draft) return draft.prompt;
  const sections: string[] = [];
  for (const [heading, value] of [['Purpose', draft.purpose], ['Style', draft.style]] as const) {
    if (value?.trim()) sections.push(`## ${heading}\n${lines(value).join('\n')}`);
  }
  const rules = typeof draft.rules === 'string' ? [draft.rules] : draft.rules ?? [];
  const bullets = rules.flatMap(lines).filter(line => line.trim()).map(line => `- ${line}`);
  if (bullets.length) sections.push(`## Rules\n${bullets.join('\n')}`);
  return sections.join('\n\n');
}

/** Reopen only the canonical guided subset. Never rewrite an unfamiliar document. */
export function unrollRoomPrompt(prompt: string): { purpose: string; style: string; rules: string[] } | { prompt: string } {
  const raw = { prompt };
  const draft = { purpose: '', style: '', rules: [] as string[] };
  if (!prompt) return draft;
  if (prompt.includes('\r') || prompt.endsWith('\n')) return raw;

  const headings = ['## Purpose', '## Style', '## Rules'];
  let previous = -1;
  for (const section of prompt.split(/\n\n(?=## )/)) {
    const [heading, ...body] = section.split('\n');
    const index = headings.indexOf(heading);
    if (index <= previous || body.some(line => /^\s*(?:#{1,6}(?:\s|$)|```|~~~)/.test(line))) return raw;
    previous = index;
    if (heading === '## Rules') {
      if (!body.every(line => line.startsWith('- '))) return raw;
      draft.rules = body.map(line => line.slice(2));
    } else {
      draft[heading === '## Purpose' ? 'purpose' : 'style'] = body.join('\n');
    }
  }
  return formatRoomPrompt(draft) === prompt ? draft : raw;
}
