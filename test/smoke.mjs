// Smoke test for @aiotic/mcp.
//   1. stdio, docs mode: docs tools present, tenant tools absent, answers correct
//   2. stdio, tenant mode (gated): tenant tools present, writes and dangerous tools refused without the flags
//   3. HTTP (hosted docs mode): health, MCP round-trip, proxy trust boundary, blocklist, rate limit, body limits,
//      usage log contents, statistics aggregation, refusal to start with tenant credentials
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, '..', 'dist', 'index.js');
const metaData = JSON.parse(fs.readFileSync(path.join(here, '..', 'data', 'meta.json'), 'utf8'));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AIOTIC_')));
const fail = (label, msg) => { console.error(`✗ ${label}: ${msg}`); process.exit(1); };
const assert = (label) => (cond, msg) => { if (!cond) fail(label, msg); };

// ---------------------------------------------------------------- stdio -----------------------------------------
async function runStdio(envExtra, label, expectTenant) {
  const ok = assert(label);
  const transport = new StdioClientTransport({ command: 'node', args: [entry], env: { ...env, ...envExtra }, stderr: 'pipe' });
  const client = new Client({ name: 'smoke', version: '0' });
  await client.connect(transport);
  // What a client reads on connect: the edition of the guide, and the key facts the package's data carries, whole.
  const said = client.getInstructions() ?? '';
  const edition = client.getServerVersion()?.version ?? '';
  ok(edition === metaData.guide_version && /^(revision \d+|development preview)$/.test(edition), `the server names the guide edition as "${edition}"`);
  ok(said.startsWith(`AIOTIC Integrator Guide, ${edition} (API v${metaData.api_version}).`), `the greeting is wrong: ${said.split('\n')[0]}`);
  ok(!/vrevision|vdevelopment/.test(said), 'the greeting puts a "v" in front of the guide edition');
  ok(Array.isArray(metaData.key_facts) && metaData.key_facts.length >= 5, 'data/meta.json carries no key facts');
  ok(metaData.key_facts.every((f) => said.includes(`\n- ${f}\n`)), 'the instructions leave out or change a key fact of data/meta.json');
  ok(said.split('\n').filter((l) => l.startsWith('- ')).length === metaData.key_facts.length, 'the instructions hold a fact that data/meta.json does not have');
  ok(['`409`', '`504`', 'SEND_UNCONFIRMED', 'review_notes', 'bulk sync'].every((t) => said.includes(t)), 'the key facts miss a contract an assistant must know before it writes code');
  ok(said.includes(expectTenant ? 'Tenant mode is active' : 'Docs mode: no tenant configured.'), 'the instructions do not say which mode is active');
  const tools = (await client.listTools()).tools.map((t) => t.name);
  ok(tools.includes('search_guide') && tools.includes('get_endpoint'), 'docs tools missing');
  ok(tools.includes('get_order_status') === expectTenant, `tenant tools ${expectTenant ? 'missing' : 'present'}`);
  const s = await client.callTool({ name: 'search_guide', arguments: { query: 'idempotency request_id', limit: 3 } });
  ok(JSON.parse(s.content[0].text).length > 0, 'search returned nothing');
  const e = await client.callTool({ name: 'get_endpoint', arguments: { ref: 'sendOrderToErp' } });
  ok(JSON.parse(e.content[0].text).path === '/erp/send/{request_id}', 'get_endpoint wrong');
  const w = await client.callTool({ name: 'get_endpoint', arguments: { ref: 'erpReceiveOrder' } });
  const receive = JSON.parse(w.content[0].text);
  ok(receive.webhook === 'erpReceiveOrder', 'webhook lookup wrong');
  ok(['200', '409', '504'].every((s) => receive.responses?.[s]?.content?.['application/json']?.examples), 'an answer of the receive endpoint is missing');
  const gone = await client.callTool({ name: 'get_page', arguments: { path: '/orders/processing-webhook' } });
  ok(/does not call/.test(gone.content[0].text), 'the page that says the processing webhook is unavailable is missing');
  const sc = await client.callTool({ name: 'get_schema', arguments: { name: 'ErpReceiveResponse' } });
  ok(JSON.parse(sc.content[0].text).required.includes('success'), 'schema wrong');
  const p = await client.callTool({ name: 'get_page', arguments: { path: '/receiving/erp-receive-endpoint' } });
  ok(p.content[0].text.includes('success'), 'page wrong');
  if (expectTenant) {
    const gated = await client.callTool({ name: 'send_order_to_erp', arguments: { request_id: '550e8400-e29b-41d4-a716-446655440000' } });
    ok(gated.isError && /disabled/.test(gated.content[0].text), 'dangerous tool not gated');
    const w2 = await client.callTool({ name: 'upsert_product', arguments: { item_number: 'X', language_code: 'nl', description: 'x' } });
    ok(w2.isError && /disabled/.test(w2.content[0].text), 'write tool not gated');
  }
  await client.close();
  console.log(`✓ ${label}: ${tools.length} tools`);
}

// ---------------------------------------------------------------- HTTP ------------------------------------------
/** Start `dist/index.js --http <port>` (0 = any) with extra env; resolves with the port once the server listens. */
function startHttp(envExtra, port = 0) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [entry, '--http', String(port)], { env: { ...env, ...envExtra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c) => {
      err += c.toString();
      const m = err.match(/listening on http:\/\/[^:]+:(\d+)\/mcp/);
      if (m) resolve({ child, port: Number(m[1]), stderr: () => err });
    });
    child.on('exit', (code) => reject(new Error(`server exited with ${code}: ${err}`)));
    setTimeout(() => reject(new Error(`server did not start: ${err}`)), 10_000).unref();
  });
}
const stop = (child) => new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5000).unref(); });
const initBody = (name = 'raw') => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name, version: '0' } } });
const post = (port, body, headers = {}) => fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body });

async function runHttp() {
  const label = 'http docs mode';
  const ok = assert(label);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiotic-mcp-smoke-'));
  const blocklist = path.join(tmp, 'blocklist.txt');
  fs.writeFileSync(blocklist, '# test\n203.0.113.7\n198.51.100.0/24   # a range\n2001:db8::/32\nnot-an-ip\n');
  const analytics = path.join(tmp, 'analytics');
  // an old day file that retention must remove
  fs.mkdirSync(analytics, { recursive: true });
  fs.writeFileSync(path.join(analytics, 'events-2020-01-01.jsonl'), '{"ts":"2020-01-01T00:00:00Z"}\n');

  const { child, port } = await startHttp({ AIOTIC_MCP_TRUST_PROXY: '1', AIOTIC_MCP_RATE_BURST: '12', AIOTIC_MCP_RATE_PER_SECOND: '1', AIOTIC_MCP_ANALYTICS_DIR: analytics, AIOTIC_MCP_BLOCKLIST: blocklist, AIOTIC_MCP_RETENTION_DAYS: '30', AIOTIC_MCP_MAX_BODY: '2048' });
  try {
    // health
    const h = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
    ok(h.ok === true && typeof h.version === 'string' && 'revision' in h && typeof h.uptime_s === 'number', `healthz wrong: ${JSON.stringify(h)}`);
    // retention ran at start
    ok(!fs.existsSync(path.join(analytics, 'events-2020-01-01.jsonl')), 'retention did not remove the old day file');
    // redirect + robots + 404
    const r = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' });
    ok(r.status === 302 && /\/ai\/mcp-server$/.test(r.headers.get('location') || ''), `root redirect wrong: ${r.status} ${r.headers.get('location')}`);
    ok((await (await fetch(`http://127.0.0.1:${port}/robots.txt`)).text()).includes('Disallow: /'), 'robots.txt wrong');
    ok((await fetch(`http://127.0.0.1:${port}/nope`)).status === 404, 'unknown path not 404');

    // full MCP round-trip through the SDK client
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { 'x-real-ip': '192.0.2.50' } } });
    const client = new Client({ name: 'smoke-http', version: '0.0.1' });
    await client.connect(transport);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    ok(tools.includes('search_guide') && !tools.includes('get_order_status'), `wrong tool set over HTTP: ${tools.join(',')}`);
    const s = await client.callTool({ name: 'search_guide', arguments: { query: 'idempotency request_id', limit: 3 } });
    ok(JSON.parse(s.content[0].text).length > 0, 'search over HTTP returned nothing');
    const e = await client.callTool({ name: 'get_endpoint', arguments: { ref: 'sendOrderToErp' } });
    ok(JSON.parse(e.content[0].text).path === '/erp/send/{request_id}', 'get_endpoint over HTTP wrong');
    await client.close();

    // blocklist: exact address, range, IPv6 range (addresses arrive via the trusted proxy header)
    ok((await post(port, initBody(), { 'x-real-ip': '203.0.113.7' })).status === 403, 'blocked address not refused');
    ok((await post(port, initBody(), { 'x-real-ip': '198.51.100.9' })).status === 403, 'blocked range not refused');
    ok((await post(port, initBody(), { 'x-forwarded-for': '2001:db8:1::5' })).status === 403, 'blocked IPv6 range not refused');
    ok((await post(port, initBody(), { 'x-real-ip': '198.51.101.9' })).status !== 403, 'unblocked neighbour refused');
    // blocklist reload on change
    fs.writeFileSync(blocklist, '192.0.2.200\n');
    await new Promise((r) => setTimeout(r, 5200));
    ok((await post(port, initBody(), { 'x-real-ip': '203.0.113.7' })).status !== 403, 'blocklist not reloaded (old entry still blocks)');
    ok((await post(port, initBody(), { 'x-real-ip': '192.0.2.200' })).status === 403, 'blocklist not reloaded (new entry does not block)');

    // rate limit: burst 12 per client address, independent per address
    const codes = [];
    for (let i = 0; i < 16; i++) codes.push((await post(port, initBody(), { 'x-real-ip': '192.0.2.1' })).status);
    ok(codes.filter((c) => c === 429).length >= 2 && codes.slice(0, 12).every((c) => c === 200), `rate limit wrong: ${codes.join(',')}`);
    const other = await post(port, initBody(), { 'x-real-ip': '192.0.2.2' });
    ok(other.status === 200, `another address was limited too: ${other.status}`);
    const limited = await post(port, initBody(), { 'x-real-ip': '192.0.2.1' });
    ok(limited.status === 429 && /^\d+$/.test(limited.headers.get('retry-after') || ''), 'no Retry-After on 429');

    // body limits
    ok((await post(port, '{', { 'x-real-ip': '192.0.2.3' })).status === 400, 'invalid JSON not 400');
    ok((await post(port, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(4000) } }), { 'x-real-ip': '192.0.2.4' })).status === 413, 'oversized body not 413');

    // usage log
    await new Promise((r) => setTimeout(r, 400));
    const files = fs.readdirSync(analytics).filter((f) => /^events-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
    ok(files.length === 1, `expected one day file, got ${files.join(',')}`);
    const events = fs.readFileSync(path.join(analytics, files[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const init = events.find((ev) => ev.rpc?.method === 'initialize' && ev.rpc.client?.name === 'smoke-http');
    ok(init && init.rpc.client.version === '0.0.1' && init.rpc.protocol && init.status === 200 && typeof init.ms === 'number' && init.ua, `initialize event wrong: ${JSON.stringify(init)}`);
    const call = events.find((ev) => ev.rpc?.tool === 'search_guide');
    ok(call && call.rpc.args.query === 'idempotency request_id' && call.result && call.result.items > 0 && call.result.is_error === false && call.result.chars > 0, `tool event wrong: ${JSON.stringify(call)}`);
    ok(events.some((ev) => ev.blocked && ev.ip === '203.0.113.7' && ev.status === 403), 'blocked event missing');
    ok(events.some((ev) => ev.limited && ev.ip === '192.0.2.1' && ev.status === 429), 'rate-limited event missing');
    ok(!events.some((ev) => ev.path === '/healthz'), 'health probes must not be logged');
    ok(events.every((ev) => !('rpc' in ev) || ev.rpc === null || typeof ev.rpc === 'object'), 'rpc field malformed');
    ok(!events.some((ev) => JSON.stringify(ev).includes('x'.repeat(700))), 'oversized arguments were logged in full');

    // statistics aggregation
    const { execFileSync } = await import('node:child_process');
    const stats = JSON.parse(execFileSync('node', [path.join(here, '..', 'dist', 'stats.js'), '--dir', analytics, '--days', '2'], { encoding: 'utf8' }));
    ok(stats.totals.events === events.length, `stats counted ${stats.totals.events} of ${events.length} events`);
    ok(stats.totals.tool_calls >= 2 && stats.totals.sessions >= 1 && stats.totals.rate_limited >= 1 && stats.totals.blocked >= 3, `stats totals wrong: ${JSON.stringify(stats.totals)}`);
    ok(events.filter((ev) => ev.limited && ev.ip === '192.0.2.1').length === 1, 'repeated rate-limited requests from one address must collapse into one entry per minute');
    ok(stats.top_queries[0]?.query === 'idempotency request_id', `top query wrong: ${JSON.stringify(stats.top_queries)}`);
    ok(stats.by_client.some((c) => c.name === 'smoke-http'), 'client missing from stats');
    ok(stats.by_tool.some((t) => t.tool === 'search_guide' && t.p50_ms >= 0), 'tool stats missing');
    ok(stats.top_ips.some((i) => i.ip === '192.0.2.1' && i.rate_limited >= 1), 'top_ips missing the limited address');
    ok(stats.per_day.length === 2 && stats.hours_utc.length === 24, 'per_day / hours shape wrong');
    console.log(`✓ ${label}: ${events.length} events logged, ${stats.totals.tool_calls} tool calls in stats`);
  } finally {
    await stop(child);
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // proxy headers are ignored when the proxy is not trusted
  {
    const ok2 = assert('http proxy trust');
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'aiotic-mcp-smoke-'));
    const bl = path.join(tmp2, 'blocklist.txt');
    fs.writeFileSync(bl, '203.0.113.7\n');
    const { child: c2, port: p2 } = await startHttp({ AIOTIC_MCP_BLOCKLIST: bl });
    try {
      ok2((await post(p2, initBody(), { 'x-real-ip': '203.0.113.7' })).status === 200, 'untrusted X-Real-IP was honoured');
    } finally { await stop(c2); }
    // a CIDR list that does not include the peer (loopback here) must not be trusted either …
    const { child: c3, port: p3 } = await startHttp({ AIOTIC_MCP_BLOCKLIST: bl, AIOTIC_MCP_TRUST_PROXY: '198.51.100.0/24,172.16.0.0/12' });
    try { ok2((await post(p3, initBody(), { 'x-real-ip': '203.0.113.7' })).status === 200, 'X-Real-IP honoured although the peer is outside the trusted ranges'); } finally { await stop(c3); }
    // … while a list that does include it is (the container setting: loopback,private)
    const { child: c4, port: p4 } = await startHttp({ AIOTIC_MCP_BLOCKLIST: bl, AIOTIC_MCP_TRUST_PROXY: 'loopback,private' });
    try { ok2((await post(p4, initBody(), { 'x-real-ip': '203.0.113.7' })).status === 403, 'X-Real-IP ignored although the peer is in the trusted ranges'); } finally { await stop(c4); fs.rmSync(tmp2, { recursive: true, force: true }); }
    console.log('✓ http proxy trust: forwarded headers believed only from peers listed in AIOTIC_MCP_TRUST_PROXY');
  }

  // tenant variables: the HTTP transport must refuse to start when ANY of them is set, alone or together
  for (const vars of [{ AIOTIC_BASE_URL: 'http://127.0.0.1:9', AIOTIC_API_KEY: 'dummy-key-for-gating-test' }, { AIOTIC_API_KEY: 'dummy-key-alone' }, { AIOTIC_SYNC_API_KEY: 'dummy-sync-key-alone' }, { AIOTIC_BASE_URL: 'http://127.0.0.1:9' }, { AIOTIC_MCP_ALLOW_WRITES: 'true' }, { AIOTIC_MCP_ALLOW_DANGEROUS: 'true' }]) {
    const code = await new Promise((resolve) => { const c = spawn('node', [entry, '--http', '0'], { env: { ...env, ...vars }, stdio: 'ignore' }); c.on('exit', resolve); });
    assert('http tenant refusal')(code === 2, `expected exit 2 with ${Object.keys(vars).join('+')}, got ${code}`);
  }
  console.log('✓ http tenant refusal: exit 2 with any tenant variable in the environment');
}

// ---------------------------------------------------------------- hardening: malformed input, Origin, Host ---------
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const rawPost = (port, body, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  req.on('error', reject); req.end(body);
});
async function runHardening() {
  const ok = assert('http hardening');
  const port = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiotic-mcp-hard-'));
  const { child } = await startHttp({ AIOTIC_MCP_ANALYTICS_DIR: path.join(tmp, 'a'), AIOTIC_MCP_ALLOWED_ORIGINS: 'http://localhost:6274', AIOTIC_MCP_ALLOWED_HOSTS: `127.0.0.1:${port}` }, port);
  const alive = async (what) => { const h = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json()).catch(() => null); ok(h?.ok === true && child.exitCode === null, `server died after ${what}`); };
  try {
    // malformed input: objects whose toString is not callable, wrong types, odd shapes — every one must be answered, none may end the process
    const evil = { toString: 1, valueOf: 1 };
    const cases = {
      'initialize with a broken version': JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: evil, capabilities: {}, clientInfo: { name: 'x', version: evil } } }),
      'initialize with a broken name': JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: evil, version: '1' } } }),
      'tools/call with a broken tool name': JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: evil, arguments: { query: evil } } }),
      'tools/call with array params': JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: ['search_guide'] }),
      'batch of junk': JSON.stringify([null, 1, 'x', { method: { a: 1 } }, { jsonrpc: '2.0', id: 3, method: 'ping', params: 'str' }]),
      'method is an object': JSON.stringify({ jsonrpc: '2.0', id: 4, method: { toString: 1 } }),
      'scalar body': '42',
      'deep nesting': '['.repeat(5000) + ']'.repeat(5000),
    };
    for (const [what, body] of Object.entries(cases)) {
      const status = await rawPost(port, body);
      ok(status < 500, `${what}: HTTP ${status}`);
      await alive(what);
    }
    // Origin: a browser origin is refused unless listed; non-browser clients send none
    ok((await rawPost(port, initBody(), { origin: 'http://evil.example' })) === 403, 'unlisted Origin accepted');
    ok((await rawPost(port, initBody(), { origin: 'http://localhost:6274' })) === 200, 'listed Origin refused');
    ok((await rawPost(port, initBody(), { origin: 'null' })) === 403, 'Origin null accepted');
    ok((await rawPost(port, initBody())) === 200, 'request without Origin refused');
    // Host: only the listed names are served
    ok((await rawPost(port, initBody(), { host: 'evil.example' })) === 421, 'unexpected Host accepted');
    ok((await rawPost(port, initBody(), { host: `127.0.0.1:${port}` })) === 200, 'own Host refused');
    await alive('the hardening checks');
    console.log(`✓ http hardening: ${Object.keys(cases).length} malformed requests answered, process alive; Origin and Host allow-lists enforced`);
  } finally { await stop(child); fs.rmSync(tmp, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------- units: usage log quotas, sampler, repeats --------
async function runLogUnits() {
  const ok = assert('log units');
  const { UsageLog, Sampler } = await import(path.join(here, '..', 'dist', 'usage.js'));
  const { aggregate } = await import(path.join(here, '..', 'dist', 'stats.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiotic-log-'));
  const today = new Date().toISOString().slice(0, 10);
  const ev = (i) => ({ ts: new Date().toISOString(), ip: `203.0.113.${i}`, country: null, ua: 'u', method: 'POST', path: '/mcp', status: 200, ms: 1, bytes_in: 10, bytes_out: 10 });
  const log = new UsageLog(dir, { maxDayBytes: 400, maxTotalBytes: 1500 });
  for (let i = 0; i < 20; i++) log.record(ev(i));
  await log.flush(); await new Promise((r) => setTimeout(r, 100)); await log.flush();
  const size = fs.statSync(UsageLog.fileFor(dir, today)).size;
  ok(size <= 400 && log.droppedToday > 0, `day cap not enforced: ${size} bytes written, ${log.droppedToday} dropped`);
  fs.writeFileSync(UsageLog.fileFor(dir, '2024-01-01'), 'x'.repeat(1000)); fs.writeFileSync(UsageLog.fileFor(dir, '2024-01-02'), 'x'.repeat(1000));
  const removed = log.enforceTotal();
  ok(removed[0] === 'events-2024-01-01.jsonl' && fs.existsSync(UsageLog.fileFor(dir, today)), `total cap wrong: removed ${removed}`);
  const s = new Sampler(1000);
  ok(s.admit('k', { n: 1 }, 0) === 0 && s.admit('k', { n: 2 }, 10) === null && s.admit('k', { n: 3 }, 20) === null && s.admit('k', { n: 4 }, 1500) === 2 && s.admit('other', null, 1500) === 0, 'sampler wrong');
  s.admit('k', { n: 5 }, 1600); s.admit('k', { n: 6 }, 1700);
  s.sweep(5000); const flushed = s.drain();
  ok(flushed.length === 1 && flushed[0].key === 'k' && flushed[0].skipped === 2 && flushed[0].last?.n === 6 && (s.sweep(9000), s.drain().length === 0), `sampler flush wrong: ${JSON.stringify(flushed)}`);
  // three refused requests from one address: one admitted line + one collapsed summary must count exactly three
  const three = new Sampler(1000);
  const first = three.admit('r', { i: 1 }, 0); three.admit('r', { i: 2 }, 1); three.admit('r', { i: 3 }, 2); three.sweep(5000);
  const sum = three.drain()[0];
  const counted = aggregate([{ ...ev(1), status: 429, limited: true, repeats: first || undefined }, { ...ev(1), status: 429, limited: true, repeats: sum.skipped, collapsed: true, ms: 0 }], today, today);
  ok(counted.totals.requests === 3 && counted.totals.rate_limited === 3 && counted.totals.events === 2 && counted.latency_ms.samples === 1, `three refusals must count as three: ${JSON.stringify(counted.totals)}`);
  // a full table keeps the suppressed counts of the keys it evicts
  const tiny = new Sampler(60_000, 2);
  tiny.admit('a', { a: 1 }, 0); tiny.admit('a', { a: 2 }, 1); tiny.admit('b', { b: 1 }, 2); tiny.admit('b', { b: 2 }, 3); tiny.admit('c', { c: 1 }, 4);
  const evicted = tiny.drain();
  ok(evicted.length === 2 && evicted.every((w) => w.skipped === 1), `counts lost when the key limit was hit: ${JSON.stringify(evicted)}`);
  // the summary queue itself is bounded: beyond its cap, summaries fold into one entry per status, counts intact
  const flood = new Sampler(1000, 100_000, 5);
  for (let i = 0; i < 50; i++) { flood.admit(`429:k${i}`, { i }, 0); flood.admit(`429:k${i}`, { i }, 1); flood.admit(`429:k${i}`, { i }, 2); }
  flood.sweep(5000);
  ok(flood.queued === 6, `queue not bounded: ${flood.queued}`);
  const drained = flood.drain();
  const total = drained.reduce((n, w) => n + w.skipped, 0);
  ok(drained.length === 6 && drained[5].key === '429:*' && total === 100 && flood.queued === 0, `folded overflow wrong: ${drained.length} entries, ${total} counted`);
  // the write queue is bounded as well
  const slow = new UsageLog(fs.mkdtempSync(path.join(os.tmpdir(), 'aiotic-q-')), { maxDayBytes: 1e9, maxTotalBytes: 1e9 });
  slow.writing = true; // simulate a stalled disk
  for (let i = 0; i < 20_050; i++) slow.record(ev(1));
  ok(slow.queue.length === 20_000 && slow.droppedToday === 50, `write queue not capped: ${slow.queue.length} queued, ${slow.droppedToday} dropped`);
  const st = aggregate([{ ...ev(1), status: 429, limited: true, repeats: 4 }, { ...ev(2), rpc: { method: 'tools/call', tool: 'search_guide', args: { query: 'x' } }, result: { is_error: false, chars: 10, items: 1 } }], today, today);
  ok(st.totals.rate_limited === 5 && st.totals.requests === 6 && st.totals.events === 2 && st.totals.tool_calls === 1, `repeats not counted: ${JSON.stringify(st.totals)}`);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('✓ log units: day cap, total cap, sampler flush and eviction keep counts, collapsed lines count exactly, queues bounded');
}

// ---------------------------------------------------------------- units: rate limiter and blocklist ---------------
async function runUnits() {
  const ok = assert('units');
  const { RateLimiter, bucketKey } = await import(path.join(here, '..', 'dist', 'ratelimit.js'));
  const { Blocklist } = await import(path.join(here, '..', 'dist', 'blocklist.js'));
  const { defaultGateway, parseTrust, trustedPeer } = await import(path.join(here, '..', 'dist', 'http.js'));
  const route = 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\neth0\t00000000\t011AAC0A\t0003\t0\t0\t0\t00000000\t0\t0\t0\neth0\t001AAC0A\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n';
  ok(defaultGateway(route) === '10.172.26.1', `gateway parsing wrong: ${defaultGateway(route)}`);
  ok(defaultGateway(null) === null && defaultGateway('Iface\n') === null, 'gateway must be null without a default route');
  const tr = parseTrust('loopback,172.26.0.1/32');
  ok(trustedPeer('127.0.0.1', tr) && trustedPeer('::ffff:172.26.0.1', tr) && !trustedPeer('172.26.0.2', tr) && !trustedPeer('203.0.113.1', tr), 'trusted-peer matching wrong');
  ok(parseTrust(undefined) === null && parseTrust('0') === null && trustedPeer('127.0.0.1', null) === false, 'empty trust must trust nobody');
  const now = 1_000_000;
  const rl = new RateLimiter(2, 1, 100);
  ok(rl.take('a', now) === 0 && rl.take('a', now) === 0 && rl.take('a', now) > 0, 'burst accounting wrong');
  for (let i = 0; i < 150; i++) rl.take(`flood-${i}`, now);           // more distinct addresses than the table holds
  ok(rl.take('a', now) > 0, 'a flood of new addresses reset an exhausted bucket');
  ok(rl.size <= 100, `table grew past its cap: ${rl.size}`);
  ok(rl.take('a', now + 1500) === 0, 'refill did not happen');
  ok(bucketKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd') === bucketKey('2001:db8:1:2:1:1:1:1') && bucketKey('2001:db8:1:2::1') !== bucketKey('2001:db8:1:3::1'), 'IPv6 /64 keying wrong');
  ok(bucketKey('203.0.113.7') === '203.0.113.7', 'IPv4 key must be the address');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiotic-bl-'));
  const f = path.join(tmp, 'blocklist.txt');
  fs.writeFileSync(f, '203.0.113.7\n');
  const bl = new Blocklist(f, 0);
  ok(bl.has('203.0.113.7') && !bl.has('203.0.113.8'), 'blocklist basic match wrong');
  fs.unlinkSync(f);
  ok(bl.has('203.0.113.7'), 'blocklist dropped its rules when the file disappeared (must fail closed)');
  fs.writeFileSync(f, '198.51.100.0/24\n');
  ok(bl.has('198.51.100.200') && !bl.has('203.0.113.7'), 'blocklist did not pick up the rewritten file');
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('✓ units: rate limiter keeps exhausted buckets under a flood, IPv6 keyed by /64, blocklist fails closed, gateway trust');
}

await runUnits();
await runStdio({}, 'docs mode', false);
await runStdio({ AIOTIC_BASE_URL: 'http://127.0.0.1:9', AIOTIC_API_KEY: 'dummy-key-for-gating-test' }, 'tenant mode (gated)', true);
await runHttp();
await runHardening();
await runLogUnits();
