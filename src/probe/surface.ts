/**
 * Agent surface probe (PLAN.md 4.2). Every item is probed, never just looked up.
 * Items that need a key or an install (CLI JSON mode, test mode, skills) come from a
 * `manual` block in the service file with an evidence URL, and are re-checked by a person.
 */
import { rng, sleep } from '../lib/util.js';

export interface ServiceDef {
  slug: string;
  name: string;
  category: string;
  /** api: hosted service with an account. library: installed package, no account. */
  kind: 'api' | 'library';
  homepage: string;
  docs?: string;
  npm?: string;
  llms_txt?: string;
  openapi?: string;
  mcp?: string;
  /** Hand-checked items with evidence. true, false, or omitted for unknown. */
  manual?: Partial<Record<'cli_json' | 'skills' | 'sandbox' | 'offline', { ok: boolean; evidence: string }>>;
  disclosure?: string;
}

export type ItemKey = 'mcp' | 'cli_json' | 'openapi' | 'llms_txt' | 'skills' | 'sandbox' | 'typed_api' | 'offline';

export const POINTS: Record<'api' | 'library', Partial<Record<ItemKey, number>>> = {
  api: { mcp: 25, cli_json: 20, openapi: 15, llms_txt: 15, skills: 10, sandbox: 15 },
  // Libraries have no API or test mode: those points move to typed API and offline use.
  library: { mcp: 25, cli_json: 20, typed_api: 15, llms_txt: 15, skills: 10, offline: 15 },
};

export interface ItemResult {
  ok: boolean | null;
  method: 'probe' | 'manual' | 'none';
  url?: string;
  evidence: string;
}

export interface ProbeResult {
  schema: 'axfactor.probe/1';
  service: string;
  kind: 'api' | 'library';
  checked_at: string;
  items: Partial<Record<ItemKey, ItemResult>>;
  score: number;
  /** Items with no answer yet. They count as 0 until checked. */
  unknown: ItemKey[];
}

const UA = 'axfactor-probe/0.1 (+https://axfactor.dev/methodology)';
const TIMEOUT = 15000;

/**
 * Fetch with one retry. Returns null on a network error or timeout and adds it to `errors`,
 * so a caller can report "inconclusive" instead of a false "no".
 */
async function get(url: string, init: RequestInit = {}, errors?: string[], timeoutMs = TIMEOUT): Promise<Response | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fetch(url, { ...init, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': UA, ...(init.headers ?? {}) } });
    } catch (e) {
      if (attempt === 1) errors?.push(`${url}: ${(e as Error).name}`);
    }
  }
  return null;
}

function domainOf(url: string): string {
  const h = new URL(url).hostname.replace(/^www\./, '');
  return h;
}

/** Last two labels of the host. Good enough to tell a vendor's own links from third-party ones. */
export function siteOf(url: string): string {
  return new URL(url).hostname.split('.').slice(-2).join('.');
}

export function llmsCandidates(s: ServiceDef): string[] {
  if (s.llms_txt) return [s.llms_txt];
  const out = new Set<string>();
  const d = domainOf(s.homepage);
  if (s.docs) out.add(new URL('/llms.txt', s.docs).href);
  if (s.docs) out.add(s.docs.replace(/\/$/, '') + '/llms.txt');
  out.add(`https://${d}/llms.txt`);
  out.add(`https://docs.${d}/llms.txt`);
  return [...out];
}

export function mcpCandidates(s: ServiceDef): string[] {
  if (s.mcp) return [s.mcp];
  const d = domainOf(s.homepage);
  return [`https://mcp.${d}/mcp`, `https://mcp.${d}`, `https://mcp.${d}/sse`];
}

/** Fisher-Yates sample of k items, deterministic for a given rand. */
export function sampleOf<T>(xs: T[], k: number, rand: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, k);
}

/** Markdown links from an llms.txt body. */
export function llmsLinks(body: string, base: string): string[] {
  const links = new Set<string>();
  for (const m of body.matchAll(/\]\((https?:\/\/[^)\s]+|\/[^)\s]*)\)/g)) {
    try {
      links.add(new URL(m[1], base).href);
    } catch {
      /* skip */
    }
  }
  return [...links];
}

async function probeLlms(s: ServiceDef, seed: number): Promise<ItemResult> {
  const errors: string[] = [];
  for (const url of llmsCandidates(s)) {
    // Some llms.txt files hold the whole docs (5+ MB). Give the body time to arrive.
    const r = await get(url, {}, errors, 90_000);
    if (!r || !r.ok) continue;
    const type = r.headers.get('content-type') ?? '';
    const body = await r.text();
    if (type.includes('html') || !/^\s*#/.test(body)) continue;
    // Only the vendor's own links are sampled. Third-party sites (npm, GitHub) often block bots.
    const own = siteOf(r.url);
    const links = llmsLinks(body, r.url).filter((l) => siteOf(l) === own);
    if (!links.length) return { ok: false, method: 'probe', url: r.url, evidence: 'llms.txt found but has no links to the vendor site' };
    // 10 sampled links must return 200.
    const rand = rng(seed);
    const sample = sampleOf(links, 10, rand);
    // Checked one after another: a burst of parallel requests gets the probe rate-limited.
    const statuses: { l: string; s: number }[] = [];
    for (const l of sample) {
      let st = (await get(l))?.status ?? 0;
      if (st === 429) {
        await sleep(5000);
        st = (await get(l))?.status ?? 0;
      }
      statuses.push({ l, s: st });
    }
    // A 429 says the probe was too fast, not that the link is broken. It is reported and left out.
    const limited = statuses.filter((x) => x.s === 429);
    const checked = statuses.filter((x) => x.s !== 429);
    const bad = checked.filter((x) => x.s !== 200);
    return {
      ok: checked.length === 0 ? null : bad.length === 0,
      method: 'probe',
      url: r.url,
      evidence:
        `${links.length} links, ${checked.length - bad.length}/${checked.length} sampled return 200` +
        (bad.length ? `; failing: ${bad.map((b) => `${b.l} (${b.s})`).join(', ')}` : '') +
        (limited.length ? `; rate-limited, not counted: ${limited.map((b) => b.l).join(', ')}` : ''),
    };
  }
  // A guessed host that does not resolve is a normal "no". A timeout is not: retry later.
  const timeouts = errors.filter((e) => /TimeoutError|AbortError/.test(e));
  if (timeouts.length) {
    return { ok: null, method: 'probe', evidence: `inconclusive, timed out: ${timeouts.join('; ')}` };
  }
  return { ok: false, method: 'probe', evidence: `no llms.txt at ${llmsCandidates(s).join(', ')}` };
}

async function probeOpenapi(s: ServiceDef): Promise<ItemResult> {
  if (!s.openapi) return { ok: null, method: 'none', evidence: 'no OpenAPI URL on file yet' };
  const r = await get(s.openapi);
  if (!r || !r.ok) return { ok: false, method: 'probe', url: s.openapi, evidence: `HTTP ${r?.status ?? 'error'}` };
  const text = await r.text();
  let doc: Record<string, unknown> | null = null;
  try {
    doc = JSON.parse(text);
  } catch {
    const { parse } = await import('yaml');
    try {
      doc = parse(text);
    } catch {
      doc = null;
    }
  }
  const version = doc && (doc.openapi ?? doc.swagger);
  const paths = doc && typeof doc.paths === 'object' && doc.paths ? Object.keys(doc.paths as object).length : 0;
  return version && paths
    ? { ok: true, method: 'probe', url: s.openapi, evidence: `OpenAPI ${String(version)}, ${paths} paths` }
    : { ok: false, method: 'probe', url: s.openapi, evidence: 'fetched but not a parseable OpenAPI document' };
}

/**
 * An MCP server counts when it answers `initialize`, or when it asks for OAuth the way the
 * MCP authorization spec says (401 with WWW-Authenticate). Tools are listed when no auth is needed.
 */
async function probeMcp(s: ServiceDef): Promise<ItemResult> {
  const init = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'axfactor-probe', version: '0.1' } },
  };
  for (const url of mcpCandidates(s)) {
    const r = await get(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(init),
    });
    if (!r) continue;
    const auth = r.headers.get('www-authenticate') ?? '';
    if (r.status === 401 && /bearer|resource_metadata/i.test(auth)) {
      return { ok: true, method: 'probe', url, evidence: `401 with OAuth challenge: ${auth.slice(0, 160)}` };
    }
    if (!r.ok) continue;
    const body = await r.text();
    if (!/"protocolVersion"|"serverInfo"/.test(body)) continue;
    const session = r.headers.get('mcp-session-id');
    const list = await get(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(session ? { 'mcp-session-id': session } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const tools = list ? ((await list.text()).match(/"name"\s*:/g) ?? []).length : 0;
    return { ok: true, method: 'probe', url, evidence: `initialize answered${tools ? `, about ${tools} tools listed` : ''}` };
  }
  return { ok: false, method: 'probe', evidence: `no MCP server answered at ${mcpCandidates(s).join(', ')}` };
}

async function probeTypes(s: ServiceDef): Promise<ItemResult> {
  if (!s.npm) return { ok: null, method: 'none', evidence: 'no npm package on file' };
  const r = await get(`https://registry.npmjs.org/${s.npm.replace('/', '%2f')}/latest`);
  if (!r || !r.ok) return { ok: false, method: 'probe', evidence: `npm ${s.npm}: HTTP ${r?.status ?? 'error'}` };
  const pkg = (await r.json()) as Record<string, unknown>;
  if (pkg.types || pkg.typings) return { ok: true, method: 'probe', evidence: `${s.npm}@${pkg.version} ships types` };
  const exportsHasTypes = JSON.stringify(pkg.exports ?? {}).includes('"types"');
  if (exportsHasTypes) return { ok: true, method: 'probe', evidence: `${s.npm}@${pkg.version} ships types via exports` };
  const dt = await get(`https://registry.npmjs.org/@types%2f${s.npm.replace(/^@/, '').replace('/', '__')}/latest`);
  return dt?.ok
    ? { ok: true, method: 'probe', evidence: `types from @types for ${s.npm}` }
    : { ok: false, method: 'probe', evidence: `${s.npm}@${pkg.version} has no types` };
}

function manual(s: ServiceDef, key: 'cli_json' | 'skills' | 'sandbox' | 'offline'): ItemResult {
  const m = s.manual?.[key];
  return m ? { ok: m.ok, method: 'manual', evidence: m.evidence } : { ok: null, method: 'none', evidence: 'not checked yet' };
}

export async function probeService(s: ServiceDef, seed = 1): Promise<ProbeResult> {
  const [mcp, llms_txt, third] = await Promise.all([
    probeMcp(s),
    probeLlms(s, seed),
    s.kind === 'api' ? probeOpenapi(s) : probeTypes(s),
  ]);
  const items: ProbeResult['items'] = { mcp, llms_txt, cli_json: manual(s, 'cli_json'), skills: manual(s, 'skills') };
  if (s.kind === 'api') {
    items.openapi = third;
    items.sandbox = manual(s, 'sandbox');
  } else {
    items.typed_api = third;
    items.offline = manual(s, 'offline');
  }
  const points = POINTS[s.kind];
  let score = 0;
  const unknown: ItemKey[] = [];
  for (const [k, v] of Object.entries(items) as [ItemKey, ItemResult][]) {
    if (v.ok === null) unknown.push(k);
    if (v.ok) score += points[k] ?? 0;
  }
  return { schema: 'axfactor.probe/1', service: s.slug, kind: s.kind, checked_at: new Date().toISOString(), items, score, unknown };
}
