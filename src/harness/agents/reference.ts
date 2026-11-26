import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AxEvent } from '../events.js';
import type { AgentAdapter, AgentContext } from './types.js';

/**
 * Not a coding agent. Copies the task's reference solution for the service into the
 * workspace and installs dependencies. Used to prove a task is solvable for a service
 * and to test the harness end to end without spending tokens.
 */
export const reference: AgentAdapter = {
  slug: 'reference',
  vendor: 'axfactor',

  invocation(ctx: AgentContext) {
    const dir = join(ctx.task.dir, 'reference', ctx.fixture.service);
    if (!existsSync(dir)) throw new Error(`No reference solution at ${dir}`);
    const script = [
      'set -e',
      'echo "applying reference solution"',
      'cp -R /opt/reference/. /work/',
      'cd /work',
      'if [ -f package.json ]; then pnpm install --no-frozen-lockfile 2>&1 | tail -n 5; fi',
      'echo "done"',
    ].join('\n');
    return { args: ['sh', '-c', script], env: {}, mounts: { [dir]: '/opt/reference' } };
  },

  parser() {
    return (line: string, t: number): AxEvent[] => (line.trim() ? [{ type: 'message', t, text: line }] : []);
  },

  async config(ctx) {
    return { agent: 'reference', vendor: 'axfactor', cli_version: '1', model_id: 'none', settings: { mode: ctx.mode } };
  },
};
