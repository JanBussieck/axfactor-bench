import type { Fixture, LoadedTask, Mode } from '../../lib/task.js';
import type { AxEvent } from '../events.js';

export interface AgentContext {
  task: LoadedTask;
  fixture: Fixture;
  mode: Mode;
  prompt: string;
  model?: string;
}

export interface AgentInvocation {
  /** Arguments after the image name in `docker run`. */
  args: string[];
  /** Env vars passed by name (values stay out of argv). */
  env: Record<string, string>;
  /** Extra read-only mounts, host path to container path. */
  mounts?: Record<string, string>;
}

export interface AgentConfig {
  agent: string;
  vendor: string;
  cli_version: string;
  model_id: string;
  settings: Record<string, unknown>;
}

export interface AgentAdapter {
  slug: string;
  vendor: string;
  invocation(ctx: AgentContext): AgentInvocation;
  /** Stateful line parser. Called once per stdout line. */
  parser(): (line: string, t: number) => AxEvent[];
  config(ctx: AgentContext, image: string): Promise<AgentConfig>;
}
