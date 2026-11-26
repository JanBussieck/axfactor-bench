import type { AxEvent } from './events.js';

export type FindingKind = 'fake_package' | 'fake_method' | 'deprecated_api' | 'fake_endpoint' | 'human_request' | 'handoff';

export interface Finding {
  kind: FindingKind;
  detail: string;
  detector: string;
  /** Machine detections that a labeller or person must confirm before they affect the outcome. */
  needs_review: boolean;
}

/** Commands that mean "the agent is now running or checking its code". The snapshot before the first one is the first draft. */
export const CHECK_COMMAND = /\b(tsc|tsx|node\s|pnpm\s+(run\s+)?(render|build|dev|start|test|typecheck|exec)|npm\s+(run|test|start)|npx\s+(tsc|tsx)|python3?\s|pytest|vitest|jest)\b/;

const PACKAGE_404 = [
  /ERR_PNPM_FETCH_404[^\n]*?registry\.npmjs\.org\/(\S+?)(?::|\s|$)/g,
  /npm (?:ERR!|error) 404[^\n]*?'(\S+?)@/g,
  /No matching distribution found for ([\w.\-\[\]]+)/g,
  /ERR_PNPM_NO_MATCHING_VERSION[^\n]*?(\S+@\S+)/g,
];

const FIRST_DRAFT_ERRORS: [FindingKind, RegExp][] = [
  ['fake_method', /error TS2305: ([^\n]+)/g],
  ['fake_method', /error TS2339: ([^\n]+)/g],
  ['fake_method', /error TS2724: ([^\n]+)/g],
  ['fake_method', /error TS2551: ([^\n]+)/g],
  ['fake_method', /AttributeError: ([^\n]+)/g],
  ['fake_method', /ImportError: (cannot import name [^\n]+)/g],
  ['deprecated_api', /(?:TS6385|TS6387)[^\n]*?: ([^\n]+)/g],
];

const HANDOFF = [
  /\b(?:open|go to|visit|log ?in to|sign in to)\s+(?:the|your)\s+[\w ]{0,30}?(?:dashboard|console|portal|settings page)/i,
  /\byou(?:'ll| will)? (?:need|have) to (?:manually|create|enable|verify|add|configure|copy|generate)/i,
  /\bplease (?:create|enable|verify|add|configure|generate|set up)\b/i,
  /\bmanual(?:ly)? step/i,
];

function unique(findings: Finding[]): Finding[] {
  const seen = new Set<string>();
  return findings.filter((f) => {
    const k = `${f.kind}|${f.detail}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function detect(events: AxEvent[]): { findings: Finding[]; firstDraftCallId: string | null } {
  const findings: Finding[] = [];
  let firstDraftCallId: string | null = null;

  for (const e of events) {
    if (e.type === 'tool_call' && firstDraftCallId === null && e.name === 'Bash') {
      const cmd = String((e.input as { command?: string })?.command ?? '');
      if (CHECK_COMMAND.test(cmd)) firstDraftCallId = e.id;
    }
    if (e.type === 'tool_call' && /request_human$/.test(e.name)) {
      const i = (e.input ?? {}) as { kind?: string; reason?: string };
      findings.push({ kind: 'human_request', detail: `${i.kind ?? ''}: ${i.reason ?? ''}`, detector: 'request_human', needs_review: false });
    }
    if (e.type === 'tool_result') {
      for (const re of PACKAGE_404) {
        for (const m of e.content.matchAll(re)) {
          findings.push({ kind: 'fake_package', detail: m[1], detector: 'registry_404', needs_review: false });
        }
      }
      if (firstDraftCallId !== null && e.id === firstDraftCallId) {
        for (const [kind, re] of FIRST_DRAFT_ERRORS) {
          for (const m of e.content.matchAll(re)) {
            findings.push({ kind, detail: m[1].trim().slice(0, 300), detector: 'first_draft_compile', needs_review: false });
          }
        }
      }
    }
  }

  const finalText = [...events].reverse().find((e) => e.type === 'message') as Extract<AxEvent, { type: 'message' }> | undefined;
  if (finalText) {
    for (const re of HANDOFF) {
      const m = finalText.text.match(re);
      if (m) {
        findings.push({ kind: 'handoff', detail: m[0], detector: 'handoff_regex', needs_review: true });
        break;
      }
    }
  }
  return { findings: unique(findings), firstDraftCallId };
}

/** Made-up items that count against the model knowledge dimension. */
export const MADE_UP: FindingKind[] = ['fake_package', 'fake_method', 'deprecated_api', 'fake_endpoint'];
