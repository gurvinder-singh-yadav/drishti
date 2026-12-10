// Timings for every step (engine stages, page layout/sync/diff loads, long tasks, webview freezes, GitHub calls),
// appended as JSON lines to <globalStorage>/metrics.jsonl and mirrored to the "Drishti" output channel.
// `Drishti: Show Diagnostics` summarises them.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { log } from './env';

export type MetricEvent = { name: string; ms?: number; [k: string]: unknown };

let file = '';
let queue: Promise<void> = Promise.resolve();

export function initMetrics(storageDir: string) {
  file = path.join(storageDir, 'metrics.jsonl');
}
export function metricsFile() { return file; }

export function metric(ev: MetricEvent) {
  const line = JSON.stringify({ t: new Date().toISOString(), ...ev });
  log(`metric ${line}`);
  if (!file) return;
  // Serialise appends so lines never interleave; never let metrics break the tool.
  queue = queue.then(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, line + '\n');
  }).catch(() => undefined);
}

/** Times `fn`, records `name` with its duration (and `ok`/`error`), and returns its result. */
export async function timed<T>(name: string, fields: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    const r = await fn();
    metric({ name, ms: Date.now() - t0, ok: true, ...fields });
    return r;
  } catch (err: any) {
    metric({ name, ms: Date.now() - t0, ok: false, error: String(err?.message || err).slice(0, 300), ...fields });
    throw err;
  }
}

const pct = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] : 0);

/** Plain-text report over the most recent metrics. */
export async function summary(limit = 5000): Promise<string> {
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  const events: any[] = text.trim().split('\n').filter(Boolean).slice(-limit).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (!events.length) return 'No metrics yet. Open a PR with “Drishti: Open PR…”, use it, then run this again.';

  const key = (e: any) => e.name === 'drishti_stage' ? `drishti_stage:${e.stage}` : e.name === 'page' ? `page:${e.metric}` : e.name;
  const groups = new Map<string, number[]>();
  const errors: any[] = [], stalls: any[] = [];
  for (const e of events) {
    if (typeof e.ms === 'number') {
      const k = key(e);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(e.ms);
    }
    if (e.ok === false || e.metric === 'js_error' || e.name === 'drishti_failed') errors.push(e);
    if (e.name === 'drishti_slow_stage' || e.name === 'webview_unresponsive' || (e.name === 'page' && e.metric === 'long_task')) stalls.push(e);
  }
  const rows = [...groups].map(([k, xs]) => { xs.sort((a, b) => a - b); return { k, n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), max: xs[xs.length - 1] }; })
    .sort((a, b) => b.max - a.max);
  const pad = (s: string | number, n: number) => String(s).padEnd(n);
  const lines = [
    `Drishti diagnostics · ${events.length} events since ${events[0].t}`,
    `File: ${file}`,
    '',
    'Slowest steps (ms)',
    `${pad('step', 34)}${pad('count', 8)}${pad('p50', 9)}${pad('p95', 9)}max`,
    ...rows.map(r => `${pad(r.k, 34)}${pad(r.n, 8)}${pad(r.p50, 9)}${pad(r.p95, 9)}${r.max}`),
    '',
    'Recent opens',
    ...events.filter(e => e.name === 'open').slice(-10).map(e =>
      `  #${e.pr} ${e.repo} total=${e.ms}ms drishti=${e.drishtiMs}ms [${e.stages || ''}] graphRead=${e.readMs}ms html=${e.htmlMs}ms nodes=${e.nodes} edges=${e.edges} firstView=${e.firstViewMs ?? '?'}ms ${e.ok === false ? 'FAILED: ' + e.error : ''}`),
    '',
    `Stalls (${stalls.length}): stages over 15 s, webview not answering, page tasks over 100 ms`,
    ...stalls.slice(-20).map(e => `  ${e.t} ${e.name === 'page' ? 'long_task during ' + e.action : e.name} ${e.stage || ''} ${e.ms ?? e.secs ?? ''}ms ${e.pr ? '#' + e.pr : ''}`),
    '',
    `Errors (${errors.length})`,
    ...errors.slice(-20).map(e => `  ${e.t} ${key(e)} ${e.error || e.message || ''}`),
  ];
  return lines.join('\n');
}
