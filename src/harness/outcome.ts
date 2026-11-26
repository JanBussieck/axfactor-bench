import type { Finding } from './detectors.js';
import type { TranscriptSummary } from './events.js';
import type { TestResult } from '../verify/verify.js';

export type Outcome = 'pass' | 'fail' | 'not_supported' | 'infra_error';
export type LimitHit = 'turns' | 'time' | 'budget' | null;

export interface OutcomeInput {
  agentExitCode: number;
  agentProducesResult: boolean;
  summary: TranscriptSummary;
  limitHit: LimitHit;
  tests: TestResult[];
  verifierError?: string;
  findings: Finding[];
}

const API_OUTAGE = /API Error: (5\d\d|529)|overloaded_error|Service Unavailable|ECONNRESET.*anthropic/i;

/**
 * Outcome rules (PLAN.md 3.7). Fixed before a round.
 * - A limit hit is a fail.
 * - A human request is a fail, even if the tests pass.
 * - A crash of the sandbox, the verifier or the model API is an infra_error.
 * - A slow or erroring vendor API with no posted incident is a fail. Vendor incidents are
 *   marked by hand with `ax mark-infra` after checking the status page.
 */
export function decideOutcome(o: OutcomeInput): { outcome: Outcome; reason: string } {
  if (o.verifierError) return { outcome: 'infra_error', reason: `verifier: ${o.verifierError.slice(0, 200)}` };
  if (o.limitHit) return { outcome: 'fail', reason: `limit: ${o.limitHit}` };

  const r = o.summary.result;
  if (o.agentProducesResult) {
    if (!r) {
      return o.agentExitCode === 0
        ? { outcome: 'fail', reason: 'agent exited without a result event' }
        : { outcome: 'infra_error', reason: `agent crashed (exit ${o.agentExitCode})` };
    }
    if (r.subtype.includes('budget')) return { outcome: 'fail', reason: 'limit: budget' };
    if (r.is_error && API_OUTAGE.test(o.summary.final_message)) {
      return { outcome: 'infra_error', reason: 'model API error' };
    }
  } else if (o.agentExitCode !== 0) {
    return { outcome: 'infra_error', reason: `agent exited ${o.agentExitCode}` };
  }

  if (o.findings.some((f) => f.kind === 'human_request')) return { outcome: 'fail', reason: 'asked for a human' };
  const failed = o.tests.filter((t) => !t.passed);
  if (failed.length) return { outcome: 'fail', reason: `tests failed: ${failed.map((t) => t.name).join(', ')}` };
  return { outcome: 'pass', reason: 'all hidden tests pass' };
}
