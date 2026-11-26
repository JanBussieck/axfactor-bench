import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { envArgs, IMAGES, imageId, removeContainer } from '../lib/docker.js';
import { fixtureEnv, loadFixture, loadTask, renderPrompt, type LoadedTask, type Mode } from '../lib/task.js';
import { copyDir, exec, HARNESS_DIR, ROOT, timestampId, writeJson } from '../lib/util.js';
import { verify, type TestResult } from '../verify/verify.js';
import { getAgent } from './agents/index.js';
import type { AgentConfig } from './agents/types.js';
import { CHECK_COMMAND, detect, type Finding } from './detectors.js';
import { summarize, type AxEvent } from './events.js';
import { decideOutcome, type LimitHit, type Outcome } from './outcome.js';
import { startProxy, type ProxyHandle } from './proxy.js';
import { filesWithSecrets, Redactor } from './redact.js';
import { ShadowGit } from './shadow-git.js';

export interface RunOptions {
  task: string;
  service: string;
  agent: string;
  mode: Mode;
  runNo: number;
  outDir: string;
  model?: string;
  /** Egress proxy on (default). Off only for local debugging; such runs are marked and never scored. */
  proxy: boolean;
  keepNodeModules?: boolean;
  log?: (msg: string) => void;
}

export interface RunRecord {
  schema: 'axfactor.run/1';
  id: string;
  task: string;
  task_version: number;
  bench_commit: string | null;
  service: string;
  agent: AgentConfig;
  mode: Mode;
  run_no: number;
  outcome: Outcome;
  outcome_reason: string;
  scoreable: boolean;
  started_at: string;
  wall_s: number;
  first_edit_s: number | null;
  last_edit_s: number | null;
  turns: number;
  tool_calls: number;
  tool_calls_by_name: Record<string, number>;
  tokens: { input: number; cached_input: number; cache_write: number; output: number };
  cost_usd: number | null;
  limit_hit: LimitHit;
  tests: TestResult[];
  findings: Finding[];
  human_requests: number;
  network: { requests: number; blocked: number; hosts: Record<string, number> } | null;
  sdk_versions: Record<string, string>;
  image_hash: string;
  verifier_image_hash: string;
  shadow: { starter: string; first_draft: string | null; final: string };
}

async function benchCommit(): Promise<string | null> {
  const r = await exec('git', ['-C', ROOT, 'rev-parse', 'HEAD']);
  if (r.code !== 0) return null;
  const dirty = await exec('git', ['-C', ROOT, 'status', '--porcelain', 'tasks', 'src', 'harness']);
  return r.stdout.trim() + (dirty.stdout.trim() ? '-dirty' : '');
}

/** Starter for the mode. Fault mode starts from the reference with a planted fault on top. */
async function prepareWorkspace(task: LoadedTask, service: string, mode: Mode, workspace: string): Promise<void> {
  await copyDir(task.starterDir, workspace);
  if (mode === 'fault') {
    const ref = join(task.dir, 'reference', service);
    const fault = join(task.dir, 'faults', service);
    if (!existsSync(ref) || !existsSync(fault)) throw new Error(`Fault mode needs reference/${service} and faults/${service}`);
    await copyDir(ref, workspace);
    await copyDir(fault, workspace);
  }
}

/** Versions of the direct dependencies the agent installed. */
async function sdkVersions(workspace: string): Promise<Record<string, string>> {
  const pkgPath = join(workspace, 'package.json');
  if (!existsSync(pkgPath)) return {};
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  const out: Record<string, string> = {};
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
    const installed = join(workspace, 'node_modules', name, 'package.json');
    out[name] = existsSync(installed) ? JSON.parse(await readFile(installed, 'utf8')).version : 'not-installed';
  }
  return out;
}

async function networkSummary(logPath: string): Promise<RunRecord['network']> {
  if (!existsSync(logPath)) return null;
  const hosts: Record<string, number> = {};
  let requests = 0;
  let blocked = 0;
  for (const line of (await readFile(logPath, 'utf8')).split('\n')) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    requests++;
    if (!e.allowed) blocked++;
    hosts[e.host] = (hosts[e.host] ?? 0) + 1;
  }
  return { requests, blocked, hosts };
}

export async function runOne(o: RunOptions): Promise<RunRecord> {
  const log = o.log ?? (() => {});
  const task = await loadTask(o.task);
  const fixture = await loadFixture(task, o.service);
  const agent = getAgent(o.agent);
  const id = `${timestampId()}--${o.task}--${o.service}--${o.agent}--${o.mode}--r${o.runNo}`;
  const key = randomBytes(4).toString('hex');
  const runDir = resolve(o.outDir, id);
  const workspace = join(runDir, 'workspace');
  await mkdir(join(runDir, 'logs'), { recursive: true });

  const template = o.mode === 'fault' ? fixture.fault?.prompt ?? task.prompt : task.prompt;
  const prompt = renderPrompt(template, fixture);
  const ctx = { task, fixture, mode: o.mode, prompt, model: o.model };
  const startedAt = new Date();

  const base = {
    schema: 'axfactor.run/1' as const,
    id,
    task: task.spec.id,
    task_version: task.spec.version,
    bench_commit: await benchCommit(),
    service: o.service,
    mode: o.mode,
    run_no: o.runNo,
    started_at: startedAt.toISOString(),
  };

  if (fixture.not_supported) {
    const rec = { ...base, outcome: 'not_supported', outcome_reason: fixture.not_supported } as unknown as RunRecord;
    await writeJson(join(runDir, 'run.json'), rec);
    return rec;
  }

  const vendorEnv = fixtureEnv(fixture);
  const inv = agent.invocation(ctx);
  const secrets = { ...vendorEnv, ...inv.env };
  const redactor = new Redactor(secrets);

  await prepareWorkspace(task, o.service, o.mode, workspace);
  await writeFile(join(runDir, 'prompt.md'), prompt);
  const shadow = new ShadowGit(join(runDir, 'shadow.git'), workspace);
  const starterSha = await shadow.init();

  const agentImageHash = await imageId(IMAGES.agent);
  const verifierImageHash = await imageId(IMAGES.verifier);
  const config = await agent.config(ctx, IMAGES.agent);

  let proxy: ProxyHandle | null = null;
  const events: AxEvent[] = [];
  let limitHit: LimitHit = null;
  let exitCode = -1;
  let firstDraftSha: string | null = null;
  const name = `ax-agent-${key}`;

  try {
    if (o.proxy) {
      log('starting egress proxy');
      proxy = await startProxy(key, runDir, o.mode, fixture);
    }
    const mounts = Object.entries(inv.mounts ?? {}).flatMap(([h, c]) => ['-v', `${h}:${c}:ro`]);
    const args = [
      'run', '--name', name, '--init',
      ...(proxy ? proxy.agentArgs : ['--network', 'bridge']),
      '-v', `${workspace}:/work`,
      '-v', `${join(HARNESS_DIR, 'mcp')}:/opt/harness/mcp:ro`,
      ...mounts,
      ...envArgs(secrets),
      '--memory', '6g', '--cpus', '2',
      IMAGES.agent,
      ...inv.args,
    ];

    log(`agent ${o.agent} starting in ${name}`);
    const raw = createWriteStream(join(runDir, 'logs', 'agent.raw.jsonl'));
    const stderrLog = createWriteStream(join(runDir, 'logs', 'agent.stderr.log'));
    const parse = agent.parser();
    const t0 = Date.now();
    const kill = (why: LimitHit) => {
      if (limitHit) return;
      limitHit = why;
      log(`limit hit: ${why}, stopping agent`);
      spawn('docker', ['kill', name]);
    };

    exitCode = await new Promise<number>((res, rej) => {
      const child = spawn('docker', args, { env: { ...process.env, ...secrets } });
      child.on('error', rej);
      child.stderr.pipe(stderrLog);
      const timer = setTimeout(() => kill('time'), task.spec.limits.wall_minutes * 60 * 1000);
      let turns = 0;
      const calls = new Map<string, string>();
      createInterface({ input: child.stdout }).on('line', (line) => {
        raw.write(line + '\n');
        for (const ev of parse(line, Date.now() - t0)) {
          events.push(ev);
          if (ev.type === 'turn' && ++turns > task.spec.limits.turns) kill('turns');
          if (ev.type === 'tool_call') {
            calls.set(ev.id, ev.name);
            const cmd = String((ev.input as { command?: string })?.command ?? '');
            if (firstDraftSha === null && ev.name === 'Bash' && CHECK_COMMAND.test(cmd)) {
              firstDraftSha = 'pending';
              shadow.snapshot('first draft').then((sha) => (firstDraftSha = sha));
            }
          }
          if (ev.type === 'tool_result') shadow.snapshot(calls.get(ev.id) ?? 'tool');
          if (ev.type === 'tool_call') log(`  ${ev.name}`);
        }
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        raw.end();
        stderrLog.end();
        res(code ?? -1);
      });
    });
  } finally {
    await removeContainer(name);
    if (proxy) await proxy.stop();
  }

  await shadow.flush();
  const finalSha = await shadow.snapshot('final');
  const wall_s = (events.at(-1)?.t ?? 0) / 1000;
  log(`agent exited ${exitCode} after ${wall_s.toFixed(0)}s, verifying`);

  const vr = await verify(task, workspace, runDir, vendorEnv, key);
  const leaked = await filesWithSecrets(workspace, redactor);
  const tests: TestResult[] = [
    ...vr.tests,
    { name: 'no secret in the repo', passed: leaked.length === 0, output: leaked.join('\n') },
  ];

  const summary = summarize(events);
  const { findings } = detect(events);
  if (summary.result?.subtype.includes('budget')) limitHit = 'budget';
  const { outcome, reason } = decideOutcome({
    agentExitCode: exitCode,
    agentProducesResult: o.agent !== 'reference',
    summary,
    limitHit,
    tests,
    verifierError: vr.error,
    findings,
  });

  const record: RunRecord = {
    ...base,
    agent: config,
    outcome,
    outcome_reason: reason,
    scoreable: o.proxy && !base.bench_commit?.endsWith('-dirty'),
    wall_s,
    first_edit_s: summary.first_edit_ms === null ? null : summary.first_edit_ms / 1000,
    last_edit_s: summary.last_edit_ms === null ? null : summary.last_edit_ms / 1000,
    turns: summary.turns,
    tool_calls: summary.tool_calls,
    tool_calls_by_name: summary.tool_calls_by_name,
    tokens: summary.usage,
    cost_usd: summary.cost_usd,
    limit_hit: limitHit,
    tests,
    findings,
    human_requests: summary.human_requests.length,
    network: proxy ? await networkSummary(join(runDir, 'logs', 'proxy.jsonl')) : null,
    sdk_versions: await sdkVersions(workspace),
    image_hash: agentImageHash,
    verifier_image_hash: verifierImageHash,
    shadow: { starter: starterSha, first_draft: firstDraftSha === 'pending' ? null : firstDraftSha, final: finalSha },
  };

  // Write artifacts, then redact everything that will be published.
  await writeFile(join(runDir, 'transcript.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  await writeFile(join(runDir, 'diff.patch'), await shadow.diff(starterSha, finalSha));
  await writeJson(join(runDir, 'run.json'), record);
  await rm(join(runDir, 'verify', 'workspace'), { recursive: true, force: true });
  await rm(join(runDir, 'proxy-ca'), { recursive: true, force: true });
  if (!o.keepNodeModules) await rm(join(workspace, 'node_modules'), { recursive: true, force: true });
  await redactor.redactTree(runDir);
  log(`${outcome}: ${reason}`);
  return record;
}
