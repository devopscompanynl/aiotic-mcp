/**
 * Hosted docs mode: the MCP server over Streamable HTTP, meant to run behind a TLS-terminating reverse proxy.
 *
 *   POST /mcp        MCP, stateless: a fresh server per request, no session state, docs tools only
 *   GET  /healthz    liveness, the guide revision this server carries, uptime (never logged)
 *   GET  /           redirect to the guide page about the MCP server
 *   GET  /robots.txt disallow all
 *
 * Guards: Host allow-list (AIOTIC_MCP_ALLOWED_HOSTS), Origin allow-list (AIOTIC_MCP_ALLOWED_ORIGINS: a request
 * that carries a browser Origin is refused unless listed), IP blocklist file, per-client token bucket, bounded
 * request bodies, request timeouts, graceful shutdown on SIGTERM. Every request is handled inside one error
 * boundary: malformed input can only ever produce an error response, never end the process. The client address
 * comes from X-Real-IP / X-Forwarded-For only when the connection's peer is listed in AIOTIC_MCP_TRUST_PROXY
 * (`1` = loopback; `gateway` = the container's default gateway, where a proxy on the host arrives from;
 * `private`; `any`; CIDR ranges).
 *
 * Usage log (AIOTIC_MCP_ANALYTICS_DIR): one JSON line per request (health probes excluded, repeated
 * rate-limited/blocked requests collapsed) with the client address, country (local database,
 * AIOTIC_MCP_GEOIP_DB), MCP client name and version, the tool and its arguments, result size and timing.
 * Bounded by AIOTIC_MCP_RETENTION_DAYS, AIOTIC_MCP_LOG_DAY_MAX_MB and AIOTIC_MCP_LOG_MAX_MB. Aggregated by stats.ts.
 *
 * Tenant tools never exist here: index.ts refuses to start this transport when any tenant variable is set.
 */
import fs from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildServer } from './server.js';
import { meta } from './docs.js';
import { Blocklist, normalizeIp, parseAddr, parseRule, ruleMatches, type Rule } from './blocklist.js';
import { GeoLookup } from './geo.js';
import { RateLimiter, bucketKey } from './ratelimit.js';
import { MiB, Sampler, UsageLog, type RpcInfo, type UsageEvent } from './usage.js';

export interface HttpOptions {
  port: number;
  host: string;
  /** Peers whose X-Real-IP / X-Forwarded-For is believed (null: none). */
  trustProxy: Trust | null;
  trustSpec: string;
  /** Host header values that are served; empty = any. */
  allowedHosts: string[];
  /** Origin header values that are accepted; a request with an Origin not listed here is refused (empty = all refused). */
  allowedOrigins: string[];
  rateBurst: number;
  ratePerSecond: number;
  maxBodyBytes: number;
  analyticsDir?: string;
  logDayMaxBytes: number;
  logMaxBytes: number;
  geoipDb?: string;
  blocklistFile?: string;
  retentionDays: number;
  docsUrl: string;
}

const list = (v: string | undefined) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);

export function optionsFromEnv(env: NodeJS.ProcessEnv, port: number): HttpOptions {
  const num = (v: string | undefined, def: number) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n > 0 ? n : def; };
  return {
    port,
    host: env.AIOTIC_MCP_HOST || '127.0.0.1',
    trustProxy: parseTrust(env.AIOTIC_MCP_TRUST_PROXY),
    trustSpec: env.AIOTIC_MCP_TRUST_PROXY || '',
    allowedHosts: list(env.AIOTIC_MCP_ALLOWED_HOSTS).map((h) => h.toLowerCase()),
    allowedOrigins: list(env.AIOTIC_MCP_ALLOWED_ORIGINS).map((o) => o.toLowerCase().replace(/\/$/, '')),
    rateBurst: num(env.AIOTIC_MCP_RATE_BURST, 60),
    ratePerSecond: num(env.AIOTIC_MCP_RATE_PER_SECOND, 1),
    maxBodyBytes: num(env.AIOTIC_MCP_MAX_BODY, 256 * 1024),
    analyticsDir: env.AIOTIC_MCP_ANALYTICS_DIR || undefined,
    logDayMaxBytes: num(env.AIOTIC_MCP_LOG_DAY_MAX_MB, 128) * MiB,
    logMaxBytes: num(env.AIOTIC_MCP_LOG_MAX_MB, 512) * MiB,
    geoipDb: env.AIOTIC_MCP_GEOIP_DB || undefined,
    blocklistFile: env.AIOTIC_MCP_BLOCKLIST || undefined,
    retentionDays: num(env.AIOTIC_MCP_RETENTION_DAYS, 180),
    docsUrl: `${meta.site_url}/ai/mcp-server`,
  };
}

const header = (req: IncomingMessage, name: string): string | undefined => { const v = req.headers[name]; return Array.isArray(v) ? v[0] : v; };
const isLoopback = (addr: string) => addr === '::1' || /^127\./.test(addr);

/** A string from untrusted JSON: only primitives are converted (an object with a broken toString must not throw). */
export function safeStr(v: unknown, max: number): string {
  if (typeof v === 'string') return v.slice(0, max);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).slice(0, max);
  return '';
}

export interface Trust { any: boolean; loopback: boolean; rules: Rule[]; notes: string[] }

/** The IPv4 default gateway from a Linux routing table (/proc/net/route); null when there is none or off Linux. */
export function defaultGateway(route: string | null = readRouteTable()): string | null {
  if (!route) return null;
  for (const line of route.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 3 || f[1] !== '00000000' || !/^[0-9a-f]{8}$/i.test(f[2])) continue;
    return [6, 4, 2, 0].map((i) => parseInt(f[2].slice(i, i + 2), 16)).join('.'); // little-endian hex
  }
  return null;
}
function readRouteTable(): string | null { try { return fs.readFileSync('/proc/net/route', 'utf8'); } catch { return null; } }

/** AIOTIC_MCP_TRUST_PROXY: `1`/`true`/`loopback`, `gateway`, `private` (RFC 1918 + fc00::/7), `any`, or CIDRs, comma-separated. */
export function parseTrust(spec: string | undefined): Trust | null {
  if (!spec || spec === '0' || spec === 'false') return null;
  const t: Trust = { any: false, loopback: false, rules: [], notes: [] };
  for (const tok of (spec === '1' || spec === 'true' ? 'loopback' : spec).split(',').map((x) => x.trim()).filter(Boolean)) {
    if (tok === 'any') t.any = true;
    else if (tok === 'loopback') t.loopback = true;
    else if (tok === 'gateway') { const g = defaultGateway(); if (g) { t.rules.push(parseRule(g) as Rule); t.notes.push(`gateway=${g}`); } else console.error('AIOTIC_MCP_TRUST_PROXY: "gateway" cannot be determined on this system; nothing is trusted for it'); }
    else if (tok === 'private') for (const c of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7']) t.rules.push(parseRule(c) as Rule);
    else { const r = parseRule(tok); if (r) t.rules.push(r); else console.error(`AIOTIC_MCP_TRUST_PROXY: ignoring "${tok}"`); }
  }
  return t;
}
export function trustedPeer(peer: string, trust: Trust | null): boolean {
  if (!trust) return false;
  if (trust.any) return true;
  const ip = normalizeIp(peer);
  if (trust.loopback && isLoopback(ip)) return true;
  const a = parseAddr(ip);
  return !!a && trust.rules.some((r) => ruleMatches(r, a));
}

/** The client address: the proxy's header when the connection's peer is trusted, otherwise the socket peer. */
export function clientIp(req: IncomingMessage, trust: Trust | null): string {
  const remote = req.socket.remoteAddress || 'unknown';
  if (trustedPeer(remote, trust)) {
    const real = header(req, 'x-real-ip')?.trim();
    if (real && isIP(real)) return normalizeIp(real);
    const fwd = header(req, 'x-forwarded-for');
    if (fwd) { const last = fwd.split(',').pop()!.trim(); if (isIP(last)) return normalizeIp(last); }
  }
  return normalizeIp(remote);
}

function readBody(req: IncomingMessage, max: number): Promise<{ text: string; bytes: number } | 'too-large'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0, done = false;
    req.on('data', (c: Buffer) => {
      if (done) return;
      n += c.length;
      if (n > max) { done = true; req.pause(); resolve('too-large'); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve({ text: Buffer.concat(chunks).toString('utf8'), bytes: n }); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

/** What the request asks for, for the usage log: method, MCP client on initialize, tool and arguments on tools/call. */
export function describeRpc(body: unknown): RpcInfo | null {
  const msgs = Array.isArray(body) ? body : [body];
  const first = msgs.find((m) => m && typeof m === 'object' && typeof (m as { method?: unknown }).method === 'string') as { method: string; params?: unknown } | undefined;
  if (!first) return null;
  const out: RpcInfo = { method: safeStr(first.method, 60) };
  if (msgs.length > 1) out.batch = msgs.length;
  const p = first.params && typeof first.params === 'object' && !Array.isArray(first.params) ? (first.params as Record<string, unknown>) : {};
  if (first.method === 'initialize') {
    const ci = p.clientInfo && typeof p.clientInfo === 'object' ? (p.clientInfo as Record<string, unknown>) : null;
    if (ci && typeof ci.name === 'string') out.client = { name: ci.name.slice(0, 80), version: safeStr(ci.version, 40) };
    const pv = safeStr(p.protocolVersion, 20);
    if (pv) out.protocol = pv;
  }
  if (first.method === 'tools/call') {
    out.tool = safeStr(p.name, 80);
    out.args = bounded(p.arguments);
  }
  return out;
}

/** Arguments as logged: complete when small, otherwise a preview, never more than ~600 characters; never throws. */
export function bounded(v: unknown): unknown {
  if (v === undefined) return undefined;
  let s: string | undefined;
  try { s = JSON.stringify(v); } catch { return { unserialisable: true }; }
  if (s === undefined) return undefined;
  return s.length <= 600 ? v : { truncated: true, preview: s.slice(0, 600) };
}

const json = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => {
  if (res.headersSent) { res.end(); return; }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra });
  res.end(JSON.stringify(body));
};

export async function startHttp(o: HttpOptions): Promise<Server> {
  const limiter = new RateLimiter(o.rateBurst, o.ratePerSecond);
  const blocklist = new Blocklist(o.blocklistFile);
  const geo = new GeoLookup(o.geoipDb);
  const usage = new UsageLog(o.analyticsDir, { maxDayBytes: o.logDayMaxBytes, maxTotalBytes: o.logMaxBytes });
  const sampler = new Sampler<UsageEvent>();
  const startedAt = new Date();
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => void) => { const t = setInterval(fn, ms); t.unref(); timers.push(t); };

  // Windows that ended with suppressed refusals are written as one summary line each (`collapsed`, counting only the
  // suppressed requests), so no count is ever lost.
  const flushSampler = (now = Date.now()) => {
    sampler.sweep(now);
    for (const w of sampler.drain()) if (w.last) usage.record({ ...w.last, ...(w.key.endsWith(':*') ? { ip: 'many', country: null, continent: null, ua: null } : {}), ts: new Date().toISOString(), repeats: w.skipped, collapsed: true, ms: 0, bytes_in: 0, bytes_out: 0 });
  };
  every(60_000, () => { limiter.sweep(); flushSampler(); });
  const housekeeping = () => {
    if (!o.analyticsDir) return;
    try {
      const removed = UsageLog.retention(o.analyticsDir, o.retentionDays);
      if (removed.length) console.error(`usage log: removed ${removed.length} file(s) older than ${o.retentionDays} days`);
      usage.enforceTotal();
    } catch (e) { console.error('usage log: housekeeping failed:', (e as Error).message); }
  };
  housekeeping();
  every(10 * 60_000, housekeeping);

  const health = () => ({ ok: true, name: 'aiotic-mcp', version: meta.guide_version, revision: meta.publication?.revision ?? null, channel: meta.publication?.channel ?? null, api_version: meta.api_version, started_at: startedAt.toISOString(), uptime_s: Math.round((Date.now() - startedAt.getTime()) / 1000), log_dropped_today: usage.droppedToday });

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const t0 = process.hrtime.bigint();
    const bytes0 = req.socket.bytesWritten;
    const ip = clientIp(req, o.trustProxy);
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/healthz') { json(res, 200, health()); return; } // health probes are not usage: never logged

    const g = geo.lookup(ip);
    const ev: UsageEvent = { ts: new Date().toISOString(), ip, country: g.country, continent: g.continent, ua: header(req, 'user-agent')?.slice(0, 200) ?? null, method: req.method || '', path: url.pathname.slice(0, 200), status: 0, ms: 0, bytes_in: 0, bytes_out: 0 };
    let recorded = false;
    const record = () => {
      if (recorded) return;
      recorded = true;
      ev.status = res.statusCode;
      ev.ms = Math.round(Number(process.hrtime.bigint() - t0) / 1e4) / 100;
      ev.bytes_out = Math.max(0, req.socket.bytesWritten - bytes0);
      // Refusals are collapsed per status and address (IPv6 by /64, like the rate limiter): one line per minute.
      if (ev.status >= 400) {
        const skipped = sampler.admit(`${ev.status}:${bucketKey(ip)}`, ev);
        if (skipped === null) return;
        if (skipped > 0) ev.repeats = skipped;
      }
      usage.record(ev);
    };
    res.once('finish', record);
    res.once('close', record);

    if (blocklist.has(ip)) { ev.blocked = true; json(res, 403, { error: 'blocked' }); return; }
    // Every answer below costs the client a token, refusals included, so no path can be hammered faster than /mcp.
    const wait = limiter.take(bucketKey(ip));
    if (wait > 0) { ev.limited = true; json(res, 429, { error: 'rate limited' }, { 'retry-after': String(wait) }); return; }
    const host = (header(req, 'host') || '').toLowerCase();
    if (o.allowedHosts.length && !o.allowedHosts.includes(host)) { ev.error = `host ${host.slice(0, 80)}`; json(res, 421, { error: 'unexpected Host' }); return; }
    const origin = header(req, 'origin');
    if (origin !== undefined && !o.allowedOrigins.includes(origin.toLowerCase().replace(/\/$/, ''))) { ev.error = `origin ${origin.slice(0, 80)}`; json(res, 403, { error: 'origin not allowed' }); return; }

    if (url.pathname === '/') { res.writeHead(302, { location: o.docsUrl, 'cache-control': 'no-store' }); res.end(); return; }
    if (url.pathname === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end('User-agent: *\nDisallow: /\n'); return; }
    if (url.pathname !== '/mcp') { json(res, 404, { error: 'not found' }); return; }

    let parsed: unknown;
    if (req.method === 'POST') {
      let body: Awaited<ReturnType<typeof readBody>>;
      try { body = await readBody(req, o.maxBodyBytes); } catch (e) { ev.error = `read: ${(e as Error).message}`; json(res, 400, { error: 'bad request' }); return; }
      if (body === 'too-large') { ev.error = 'body too large'; json(res, 413, { error: 'request body too large' }, { connection: 'close' }); return; }
      ev.bytes_in = body.bytes;
      try { parsed = JSON.parse(body.text); } catch { ev.error = 'invalid json'; json(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }); return; }
      try { ev.rpc = describeRpc(parsed); } catch (e) { ev.rpc = { method: 'unreadable' }; console.error('describeRpc failed:', e); }
    }

    const mcp = buildServer({
      tenant: null,
      onTool: (t) => { ev.rpc = { ...(ev.rpc || {}), method: 'tools/call', tool: t.name, args: bounded(t.args) }; ev.result = { is_error: t.isError, chars: t.chars, items: t.items }; },
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void transport.close(); void mcp.close(); });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, parsed);
    } catch (err) {
      ev.error = (err as Error).message?.slice(0, 200);
      console.error('request failed:', err);
      json(res, 500, { error: 'internal error' });
    }
  };

  const server = createServer((req, res) => {
    // One error boundary around everything: whatever a request contains, the process stays up.
    handle(req, res).catch((err) => {
      console.error('unexpected error while handling a request:', err);
      try { json(res, 500, { error: 'internal error' }); } catch { /* socket gone */ }
    });
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  server.maxHeadersCount = 100;
  server.on('clientError', (err, socket) => { if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
  process.on('unhandledRejection', (reason) => console.error('unhandled rejection (the server keeps running):', reason));

  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(o.port, o.host, () => resolve()); });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : o.port;
  console.error(`@aiotic/mcp docs mode listening on http://${o.host}:${port}/mcp (${meta.guide_version}; proxy ${o.trustProxy ? `trusted from ${o.trustSpec}${o.trustProxy.notes.length ? ' (' + o.trustProxy.notes.join(', ') + ')' : ''}` : 'not trusted'}; hosts ${o.allowedHosts.length ? o.allowedHosts.join(',') : 'any'}; origins ${o.allowedOrigins.length ? o.allowedOrigins.join(',') : 'none accepted'}; usage log ${usage.enabled ? `on, ${Math.round(o.logDayMaxBytes / MiB)} MB/day, ${Math.round(o.logMaxBytes / MiB)} MB total, ${o.retentionDays} days` : 'off'}; geo ${geo.ready ? 'on' : 'off'}; blocklist ${blocklist.size} entr${blocklist.size === 1 ? 'y' : 'ies'})`);

  const shutdown = (signal: string) => {
    console.error(`${signal}: shutting down`);
    for (const t of timers) clearInterval(t);
    const bye = () => { flushSampler(Number.MAX_SAFE_INTEGER); return usage.flush().finally(() => process.exit(0)); };
    server.close(bye);
    server.closeIdleConnections();
    const t = setTimeout(() => { server.closeAllConnections(); void bye(); }, 10_000);
    t.unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  return server;
}
