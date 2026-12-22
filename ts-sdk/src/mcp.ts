import type { McpServer } from '@agentclientprotocol/sdk';

/** Serialize explicit selections for storage in the existing launch setting. */
export function buildAdditionalMcpEnv(...groups: readonly McpServer[][]): Record<string, string> {
  return { HYPER_ADDITIONAL_MCP_SERVERS: JSON.stringify(groups.flat()) };
}
