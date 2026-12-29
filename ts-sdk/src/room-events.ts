const roomEventTypes = ['room_epoch', 'room_kickoff', 'room_turn_admitted', 'room_turn_rejected',
  'room_turn_completed', 'room_participant_added', 'room_attachment'] as const;

export interface RoomEvent {
  seq: number;
  type: typeof roomEventTypes[number];
  phase: 'admission' | 'publication' | null;
  attempt_id: string | null;
  epoch_id: string | null;
  agent_id: string | null;
  trigger_message_id: string | null;
  turn_ordinal: number | null;
  code: string | null;
  message: string | null;
  usage_total: number | null;
  actor_id: string | null;
  user_id: string | null;
  created_at: string;
}

/** The same public evidence rows arrive in history and on synchronized turns. */
export function checkedEvent(event: RoomEvent): RoomEvent {
  if (!event || !Number.isSafeInteger(event.seq) || event.seq < 1 || !roomEventTypes.includes(event.type) ||
      ![null, 'admission', 'publication'].includes(event.phase) ||
      ![event.attempt_id, event.epoch_id, event.agent_id, event.trigger_message_id, event.code,
        event.message, event.actor_id, event.user_id].every(v => v === null || typeof v === 'string') ||
      ![event.turn_ordinal, event.usage_total].every(v => v === null || Number.isSafeInteger(v)) ||
      typeof event.created_at !== 'string' || !event.created_at.trim()) throw new TypeError('Invalid room event');
  return event;
}
