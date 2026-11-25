import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { WorkspaceConfig } from '../../../packages/contracts/src/index.js';
import { config } from './config.js';
import { containerLimits } from './docker.js';
import type { TestNetwork } from './docker.js';
import { runDir } from './git.js';
import { output, tail } from './process.js';

const mib = 1024 ** 2;
let reserved = 0;

export function serviceCompose(services: WorkspaceConfig['services'], images: Record<string, string>, labels?: Record<string, string>) {
  const document = { networks: { default: { internal: Boolean(config.dockerNetwork), ...(labels ? { labels } : {}) } }, services: Object.fromEntries(Object.entries(services).map(([name, service]) => {
    const { memoryMiB, ...options } = service;
    return [name, { ...options, image: images[name] ?? service.image, mem_limit: `${memoryMiB}m`, ...(labels ? { labels: { ...labels, 'autoship.role': `service:${name}` } } : {}) }];
  })) };
  return JSON.stringify(document, (_key, value) => typeof value === 'string' ? value.replaceAll('$', () => '$$') : value, 2);
}

async function lockedImages(runId: string, replayOf: string | null, services: WorkspaceConfig['services'], signal: AbortSignal) {
  const lock = (id: string) => path.join(runDir(id), 'service-images.json');
  const previous: Record<string, string> = await readFile(lock(replayOf ?? runId), 'utf8').then(JSON.parse).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' || replayOf) throw error;
    return {};
  });
  const images: Record<string, string> = {};
  for (const [name, service] of Object.entries(services)) {
    const ref = previous[name] ?? service.image;
    const inspect = () => output('docker', ['image', 'inspect', ref], { signal, fullStdout: true });
    const details = await inspect().catch(async () => {
      signal.throwIfAborted();
      await output('docker', ['pull', ref], { signal });
      return inspect();
    });
    const [image] = JSON.parse(details) as [{ Id: string; RepoDigests?: string[] }];
    images[name] = previous[name] ?? image.RepoDigests?.[0] ?? image.Id;
  }
  const filename = lock(runId);
  await writeFile(`${filename}.tmp`, JSON.stringify(images, null, 2));
  await rename(`${filename}.tmp`, filename);
  return images;
}

export async function withServices<T>(input: { runId: string; replayOf: string | null; phase: 'work' | 'verify'; round: number;
  services?: WorkspaceConfig['services']; signal: AbortSignal; note: (message: string) => Promise<unknown> }, task: (stack?: TestNetwork) => Promise<T>) {
  const { runId, services, phase, signal } = input;
  if (!services || !Object.keys(services).length) return task();
  const limits = await containerLimits();
  if (!limits) throw new Error('测试服务需要 Docker：请启动 Docker 后重试本阶段');
  const total = Object.values(services).reduce((sum, service) => sum + service.memoryMiB * mib, 0);
  const room = limits.memoryBytes - total;
  if (room < 256 * mib) throw new Error(`测试服务需要 ${total / mib} MiB，剩余空间不足以运行测试命令。请增加 Docker 内存或调低服务额度`);
  const memoryBytes = Math.min(room, Math.max(1024 * mib, Math.floor(limits.memoryBytes / 2)));
  if (reserved + total + memoryBytes > limits.memoryBytes) await input.note('正在等待其他测试释放 Docker 内存');
  while (reserved + total + memoryBytes > limits.memoryBytes) await delay(1000, undefined, { signal });
  signal.throwIfAborted();
  reserved += total + memoryBytes;
  try {
    const group = `autoship-${config.instance}-${runId}-${phase}`;
    const labels = { 'autoship.instance': config.instance, 'autoship.run': runId };
    const directory = path.join(runDir(runId), 'services');
    await mkdir(directory, { recursive: true });
    const images = await lockedImages(runId, input.replayOf, services, signal);
    const filename = path.join(directory, `${phase}.compose.json`);
    await writeFile(filename, serviceCompose(services, images, labels));
    const compose = ['compose', '-p', group, '-f', filename];
    await input.note(`启动测试服务：${Object.keys(services).join('、')}（服务内存上限合计 ${total / mib} MiB）`);
    try {
      try {
        await output('docker', [...compose, 'up', '--wait', '--pull', 'never'], { cwd: directory, signal, idleTimeoutMs: 15 * 60_000 });
      } catch (error) {
        signal.throwIfAborted();
        const logs = await output('docker', [...compose, 'logs', '--no-color', '--tail', '12'], { timeoutMs: 15_000 }).catch(() => '');
        throw new Error(`测试服务未就绪，请查看服务日志后重试验证：${error instanceof Error ? error.message : error}\n${tail(logs, 6000)}`);
      }
      return await task({ network: `${group}_default`, memoryBytes, images });
    } finally {
      try {
        const logs = await output('docker', [...compose, 'logs', '--no-color', '--tail', '100'], { timeoutMs: 15_000 }).catch(() => '');
        if (logs) await writeFile(path.join(directory, `${phase}-${input.round}.log`), tail(logs, 64_000)).catch(() => undefined);
      } finally {
        await output('docker', [...compose, 'down', '--volumes', '--remove-orphans', '--timeout', '5'], { timeoutMs: 60_000 })
          .catch(error => console.warn('services down', error instanceof Error ? error.message : error));
      }
    }
  } finally { reserved -= total + memoryBytes; }
}
