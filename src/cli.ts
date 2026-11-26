#!/usr/bin/env tsx
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { auditScore, type Audit } from './audit/onboarding.js';
import { runOne } from './harness/run.js';
import type { Mode } from './lib/task.js';
import { HARNESS_DIR, loadDotEnv, readJson, readYaml, ROOT, run, TASKS_DIR, writeJson } from './lib/util.js';
import { probeService, type ProbeResult, type ServiceDef } from './probe/surface.js';
import {
  deriveEfficiencyRefs,
  METHODOLOGY_VERSION,
  rankBands,
  scoreService,
  WEIGHTS,
  type EfficiencyRefs,
  type ScoredRun,
} from './scoring/score.js';

loadDotEnv();

const HELP = `ax: AX Factor benchmark

  ax images                         Build the agent and verifier images
  ax tasks                          List tasks and their services
  ax run --task T --service S --agent A [--mode open|closed|fault] [--runs N]
         [--model ID] [--no-proxy] [--keep-node-modules] [--out runs]
  ax probe [--services services/wave-a.yaml] [--only slug,...] [--out results/probes]
  ax audit [--audits audits]        Score onboarding audits
  ax score [--from runs] [--audits audits] [--probes results/probes]
           [--refs refs.json] [--out results/scores.json]

Agents: claude-code, reference (applies the reference solution; no tokens).
`;

const log = (m: string) => console.error(m);

async function cmdImages() {
  const dir = join(HARNESS_DIR, 'images');
  for (const [tag, file] of [
    ['axfactor/agent:dev', 'agent.Dockerfile'],
    ['axfactor/verifier:dev', 'verifier.Dockerfile'],
  ]) {
    log(`building ${tag}`);
    await run('docker', ['build', '-t', tag, '-f', join(dir, file), dir]);
  }
  await run('docker', ['pull', 'mitmproxy/mitmproxy:11.1.3']);
  log('images ready');
}

async function cmdTasks() {
  for (const id of await readdir(TASKS_DIR)) {
    if (!existsSync(join(TASKS_DIR, id, 'task.yaml'))) continue;
    const t = await readYaml<{ version: number; services: string[]; verifier: string }>(join(TASKS_DIR, id, 'task.yaml'));
    const refs = existsSync(join(TASKS_DIR, id, 'reference')) ? await readdir(join(TASKS_DIR, id, 'reference')) : [];
    console.log(`${id} v${t.version}  verifier=${t.verifier}  services=${t.services.join(',')}  reference=${refs.join(',') || 'none'}`);
  }
}

async function cmdRun(argv: string[]) {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      task: { type: 'string' },
      service: { type: 'string' },
      agent: { type: 'string', default: 'claude-code' },
      mode: { type: 'string', default: 'open' },
      runs: { type: 'string', default: '1' },
      model: { type: 'string' },
      out: { type: 'string', default: 'runs' },
      'no-proxy': { type: 'boolean', default: false },
      'keep-node-modules': { type: 'boolean', default: false },
    },
  });
  if (!v.task || !v.service) throw new Error('ax run needs --task and --service');
  if (!['open', 'closed', 'fault'].includes(v.mode!)) throw new Error('--mode must be open, closed or fault');
  const n = Number(v.runs);
  const outcomes: string[] = [];
  for (let i = 1; i <= n; i++) {
    log(`run ${i}/${n}: ${v.task} x ${v.service} x ${v.agent} (${v.mode})`);
    const rec = await runOne({
      task: v.task,
      service: v.service,
      agent: v.agent!,
      mode: v.mode as Mode,
      runNo: i,
      outDir: resolve(ROOT, v.out!),
      model: v.model,
      proxy: !v['no-proxy'],
      keepNodeModules: v['keep-node-modules'],
      log,
    });
    outcomes.push(rec.outcome);
    console.log(JSON.stringify({ id: rec.id, outcome: rec.outcome, reason: rec.outcome_reason, cost_usd: rec.cost_usd, wall_s: rec.wall_s, turns: rec.turns }));
  }
  const passes = outcomes.filter((o) => o === 'pass').length;
  const counted = outcomes.filter((o) => o === 'pass' || o === 'fail').length;
  log(`${passes}/${counted} passed${outcomes.length > counted ? `, ${outcomes.length - counted} not counted` : ''}`);
}

async function cmdProbe(argv: string[]) {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      services: { type: 'string', default: 'services/wave-a.yaml' },
      only: { type: 'string' },
      out: { type: 'string', default: 'results/probes' },
    },
  });
  let services = await readYaml<ServiceDef[]>(resolve(ROOT, v.services!));
  if (v.only) {
    const only = new Set(v.only.split(','));
    services = services.filter((s) => only.has(s.slug));
  }
  const rows: ProbeResult[] = [];
  // A few at a time, to be polite to vendor docs sites.
  for (let i = 0; i < services.length; i += 4) {
    const batch = await Promise.all(services.slice(i, i + 4).map((s) => probeService(s)));
    for (const r of batch) {
      await writeJson(resolve(ROOT, v.out!, `${r.service}.json`), r);
      rows.push(r);
      const mark = (k: string) => {
        const it = r.items[k as keyof typeof r.items];
        return it ? (it.ok === null ? '?' : it.ok ? 'Y' : '-') : ' ';
      };
      console.log(
        `${r.service.padEnd(16)} ${String(r.score).padStart(3)}  mcp:${mark('mcp')} llms:${mark('llms_txt')} openapi:${mark('openapi')} types:${mark('typed_api')} cli:${mark('cli_json')} skills:${mark('skills')} sandbox:${mark('sandbox')} offline:${mark('offline')}`,
      );
    }
  }
  log(`wrote ${rows.length} probe files to ${v.out}. ? = not checked yet (counts as 0).`);
}

async function loadAudits(dir: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  if (!existsSync(dir)) return out;
  for (const f of await readdir(dir)) {
    if (!f.endsWith('.yaml') || f.startsWith('_')) continue;
    const a = await readYaml<Audit>(join(dir, f));
    out[a.service] = auditScore(a).score;
  }
  return out;
}

async function cmdAudit(argv: string[]) {
  const { values: v } = parseArgs({ args: argv, options: { audits: { type: 'string', default: 'audits' } } });
  const dir = resolve(ROOT, v.audits!);
  for (const f of existsSync(dir) ? await readdir(dir) : []) {
    if (!f.endsWith('.yaml') || f.startsWith('_')) continue;
    const a = await readYaml<Audit>(join(dir, f));
    const s = auditScore(a);
    console.log(`${a.service.padEnd(16)} ${String(s.score).padStart(3)}  (${s.points_lost} points lost over ${s.steps.length} steps, ${a.audit_date})`);
  }
}

async function loadRuns(dir: string): Promise<ScoredRun[]> {
  const runs: ScoredRun[] = [];
  if (!existsSync(dir)) return runs;
  for (const d of await readdir(dir)) {
    const p = join(dir, d, 'run.json');
    if (existsSync(p)) runs.push(await readJson<ScoredRun>(p));
  }
  return runs;
}

async function cmdScore(argv: string[]) {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      from: { type: 'string', default: 'runs' },
      audits: { type: 'string', default: 'audits' },
      probes: { type: 'string', default: 'results/probes' },
      refs: { type: 'string' },
      out: { type: 'string', default: 'results/scores.json' },
      'include-unscoreable': { type: 'boolean', default: false },
    },
  });
  let runs = await loadRuns(resolve(ROOT, v.from!));
  // Reference runs prove a task is solvable. They are never scored.
  runs = runs.filter((r) => r.agent?.agent !== 'reference');
  if (v['include-unscoreable']) runs = runs.map((r) => ({ ...r, scoreable: true }));
  const human = await loadAudits(resolve(ROOT, v.audits!));
  const surface: Record<string, number> = {};
  const probeDir = resolve(ROOT, v.probes!);
  for (const f of existsSync(probeDir) ? await readdir(probeDir) : []) {
    const p = await readJson<ProbeResult>(join(probeDir, f));
    surface[p.service] = p.score;
  }
  const refs: EfficiencyRefs = v.refs ? await readJson(resolve(ROOT, v.refs)) : deriveEfficiencyRefs(runs);
  const services = [...new Set([...runs.map((r) => r.service), ...Object.keys(human), ...Object.keys(surface)])].sort();
  const scores = services.map((s) => scoreService(s, { runs, human, surface, refs }));
  const bands = rankBands(scores);
  await writeJson(resolve(ROOT, v.out!), {
    schema: 'axfactor.scores/1',
    methodology: METHODOLOGY_VERSION,
    weights: WEIGHTS,
    generated_at: new Date().toISOString(),
    efficiency_refs: refs,
    efficiency_refs_source: v.refs ? v.refs : 'derived from these runs (first round)',
    services: scores.map((s) => ({ ...s, rank_band: bands[s.service] ?? null })),
  });

  const f = (x: number | null) => (x === null ? '  -' : x.toFixed(0).padStart(3));
  console.log('service          total  [ci 5-95]   build human know  eff  rec surf  n   flags');
  for (const s of [...scores].sort((a, b) => (b.total ?? -1) - (a.total ?? -1))) {
    const ci = s.ci.total ? `[${s.ci.total[0].toFixed(0)}-${s.ci.total[1].toFixed(0)}]` : '';
    const d = s.dimensions;
    console.log(
      `${s.service.padEnd(16)} ${f(s.total)}${s.partial ? '*' : ' '}  ${ci.padEnd(10)} ${f(d.build)}  ${f(d.human)}  ${f(d.knowledge)}  ${f(d.efficiency)}  ${f(d.recovery)}  ${f(d.surface)}  ${String(s.n.build).padStart(3)}  ${s.flags.join('; ')}`,
    );
  }
  log(`* partial: some dimensions have no data yet; the total is reweighted over the rest. Wrote ${v.out}.`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'images':
      return cmdImages();
    case 'tasks':
      return cmdTasks();
    case 'run':
      return cmdRun(rest);
    case 'probe':
      return cmdProbe(rest);
    case 'audit':
      return cmdAudit(rest);
    case 'score':
      return cmdScore(rest);
    default:
      console.log(HELP);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
