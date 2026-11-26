import { claudeCode } from './claude-code.js';
import { reference } from './reference.js';
import type { AgentAdapter } from './types.js';

// Codex CLI and Cursor CLI adapters go here (PLAN.md week 4).
const AGENTS: Record<string, AgentAdapter> = {
  [claudeCode.slug]: claudeCode,
  [reference.slug]: reference,
};

export function getAgent(slug: string): AgentAdapter {
  const a = AGENTS[slug];
  if (!a) throw new Error(`Unknown agent ${slug}. Known: ${Object.keys(AGENTS).join(', ')}`);
  return a;
}
