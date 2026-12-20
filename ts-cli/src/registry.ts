/**
 * Command registry. To add a group: one import + one entry in GROUPS.
 *
 * Each module under src/commands/ exports { name, summary, usage, run } —
 * run(ctx, args) is the entry point (see core/types.ts for the ctx contract).
 */

import * as agents from './commands/agents.js';
import agent from './commands/agent.js';
import * as acp from './commands/acp.js';
import * as configure from './commands/configure.js';
import * as files from './commands/files.js';
import * as workspaces from './commands/workspaces.js';
import * as flow from './commands/flow.js';
import * as host from './commands/host.js';
import * as integrations from './commands/integrations.js';
import * as credentials from './commands/credentials.js';
import * as privateKeys from './commands/private-keys.js';
import * as jobs from './commands/jobs.js';
import * as me from './commands/me.js';
import * as memory from './commands/memory.js';
import persona from './commands/persona.js';
import * as routines from './commands/routines.js';
import * as topup from './commands/topup.js';
import * as webhooks from './commands/webhooks.js';
import * as rooms from './commands/rooms.js';
import role from './commands/role.js';
import soul from './commands/soul.js';
import user from './commands/user.js';
import * as skills from './commands/skills.js';
import * as voice from './commands/voice.js';
import * as websearch from './commands/websearch.js';
import type { CommandGroup } from './core/types.js';

export const GROUPS: readonly CommandGroup[] = [
  acp,
  me,
  role,
  soul,
  user,
  persona,
  memory,
  configure,
  skills,
  agents,
  host,
  agent,
  routines,
  webhooks,
  rooms,
  jobs,
  flow,
  files,
  workspaces,
  integrations,
  credentials,
  privateKeys,
  voice,
  websearch,
  topup,
];

export const REGISTRY: ReadonlyMap<string, CommandGroup> = new Map(
  GROUPS.map((g) => [g.name, g]),
);

export function findGroup(name: string): CommandGroup | undefined {
  return REGISTRY.get(name);
}
