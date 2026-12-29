import {
  SubagentError, type SubagentEvent, type SubagentReadResult, type SubagentRow,
  type SubagentRun, type SubagentTailResult, type SubagentUpdate,
} from './subagent-wire.js';

function resync(): never { throw new SubagentError('resync_required'); }

// JSON object key order is immaterial when comparing overlapping pages.
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  return Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && same(v, (b as Record<string, unknown>)[k]));
}

function fold(base: SubagentRow | undefined, row: SubagentRow): SubagentUpdate {
  const prev = base?.acp.params.update;
  const next = row.acp.params.update;
  const contiguous = base && row.revision === base.revision + 1;
  switch (next.sessionUpdate) {
    case 'tool_call_update':
      if (!contiguous || prev?.sessionUpdate !== 'tool_call' || prev.toolCallId !== next.toolCallId) resync();
      return { ...prev, title: next.title ?? prev.title, status: next.status ?? prev.status };
    case 'session_message_chunk':
      if (!contiguous || prev?.sessionUpdate !== 'session_message' || prev.messageId !== next.messageId) resync();
      return { ...prev, content: [...prev.content, next.content] };
    case 'agent_message_chunk':
      if (!base) return next;
      if (!contiguous || prev?.sessionUpdate !== next.sessionUpdate ||
          (prev.messageId && next.messageId && prev.messageId !== next.messageId)) resync();
      return { ...next, messageId: next.messageId ?? prev.messageId,
        content: { type: 'text', text: prev.content.text + next.content.text } };
    default:
      if (base && (prev?.sessionUpdate !== next.sessionUpdate || row.revision <= base.revision)) resync();
      return next;
  }
}

/** One Read snapshot, its pinned pages and one ordered child watch.
 * Supply this instance to subscribe before fetching the newest unfiltered Tail.
 * On resync or revocation discard it and obtain a fresh authorized Read.
 */
export class SubagentTranscript {
  readonly childId: string;
  private readonly readPosition: string;
  private readonly history: boolean;
  private readonly runSlots = new Map<number, string>();
  private readonly itemSlots = new Map<number, string>();
  private applied: string;
  private currentRunId: string;
  private tailPosition?: string;
  private coverage?: SubagentTailResult['coverage'];
  private readonly runs = new Map<string, SubagentRun>();
  private readonly rows = new Map<number, SubagentRow>();
  private readonly items = new Map<string, SubagentRow>();
  private readonly buffered: SubagentEvent[] = [];
  private error?: SubagentError;
  private newest = -1;

  constructor(read: SubagentReadResult) {
    this.history = read.order !== undefined;
    this.childId = read.childId;
    this.applied = this.readPosition = read.asOf;
    this.currentRunId = read.runId;
    this.mergeRead(read);
  }

  get position() {
    if (this.error) throw this.error;
    return this.applied;
  }

  /** Older status pages cannot replace a live run or advance the watch. */
  mergeRead(read: SubagentReadResult) {
    if (this.error) throw this.error;
    const { type: _type, requestId: _id, childId, asOf, previousRuns, hasMore: _more, nextCursor: _cursor, ...current } = read;
    if (childId !== this.childId || asOf !== this.readPosition) {
      const error = new SubagentError('resync_required');
      this.invalidate(error);
      throw error;
    }
    try {
      for (const run of [current, ...previousRuns]) this.recordRun(run);
    } catch (error) {
      this.invalidate(new SubagentError('resync_required'));
      throw error;
    }
  }

  private recordRun(run: SubagentRun) {
    const prior = this.runs.get(run.runId);
    if (this.history !== (run.order !== undefined)) resync();
    if (run.order !== undefined) {
      const owner = this.runSlots.get(run.order);
      if ((owner && owner !== run.runId) || (prior && (prior.order !== run.order ||
          (prior.revision === run.revision && !same(prior, run))))) resync();
      this.runSlots.set(run.order, run.runId);
    }
    if (!prior || prior.revision < run.revision) this.runs.set(run.runId, structuredClone(run));
  }

  private record(row: SubagentRow) {
    if (row.acp.params.sessionId !== this.childId) resync();
    if (this.history !== (row.order !== undefined)) resync();
    const existing = this.rows.get(row.seq);
    if (existing && !same(existing, row)) resync();
    if (!existing) this.rows.set(row.seq, row);
    return !existing;
  }

  private append(row: SubagentRow) {
    const key = JSON.stringify([row.runId, row.itemId]);
    const base = this.items.get(key);
    if (row.order !== undefined) {
      const owner = this.itemSlots.get(row.order);
      if ((owner && owner !== key) || (base && base.order !== row.order)) resync();
      this.itemSlots.set(row.order, key);
    }
    const update = fold(base, row);
    if (base && this.history) {
      for (const field of ['phase', 'action', 'result', 'exitCode'] as const) {
        if (base[field] !== undefined && row[field] !== undefined && !same(base[field], row[field])) resync();
      }
      if ((base.result !== undefined || base.exitCode !== undefined) &&
          (update.sessionUpdate !== 'tool_call' || !(update.status === 'completed' || update.status === 'failed' ||
            (!update.status && update.title.endsWith(' · interrupted'))))) resync();
    }
    this.items.set(key, { ...base, ...row, acp: { type: 'session/update', params: { sessionId: this.childId, update } } });
    this.newest = row.seq;
  }

  mergeTail(page: SubagentTailResult) {
    if (this.error) throw this.error;
    try {
      if ((this.tailPosition && this.tailPosition !== page.asOf) || (this.history &&
          (page.asOf !== this.readPosition || (this.coverage && this.coverage !== page.coverage)))) resync();
      this.tailPosition = page.asOf;
      this.coverage = page.coverage;
      for (const row of structuredClone(page.items)) this.record(row);
      // Older pages can prepend shared item bases. Rebuild in sequence order
      // only at page boundaries, preserving a logical item's first position.
      this.items.clear();
      for (const row of [...this.rows.values()].sort((a, b) => a.seq - b.seq)) this.append(row);
      for (const event of this.buffered.splice(0)) this.apply(event);
    } catch (error) {
      this.invalidate(new SubagentError('resync_required'));
      throw error;
    }
  }

  /** Called by the observer in receive order. Tail's watermark is never a live cursor. */
  apply(event: SubagentEvent) {
    try {
      this.accept(event);
    } catch (error) {
      if (!this.error) this.invalidate(new SubagentError('resync_required'));
      throw error;
    }
  }

  private accept(event: SubagentEvent) {
    const previous = this.buffered.at(-1)?.position ?? this.position;
    if (event.position === previous) return;
    if (event.previousPosition !== previous) resync();
    if (!this.tailPosition) {
      if (this.buffered.length >= 1024) resync();
      this.buffered.push(structuredClone(event));
      return;
    }
    if ('status' in event) {
      if (this.history && event.currentRunId !== this.currentRunId &&
          (event.status.runId !== event.currentRunId || event.status.order! <= this.runs.get(this.currentRunId)!.order!)) resync();
      this.recordRun(event.status);
      this.currentRunId = event.currentRunId;
    } else {
      const item = structuredClone(event.item);
      if (this.record(item)) {
        if (item.seq <= this.newest) resync();
        this.append(item);
      }
    }
    this.applied = event.position;
  }

  invalidate(error: SubagentError) {
    this.error = error;
    this.buffered.length = 0;
    this.items.clear();
    this.rows.clear();
    this.runs.clear();
    this.runSlots.clear();
    this.itemSlots.clear();
  }

  snapshot() {
    const runs = [...this.runs.values()], items = [...this.items.values()];
    if (this.history) {
      runs.sort((a, b) => a.order! - b.order!);
      items.sort((a, b) => a.order! - b.order!);
    }
    return structuredClone({
      childId: this.childId, position: this.position, coverage: this.coverage, currentRunId: this.currentRunId,
      runs, items,
    });
  }
}
