/** User-authored Room settings, independent of session opening or routing. */
export interface RoomPromptDraft {
  purpose?: string;
  style?: string;
  /** One rule per line, or the legacy list of rules. */
  rules?: string | readonly string[];
}

type RoomPromptInput =
  | (RoomPromptDraft & { prompt?: undefined })
  | { prompt: string; purpose?: undefined; style?: undefined; rules?: undefined };

// In Unicode mode a matched surrogate is necessarily unpaired.
export function checkRoomText(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || /[\0\ud800-\udfff]/u.test(value)) {
    throw new TypeError(`Invalid Room ${field}`);
  }
}

type Settings = { title?: unknown; prompt?: unknown; purpose?: unknown; style?: unknown; rules?: unknown; firstMessage?: unknown };

export function checkRoomSettings(options: Settings, mode: 'create' | 'patch' | 'draft' | 'read'): void {
  const { prompt, purpose, style, rules, title, firstMessage } = options;
  if (prompt !== undefined) checkRoomText(prompt, 'prompt');
  if (mode !== 'read' && prompt !== undefined && (purpose !== undefined || style !== undefined || rules !== undefined)) {
    throw new TypeError('Room prompt cannot be combined with purpose, style or rules');
  }
  if (title != null) checkRoomText(title, 'title');
  if (firstMessage != null) checkRoomText(firstMessage, 'firstMessage');
  for (const [field, value] of Object.entries({ purpose, style })) {
    if (value !== undefined && !(mode === 'patch' && value === null)) checkRoomText(value, field);
  }
  if (rules === undefined || (mode === 'patch' && rules === null)) return;
  if (mode === 'draft' && typeof rules === 'string') return checkRoomText(rules, 'rules');
  if (!Array.isArray(rules)) throw new TypeError('Invalid Room rules');
  for (const rule of rules) checkRoomText(rule, 'rule');
}

function lines(text: string): string[] {
  return text.split(/\r\n?|\n/);
}

/** Format guided fields for preview/save, or pass raw Markdown through verbatim. */
export function formatRoomPrompt(draft: RoomPromptInput): string {
  checkRoomSettings(draft, 'draft');
  if (draft.prompt !== undefined) return draft.prompt;
  const sections: string[] = [];
  for (const [heading, value] of [['Purpose', draft.purpose], ['Style', draft.style]] as const) {
    if (value?.trim()) sections.push(`## ${heading}\n${lines(value).join('\n')}`);
  }
  const rules = typeof draft.rules === 'string' ? [draft.rules] : draft.rules ?? [];
  const bullets = rules.flatMap(lines).filter(line => line.trim()).map(line => `- ${line}`);
  if (bullets.length) sections.push(`## Rules\n${bullets.join('\n')}`);
  return sections.join('\n\n');
}

/**
 * Reopen only the canonical guided subset. A literal heading identical to a
 * section separator is indistinguishable from that separator in Markdown;
 * only accept a split that reconstructs the exact original bytes.
 */
export function unrollRoomPrompt(prompt: string): { purpose: string; style: string; rules: string[] } | { prompt: string } {
  checkRoomText(prompt, 'prompt');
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
