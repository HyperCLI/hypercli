const timestamp = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/;

export function isKeychainTimestamp(value: unknown, timezone: 'required' | 'optional'): value is string {
  if (typeof value !== 'string') return false;
  const match = timestamp.exec(value);
  if (!match || (timezone === 'required' && !match[1])) return false;
  // Date.parse rolls February 30 into March. Check the wire date before applying the offset.
  return Number.isFinite(Date.parse(value)) &&
    new Date(value.slice(0, 10)).getUTCDate() === Number(value.slice(8, 10));
}
