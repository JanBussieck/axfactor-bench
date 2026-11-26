import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { envArgs, IMAGES, removeContainer } from '../lib/docker.js';
import type { LoadedTask } from '../lib/task.js';

export interface TestResult {
  name: string;
  passed: boolean;
  output: string;
}

export interface VerifyResult {
  tests: TestResult[];
  /** Set when the verifier itself broke. That is an infra_error, not a fail. */
  error?: string;
  wall_s: number;
}

/**
 * Run the hidden tests in a clean container. The agent's workspace is copied first so the
 * frozen workspace stays exactly as the agent left it. The tests write /out/results.json:
 * [{ name, passed, output }].
 */
export async function verify(task: LoadedTask, workspace: string, runDir: string, env: Record<string, string>, key: string): Promise<VerifyResult> {
  const started = Date.now();
  const copy = join(runDir, 'verify', 'workspace');
  const out = join(runDir, 'verify', 'out');
  await rm(join(runDir, 'verify'), { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await cp(workspace, copy, { recursive: true });

  const name = `ax-verify-${key}`;
  const args = [
    'run', '--name', name,
    '-v', `${copy}:/workspace`,
    '-v', `${task.testsDir}:/tests:ro`,
    '-v', `${out}:/out`,
    ...envArgs(env),
    '--memory', '4g',
    IMAGES.verifier,
    'sh', '/tests/run.sh',
  ];
  const timeoutMs = 10 * 60 * 1000;
  const { code, log } = await new Promise<{ code: number; log: string }>((res) => {
    const child = spawn('docker', args, { env: { ...process.env, ...env } });
    let log = '';
    child.stdout.on('data', (d) => (log += d));
    child.stderr.on('data', (d) => (log += d));
    const timer = setTimeout(() => spawn('docker', ['kill', name]), timeoutMs);
    child.on('close', (c) => {
      clearTimeout(timer);
      res({ code: c ?? -1, log });
    });
  });
  await removeContainer(name);
  const wall_s = (Date.now() - started) / 1000;

  const resultsPath = join(out, 'results.json');
  if (!existsSync(resultsPath)) {
    return { tests: [], error: `verifier wrote no results (exit ${code}): ${log.slice(-2000)}`, wall_s };
  }
  try {
    const tests = JSON.parse(await readFile(resultsPath, 'utf8')) as TestResult[];
    if (!Array.isArray(tests) || tests.length === 0) return { tests: [], error: 'verifier wrote an empty result list', wall_s };
    return { tests, wall_s };
  } catch (e) {
    return { tests: [], error: `results.json is not valid JSON: ${(e as Error).message}`, wall_s };
  }
}
