/** A Runner target stays self-hosted even before a specific Runner is assigned. */
export function isHostedAgent(agent: { runner?: object | null }): boolean {
  return agent.runner === null || agent.runner === undefined;
}
