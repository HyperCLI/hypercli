import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { SessionFilesAPI, type SessionFileStat } from '../src/session-files.js';

/** Cross-language parity pin: the rs-sdk fixture owns the wire contract. */
const fixture = JSON.parse(readFileSync(
  new URL('../../rs-sdk/tests/fixtures/session-files-contract.json', import.meta.url),
  'utf8',
)) as {
  processing_states: string[];
  stat_fields: string[];
  uploaded_by_variants: Record<string, string>[];
  null_fields: string[];
  empty_list_fields: string[];
  rfc3339_example: string;
  stat_example_user: Record<string, unknown>;
  stat_example_agent_no_enrichment: Record<string, unknown>;
};

const id = '0bdf514d-bbf1-4a2d-adfc-f50ca3c8ac92';

async function parseStat(wire: Record<string, unknown>): Promise<SessionFileStat> {
  const api = new SessionFilesAPI({ get: vi.fn().mockResolvedValueOnce(wire), getStream: vi.fn() } as never);
  return api.stat(id, { fileId: String(wire.file_id) });
}

describe('session files cross-language contract fixture', () => {
  it('parses both fixture stat examples through the strict DTO parser', async () => {
    const api = new SessionFilesAPI({
      get: vi.fn()
        .mockResolvedValueOnce(fixture.stat_example_user)
        .mockResolvedValueOnce(fixture.stat_example_agent_no_enrichment),
      getStream: vi.fn(),
    } as never);
    const user = await api.stat(id, { fileId: String(fixture.stat_example_user.file_id) });
    const agent = await api.stat(id, { fileId: String(fixture.stat_example_agent_no_enrichment.file_id) });
    expect(user.uploadedBy).toEqual({ userId: '00000000-0000-4000-8000-000000000001' });
    expect(agent.uploadedBy).toEqual({ agentId: '00000000-0000-4000-8000-000000000002' });
    expect(user.keywords).toEqual(['q4', 'report']);
    expect(agent.keywords).toEqual([]);
    for (const field of fixture.null_fields) {
      if (field === 'content_type') expect(agent.contentType).toBeNull();
      if (field === 'deleted_at') expect(user.deletedAt).toBeNull();
      if (field === 'summary') expect(agent.summary).toBeNull();
      if (field === 'summary_md') expect(agent.summaryMd).toBeNull();
      if (field === 'keywords_md') expect(agent.keywordsMd).toBeNull();
      if (field === 'summarized_at') expect(agent.summarizedAt).toBeNull();
      if (field === 'part_count') expect(agent.partCount).toBeNull();
    }
    expect(user.summarizedAt).toBe(fixture.rfc3339_example);
    expect(api.isSummarized(user)).toBe(true);
    expect(api.isSummarized(agent)).toBe(false);
  });

  it('covers exactly the pinned wire field list under the snake_case spelling', () => {
    const wire = fixture.stat_example_user;
    for (const field of fixture.stat_fields) {
      expect(Object.hasOwn(wire, field), field).toBe(true);
    }
    expect(Object.keys(wire).sort()).toEqual([...fixture.stat_fields].sort());
  });

  it('pins the same five-state enum for both processing states', async () => {
    expect(fixture.processing_states).toEqual(['notrun', 'queued', 'running', 'errored', 'done']);
    for (const state of fixture.processing_states) {
      const wire = { ...fixture.stat_example_user, tomd_status: state, summary_status: state };
      const stat = await parseStat(wire);
      expect(stat.tomdStatus).toBe(state);
      expect(stat.summaryStatus).toBe(state);
    }
    for (const bad of ['pending', 'complete', 'failed', 'OK', '']) {
      await expect(parseStat({ ...fixture.stat_example_user, tomd_status: bad })).rejects.toThrow(TypeError);
      await expect(parseStat({ ...fixture.stat_example_user, summary_status: bad })).rejects.toThrow(TypeError);
    }
  });

  it('accepts exactly one uploaded_by identity per the pinned union', async () => {
    for (const variant of fixture.uploaded_by_variants) {
      const stat = await parseStat({ ...fixture.stat_example_user, uploaded_by: variant });
      expect(Object.keys(stat.uploadedBy)).toHaveLength(1);
    }
    await expect(parseStat({ ...fixture.stat_example_user, uploaded_by: { user_id: 'a', agent_id: 'b' } })).rejects.toThrow(TypeError);
    await expect(parseStat({ ...fixture.stat_example_user, uploaded_by: {} })).rejects.toThrow(TypeError);
    await expect(parseStat({ ...fixture.stat_example_user, uploaded_by: null })).rejects.toThrow(TypeError);
  });

  it('keeps keywords the single empty-able list field', async () => {
    for (const field of fixture.empty_list_fields) {
      const stat = await parseStat({ ...fixture.stat_example_agent_no_enrichment, [field]: [] });
      expect(stat.keywords).toEqual([]);
    }
    await expect(parseStat({ ...fixture.stat_example_user, keywords: 'not-a-list' })).rejects.toThrow(TypeError);
  });
});
