import { exec, run } from './util.js';

export const IMAGES = {
  agent: process.env.AX_AGENT_IMAGE ?? 'axfactor/agent:dev',
  verifier: process.env.AX_VERIFIER_IMAGE ?? 'axfactor/verifier:dev',
  proxy: process.env.AX_PROXY_IMAGE ?? 'mitmproxy/mitmproxy:11.1.3',
};

export async function imageId(image: string): Promise<string> {
  return (await run('docker', ['image', 'inspect', '--format', '{{.Id}}', image])).trim();
}

export async function removeContainer(name: string): Promise<void> {
  await exec('docker', ['rm', '-f', name]);
}

export async function removeNetwork(name: string): Promise<void> {
  await exec('docker', ['network', 'rm', name]);
}

export function envArgs(env: Record<string, string>): string[] {
  return Object.keys(env).flatMap((k) => ['-e', k]);
}
