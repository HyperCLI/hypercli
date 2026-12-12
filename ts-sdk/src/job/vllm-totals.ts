import type { Jobs } from '../jobs.js';
import { fetchRawVllmMetrics } from './vllm-metrics.js';

export interface VllmTotals {
  model: string;
  fetchedAt: string;
  promptTokens?: number;
  generationTokens?: number;
  successfulRequests?: number;
  preemptions?: number;
  prefixCacheQueries?: number;
  prefixCacheHits?: number;
}

// Prefer the first spelling when both report the same label set.
const families = {
  promptTokens: ['vllm:prompt_tokens_total'],
  generationTokens: ['vllm:generation_tokens_total'],
  successfulRequests: ['vllm:request_success_total'],
  preemptions: ['vllm:num_preemptions_total', 'vllm:num_preemptions'],
  prefixCacheQueries: ['vllm:prefix_cache_queries_total', 'vllm:prefix_cache_queries'],
  prefixCacheHits: ['vllm:prefix_cache_hits_total', 'vllm:prefix_cache_hits'],
} as const;
const names = new Set<string>(Object.values(families).flat());
const sample = /^(\S+?)\{(.*)\}\s+([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(?:\s+[+-]?\d+)?$/s;

function counter(text: string, name: string): number | undefined {
  const [mantissa, exponent = '0'] = text.split(/[eE]/);
  if (!/[1-9]/.test(mantissa)) return 0;
  if (mantissa.startsWith('-')) return undefined;
  // Only zero digits may remain to the right of the shifted decimal point.
  const fraction = mantissa.split('.')[1] ?? '';
  const fractionalPlaces = fraction.length - Number(exponent);
  if (fractionalPlaces > 0 && /[1-9]/.test(mantissa.replace('.', '').slice(-fractionalPlaces))) return undefined;
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} exceeds safe integer range`);
  return value;
}

function parseLabels(text: string): Map<string, string> | undefined {
  const label = /\s*([A-Za-z_][A-Za-z_0-9]*)\s*=\s*"((?:[^"\\]|\\["\\n])*)"\s*(?:,|$)/y;
  const labels = new Map<string, string>();
  while (label.lastIndex < text.length) {
    const match = label.exec(text);
    if (!match || labels.has(match[1])) return undefined;
    labels.set(match[1], match[2].replace(/\\(["\\n])/g, (_, c: string) => c === 'n' ? '\n' : c));
  }
  return labels;
}

export async function fetchVllmTotals(
  jobs: Jobs, jobId: string, model: string, port: number, timeout: number,
): Promise<VllmTotals> {
  if (typeof model !== 'string' || !model.trim()) throw new TypeError('model must be a nonblank string');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('port must be an integer from 1 through 65535');
  const raw = await fetchRawVllmMetrics(jobs, jobId, port, timeout);
  const totals: VllmTotals = { model, fetchedAt: new Date().toISOString() };
  const series = new Map<string, Map<string, number>>();
  for (const line of raw.split('\n')) {
    const row = sample.exec(line.trim());
    if (!row || !names.has(row[1])) continue;
    const labels = parseLabels(row[2]);
    if (!labels || labels.get('model_name') !== model) continue;
    const count = counter(row[3], row[1]);
    if (count === undefined) continue;
    const key = JSON.stringify([...labels].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    const values = series.get(row[1]) ?? new Map<string, number>();
    if (values.has(key) && values.get(key) !== count) throw new Error(`conflicting samples for ${row[1]}`);
    values.set(key, count);
    series.set(row[1], values);
  }
  for (const field of Object.keys(families) as (keyof typeof families)[]) {
    const observed = new Map<string, number>();
    for (const name of families[field]) {
      for (const [key, count] of series.get(name) ?? []) {
        if (!observed.has(key)) observed.set(key, count);
      }
    }
    if (!observed.size) continue;
    let total = 0;
    for (const count of observed.values()) total += count;
    if (!Number.isSafeInteger(total)) throw new RangeError(`${field} exceeds safe integer range`);
    totals[field] = total;
  }
  return totals;
}
