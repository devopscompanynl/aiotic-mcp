/**
 * Usage log of the hosted server: one JSON line per HTTP request, one file per UTC day (`events-YYYY-MM-DD.jsonl`).
 * Bounded three ways: day files older than the retention period are removed (retention), a day file stops
 * growing at `maxDayBytes` (further events of that day are counted, not written), and the oldest files are
 * removed when the directory exceeds `maxTotalBytes`. Repeated rate-limited or blocked requests from one address
 * are collapsed by the Sampler into one entry per minute that carries the number skipped. Read by stats.ts.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface RpcInfo {
  method?: string;
  tool?: string;
  args?: unknown;
  client?: { name: string; version: string };
  protocol?: string;
  batch?: number;
}

export interface UsageEvent {
  ts: string;
  ip: string;
  country: string | null;
  continent?: string | null;
  ua: string | null;
  method: string;
  path: string;
  status: number;
  ms: number;
  bytes_in: number;
  bytes_out: number;
  rpc?: RpcInfo | null;
  result?: { is_error: boolean; chars: number; items: number | null } | null;
  limited?: boolean;
  blocked?: boolean;
  /** Refusals of the same kind from the same address that were not written since the previous entry. */
  repeats?: number;
  /** This line is a summary of `repeats` unwritten refusals, not a request of its own (written when a window ends). */
  collapsed?: boolean;
  error?: string;
}

const DAY_FILE = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/;
export const MiB = 1024 * 1024;

export interface UsageLimits { maxDayBytes: number; maxTotalBytes: number }

export class UsageLog {
  private queue: Array<{ day: string; line: string }> = [];
  private writing = false;
  private day = '';
  private dayBytes = 0;
  private dropped = 0;
  private queueDropped = 0;
  /** Lines waiting for the disk are capped too: beyond this the newest are counted, not kept. */
  static readonly MAX_QUEUE = 20_000;
  readonly limits: UsageLimits;

  constructor(private readonly dir: string | undefined, limits: Partial<UsageLimits> = {}) {
    this.limits = { maxDayBytes: limits.maxDayBytes ?? 128 * MiB, maxTotalBytes: limits.maxTotalBytes ?? 512 * MiB };
    if (dir) fs.mkdirSync(dir, { recursive: true });
  }

  get enabled(): boolean { return !!this.dir; }
  /** Events of the current day that were not written because the day file reached its cap. */
  get droppedToday(): number { return this.dropped; }

  static fileFor(dir: string, day: string): string { return path.join(dir, `events-${day}.jsonl`); }

  record(e: UsageEvent): void {
    if (!this.dir) return;
    const day = e.ts.slice(0, 10);
    const line = JSON.stringify(e) + '\n';
    const bytes = Buffer.byteLength(line);
    if (day !== this.day) {
      this.day = day;
      this.dayBytes = sizeOf(UsageLog.fileFor(this.dir, day));
      this.dropped = 0;
      this.enforceTotal();
    }
    if (this.dayBytes + bytes > this.limits.maxDayBytes) {
      if (this.dropped++ === 0) console.error(`usage log: ${day} reached ${Math.round(this.limits.maxDayBytes / MiB)} MB; further events of this day are counted but not written`);
      return;
    }
    if (this.queue.length >= UsageLog.MAX_QUEUE) {
      if (this.queueDropped++ === 0) console.error('usage log: write queue full; further events are counted but not written until it drains');
      this.dropped++;
      return;
    }
    this.dayBytes += bytes;
    this.queue.push({ day, line });
    void this.flush();
  }

  async flush(): Promise<void> {
    if (this.writing || !this.dir || !this.queue.length) return;
    this.writing = true;
    try {
      while (this.queue.length) {
        const batch = this.queue.splice(0);
        const byDay = new Map<string, string>();
        for (const { day, line } of batch) byDay.set(day, (byDay.get(day) || '') + line);
        for (const [day, text] of byDay) await fs.promises.appendFile(UsageLog.fileFor(this.dir, day), text, { mode: 0o640 });
      }
    } catch (err) {
      console.error('usage log: write failed:', (err as Error).message);
    } finally {
      this.writing = false;
    }
  }

  /** Day files in `dir`, oldest first. */
  static files(dir: string): Array<{ file: string; day: string }> {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).map((f) => ({ file: path.join(dir, f), day: f.match(DAY_FILE)?.[1] || '' })).filter((f) => f.day).sort((a, b) => a.day.localeCompare(b.day));
  }

  /** Remove day files whose day is older than `days` days. Returns the removed file names. */
  static retention(dir: string, days: number): string[] {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const removed: string[] = [];
    for (const f of UsageLog.files(dir)) if (f.day < cutoff) { fs.unlinkSync(f.file); removed.push(path.basename(f.file)); }
    return removed;
  }

  /** Delete the oldest day files until the directory is within `maxTotalBytes`; the current day is never deleted. */
  enforceTotal(): string[] {
    if (!this.dir) return [];
    const files = UsageLog.files(this.dir).map((f) => ({ ...f, size: sizeOf(f.file) }));
    let total = files.reduce((n, f) => n + f.size, 0);
    const removed: string[] = [];
    for (const f of files) {
      if (total <= this.limits.maxTotalBytes) break;
      if (f.day === this.day) continue;
      fs.unlinkSync(f.file);
      total -= f.size;
      removed.push(path.basename(f.file));
    }
    if (removed.length) console.error(`usage log: removed ${removed.length} oldest file(s) to stay under ${Math.round(this.limits.maxTotalBytes / MiB)} MB`);
    return removed;
  }
}

const sizeOf = (f: string): number => { try { return fs.statSync(f).size; } catch { return 0; } };

/**
 * Collapses repeated events of one kind from one address: one entry per window, carrying how many were skipped.
 * Counts are never lost: when a window ends with skipped events, or the table is full and must be cleared, a summary
 * (the last skipped event with the count) is queued; the caller writes the queue with `drain()`.
 */
export class Sampler<E = unknown> {
  private readonly seen = new Map<string, { at: number; skipped: number; last: E | null }>();
  private pending: Array<{ key: string; skipped: number; last: E | null }> = [];
  /** Beyond `maxPending` queued summaries, further ones fold into one entry per key prefix (the status), so the
   *  queue is bounded by the number of distinct statuses however many addresses take part. */
  private readonly overflow = new Map<string, { skipped: number; last: E | null }>();

  constructor(private readonly windowMs = 60_000, private readonly maxKeys = 10_000, private readonly maxPending = 10_000) {}

  private enqueue(key: string, skipped: number, last: E | null): void {
    if (this.pending.length < this.maxPending) { this.pending.push({ key, skipped, last }); return; }
    const prefix = key.split(':')[0] + ':*';
    const o = this.overflow.get(prefix) || { skipped: 0, last: null };
    o.skipped += skipped; o.last = last; this.overflow.set(prefix, o);
  }

  /** null: skip this event (it is remembered as the latest of its kind). Otherwise the number skipped before it. */
  admit(key: string, event: E | null = null, now = Date.now()): number | null {
    const s = this.seen.get(key);
    if (s && now - s.at < this.windowMs) { s.skipped++; s.last = event; return null; }
    if (!s && this.seen.size >= this.maxKeys) this.sweep(now);
    const skipped = s?.skipped ?? 0;
    this.seen.set(key, { at: now, skipped: 0, last: null });
    return skipped;
  }

  /** Expire windows older than `windowMs`; summaries of the ones that ended with skipped events are queued. */
  sweep(now = Date.now()): void {
    for (const [k, s] of this.seen) {
      if (now - s.at < this.windowMs) continue;
      if (s.skipped > 0) this.enqueue(k, s.skipped, s.last);
      this.seen.delete(k);
    }
    if (this.seen.size >= this.maxKeys) {
      for (const [k, s] of this.seen) if (s.skipped > 0) this.enqueue(k, s.skipped, s.last);
      this.seen.clear();
    }
  }

  /** The queued summaries (folded overflow last, keyed `status:*`), cleared on hand-over. */
  drain(): Array<{ key: string; skipped: number; last: E | null }> {
    const out = this.pending;
    for (const [key, o] of this.overflow) out.push({ key, skipped: o.skipped, last: o.last });
    this.pending = [];
    this.overflow.clear();
    return out;
  }

  /** Queued summaries not yet drained (for tests and shutdown accounting). */
  get queued(): number { return this.pending.length + this.overflow.size; }
}
