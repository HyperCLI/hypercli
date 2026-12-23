/** The single approved product correlation extension; all other ACP behavior stays vanilla. */
import { randomUUID } from 'node:crypto';
import { APP_VERSION } from './version.js';

export const FIRST_MESSAGE_META_KEY = 'com.hypercli/session-opening';

export interface FirstMessageMetadata {
  app: 'hypercli';
  /** App release version, not an extension-schema version. */
  version: string;
  requestId: string;
  agentId: string;
  /** Placement observed for this first message: runner-backed or hosted. */
  runner: boolean;
}

export type FirstMessageMeta = {
  _meta: { [FIRST_MESSAGE_META_KEY]: FirstMessageMetadata };
};

const FIELDS = new Set(['app', 'version', 'requestId', 'agentId', 'runner']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function validMetadata(value: unknown): FirstMessageMetadata | undefined {
  const record = object(value);
  if (!record || Object.keys(record).length !== FIELDS.size || !Object.keys(record).every(key => FIELDS.has(key))) return;
  if (record.app !== 'hypercli' || typeof record.version !== 'string' || !record.version.trim() || record.version.length > 128
      || typeof record.agentId !== 'string' || !record.agentId.trim() || record.agentId.length > 128
      || typeof record.requestId !== 'string' || !UUID.test(record.requestId) || typeof record.runner !== 'boolean') return;
  return { app: 'hypercli', version: record.version, requestId: record.requestId, agentId: record.agentId, runner: record.runner };
}

/** Allocate correlation for one deliberate fresh-DM first message; reuse it on new and its prompt. */
export function createFirstMessageMetadata(options: {
  agentId: string;
  runner: boolean;
  version?: string;
  requestId?: string;
}): FirstMessageMetadata {
  const metadata = validMetadata({
    app: 'hypercli',
    version: options.version ?? APP_VERSION,
    requestId: options.requestId ?? randomUUID(),
    agentId: options.agentId,
    runner: options.runner,
  });
  if (!metadata) throw new TypeError('Invalid first message metadata');
  return metadata;
}

/** Construct the approved ACP metadata; arbitrary prompt content or extra fields are refused. */
export function firstMessageMeta(value: FirstMessageMetadata): FirstMessageMeta {
  const metadata = validMetadata(value);
  if (!metadata) throw new TypeError('Invalid first message metadata');
  return { _meta: { [FIRST_MESSAGE_META_KEY]: metadata } };
}

/** Read provenance from retained request params; invalid or unrelated metadata has no meaning. */
export function firstMessageOf(params: unknown): FirstMessageMetadata | undefined {
  const meta = object(object(params)?._meta);
  return validMetadata(meta?.[FIRST_MESSAGE_META_KEY]);
}
