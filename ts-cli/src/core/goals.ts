import { goalChange, type GoalCommand, type HyperCLI } from '@hypercli.com/sdk';
import { loadNextSenderIdx, saveNextSenderIdx, type PrivateChatLane } from './private-sessions.js';
import { CliError } from './errors.js';

/** Direct user input only. Output reports the durable state, never native completion. */
export async function conversationGoal(client: HyperCLI, sessionId: string, command: GoalCommand,
  lane?: PrivateChatLane, room = false) {
  const current = room ? await client.sessions.getRoomGoal(sessionId) : await client.sessions.getSessionGoal(sessionId);
  if (current.private !== !!lane) throw new CliError('Conversation privacy changed. Reopen this session.');
  const change = await goalChange(current, command, async objective => {
    if (!lane) throw new CliError('Unlock this private conversation first.');
    const idx = loadNextSenderIdx(sessionId, lane.epoch);
    saveNextSenderIdx(sessionId, lane.epoch, idx + 1);
    return lane.sealGoal(objective, idx);
  }, lane && (record => lane.openGoal(record)));
  let result = current;
  if (change) {
    const write = room ? client.sessions.setRoomGoal.bind(client.sessions) : client.sessions.setSessionGoal.bind(client.sessions);
    result = command.action === 'set'
      ? await write(sessionId, change.goal, change.active)
      : await write(sessionId, change.goal, change.active, current);
  }
  const text = result.goal && typeof result.goal !== 'string' ? lane?.openGoal(result.goal) : result.goal;
  const status = result.stale ? 'stale' : !text ? 'unset' : result.goalActive ? 'active' : 'paused';
  return { payload: { session_id: sessionId, goal: text ?? null, status },
    label: `Conversation goal (${status})${text ? ' ' + text : ''}` };
}
