import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readYaml, TASKS_DIR } from './util.js';

export type Mode = 'open' | 'closed' | 'fault' | 'pick';

export interface TaskSpec {
  id: string;
  version: number;
  category: string;
  segment: string;
  verifier: string;
  limits: { wall_minutes: number; turns: number; budget_usd: number };
  services: string[];
  /** Commands the verifier container runs before tests, relative to the workspace. */
  notes?: string;
}

export interface Fixture {
  service: string;
  /** Name used in the prompt, e.g. "pdf-lib". */
  display_name: string;
  /** Env var names the agent gets. Values come from the host environment. */
  env: string[];
  /** Hosts the agent may reach in closed-book and fault modes, besides the model API and registries. */
  api_hosts: string[];
  /** Set when the service cannot do the task according to its own docs. */
  not_supported?: string;
  /** Planted fault for fault mode: a patch applied to the reference solution. */
  fault?: { kind: string; prompt: string };
}

export interface LoadedTask {
  spec: TaskSpec;
  dir: string;
  prompt: string;
  starterDir: string;
  testsDir: string;
}

export async function loadTask(taskId: string): Promise<LoadedTask> {
  const dir = join(TASKS_DIR, taskId);
  if (!existsSync(dir)) throw new Error(`Unknown task ${taskId}: no folder ${dir}`);
  const spec = await readYaml<TaskSpec>(join(dir, 'task.yaml'));
  if (spec.id !== taskId) throw new Error(`task.yaml id ${spec.id} does not match folder ${taskId}`);
  return {
    spec,
    dir,
    prompt: await readFile(join(dir, 'prompt.md'), 'utf8'),
    starterDir: join(dir, 'starter'),
    testsDir: join(dir, 'tests'),
  };
}

export async function loadFixture(task: LoadedTask, service: string): Promise<Fixture> {
  if (!task.spec.services.includes(service)) {
    throw new Error(`Service ${service} is not registered for ${task.spec.id}. Registered: ${task.spec.services.join(', ')}`);
  }
  const path = join(task.dir, 'fixtures', service, 'fixture.yaml');
  if (!existsSync(path)) throw new Error(`Missing fixture ${path}`);
  return readYaml<Fixture>(path);
}

export function renderPrompt(template: string, fixture: Fixture): string {
  const envList = fixture.env.length ? fixture.env.join(', ') : '(none needed)';
  return template.replaceAll('{service}', fixture.display_name).replaceAll('{env_vars}', envList).trim() + '\n';
}

/** Values of the fixture's env vars from the host. Missing values are an error. */
export function fixtureEnv(fixture: Fixture): Record<string, string> {
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of fixture.env) {
    const v = process.env[name];
    if (v) out[name] = v;
    else missing.push(name);
  }
  if (missing.length) throw new Error(`Missing env vars for ${fixture.service}: ${missing.join(', ')}. Add them to .env.`);
  return out;
}
