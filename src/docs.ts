/** Docs-mode data: the guide index, the OpenAPI document and payload examples (built by scripts/build-mcp-index.mjs). */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import MiniSearch from 'minisearch';

const DATA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const load = <T>(name: string): T => JSON.parse(fs.readFileSync(path.join(DATA, name), 'utf8')) as T;

export interface GuideSection { heading: string; anchor: string; level: number; text: string }
export interface GuidePage { path: string; section: string; title: string; url: string; summary: string; markdown: string; sections: GuideSection[] }
export interface Publication { channel: string; revision: number | null; commit: string; published_at: string | null; line: string }
export interface Meta { guide_version: string; publication?: Publication; api_version: string; site_url: string; statuses: string[]; sendable: string[]; landed: string[]; terminal: string[]; key_facts: string[] }

export const guide = load<GuidePage[]>('guide.json');
export const openapi = load<any>('openapi.json');
export const examples = load<Record<string, { description: string; value: unknown }>>('examples.json');
export const meta = load<Meta>('meta.json');

interface Doc { id: string; page: string; title: string; heading: string; anchor: string; section: string; text: string }
const docs: Doc[] = [];
for (const p of guide) {
  for (const s of p.sections) docs.push({ id: `${p.path}#${s.anchor}`, page: p.path, title: p.title, heading: s.heading || p.title, anchor: s.anchor, section: p.section, text: s.text });
}
const index = new MiniSearch<Doc>({ fields: ['title', 'heading', 'text'], storeFields: ['page', 'title', 'heading', 'anchor', 'section', 'text'], searchOptions: { boost: { title: 3, heading: 2 }, prefix: true, fuzzy: 0.15 } });
index.addAll(docs);

export function searchGuide(query: string, limit = 8) {
  return index.search(query).slice(0, limit).map((r) => ({
    page: r.page,
    url: `${meta.site_url}${r.page}${r.anchor ? '#' + r.anchor : ''}`,
    title: r.title,
    heading: r.heading,
    section: r.section,
    score: Math.round(r.score * 100) / 100,
    snippet: String(r.text).slice(0, 400),
  }));
}

export function getPage(p: string) {
  const norm = '/' + p.replace(/^\/+/, '').replace(/\.md$/, '').replace(/\/$/, '');
  return guide.find((g) => g.path === norm || g.path === norm + '/' || g.path.replace(/\/$/, '') === norm) ?? null;
}

const METHODS = ['get', 'post', 'put', 'delete', 'patch'];
export interface EndpointSummary { operationId: string; method: string; path: string; summary: string; tag: string; auth: string; audience: string }

function authOf(op: any, p: string): string {
  if (Array.isArray(op.security) && op.security.length === 0) return 'none';
  if (/^\/(customer|product|customer-product)\//.test(p)) return 'X-API-Key: integration key or sync key';
  return 'X-API-Key: integration key';
}

export function listEndpoints(tag?: string): EndpointSummary[] {
  const out: EndpointSummary[] = [];
  for (const [p, item] of Object.entries<any>(openapi.paths)) {
    for (const m of METHODS) {
      const op = item[m];
      if (!op) continue;
      if (tag && !(op.tags || []).includes(tag)) continue;
      out.push({ operationId: op.operationId, method: m.toUpperCase(), path: p, summary: op.summary || '', tag: op.tags?.[0] || '', auth: authOf(op, p), audience: op['x-audience'] || 'public' });
    }
  }
  if (!tag || tag === 'webhooks') {
    for (const [name, item] of Object.entries<any>(openapi.webhooks || {})) out.push({ operationId: name, method: 'POST', path: `<your URL> (webhook: ${name})`, summary: item.post.summary, tag: 'webhooks', auth: 'X-API-KEY: the key you gave AIOTIC', audience: 'implemented by you' });
  }
  return out;
}

function deref(node: any, depth = 0): any {
  if (depth > 6 || !node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((n) => deref(n, depth + 1));
  if (node.$ref) {
    const name = String(node.$ref).split('/').pop() as string;
    const target = node.$ref.includes('/schemas/') ? openapi.components.schemas[name] : openapi.components.responses[name];
    return { $schema: name, ...deref(target, depth + 1) };
  }
  const out: any = {};
  for (const [k, v] of Object.entries(node)) out[k] = deref(v, depth + 1);
  return out;
}

export function getEndpoint(ref: string) {
  const r = ref.trim();
  for (const [p, item] of Object.entries<any>(openapi.paths)) {
    for (const m of METHODS) {
      const op = item[m];
      if (!op) continue;
      if (op.operationId === r || `${m.toUpperCase()} ${p}` === r.toUpperCase().replace(/^([A-Z]+)\s+/, '$1 ')) {
        return { method: m.toUpperCase(), path: p, auth: authOf(op, p), ...deref(op) };
      }
    }
  }
  const wh = openapi.webhooks?.[r];
  if (wh) return { method: 'POST', path: '<your URL>', webhook: r, ...deref(wh.post) };
  return null;
}

export function getSchema(name: string) {
  const s = openapi.components.schemas[name];
  return s ? deref(s) : null;
}

export function listSchemas(): string[] {
  return Object.keys(openapi.components.schemas);
}
