import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { exec, run } from '../lib/util.js';

/**
 * A git repo that lives outside the workspace and snapshots it after every tool call.
 * The agent cannot see it. It gives replay, the starter-to-final diff and the
 * "first draft" snapshot used by the model knowledge detectors.
 */
export class ShadowGit {
  private queue: Promise<unknown> = Promise.resolve();
  private step = 0;

  constructor(
    private gitDir: string,
    private workTree: string,
  ) {}

  private git(args: string[]) {
    return exec('git', args, {
      env: {
        ...process.env,
        GIT_DIR: this.gitDir,
        GIT_WORK_TREE: this.workTree,
        GIT_AUTHOR_NAME: 'ax-harness',
        GIT_AUTHOR_EMAIL: 'harness@axfactor.invalid',
        GIT_COMMITTER_NAME: 'ax-harness',
        GIT_COMMITTER_EMAIL: 'harness@axfactor.invalid',
      },
    });
  }

  async init(): Promise<string> {
    await mkdir(this.gitDir, { recursive: true });
    await run('git', ['init', '-q', '--bare', this.gitDir]);
    await mkdir(join(this.gitDir, 'info'), { recursive: true });
    await writeFile(join(this.gitDir, 'info', 'exclude'), 'node_modules/\n.pnpm-store/\n__pycache__/\n.venv/\ndist/\n.git/\n');
    await this.git(['config', 'core.bare', 'false']);
    return this.commitNow('starter');
  }

  private async commitNow(message: string): Promise<string> {
    await this.git(['add', '-A']);
    await this.git(['commit', '-q', '--allow-empty', '--no-verify', '-m', message]);
    const r = await this.git(['rev-parse', 'HEAD']);
    return r.stdout.trim();
  }

  /** Queue a snapshot. Snapshots run one at a time in call order. */
  snapshot(label: string): Promise<string> {
    const n = ++this.step;
    const p = this.queue.then(() => this.commitNow(`step ${n}: ${label}`));
    this.queue = p.catch(() => undefined);
    return p;
  }

  async flush(): Promise<void> {
    await this.queue;
  }

  async diff(from: string, to = 'HEAD'): Promise<string> {
    return (await this.git(['diff', from, to])).stdout;
  }

  async head(): Promise<string> {
    return (await this.git(['rev-parse', 'HEAD'])).stdout.trim();
  }
}
