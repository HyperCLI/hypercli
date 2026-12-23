type Binding = { kind?: unknown; agent_id?: unknown; runner_id?: unknown; p0?: unknown };

/** Structural provenance only. Session eligibility and key activity are checked separately. */
export function agentKey(row: Binding): boolean {
  return row.kind === 'agent' && typeof row.agent_id === 'string' &&
    /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(row.agent_id) &&
    row.runner_id === null && row.p0 === false;
}

export function validAgentBinding(row: Binding): boolean {
  return row.kind === 'agent' ? agentKey(row) : row.agent_id == null;
}
