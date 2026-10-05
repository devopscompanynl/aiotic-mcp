/**
 * Tenant mode — LOCAL ONLY. Keys come from the environment, are never echoed, and writes are
 * gated by AIOTIC_MCP_ALLOW_WRITES / AIOTIC_MCP_ALLOW_DANGEROUS (+ confirm:true per call).
 */
export interface TenantConfig {
  baseUrl: string;
  apiKey: string;
  syncKey?: string;
  allowWrites: boolean;
  allowDangerous: boolean;
  timeoutMs: number;
}

export function tenantConfigFromEnv(env: NodeJS.ProcessEnv): TenantConfig | null {
  const baseUrl = (env.AIOTIC_BASE_URL || '').replace(/\/+$/, '');
  const apiKey = env.AIOTIC_API_KEY || '';
  if (!baseUrl || !apiKey) return null;
  if (!/^https?:\/\//.test(baseUrl)) throw new Error('AIOTIC_BASE_URL must start with http:// or https://');
  return {
    baseUrl,
    apiKey,
    syncKey: env.AIOTIC_SYNC_API_KEY || undefined,
    allowWrites: env.AIOTIC_MCP_ALLOW_WRITES === 'true',
    allowDangerous: env.AIOTIC_MCP_ALLOW_DANGEROUS === 'true',
    timeoutMs: Number(env.AIOTIC_MCP_TIMEOUT_MS || 20000),
  };
}

const MAX_BODY = 60_000; // characters returned to the model

export class TenantClient {
  constructor(private readonly cfg: TenantConfig) {}

  private key(path: string): string {
    return this.cfg.syncKey && /^\/(customer|product|customer-product)\//.test(path) ? this.cfg.syncKey : this.cfg.apiKey;
  }

  async call(method: string, path: string, opts: { query?: Record<string, string | number | undefined>; json?: unknown; form?: FormData; auth?: boolean } = {}): Promise<{ status: number; body: unknown }> {
    const url = new URL(this.cfg.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': '@aiotic/mcp' };
    if (opts.auth !== false) headers['X-API-Key'] = this.key(path);
    let body: BodyInit | undefined;
    if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
    if (opts.form) body = opts.form;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.cfg.timeoutMs);
    try {
      const res = await fetch(url, { method, headers, body, signal: ctrl.signal });
      const text = await res.text();
      let parsed: unknown = text;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
      return { status: res.status, body: truncate(scrub(parsed, [this.cfg.apiKey, this.cfg.syncKey])) };
    } finally {
      clearTimeout(t);
    }
  }
}

/** Remove key material from anything that goes back to the model (belt and braces). */
function scrub(value: unknown, secrets: Array<string | undefined>): unknown {
  const s = JSON.stringify(value);
  if (s === undefined) return value;
  let out = s;
  for (const sec of secrets) if (sec && sec.length >= 8) out = out.split(sec).join('[redacted]');
  return JSON.parse(out);
}

function truncate(value: unknown): unknown {
  const s = JSON.stringify(value);
  if (s.length <= MAX_BODY) return value;
  return { truncated: true, note: `response truncated to ${MAX_BODY} characters`, preview: s.slice(0, MAX_BODY) };
}
