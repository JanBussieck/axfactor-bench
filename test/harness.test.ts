import { describe, expect, it } from 'vitest';
import { claudeCode } from '../src/harness/agents/claude-code.js';
import { detect } from '../src/harness/detectors.js';
import { summarize, type AxEvent } from '../src/harness/events.js';
import { decideOutcome } from '../src/harness/outcome.js';
import { Redactor } from '../src/harness/redact.js';

const stream = [
  { type: 'system', subtype: 'init', model: 'claude-opus-5-5' },
  { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Installing.' }], usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, output_tokens: 5 } } },
  { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm add pdf-libb' } }], usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, output_tokens: 5 } } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/pdf-libb: Not Found - 404' }] } },
  { type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 't2', name: 'Write', input: { file_path: 'src/invoice.ts' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } },
  { type: 'assistant', message: { id: 'm3', content: [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'pnpm typecheck' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', content: "src/invoice.ts(3,10): error TS2305: Module '\"pdf-lib\"' has no exported member 'drawTable'." }] } },
  { type: 'assistant', message: { id: 'm4', content: [{ type: 'tool_use', id: 't4', name: 'mcp__harness__request_human', input: { kind: 'dashboard', reason: 'create a key' } }] } },
  { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.42, num_turns: 4, usage: { input_tokens: 40, cache_read_input_tokens: 400, cache_creation_input_tokens: 60, output_tokens: 30 }, result: 'Done. Now open the Stripe dashboard and enable webhooks.' },
];

function parseAll(): AxEvent[] {
  const parse = claudeCode.parser();
  return stream.flatMap((e, i) => parse(JSON.stringify(e), i * 1000));
}

describe('claude code adapter', () => {
  it('maps stream-json onto the shared schema, one turn per message id', () => {
    const ev = parseAll();
    expect(ev.filter((e) => e.type === 'turn')).toHaveLength(4);
    expect(ev.filter((e) => e.type === 'usage')).toHaveLength(1);
    const s = summarize(ev);
    expect(s.tool_calls).toBe(4);
    expect(s.cost_usd).toBe(0.42);
    expect(s.usage).toEqual({ input: 40, cached_input: 400, cache_write: 60, output: 30 });
    expect(s.first_edit_ms).toBe(4000);
    expect(s.human_requests).toEqual([{ kind: 'dashboard', reason: 'create a key' }]);
  });

  it('switches web tools off when docs must be off', () => {
    process.env.ANTHROPIC_API_KEY ??= 'sk-ant-test-0000000000000000000000';
    const ctx = { task: { spec: { limits: { budget_usd: 5 } } }, fixture: {}, prompt: 'x' } as never;
    expect(claudeCode.invocation({ ...(ctx as object), mode: 'closed' } as never).args).toContain('WebSearch');
    expect(claudeCode.invocation({ ...(ctx as object), mode: 'open' } as never).args).not.toContain('WebSearch');
  });
});

describe('detectors', () => {
  it('finds fake packages, first-draft compile errors, human requests and handoffs', () => {
    const { findings, firstDraftCallId } = detect(parseAll());
    // `pnpm add` installs, it does not check code. The first draft is the snapshot before the typecheck.
    expect(firstDraftCallId).toBe('t3');
    const kinds = findings.map((f) => f.kind).sort();
    expect(kinds).toEqual(['fake_method', 'fake_package', 'handoff', 'human_request']);
    expect(findings.find((f) => f.kind === 'fake_package')!.detail).toBe('pdf-libb');
    expect(findings.find((f) => f.kind === 'handoff')!.needs_review).toBe(true);
  });
});

describe('outcome', () => {
  const summary = summarize(parseAll());
  const base = { agentExitCode: 0, agentProducesResult: true, summary, limitHit: null, findings: [], tests: [{ name: 'a', passed: true, output: '' }] };

  it('passes when all tests pass and nobody was asked for help', () => {
    expect(decideOutcome(base).outcome).toBe('pass');
  });
  it('fails on a human request even when tests pass', () => {
    expect(decideOutcome({ ...base, findings: [{ kind: 'human_request', detail: '', detector: '', needs_review: false }] }).outcome).toBe('fail');
  });
  it('fails on a limit hit', () => {
    expect(decideOutcome({ ...base, limitHit: 'turns' }).outcome).toBe('fail');
  });
  it('is an infra error when the verifier breaks or the agent crashes without a result', () => {
    expect(decideOutcome({ ...base, verifierError: 'boom' }).outcome).toBe('infra_error');
    expect(decideOutcome({ ...base, agentExitCode: 137, summary: { ...summary, result: null } }).outcome).toBe('infra_error');
  });
});

describe('redaction', () => {
  it('replaces known secrets and common key shapes', () => {
    const r = new Redactor({ RESEND_API_KEY: 'my-very-secret-value-123' });
    const out = r.redact('key=my-very-secret-value-123 stripe=sk_test_abcdefghijklmnop1234 auth: Bearer abcdefghijklmnopqrstuvwxyz');
    expect(out).toBe('key=[REDACTED:RESEND_API_KEY] stripe=[REDACTED:stripe_key] auth: Bearer [REDACTED:bearer]');
    expect(r.findKnown('x my-very-secret-value-123')).toEqual(['RESEND_API_KEY']);
  });
});
