// In Unicode mode a matched surrogate is necessarily unpaired.
export function checkRoomText(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || /[\0\ud800-\udfff]/u.test(value)) {
    throw new TypeError(`Invalid Room ${field}`);
  }
}

type Settings = { title?: unknown; prompt?: unknown; purpose?: unknown; style?: unknown; rules?: unknown; firstMessage?: unknown };

export function checkRoomSettings(options: Settings, mode: 'create' | 'patch' | 'read'): void {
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
  if (!Array.isArray(rules)) throw new TypeError('Invalid Room rules');
  for (const rule of rules) checkRoomText(rule, 'rule');
}
