import { UsageError } from './errors.js';

// Keep every occurrence: parseArgs would otherwise silently use the last ID.
export const sessionIdOptions = {
  id: { type: 'string', multiple: true },
  'session-id': { type: 'string', multiple: true },
} as const;

export const sessionUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Explicit product session IDs override the worker binding, never each other. */
export function resolveSessionId(values: Record<string, unknown>, positional?: string): string {
  const ids = [
    ...(values.id as string[] | undefined ?? []),
    ...(values['session-id'] as string[] | undefined ?? []),
  ];
  if (positional !== undefined) ids.push(positional);
  if (!ids.length && process.env.HYPER_SESSION_ID) ids.push(process.env.HYPER_SESSION_ID);
  if (!ids.length) throw new UsageError('A session UUID is required: pass --id SESSION_ID or set HYPER_SESSION_ID');
  if (ids.some(id => !sessionUuid.test(id))) throw new UsageError('Invalid session UUID');
  const canonical = ids[0].toLowerCase();
  if (ids.some(id => id.toLowerCase() !== canonical)) throw new UsageError('Conflicting session IDs');
  return canonical;
}
