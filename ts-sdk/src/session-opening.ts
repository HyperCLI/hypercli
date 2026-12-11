/** The single approved product correlation extension; all other ACP behavior stays vanilla. */
import { randomUUID } from 'node:crypto';
import { APP_VERSION } from './version.js';

export const SESSION_OPENING_META_KEY = 'com.hypercli/session-opening';

export interface SessionOpeningMetadata {
  app: 'hypercli';
  /** App release version, not an extension-schema version. */
  version: string;
  requestId: string;
  agentId: string;
  /** Placement observed for this opening: runner-backed or hosted. */
  runner: boolean;
}

export type SessionOpeningMeta = {
  _meta: { [SESSION_OPENING_META_KEY]: SessionOpeningMetadata };
};

const FIELDS = new Set(['app', 'version', 'requestId', 'agentId', 'runner']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function validMetadata(value: unknown): SessionOpeningMetadata | undefined {
  const record = object(value);
  if (!record || Object.keys(record).length !== FIELDS.size || !Object.keys(record).every(key => FIELDS.has(key))) return;
  if (record.app !== 'hypercli' || typeof record.version !== 'string' || !record.version.trim() || record.version.length > 128
      || typeof record.agentId !== 'string' || !record.agentId.trim() || record.agentId.length > 128
      || typeof record.requestId !== 'string' || !UUID.test(record.requestId) || typeof record.runner !== 'boolean') return;
  return { app: 'hypercli', version: record.version, requestId: record.requestId, agentId: record.agentId, runner: record.runner };
}

/** Allocate correlation for one deliberate fresh-DM opening; reuse it on new and its prompt. */
export function createSessionOpeningMetadata(options: {
  agentId: string;
  runner: boolean;
  version?: string;
  requestId?: string;
}): SessionOpeningMetadata {
  const metadata = validMetadata({
    app: 'hypercli',
    version: options.version ?? APP_VERSION,
    requestId: options.requestId ?? randomUUID(),
    agentId: options.agentId,
    runner: options.runner,
  });
  if (!metadata) throw new TypeError('Invalid session opening metadata');
  return metadata;
}

/** Construct the approved ACP metadata; arbitrary prompt content or extra fields are refused. */
export function sessionOpeningMeta(opening: SessionOpeningMetadata): SessionOpeningMeta {
  const metadata = validMetadata(opening);
  if (!metadata) throw new TypeError('Invalid session opening metadata');
  return { _meta: { [SESSION_OPENING_META_KEY]: metadata } };
}

/** Read provenance from retained request params; invalid or unrelated metadata has no meaning. */
export function sessionOpeningOf(params: unknown): SessionOpeningMetadata | undefined {
  const meta = object(object(params)?._meta);
  return validMetadata(meta?.[SESSION_OPENING_META_KEY]);
}
