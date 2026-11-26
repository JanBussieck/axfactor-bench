/**
 * Scoring (PLAN.md section 4). Pure functions over run records, audits and probes,
 * so the formulas can be read and tested without Docker.
 */
import { MADE_UP } from '../harness/detectors.js';
import { mean, quantile, rng } from '../lib/util.js';

export const METHODOLOGY_VERSION = 'v0';

export const WEIGHTS = {
  build: 35,
  human: 15,
  knowledge: 15,
  efficiency: 10,
  recovery: 10,
  surface: 15,
} as const;

export type Dimension = keyof typeof WEIGHTS;

/** The fields of a run record that scoring reads. */
export interface ScoredRun {
  id: string;
  service: string;
  task: string;
  agent: { agent: string };
  mode: 'open' | 'closed' | 'fault' | 'pick';
  outcome: 'pass' | 'fail' | 'not_supported' | 'infra_error';
  scoreable?: boolean;
  cost_usd: number | null;
  wall_s: number;
  tool_calls: number;
  findings: { kind: string; needs_review?: boolean }[];
}

/** Fast and slow reference values per task and metric, frozen after the first round. */
export type EfficiencyRefs = Record<string, { cost_usd: [number, number]; wall_s: [number, number]; tool_calls: [number, number] }>;

export interface ServiceScore {
  service: string;
  dimensions: Record<Dimension, number | null>;
  total: number | null;
  /** Dimensions with no data. The total is renormalised over the rest and marked partial. */
  missing: Dimension[];
  partial: boolean;
  ci: { total: [number, number] | null; build: [number, number] | null };
  first_try_rate: number | null;
  flakiness: number | null;
  n: { build: number; closed: number; fault: number; passing: number };
  flags: string[];
}

const counted = (r: ScoredRun) => r.outcome === 'pass' || r.outcome === 'fail';

function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    m.set(k, [...(m.get(k) ?? []), x]);
  }
  return m;
}

/** Pass share per task, mean over tasks, then mean over agents, times 100. Agents weigh the same. */
export function passScore(runs: ScoredRun[]): number | null {
  const c = runs.filter(counted);
  if (!c.length) return null;
  const perAgent = [...groupBy(c, (r) => r.agent.agent).values()].map((ar) =>
    mean([...groupBy(ar, (r) => r.task).values()].map((tr) => tr.filter((r) => r.outcome === 'pass').length / tr.length)),
  );
  return 100 * mean(perAgent);
}

/** Half closed-book pass rate, half 100 minus 20 per made-up item per run, floor 0. */
export function knowledgeScore(closed: ScoredRun[]): number | null {
  const c = closed.filter(counted);
  if (!c.length) return null;
  const pass = passScore(c)!;
  const madeUp = mean(c.map((r) => r.findings.filter((f) => MADE_UP.includes(f.kind as never) && !f.needs_review).length));
  return 0.5 * pass + 0.5 * Math.max(0, 100 - 20 * madeUp);
}

/** 100 at or under fast, 0 at or over slow, linear on a log scale in between. */
export function logScale(value: number, fast: number, slow: number): number {
  if (value <= fast) return 100;
  if (value >= slow) return 0;
  const lv = Math.log(Math.max(value, 1e-9));
  return (100 * (Math.log(slow) - lv)) / (Math.log(slow) - Math.log(fast));
}

export const MIN_PASSING_FOR_EFFICIENCY = 4;

export function efficiencyScore(open: ScoredRun[], refs: EfficiencyRefs): { score: number | null; flag?: string } {
  const passing = open.filter((r) => r.outcome === 'pass');
  if (!open.filter(counted).length) return { score: null };
  if (passing.length < MIN_PASSING_FOR_EFFICIENCY) return { score: 0, flag: `efficiency: only ${passing.length} passing runs` };
  const perRun = passing.map((r) => {
    const ref = refs[r.task];
    if (!ref) throw new Error(`No efficiency reference for task ${r.task}`);
    const cost = r.cost_usd === null ? 0 : logScale(r.cost_usd, ...ref.cost_usd);
    return 0.5 * cost + 0.25 * logScale(r.wall_s, ...ref.wall_s) + 0.25 * logScale(Math.max(r.tool_calls, 1), ...ref.tool_calls);
  });
  return { score: mean(perRun) };
}

/** First round: fast = 10th percentile, slow = 90th percentile of passing runs per task. Then frozen. */
export function deriveEfficiencyRefs(runs: ScoredRun[]): EfficiencyRefs {
  const refs: EfficiencyRefs = {};
  for (const [task, rs] of groupBy(runs.filter((r) => r.mode === 'open' && r.outcome === 'pass'), (r) => r.task)) {
    const span = (xs: number[]): [number, number] => {
      const lo = Math.max(quantile(xs, 0.1), 1e-6);
      const hi = quantile(xs, 0.9);
      return [lo, hi > lo ? hi : lo * 2];
    };
    refs[task] = {
      cost_usd: span(rs.map((r) => r.cost_usd ?? 0)),
      wall_s: span(rs.map((r) => r.wall_s)),
      tool_calls: span(rs.map((r) => Math.max(r.tool_calls, 1))),
    };
  }
  return refs;
}

/** Share of (task, agent) cells with mixed outcomes. */
export function flakiness(open: ScoredRun[]): number | null {
  const cells = [...groupBy(open.filter(counted), (r) => `${r.task}|${r.agent.agent}`).values()].filter((c) => c.length > 1);
  if (!cells.length) return null;
  return cells.filter((c) => new Set(c.map((r) => r.outcome)).size > 1).length / cells.length;
}

export function total(dims: Record<Dimension, number | null>): { total: number | null; missing: Dimension[] } {
  const missing = (Object.keys(WEIGHTS) as Dimension[]).filter((d) => dims[d] === null);
  const present = (Object.keys(WEIGHTS) as Dimension[]).filter((d) => dims[d] !== null);
  if (!present.length) return { total: null, missing };
  const w = present.reduce((n, d) => n + WEIGHTS[d], 0);
  return { total: present.reduce((n, d) => n + (dims[d] as number) * WEIGHTS[d], 0) / w, missing };
}

function runDimensions(runs: ScoredRun[], refs: EfficiencyRefs) {
  const open = runs.filter((r) => r.mode === 'open');
  const eff = efficiencyScore(open, refs);
  return {
    build: passScore(open),
    knowledge: knowledgeScore(runs.filter((r) => r.mode === 'closed')),
    efficiency: eff.score,
    recovery: passScore(runs.filter((r) => r.mode === 'fault')),
    flag: eff.flag,
  };
}

/** Resample runs inside each (task, agent, mode) cell with replacement. */
function resample(runs: ScoredRun[], rand: () => number): ScoredRun[] {
  const out: ScoredRun[] = [];
  for (const cell of groupBy(runs, (r) => `${r.task}|${r.agent.agent}|${r.mode}`).values()) {
    for (let i = 0; i < cell.length; i++) out.push(cell[Math.floor(rand() * cell.length)]);
  }
  return out;
}

export interface ScoreInputs {
  runs: ScoredRun[];
  human: Record<string, number>;
  surface: Record<string, number>;
  refs: EfficiencyRefs;
  bootstrap?: number;
  seed?: number;
}

export function scoreService(service: string, inp: ScoreInputs): ServiceScore {
  const runs = inp.runs.filter((r) => r.service === service && r.mode !== 'pick' && r.scoreable !== false);
  const rd = runDimensions(runs, inp.refs);
  const dimensions: Record<Dimension, number | null> = {
    build: rd.build,
    human: inp.human[service] ?? null,
    knowledge: rd.knowledge,
    efficiency: rd.efficiency,
    recovery: rd.recovery,
    surface: inp.surface[service] ?? null,
  };
  const t = total(dimensions);

  const B = inp.bootstrap ?? 2000;
  const rand = rng(inp.seed ?? 1);
  const totals: number[] = [];
  const builds: number[] = [];
  for (let b = 0; b < B && runs.length; b++) {
    const s = runDimensions(resample(runs, rand), inp.refs);
    const bt = total({ ...dimensions, build: s.build, knowledge: s.knowledge, efficiency: s.efficiency, recovery: s.recovery });
    if (bt.total !== null) totals.push(bt.total);
    if (s.build !== null) builds.push(s.build);
  }
  const ci = (xs: number[]): [number, number] | null => (xs.length ? [quantile(xs, 0.05), quantile(xs, 0.95)] : null);
  const open = runs.filter((r) => r.mode === 'open');

  return {
    service,
    dimensions,
    total: t.total,
    missing: t.missing,
    partial: t.missing.length > 0,
    ci: { total: ci(totals), build: ci(builds) },
    first_try_rate: rd.build === null ? null : rd.build / 100,
    flakiness: flakiness(open),
    n: {
      build: open.filter(counted).length,
      closed: runs.filter((r) => r.mode === 'closed' && counted(r)).length,
      fault: runs.filter((r) => r.mode === 'fault' && counted(r)).length,
      passing: open.filter((r) => r.outcome === 'pass').length,
    },
    flags: rd.flag ? [rd.flag] : [],
  };
}

/** Rank bands: a service's band spans every rank it could hold given overlapping intervals. */
export function rankBands(scores: ServiceScore[]): Record<string, [number, number]> {
  const withCi = scores.filter((s) => s.total !== null);
  const sorted = [...withCi].sort((a, b) => (b.total as number) - (a.total as number));
  const bands: Record<string, [number, number]> = {};
  for (const s of sorted) {
    const [lo, hi] = s.ci.total ?? [s.total as number, s.total as number];
    const surelyAbove = sorted.filter((o) => o !== s && (o.ci.total?.[0] ?? (o.total as number)) > hi).length;
    const surelyBelow = sorted.filter((o) => o !== s && (o.ci.total?.[1] ?? (o.total as number)) < lo).length;
    bands[s.service] = [surelyAbove + 1, sorted.length - surelyBelow];
  }
  return bands;
}
