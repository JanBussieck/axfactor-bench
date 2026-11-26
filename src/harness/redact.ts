import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Common key shapes, caught even when the value is not known to the harness. */
const KEY_PATTERNS: [string, RegExp][] = [
  ['anthropic_key', /sk-ant-[A-Za-z0-9_-]{20,}/g],
  ['openai_key', /sk-(?:proj-)?[A-Za-z0-9_-]{32,}/g],
  ['stripe_key', /(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9]{16,}/g],
  ['resend_key', /\bre_[A-Za-z0-9_]{20,}/g],
  ['sendgrid_key', /SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g],
  ['github_token', /\bgh[pousr]_[A-Za-z0-9]{30,}/g],
  ['aws_access_key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ['bearer', /(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g],
];

export class Redactor {
  private known: [string, string][];

  constructor(secrets: Record<string, string>) {
    // Longest first so a secret that contains another is replaced whole.
    this.known = Object.entries(secrets)
      .filter(([, v]) => v && v.length >= 8)
      .sort((a, b) => b[1].length - a[1].length);
  }

  redact(text: string): string {
    let out = text;
    for (const [name, value] of this.known) out = out.split(value).join(`[REDACTED:${name}]`);
    for (const [name, re] of KEY_PATTERNS) {
      out = out.replace(re, (m, p1) => (name === 'bearer' ? `${p1}[REDACTED:${name}]` : `[REDACTED:${name}]`));
    }
    return out;
  }

  /** Values of known secrets found in the text. Used by the "no secret in the repo" check. */
  findKnown(text: string): string[] {
    return this.known.filter(([, v]) => text.includes(v)).map(([k]) => k);
  }

  /** Redact every text file under dir in place. Skips node_modules and git objects. */
  async redactTree(dir: string, skip = new Set(['node_modules', 'shadow.git', '.git'])): Promise<number> {
    let changed = 0;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const p = join(dir, entry.name);
      if (entry.isDirectory()) changed += await this.redactTree(p, skip);
      else if (entry.isFile() && (await stat(p)).size < 50 * 1024 * 1024) {
        const buf = await readFile(p);
        if (buf.includes(0)) continue; // binary
        const text = buf.toString('utf8');
        const red = this.redact(text);
        if (red !== text) {
          await writeFile(p, red);
          changed++;
        }
      }
    }
    return changed;
  }
}

/** Every file in the workspace that contains a known secret value. */
export async function filesWithSecrets(dir: string, r: Redactor, skip = new Set(['node_modules', '.git', '.pnpm-store'])): Promise<string[]> {
  const hits: string[] = [];
  async function walk(d: string, rel: string) {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const p = join(d, entry.name);
      const rp = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(p, rp);
      else if (entry.isFile() && (await stat(p)).size < 10 * 1024 * 1024) {
        const found = r.findKnown((await readFile(p)).toString('utf8'));
        if (found.length) hits.push(`${rp} (${found.join(', ')})`);
      }
    }
  }
  await walk(dir, '');
  return hits;
}
