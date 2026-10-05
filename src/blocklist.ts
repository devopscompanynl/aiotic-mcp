/**
 * IP blocklist for the hosted server: one IPv4/IPv6 address or CIDR range per line, `#` starts a comment.
 * The file is re-read when its modification time changes, so an operator edits it without a restart.
 */
import fs from 'node:fs';
import { isIP } from 'node:net';

export interface Addr { v: 4 | 6; n: bigint }
export interface Rule { text: string; v: 4 | 6; net: bigint; bits: number }

/** IPv4-mapped IPv6 addresses (`::ffff:1.2.3.4`) as plain IPv4. */
export function normalizeIp(ip: string): string {
  const m = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  return m ? m[1] : ip;
}

export function parseAddr(ip: string): Addr | null {
  const s = normalizeIp(ip.trim());
  const v = isIP(s);
  if (v === 4) {
    let n = 0n;
    for (const p of s.split('.')) n = (n << 8n) | BigInt(Number(p));
    return { v: 4, n };
  }
  if (v === 6) {
    let t = s;
    const m4 = t.match(/^(.*):(\d{1,3}(?:\.\d{1,3}){3})$/); // embedded IPv4 tail
    if (m4) { const p = m4[2].split('.').map(Number); t = `${m4[1]}:${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`; }
    const [head, tail = ''] = t.split('::');
    const h = head ? head.split(':') : [];
    const tl = tail ? tail.split(':') : [];
    const parts = t.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - tl.length)).fill('0'), ...tl] : h;
    if (parts.length !== 8) return null;
    let n = 0n;
    for (const p of parts) n = (n << 16n) | BigInt(parseInt(p || '0', 16));
    return { v: 6, n };
  }
  return null;
}

const maskOf = (v: 4 | 6, bits: number): bigint => {
  const max = v === 4 ? 32 : 128;
  return bits <= 0 ? 0n : ((1n << BigInt(max)) - 1n) ^ ((1n << BigInt(max - bits)) - 1n);
};

export function parseRule(text: string): Rule | null {
  const [addr, bitsStr, ...rest] = text.trim().split('/');
  if (rest.length) return null;
  const a = parseAddr(addr);
  if (!a) return null;
  const max = a.v === 4 ? 32 : 128;
  const bits = bitsStr === undefined ? max : Number(bitsStr);
  if (!/^\d+$/.test(bitsStr ?? '0') || bits < 0 || bits > max) return null;
  return { text: text.trim(), v: a.v, net: a.n & maskOf(a.v, bits), bits };
}

export const ruleMatches = (r: Rule, a: Addr): boolean => r.v === a.v && (a.n & maskOf(r.v, r.bits)) === r.net;

export class Blocklist {
  private rules: Rule[] = [];
  private mtime = -1;
  private checkedAt = 0;

  constructor(private readonly file: string | undefined, private readonly checkEveryMs = 5_000) { this.reload(true); }

  get size(): number { return this.rules.length; }

  reload(force = false): void {
    if (!this.file) return;
    const now = Date.now();
    if (!force && now - this.checkedAt < this.checkEveryMs) return;
    this.checkedAt = now;
    // Fail closed: when the file cannot be read, the rules loaded so far stay in force.
    let st: fs.Stats, text: string;
    try { st = fs.statSync(this.file); } catch (e) { if (force || this.mtime !== -2) console.error(`blocklist: ${this.file} is not readable (${(e as Error).message}); keeping ${this.rules.length} rule(s)`); this.mtime = -2; return; }
    if (st.mtimeMs === this.mtime) return;
    try { text = fs.readFileSync(this.file, 'utf8'); } catch (e) { console.error(`blocklist: cannot read ${this.file}: ${(e as Error).message}; keeping ${this.rules.length} rule(s)`); return; }
    this.mtime = st.mtimeMs;
    const rules: Rule[] = [];
    for (const raw of text.split('\n')) {
      const line = raw.replace(/#.*/, '').trim();
      if (!line) continue;
      const r = parseRule(line);
      if (r) rules.push(r); else console.error(`blocklist: ignoring invalid entry "${line}"`);
    }
    this.rules = rules;
  }

  has(ip: string): boolean {
    this.reload();
    if (!this.rules.length) return false;
    const a = parseAddr(ip);
    return !!a && this.rules.some((r) => ruleMatches(r, a));
  }
}
