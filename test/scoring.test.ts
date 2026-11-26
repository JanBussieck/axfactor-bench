import { describe, expect, it } from 'vitest';
import { auditScore } from '../src/audit/onboarding.js';
import {
  deriveEfficiencyRefs,
  efficiencyScore,
  flakiness,
  knowledgeScore,
  logScale,
  passScore,
  rankBands,
  scoreService,
  total,
  type ScoredRun,
} from '../src/scoring/score.js';

let n = 0;
const run = (p: Partial<ScoredRun> & Pick<ScoredRun, 'outcome'>): ScoredRun => ({
  id: `r${n++}`,
  service: 'svc',
  task: 't1',
  agent: { agent: 'a' },
  mode: 'open',
  cost_usd: 1,
  wall_s: 100,
  tool_calls: 20,
  findings: [],
  ...p,
});

describe('build success', () => {
  it('averages pass share over tasks, then over agents', () => {
    const runs = [
      // agent a: t1 2/2, t2 0/2 -> 0.5
      run({ outcome: 'pass' }), run({ outcome: 'pass' }),
      run({ outcome: 'fail', task: 't2' }), run({ outcome: 'fail', task: 't2' }),
      // agent b: t1 1/1 -> 1.0, with many runs that must not outweigh agent a
      run({ outcome: 'pass', agent: { agent: 'b' } }),
    ];
    expect(passScore(runs)).toBeCloseTo(75);
  });

  it('leaves infra errors and not-supported cells out', () => {
    expect(passScore([run({ outcome: 'pass' }), run({ outcome: 'infra_error' }), run({ outcome: 'not_supported' })])).toBe(100);
    expect(passScore([run({ outcome: 'infra_error' })])).toBeNull();
  });
});

describe('model knowledge', () => {
  it('is half pass rate, half made-up penalty', () => {
    const closed = [
      run({ outcome: 'pass', mode: 'closed', findings: [{ kind: 'fake_package' }] }),
      run({ outcome: 'fail', mode: 'closed', findings: [{ kind: 'fake_method' }, { kind: 'fake_method' }, { kind: 'handoff' }] }),
    ];
    // pass 50; made-up mean 1.5 -> 100 - 30 = 70; (50 + 70) / 2
    expect(knowledgeScore(closed)).toBeCloseTo(60);
  });

  it('ignores findings that still need review', () => {
    const closed = [run({ outcome: 'pass', mode: 'closed', findings: [{ kind: 'fake_method', needs_review: true }] })];
    expect(knowledgeScore(closed)).toBe(100);
  });
});

describe('efficiency', () => {
  it('log scale is 100 at fast, 0 at slow, 50 at the geometric mean', () => {
    expect(logScale(1, 1, 100)).toBe(100);
    expect(logScale(100, 1, 100)).toBe(0);
    expect(logScale(10, 1, 100)).toBeCloseTo(50);
  });

  it('needs 4 passing runs', () => {
    const refs = { t1: { cost_usd: [0.5, 2] as [number, number], wall_s: [60, 600] as [number, number], tool_calls: [10, 80] as [number, number] } };
    const three = [run({ outcome: 'pass' }), run({ outcome: 'pass' }), run({ outcome: 'pass' })];
    expect(efficiencyScore(three, refs)).toMatchObject({ score: 0 });
    const s = efficiencyScore([...three, run({ outcome: 'pass' })], refs).score!;
    expect(s).toBeGreaterThan(0);
    expect(s).toBeLessThan(100);
  });

  it('derives refs from the 10th and 90th percentile of passing runs', () => {
    const runs = Array.from({ length: 11 }, (_, i) => run({ outcome: 'pass', cost_usd: i + 1, wall_s: 10 * (i + 1), tool_calls: i + 1 }));
    const refs = deriveEfficiencyRefs(runs);
    expect(refs.t1.cost_usd).toEqual([2, 10]);
  });
});

describe('total and intervals', () => {
  it('weights dimensions and reweights when some are missing', () => {
    const all = { build: 100, human: 100, knowledge: 100, efficiency: 100, recovery: 100, surface: 100 };
    expect(total(all).total).toBe(100);
    const partial = total({ ...all, knowledge: null, efficiency: null, recovery: null, build: 0 });
    // build 0 (35) + human 100 (15) + surface 100 (15) over 65
    expect(partial.total).toBeCloseTo((30 / 65) * 100);
    expect(partial.missing).toEqual(['knowledge', 'efficiency', 'recovery']);
  });

  it('bootstraps a 5-95 interval that contains the point estimate', () => {
    const runs = [
      ...Array.from({ length: 5 }, (_, i) => run({ outcome: i < 3 ? 'pass' : 'fail' })),
      ...Array.from({ length: 5 }, (_, i) => run({ outcome: i < 2 ? 'pass' : 'fail', task: 't2' })),
    ];
    const s = scoreService('svc', { runs, human: { svc: 80 }, surface: { svc: 60 }, refs: deriveEfficiencyRefs(runs), bootstrap: 500 });
    expect(s.dimensions.build).toBeCloseTo(50);
    expect(s.ci.build![0]).toBeLessThanOrEqual(50);
    expect(s.ci.build![1]).toBeGreaterThanOrEqual(50);
    expect(s.first_try_rate).toBeCloseTo(0.5);
    expect(s.partial).toBe(true);
  });

  it('flags mixed cells as flaky', () => {
    expect(flakiness([run({ outcome: 'pass' }), run({ outcome: 'fail' }), run({ outcome: 'pass', task: 't2' }), run({ outcome: 'pass', task: 't2' })])).toBe(0.5);
  });

  it('gives overlapping services a shared rank band', () => {
    const mk = (service: string, t: number, lo: number, hi: number) =>
      ({ service, total: t, ci: { total: [lo, hi], build: null } }) as never;
    const bands = rankBands([mk('a', 80, 70, 90), mk('b', 75, 65, 85), mk('c', 40, 30, 50)]);
    expect(bands).toEqual({ a: [1, 2], b: [1, 2], c: [3, 3] });
  });
});

describe('onboarding audit', () => {
  it('subtracts points for steps an agent cannot do', () => {
    const s = auditScore({
      service: 'x',
      audit_date: '2026-11-30',
      auditor: 'test',
      needs_account: true,
      steps: [
        { type: 'email_verification', note: '' },
        { type: 'dashboard_step', note: 'create key' },
        { type: 'dashboard_step', note: 'create project', agent_doable: true },
        { type: 'credit_card', note: '' },
      ],
    });
    expect(s.score).toBe(50);
  });

  it('floors at 0 and gives libraries 100', () => {
    expect(auditScore({ service: 'x', audit_date: '', auditor: '', needs_account: true, steps: [{ type: 'waitlist_or_sales', note: '' }, { type: 'credit_card', note: '' }, { type: 'phone_verification', note: '' }] }).score).toBe(0);
    expect(auditScore({ service: 'x', audit_date: '', auditor: '', needs_account: false, steps: [] }).score).toBe(100);
  });
});
