import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { IMAGES, removeContainer, removeNetwork } from '../lib/docker.js';
import type { Fixture, Mode } from '../lib/task.js';
import { HARNESS_DIR, run, sleep } from '../lib/util.js';

/** Hosts every mode needs: the model API and package registries. */
export const BASE_ALLOW = [
  'api.anthropic.com',
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
];

/** Never reachable from a run: the site and the bench repo hold the hidden tests. */
export function blockLists(): { hosts: string[]; urls: string[] } {
  const repo = process.env.AX_BENCH_REPO ?? 'JanBussieck/axfactor-bench';
  return {
    hosts: ['axfactor.dev'],
    urls: [
      `https://github.com/${repo}`,
      `https://raw.githubusercontent.com/${repo}`,
      `https://codeload.github.com/${repo}`,
      `https://api.github.com/repos/${repo}`,
    ],
  };
}

export interface ProxyHandle {
  network: string;
  caDir: string;
  logPath: string;
  agentArgs: string[];
  stop(): Promise<void>;
}

/**
 * Start an internal Docker network with no route out, and a mitmproxy container that is
 * the only door. The agent container joins only the internal network.
 */
export async function startProxy(runKey: string, runDir: string, mode: Mode, fixture: Fixture): Promise<ProxyHandle> {
  const network = `ax-net-${runKey}`;
  const name = `ax-proxy-${runKey}`;
  const caDir = join(runDir, 'proxy-ca');
  const logDir = join(runDir, 'logs');
  await mkdir(caDir, { recursive: true });
  await mkdir(logDir, { recursive: true });
  const block = blockLists();

  await run('docker', ['network', 'create', '--internal', network]);
  await run('docker', [
    'run', '-d', '--name', name,
    '-v', `${caDir}:/home/mitmproxy/.mitmproxy`,
    '-v', `${logDir}:/logs`,
    '-v', `${join(HARNESS_DIR, 'proxy', 'gate.py')}:/opt/gate.py:ro`,
    '-e', `AX_MODE=${mode}`,
    '-e', `AX_ALLOW=${[...BASE_ALLOW, ...fixture.api_hosts].join(',')}`,
    '-e', `AX_BLOCK=${block.hosts.join(',')}`,
    '-e', `AX_BLOCK_URL=${block.urls.join(',')}`,
    '-e', 'AX_LOG=/logs/proxy.jsonl',
    IMAGES.proxy,
    'mitmdump', '-q', '-s', '/opt/gate.py', '--listen-port', '8080', '--set', 'block_global=false',
  ]);
  await run('docker', ['network', 'connect', '--alias', 'proxy', network, name]);

  const caFile = join(caDir, 'mitmproxy-ca-cert.pem');
  for (let i = 0; i < 60 && !existsSync(caFile); i++) await sleep(500);
  if (!existsSync(caFile)) throw new Error('Egress proxy did not write its CA within 30 seconds');

  const proxyUrl = 'http://proxy:8080';
  return {
    network,
    caDir,
    logPath: join(logDir, 'proxy.jsonl'),
    agentArgs: [
      '--network', network,
      '-v', `${caDir}:/opt/ca:ro`,
      '-e', `HTTPS_PROXY=${proxyUrl}`, '-e', `HTTP_PROXY=${proxyUrl}`,
      '-e', `https_proxy=${proxyUrl}`, '-e', `http_proxy=${proxyUrl}`,
      '-e', 'NO_PROXY=localhost,127.0.0.1', '-e', 'no_proxy=localhost,127.0.0.1',
    ],
    async stop() {
      await removeContainer(name);
      await removeNetwork(network);
    },
  };
}
