#!/usr/bin/env node
/**
 * @aiotic/mcp — entry point.
 *
 *   aiotic-mcp                 stdio transport (docs mode; tenant mode when AIOTIC_BASE_URL + AIOTIC_API_KEY are set)
 *   aiotic-mcp --http 3333     Streamable HTTP transport on :3333 — DOCS MODE ONLY. Refuses to start when ANY tenant
 *                              variable is set, so a hosted instance can never carry a key. Options: see http.ts.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './server.js';
import { tenantConfigFromEnv } from './tenant.js';
import { optionsFromEnv, startHttp } from './http.js';

/** Every variable that belongs to tenant mode. None of them may be present when the HTTP transport starts. */
export const TENANT_VARIABLES = ['AIOTIC_BASE_URL', 'AIOTIC_API_KEY', 'AIOTIC_SYNC_API_KEY', 'AIOTIC_MCP_ALLOW_WRITES', 'AIOTIC_MCP_ALLOW_DANGEROUS'];

const args = process.argv.slice(2);
const httpIdx = args.indexOf('--http');

async function main(): Promise<void> {
  if (httpIdx >= 0) {
    const present = TENANT_VARIABLES.filter((k) => (process.env[k] ?? '') !== '');
    if (present.length) {
      console.error(`Refusing to start the HTTP transport: ${present.join(', ')} set in the environment. Tenant mode is stdio-only; a hosted server must not see any tenant variable.`);
      process.exit(2);
    }
    const raw = args[httpIdx + 1];
    const port = raw === undefined || raw.startsWith('-') ? 3333 : Number(raw);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.error(`--http needs a port number, got "${raw}"`);
      process.exit(2);
    }
    await startHttp(optionsFromEnv(process.env, port));
    return;
  }

  const tenant = tenantConfigFromEnv(process.env);
  const mcp = buildServer({ tenant });
  await mcp.connect(new StdioServerTransport());
  console.error(`@aiotic/mcp ready (${tenant ? `tenant mode → ${tenant.baseUrl}; writes ${tenant.allowWrites ? 'ON' : 'off'}; dangerous ${tenant.allowDangerous ? 'ON' : 'off'}` : 'docs mode'})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
