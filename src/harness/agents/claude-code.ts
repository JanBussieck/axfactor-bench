import { exec } from '../../lib/util.js';
import type { AxEvent } from '../events.js';
import type { AgentAdapter, AgentContext } from './types.js';

/** Tools that reach the web from the model side. The egress proxy cannot see them, so they are switched off when docs must be off. */
const WEB_TOOLS = ['WebFetch', 'WebSearch'];

function credentials(): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) env.CLAUDE_CODE_OAUTH_TOKEN = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  else if (process.env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
  else throw new Error('Claude Code needs CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) or ANTHROPIC_API_KEY in .env');
  return env;
}

export const claudeCode: AgentAdapter = {
  slug: 'claude-code',
  vendor: 'anthropic',

  invocation(ctx: AgentContext) {
    const args = [
      'claude',
      '-p',
      ctx.prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--dangerously-skip-permissions',
      '--no-session-persistence',
      '--strict-mcp-config',
      '--mcp-config',
      '/opt/harness/mcp/mcp.json',
      '--max-budget-usd',
      String(ctx.task.spec.limits.budget_usd),
    ];
    if (ctx.model) args.push('--model', ctx.model);
    if (ctx.mode === 'closed' || ctx.mode === 'fault') args.push('--disallowedTools', ...WEB_TOOLS);
    return { args, env: credentials() };
  },

  parser() {
    const seenMessages = new Set<string>();
    return (line: string, t: number): AxEvent[] => {
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        return line.trim() ? [{ type: 'error', t, message: `unparsed: ${line.slice(0, 500)}` }] : [];
      }
      const out: AxEvent[] = [];
      if (ev.type === 'assistant' && ev.message) {
        const id = String(ev.message.id ?? `${t}`);
        if (!seenMessages.has(id)) {
          seenMessages.add(id);
          out.push({ type: 'turn', t, id });
          const u = ev.message.usage;
          if (u) {
            out.push({
              type: 'usage',
              t,
              id,
              input: u.input_tokens ?? 0,
              cached_input: u.cache_read_input_tokens ?? 0,
              cache_write: u.cache_creation_input_tokens ?? 0,
              output: u.output_tokens ?? 0,
            });
          }
        }
        for (const block of ev.message.content ?? []) {
          if (block.type === 'text' && block.text) out.push({ type: 'message', t, text: block.text });
          if (block.type === 'tool_use') out.push({ type: 'tool_call', t, id: block.id, name: block.name, input: block.input });
        }
      } else if (ev.type === 'user' && ev.message) {
        for (const block of ev.message.content ?? []) {
          if (block.type !== 'tool_result') continue;
          const content = Array.isArray(block.content)
            ? block.content.map((c: any) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n')
            : String(block.content ?? '');
          out.push({ type: 'tool_result', t, id: block.tool_use_id, is_error: Boolean(block.is_error), content });
        }
      } else if (ev.type === 'result') {
        const u = ev.usage;
        out.push({
          type: 'result',
          t,
          subtype: String(ev.subtype ?? ''),
          is_error: Boolean(ev.is_error),
          cost_usd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : null,
          turns: typeof ev.num_turns === 'number' ? ev.num_turns : null,
          usage: u
            ? {
                input: u.input_tokens ?? 0,
                cached_input: u.cache_read_input_tokens ?? 0,
                cache_write: u.cache_creation_input_tokens ?? 0,
                output: u.output_tokens ?? 0,
              }
            : null,
        });
        if (typeof ev.result === 'string' && ev.result) out.push({ type: 'message', t, text: ev.result });
      }
      return out;
    };
  },

  async config(ctx, image) {
    const r = await exec('docker', ['run', '--rm', '--entrypoint', 'claude', image, '--version']);
    return {
      agent: 'claude-code',
      vendor: 'anthropic',
      cli_version: r.stdout.trim().split(' ')[0] || 'unknown',
      // The default model is resolved by the CLI. Pin it with --model for a round.
      model_id: ctx.model ?? process.env.AX_MODEL ?? 'cli-default',
      settings: { mode: ctx.mode, budget_usd: ctx.task.spec.limits.budget_usd, web_tools: ctx.mode === 'open' || ctx.mode === 'pick' },
    };
  },
};
