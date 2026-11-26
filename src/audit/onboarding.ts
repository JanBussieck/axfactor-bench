/** Human interventions dimension: the onboarding audit (PLAN.md 3.6). */

export const STEP_POINTS = {
  oauth_click: 5,
  email_verification: 10,
  dashboard_step: 10,
  dns_setup: 10,
  captcha: 15,
  phone_verification: 20,
  credit_card: 30,
  waitlist_or_sales: 50,
} as const;

export type StepType = keyof typeof STEP_POINTS;

export interface AuditStep {
  type: StepType;
  note: string;
  /** True when an agent can do this step alone with a documented API or CLI call. Then it costs 0. */
  agent_doable?: boolean;
  evidence?: string;
}

export interface Audit {
  service: string;
  audit_date: string;
  auditor: string;
  needs_account: boolean;
  /** Seconds from start to a working test key, from the screen recording. */
  time_to_key_s?: number;
  recording?: string;
  steps: AuditStep[];
}

export function auditScore(a: Audit): { score: number; points_lost: number; steps: (AuditStep & { points: number })[] } {
  if (!a.needs_account) return { score: 100, points_lost: 0, steps: [] };
  const steps = a.steps.map((s) => {
    if (!(s.type in STEP_POINTS)) throw new Error(`${a.service}: unknown step type ${s.type}. Known: ${Object.keys(STEP_POINTS).join(', ')}`);
    return { ...s, points: s.agent_doable ? 0 : STEP_POINTS[s.type] };
  });
  const lost = steps.reduce((n, s) => n + s.points, 0);
  return { score: Math.max(0, 100 - lost), points_lost: lost, steps };
}
