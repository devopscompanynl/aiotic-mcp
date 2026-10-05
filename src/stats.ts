#!/usr/bin/env node
/**
 * Usage statistics of the hosted server, aggregated from the JSON-lines usage log written by http.ts.
 *
 *   node dist/stats.js --dir /var/lib/aiotic-mcp [--days 30]      → JSON on stdout
 *
 * Streams the day files line by line and keeps bounded accumulators (reservoir-sampled latencies, capped
 * key sets), so memory stays flat however large the log grows. Answers: how much is it used and when, by whom
 * (country, MCP client, user agent), what do people look for, how fast is it, who gets rate-limited or blocked.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { UsageLog, type UsageEvent } from './usage.js';

export interface Stats {
  since: string;
  until: string;
  days: number;
  generated_at: string;
  totals: { requests: number; mcp_requests: number; tool_calls: number; sessions: number; unique_ips: number; countries: number; rate_limited: number; blocked: number; server_errors: number; client_errors: number; bytes_out: number; events: number; untracked_ips: number };
  per_day: Array<{ day: string; requests: number; tool_calls: number; sessions: number; unique_ips: number; rate_limited: number; blocked: number }>;
  hours_utc: number[];
  by_tool: Array<{ tool: string; calls: number; errors: number; p50_ms: number; p95_ms: number; avg_items: number | null }>;
  by_client: Array<{ name: string; version: string; sessions: number; unique_ips: number; last_seen: string }>;
  by_user_agent: Array<{ ua: string; requests: number; unique_ips: number }>;
  by_country: Array<{ country: string; requests: number; tool_calls: number; unique_ips: number }>;
  by_status: Record<string, number>;
  top_queries: Array<{ query: string; count: number }>;
  top_pages: Array<{ path: string; count: number }>;
  top_endpoints: Array<{ ref: string; count: number }>;
  top_schemas: Array<{ name: string; count: number }>;
  top_examples: Array<{ name: string; count: number }>;
  top_tags: Array<{ tag: string; count: number }>;
  latency_ms: { p50: number; p95: number; p99: number; max: number; samples: number };
  top_ips: Array<{ ip: string; country: string | null; requests: number; tool_calls: number; rate_limited: number; blocked: number; first_seen: string; last_seen: string; clients: string[]; user_agents: string[] }>;
}

const dayOf = (iso: string) => iso.slice(0, 10);
const addDays = (day: string, n: number) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[i] * 10) / 10;
}

/** Reservoir sample of at most `cap` values: percentiles stay representative without unbounded arrays. */
class Reservoir {
  readonly values: number[] = [];
  seen = 0;
  max = 0;
  constructor(private readonly cap: number) {}
  add(v: number): void {
    this.seen++;
    if (v > this.max) this.max = v;
    if (this.values.length < this.cap) this.values.push(v);
    else { const j = Math.floor(Math.random() * this.seen); if (j < this.cap) this.values[j] = v; }
  }
  sorted(): number[] { return [...this.values].sort((a, b) => a - b); }
}

/** Counter with a cap on distinct keys: beyond it new keys are folded into `other`. */
class Counter<K extends string = string> {
  readonly m = new Map<K, number>();
  other = 0;
  constructor(private readonly maxKeys = 100_000) {}
  add(k: K, n = 1): void {
    if (this.m.has(k)) this.m.set(k, (this.m.get(k) || 0) + n);
    else if (this.m.size < this.maxKeys) this.m.set(k, n);
    else this.other += n;
  }
  top(n: number): Array<[K, number]> { return [...this.m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, n); }
}

/** Bounded set: counts distinct members up to `cap`, then stops adding (size is then a lower bound). */
class BoundedSet {
  private readonly s = new Set<string>();
  constructor(private readonly cap = 200_000) {}
  add(v: string): void { if (this.s.size < this.cap || this.s.has(v)) this.s.add(v); }
  get size(): number { return this.s.size; }
}

interface IpRow { country: string | null; requests: number; tool_calls: number; rate_limited: number; blocked: number; first: string; last: string; clients: Set<string>; uas: Set<string> }

export class Aggregator {
  private readonly ips = new BoundedSet();
  private readonly countries = new Set<string>();
  private readonly perDay = new Map<string, { requests: number; tool_calls: number; sessions: number; ips: BoundedSet; rate_limited: number; blocked: number }>();
  private readonly hours = Array(24).fill(0) as number[];
  private readonly tools = new Map<string, { calls: number; errors: number; ms: Reservoir; items: number; itemSamples: number }>();
  private readonly clients = new Map<string, { name: string; version: string; sessions: number; ips: BoundedSet; last: string }>();
  private readonly uas = new Map<string, { requests: number; ips: BoundedSet }>();
  private readonly byCountry = new Map<string, { requests: number; tool_calls: number; ips: BoundedSet }>();
  private readonly byStatus = new Counter(100);
  private readonly queries = new Counter(); private readonly pages = new Counter(); private readonly endpoints = new Counter();
  private readonly schemas = new Counter(); private readonly examples = new Counter(); private readonly tags = new Counter(1000);
  private readonly latency = new Reservoir(100_000);
  private readonly perIp = new Map<string, IpRow>();
  private untrackedIps = 0;
  private readonly t = { requests: 0, mcp_requests: 0, tool_calls: 0, sessions: 0, rate_limited: 0, blocked: 0, server_errors: 0, client_errors: 0, bytes_out: 0, events: 0 };

  constructor(private readonly since: string, private readonly until: string, private readonly maxIps = 200_000, private readonly maxClients = 5_000) {
    for (let d = since; d <= until; d = addDays(d, 1)) this.perDay.set(d, { requests: 0, tool_calls: 0, sessions: 0, ips: new BoundedSet(), rate_limited: 0, blocked: 0 });
  }

  add(e: UsageEvent): void {
    if (!e || typeof e.ts !== 'string' || typeof e.ip !== 'string') return;
    const d = this.perDay.get(dayOf(e.ts));
    if (!d) return;
    const t = this.t;
    const reps = typeof e.repeats === 'number' && e.repeats > 0 ? Math.floor(e.repeats) : 0;
    const n = e.collapsed ? reps : 1 + reps; // a collapsed summary line stands only for its suppressed requests
    if (n <= 0) return;
    t.events++; t.requests += n; d.requests += n;
    this.hours[Number(e.ts.slice(11, 13)) || 0] += n;
    this.byStatus.add(String(e.status), n);
    if (e.status >= 500) t.server_errors += n; else if (e.status >= 400) t.client_errors += n;
    t.bytes_out += typeof e.bytes_out === 'number' ? e.bytes_out : 0;
    if (!e.collapsed && typeof e.ms === 'number' && Number.isFinite(e.ms)) this.latency.add(e.ms);
    this.ips.add(e.ip); d.ips.add(e.ip);
    const country = typeof e.country === 'string' ? e.country : 'unknown';
    if (typeof e.country === 'string') this.countries.add(e.country);
    const bc = this.byCountry.get(country) || { requests: 0, tool_calls: 0, ips: new BoundedSet(50_000) };
    bc.requests += n; bc.ips.add(e.ip); this.byCountry.set(country, bc);
    const ua = (typeof e.ua === 'string' && e.ua ? e.ua : 'none').slice(0, 100);
    let bu = this.uas.get(ua);
    if (!bu && this.uas.size < 5_000) { bu = { requests: 0, ips: new BoundedSet(50_000) }; this.uas.set(ua, bu); }
    if (bu) { bu.requests += n; bu.ips.add(e.ip); }
    let pi = this.perIp.get(e.ip);
    if (!pi) {
      if (this.perIp.size < this.maxIps) { pi = { country: e.country ?? null, requests: 0, tool_calls: 0, rate_limited: 0, blocked: 0, first: e.ts, last: e.ts, clients: new Set(), uas: new Set() }; this.perIp.set(e.ip, pi); }
      else this.untrackedIps++;
    }
    if (pi) { pi.requests += n; pi.last = e.ts; if (typeof e.country === 'string') pi.country = e.country; if (pi.uas.size < 5) pi.uas.add(ua); }
    if (e.limited) { t.rate_limited += n; d.rate_limited += n; if (pi) pi.rate_limited += n; }
    if (e.blocked) { t.blocked += n; d.blocked += n; if (pi) pi.blocked += n; }
    if (e.path !== '/mcp' || !e.rpc || typeof e.rpc !== 'object') return;
    t.mcp_requests++;
    const rpc = e.rpc;
    if (rpc.method === 'initialize') {
      t.sessions++; d.sessions++;
      const name = str(rpc.client?.name, 80) || 'unknown', version = str(rpc.client?.version, 40) || '';
      const key = `${name}\u0000${version}`;
      let cl = this.clients.get(key);
      if (!cl && this.clients.size < this.maxClients) { cl = { name, version, sessions: 0, ips: new BoundedSet(50_000), last: e.ts }; this.clients.set(key, cl); }
      if (cl) { cl.sessions++; cl.ips.add(e.ip); cl.last = e.ts; }
      if (pi && pi.clients.size < 5) pi.clients.add(name);
    }
    if (rpc.method === 'tools/call' && typeof rpc.tool === 'string' && rpc.tool) {
      t.tool_calls++; d.tool_calls++; bc.tool_calls++; if (pi) pi.tool_calls++;
      const tool = rpc.tool.slice(0, 80);
      let ts = this.tools.get(tool);
      if (!ts && this.tools.size < 200) { ts = { calls: 0, errors: 0, ms: new Reservoir(20_000), items: 0, itemSamples: 0 }; this.tools.set(tool, ts); }
      if (ts) {
        ts.calls++;
        if (e.result?.is_error) ts.errors++;
        if (typeof e.ms === 'number') ts.ms.add(e.ms);
        if (typeof e.result?.items === 'number') { ts.items += e.result.items; ts.itemSamples++; }
      }
      const a = rpc.args && typeof rpc.args === 'object' && !Array.isArray(rpc.args) ? (rpc.args as Record<string, unknown>) : {};
      const q = str(a.query, 120), p = str(a.path, 120), r = str(a.ref, 120), nm = str(a.name, 80), g = str(a.tag, 40);
      if (tool === 'search_guide' && q) this.queries.add(q.toLowerCase());
      if (tool === 'get_page' && p) this.pages.add(p);
      if (tool === 'get_endpoint' && r) this.endpoints.add(r);
      if (tool === 'get_schema' && nm) this.schemas.add(nm);
      if (tool === 'get_example' && nm) this.examples.add(nm);
      if (tool === 'list_endpoints') this.tags.add(g || '(all)');
    }
  }

  finish(): Stats {
    const lat = this.latency.sorted();
    const days = Math.round((Date.parse(this.until) - Date.parse(this.since)) / 86_400_000) + 1;
    return {
      since: this.since, until: this.until, days, generated_at: new Date().toISOString(),
      totals: { ...this.t, unique_ips: this.ips.size, countries: this.countries.size, untracked_ips: this.untrackedIps },
      per_day: [...this.perDay.entries()].map(([day, v]) => ({ day, requests: v.requests, tool_calls: v.tool_calls, sessions: v.sessions, unique_ips: v.ips.size, rate_limited: v.rate_limited, blocked: v.blocked })),
      hours_utc: this.hours,
      by_tool: [...this.tools.entries()].map(([tool, v]) => { const s = v.ms.sorted(); return { tool, calls: v.calls, errors: v.errors, p50_ms: percentile(s, 50), p95_ms: percentile(s, 95), avg_items: v.itemSamples ? Math.round((v.items / v.itemSamples) * 10) / 10 : null }; }).sort((a, b) => b.calls - a.calls),
      by_client: [...this.clients.values()].map((c) => ({ name: c.name, version: c.version, sessions: c.sessions, unique_ips: c.ips.size, last_seen: c.last })).sort((a, b) => b.sessions - a.sessions).slice(0, 100),
      by_user_agent: [...this.uas.entries()].map(([ua, v]) => ({ ua, requests: v.requests, unique_ips: v.ips.size })).sort((a, b) => b.requests - a.requests).slice(0, 25),
      by_country: [...this.byCountry.entries()].map(([country, v]) => ({ country, requests: v.requests, tool_calls: v.tool_calls, unique_ips: v.ips.size })).sort((a, b) => b.requests - a.requests),
      by_status: Object.fromEntries(this.byStatus.top(50)),
      top_queries: this.queries.top(50).map(([query, count]) => ({ query, count })),
      top_pages: this.pages.top(30).map(([p, count]) => ({ path: p, count })),
      top_endpoints: this.endpoints.top(30).map(([ref, count]) => ({ ref, count })),
      top_schemas: this.schemas.top(30).map(([name, count]) => ({ name, count })),
      top_examples: this.examples.top(30).map(([name, count]) => ({ name, count })),
      top_tags: this.tags.top(20).map(([tag, count]) => ({ tag, count })),
      latency_ms: { p50: percentile(lat, 50), p95: percentile(lat, 95), p99: percentile(lat, 99), max: Math.round(this.latency.max * 10) / 10, samples: this.latency.seen },
      top_ips: [...this.perIp.entries()].sort((a, b) => b[1].requests - a[1].requests).slice(0, 30).map(([ip, v]) => ({ ip, country: v.country, requests: v.requests, tool_calls: v.tool_calls, rate_limited: v.rate_limited, blocked: v.blocked, first_seen: v.first, last_seen: v.last, clients: [...v.clients], user_agents: [...v.uas].slice(0, 3) })),
    };
  }
}

/** The day range covered by `days` days ending today. */
export function range(days: number, today = new Date().toISOString().slice(0, 10)): { since: string; until: string } {
  return { since: addDays(today, -(days - 1)), until: today };
}

/** Stream every event of the day files in range, oldest first; malformed lines are skipped. */
export async function* events(dir: string, since: string, until: string): AsyncGenerator<UsageEvent> {
  for (const f of UsageLog.files(dir)) {
    if (f.day < since || f.day > until) continue;
    const rl = readline.createInterface({ input: fs.createReadStream(f.file, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      try { yield JSON.parse(line) as UsageEvent; } catch { /* skip */ }
    }
  }
}

/** Aggregate an in-memory list (tests). */
export function aggregate(list: UsageEvent[], since: string, until: string): Stats {
  const a = new Aggregator(since, until);
  for (const e of list) a.add(e);
  return a.finish();
}

export async function statsFor(dir: string, days: number): Promise<Stats> {
  const { since, until } = range(days);
  const a = new Aggregator(since, until);
  for await (const e of events(dir, since, until)) a.add(e);
  return a.finish();
}

// ---- CLI ---------------------------------------------------------------------------------------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (name: string, def?: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : def; };
  const dir = opt('--dir', process.env.AIOTIC_MCP_ANALYTICS_DIR);
  const days = Number(opt('--days', '30'));
  if (!dir || !Number.isInteger(days) || days < 1 || days > 3660) {
    console.error('usage: stats.js --dir <analytics dir> [--days 30]');
    process.exit(2);
  }
  statsFor(dir, days).then((s) => process.stdout.write(JSON.stringify(s, null, 2) + '\n')).catch((e) => { console.error(e); process.exit(1); });
}
