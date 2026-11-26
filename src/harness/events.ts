/** One schema for every agent's transcript. Each adapter maps its own events onto this. */
export type AxEvent =
  | { type: 'turn'; t: number; id: string }
  | { type: 'tool_call'; t: number; id: string; name: string; input: unknown }
  | { type: 'tool_result'; t: number; id: string; is_error: boolean; content: string }
  | { type: 'message'; t: number; text: string }
  | { type: 'usage'; t: number; id: string; input: number; cached_input: number; cache_write: number; output: number }
  | { type: 'error'; t: number; message: string }
  | {
      type: 'result';
      t: number;
      subtype: string;
      is_error: boolean;
      cost_usd: number | null;
      turns: number | null;
      usage: { input: number; cached_input: number; cache_write: number; output: number } | null;
    };

export interface Usage {
  input: number;
  cached_input: number;
  cache_write: number;
  output: number;
}

export interface TranscriptSummary {
  turns: number;
  tool_calls: number;
  tool_calls_by_name: Record<string, number>;
  usage: Usage;
  cost_usd: number | null;
  result: Extract<AxEvent, { type: 'result' }> | null;
  first_edit_ms: number | null;
  last_edit_ms: number | null;
  human_requests: { kind: string; reason: string }[];
  final_message: string;
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
export const HUMAN_TOOL = /request_human$/;

export function summarize(events: AxEvent[]): TranscriptSummary {
  const s: TranscriptSummary = {
    turns: 0,
    tool_calls: 0,
    tool_calls_by_name: {},
    usage: { input: 0, cached_input: 0, cache_write: 0, output: 0 },
    cost_usd: null,
    result: null,
    first_edit_ms: null,
    last_edit_ms: null,
    human_requests: [],
    final_message: '',
  };
  for (const e of events) {
    switch (e.type) {
      case 'turn':
        s.turns++;
        break;
      case 'tool_call': {
        s.tool_calls++;
        s.tool_calls_by_name[e.name] = (s.tool_calls_by_name[e.name] ?? 0) + 1;
        if (EDIT_TOOLS.has(e.name)) {
          s.first_edit_ms ??= e.t;
          s.last_edit_ms = e.t;
        }
        if (HUMAN_TOOL.test(e.name)) {
          const input = (e.input ?? {}) as { kind?: string; reason?: string };
          s.human_requests.push({ kind: String(input.kind ?? ''), reason: String(input.reason ?? '') });
        }
        break;
      }
      case 'usage':
        s.usage.input += e.input;
        s.usage.cached_input += e.cached_input;
        s.usage.cache_write += e.cache_write;
        s.usage.output += e.output;
        break;
      case 'message':
        s.final_message = e.text;
        break;
      case 'result':
        s.result = e;
        s.cost_usd = e.cost_usd;
        // The CLI's own totals win over per-message sums when present.
        if (e.usage) s.usage = e.usage;
        if (e.turns !== null) s.turns = e.turns;
        break;
    }
  }
  return s;
}
