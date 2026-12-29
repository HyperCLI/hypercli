/**
 * Room-child model-selector helpers (mono docs/ARCHITECTURE.md, "Native ACP
 * boundary"): a room child serves the standard attachment surface over the
 * managed `/ws/acp` lane — `session/resume` hydrates its live config catalog
 * and `session/set_config_option` carries the model switch — while its turns
 * belong to the room path alone: the Backend refuses `session/prompt`,
 * `session/close` and `session/cancel` for room children with a `-32602`
 * request error, which surfaces here honestly as a
 * `CodingAgentAcpRequestError` and never recycles the connection.
 *
 * The helpers compose the existing `CodingAgentAcpClient` primitives over the
 * caller's pooled per-agent connection and add no wire methods, no new
 * protocol surface — vanilla ACP v1 only. The read helper uses the session
 * detail's persisted `native_config` instead of the live catalog, so it also
 * answers for disconnected legs.
 */
import type * as acp from '@agentclientprotocol/sdk';
import type { CodingAgentAcpClient } from './acp.js';
import type { AcpSessionNativeConfig, SessionsAPI } from './sessions.js';

/**
 * Resume a room child's session to hydrate its live config catalog.
 *
 * Wraps the pooled client's `resumeSession` for the room context: the response
 * carries the native `configOptions`, and the client's
 * `sessionConfigOptions(roomSessionId)` serves the hydrated catalog to a later
 * `setRoomModel`. No options are composed here; the client resolves the
 * original cwd through its existing connect/setup wiring.
 */
export async function resumeRoomSession(client: CodingAgentAcpClient, roomSessionId: string): Promise<acp.ResumeSessionResponse> {
  return client.resumeSession(roomSessionId);
}

/**
 * Set a model config option on a room child's session.
 *
 * Targets the hydrated catalog's `model`-category option — hydrate first with
 * {@link resumeRoomSession} — and returns the full current catalog from the
 * setter's response. Without a hydrated catalog this refuses honestly with
 * `CodingAgentAcpUnavailableError` and issues no wire frame.
 */
export async function setRoomModel(client: CodingAgentAcpClient, roomSessionId: string, modelId: string): Promise<acp.SessionConfigOption[]> {
  return (await client.setModel(roomSessionId, modelId)).configOptions;
}

/**
 * Get the current native-confirmed model for a room child (from the session
 * detail's persisted `native_config`, not the live catalog).
 *
 * Reads the room child's platform session detail and returns the named agent
 * leg's native-confirmed model value, or null while the leg has no native
 * evidence. `agentId` is the leg's participant id (the room roster's agent
 * id); omit it only for a single-agent child — a multi-agent child must name
 * its leg.
 */
export async function getRoomModel(sessions: Pick<SessionsAPI, 'getSession'> & Partial<Pick<SessionsAPI, 'getRoomSessionDetail'>>, roomSessionId: string, agentId?: string): Promise<string | null> {
  const { participants } = await (sessions.getRoomSessionDetail
    ? sessions.getRoomSessionDetail(roomSessionId) : sessions.getSession(roomSessionId));
  const legs = participants.filter(participant => participant.kind === 'agent');
  if (agentId !== undefined) {
    const leg = legs.find(participant => participant.participantId === agentId);
    if (!leg) throw new TypeError(`No agent participant ${agentId} on session ${roomSessionId}`);
    return roomModelValue(leg.nativeConfig);
  }
  if (legs.length > 1) throw new TypeError('Name the agent: this room child has several agent legs');
  return legs.length === 1 ? roomModelValue(legs[0].nativeConfig) : null;
}

/** The native-confirmed model option's current value; null until native evidence exists. */
function roomModelValue(config: AcpSessionNativeConfig | null): string | null {
  const option = config?.configOptions?.find(option => option.category === 'model');
  const value = option?.currentValue;
  return typeof value === 'string' && value ? value : null;
}
