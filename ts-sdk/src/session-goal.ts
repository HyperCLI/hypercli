import type { LegRecord } from './private/leg.js';

/** The envelope is opaque outside the private-session key holder. */
export type SessionObjective = string | { leg: LegRecord; ciphertext: string };

export interface SessionGoal {
  sessionId: string;
  goal: SessionObjective | null;
  goalActive: boolean;
  private: boolean;
  stale: boolean;
  canEdit: boolean;
}

export function sessionGoalFromWire(sessionId: string, value: unknown): SessionGoal {
  const x = value as SessionGoal;
  if (!x || x.sessionId !== sessionId || typeof x.private !== 'boolean' || typeof x.stale !== 'boolean'
    || typeof x.goalActive !== 'boolean' || typeof x.canEdit !== 'boolean'
    || (x.stale && x.goal !== null) || (x.goal === null && x.goalActive)
    || (x.goal !== null && (x.private ? !x.goal || typeof x.goal !== 'object'
      || !x.goal.leg || typeof x.goal.ciphertext !== 'string' : typeof x.goal !== 'string'))) {
    throw new Error('Invalid conversation goal');
  }
  const { goal, goalActive, canEdit, stale, private: encrypted } = x;
  return { sessionId, goal, goalActive, canEdit, stale, private: encrypted };
}

export type GoalCommand = { action: 'set'; objective: string }
  | { action: 'show' | 'clear' | 'pause' | 'resume' | 'stop' };

/** Call only for direct human composer input. Never parse history or agent output. */
export function parseGoalCommand(text: string): GoalCommand | undefined {
  // A quoted or indented slash is ordinary user text.
  const line = text.trimEnd();
  if (line === '/stop') return { action: 'stop' };
  const match = /^\/goal(?:\s+([\s\S]+))?$/.exec(line);
  if (!match) return;
  const objective = match[1];
  if (!objective) return { action: 'show' };
  // OpenCode recognizes controls after removing one matching quote pair.
  // Keep the original argument intact for genuine setters.
  const quotes: Record<string, string> = { '"': '"', "'": "'", '“': '”', '‘': '’' };
  const token = objective.length >= 2 && quotes[objective[0]] === objective.at(-1)
    ? objective.slice(1, -1).trim() : objective;
  const action = token.toLowerCase();
  if (!action) return { action: 'show' };
  if (action === 'clear' || action === 'pause' || action === 'resume') return { action };
  if (objective.length > 4000 || objective.includes('\0')) throw new Error('A goal can contain up to 4000 UTF-16 units and no NUL.');
  return { action: 'set', objective };
}

/** A clear or pause need not open the private envelope. */
export async function goalChange(current: SessionGoal, command: GoalCommand,
  seal: (objective: string) => Promise<Exclude<SessionObjective, string>>,
  open?: (record: Exclude<SessionObjective, string>) => string | Promise<string>) {
  if (command.action === 'show') return;
  if (!current.canEdit) throw new Error('Only the DM owner or a Room owner or admin can change this goal.');
  if (command.action === 'clear' || command.action === 'stop') return { goal: null, active: false };
  if (command.action === 'set') return {
    goal: current.private ? await seal(command.objective) : command.objective, active: true,
  };
  if (current.goal === null) throw new Error('Set a goal first.');
  if (command.action === 'resume' && current.private) {
    if (!open || typeof current.goal === 'string' || !await open(current.goal)) {
      throw new Error('Verify the private goal before resuming.');
    }
  }
  return { goal: current.goal, active: command.action === 'resume' };
}
