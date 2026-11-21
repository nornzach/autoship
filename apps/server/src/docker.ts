import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MonitorContainer, Project } from '../../../packages/contracts/src/index.js';
import { adapters } from './agents.js';
import { config } from './config.js';
import { output, run } from './process.js';

export const workbenchImage = 'autoship/workbench:latest';
const contextDir = path.resolve('images/workbench');

export async function dockerAvailable() {
  try {
    await output('docker', ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 10_000 });
    return true;
  } catch {
    return false;
  }
}

let info: { version: string; cpus: number; memoryBytes: number; at: number } | null = null;
export async function dockerInfo() {
  if (info && Date.now() - info.at < 30_000) return info;
  const text = await output('docker', ['info', '--format', '{{.ServerVersion}} {{.NCPU}} {{.MemTotal}}'], { timeoutMs: 15_000 }).catch(() => null);
  if (!text) { info = null; return null; }
  const [version, cpus, memory] = text.trim().split(/\s+/);
  info = { version: version!, cpus: Number(cpus), memoryBytes: Number(memory), at: Date.now() };
  return info;
}

export async function containerLimits() {
  const host = await dockerInfo();
  if (!host) return null;
  return { cpus: Math.max(1, host.cpus - 1), memoryBytes: Math.floor(host.memoryBytes * 0.75) };
}

export async function imageId(image: string) {
  const result = await run('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { timeoutMs: 15_000 }).catch(() => null);
  return result?.code === 0 ? result.stdout.trim() : null;
}

export async function imageExists(image: string) {
  return Boolean(await imageId(image));
}

export async function buildWorkbench(log: (text: string) => void) {
  const result = await run('docker', ['build', '-t', workbenchImage,
    '--build-arg', `PI_VERSION=${adapters.pi.version}`, '--build-arg', `CLAUDE_CODE_VERSION=${adapters['claude-code'].version}`, contextDir],
  { timeoutMs: 60 * 60_000, onLine: line => log(`${line}\n`) });
  if (result.code !== 0) throw new Error('镜像构建失败，详见日志');
}

export const instanceLabel = `autoship.instance=${config.instance}`;
export const cacheVolume = (project: Pick<Project, 'id'>) => `autoship-cache-${config.instance}-${project.id.slice(0, 8)}`;

export function environmentDockerfile(base: string) {
  return `FROM ${base}\nCOPY setup.sh /tmp/autoship-setup.sh\nRUN bash -ex /tmp/autoship-setup.sh && rm /tmp/autoship-setup.sh\n`;
}

export const builds = new Map<string, { projectName: string; startedAt: string; done: Promise<void> }>();

export async function projectImage(project: Project, hooks: { start: (image: string) => void; line: (text: string) => void }, extraSetup = ''): Promise<{ image: string; built: boolean }> {
  const base = project.settings.image;
  const setup = [project.settings.environment.trim(), extraSetup.trim()].filter(Boolean).join('\n\n');
  if (!setup) return { image: base, built: false };
  const baseId = await imageId(base);
  if (!baseId) throw new Error(`镜像 ${base} 不存在：到「设置 → Agents」构建工作镜像，或在项目设置里换一个镜像`);
  const hash = createHash('sha256').update(`${baseId}\n${setup}`).digest('hex').slice(0, 12);
  const image = `autoship/env-${project.id.slice(0, 8)}:${hash}`;
  if (await imageExists(image)) return { image, built: false };
  const running = builds.get(image);
  if (running) { await running.done; return { image, built: false }; }
  hooks.start(image);
  const done = (async () => {
    const dir = path.join(config.home, 'environments', project.id, hash);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'Dockerfile'), environmentDockerfile(base));
    await writeFile(path.join(dir, 'setup.sh'), `${setup}\n`);
    const result = await run('docker', ['build', '-t', image, '--label', instanceLabel, dir], { timeoutMs: 60 * 60_000, onLine: hooks.line });
    if (result.code !== 0) throw new Error(`项目环境构建失败：${result.stderr.trim().split('\n').slice(-3).join(' ') || `退出码 ${result.code}`}`);
    if (!extraSetup.trim()) {
      const old = await output('docker', ['images', `autoship/env-${project.id.slice(0, 8)}`, '--format', '{{.Repository}}:{{.Tag}}'], { timeoutMs: 15_000 }).catch(() => '');
      const stale = old.split('\n').map(line => line.trim()).filter(tag => tag && tag !== image);
      if (stale.length) await run('docker', ['rmi', ...stale], { timeoutMs: 60_000 }).catch(() => undefined);
    }
  })();
  builds.set(image, { projectName: project.name, startedAt: new Date().toISOString(), done });
  try { await done; } finally { builds.delete(image); }
  return { image, built: true };
}

export async function cleanupProjectDocker(projectId: string) {
  if (!await dockerAvailable()) return;
  const repo = `autoship/env-${projectId.slice(0, 8)}`;
  const tags = await output('docker', ['images', repo, '--format', '{{.Repository}}:{{.Tag}}'], { timeoutMs: 15_000 }).catch(() => '');
  const list = tags.split('\n').map(line => line.trim()).filter(Boolean);
  if (list.length) await run('docker', ['rmi', '-f', ...list], { timeoutMs: 60_000 }).catch(() => undefined);
  await run('docker', ['volume', 'rm', '-f', cacheVolume({ id: projectId })], { timeoutMs: 30_000 }).catch(() => undefined);
}

export async function containerArgs(input: { name: string; image: string; runId: string; role: string; cache: string | null;
  mounts: [string, string][]; env: string[]; command: string[] }) {
  const limits = await containerLimits();
  return ['run', '--rm', '--name', input.name, '--label', instanceLabel, '--label', `autoship.run=${input.runId}`, '--label', `autoship.role=${input.role}`,
    '--add-host', 'host.docker.internal:host-gateway', '--pids-limit', '4096',
    ...(limits ? ['--cpus', String(limits.cpus), '--memory', String(limits.memoryBytes)] : []),
    ...(input.cache ? ['-v', `${input.cache}:/cache`] : []),
    ...input.mounts.flatMap(([source, target]) => ['-v', `${source}:${target}`]), ...input.env.flatMap(key => ['-e', key]),
    '-w', '/workspace', input.image, ...input.command];
}

export async function restoreOwnership(image: string, paths: string[]) {
  if (process.platform === 'darwin' || !paths.length) return;
  const { uid, gid } = os.userInfo();
  await run('docker', ['run', '--rm', ...paths.flatMap((source, index) => ['-v', `${source}:/own/${index}`]), image,
    'chown', '-R', `${uid}:${gid}`, ...paths.map((_, index) => `/own/${index}`)], { timeoutMs: 120_000 }).catch(() => undefined);
}

export async function removeContainer(name: string) {
  await run('docker', ['rm', '-f', name], { timeoutMs: 30_000 }).catch(() => undefined);
}

export async function removeStaleContainers() {
  const result = await run('docker', ['ps', '-aq', '--filter', `label=${instanceLabel}`], { timeoutMs: 15_000 }).catch(() => null);
  const ids = result?.stdout.split('\n').map(id => id.trim()).filter(Boolean) ?? [];
  if (ids.length) await run('docker', ['rm', '-f', ...ids], { timeoutMs: 60_000 });
}

const bytes = (text: string) => {
  const match = text.trim().match(/^([\d.]+)\s*([KMGT]?i?B)$/i);
  if (!match) return 0;
  const unit = match[2]!.toUpperCase().replace('I', '');
  const power = { B: 0, KB: 1, MB: 2, GB: 3, TB: 4 }[unit] ?? 0;
  return Math.round(Number(match[1]) * 1024 ** power);
};

export async function runningContainers(): Promise<(MonitorContainer & { runId: string })[]> {
  const listed = await output('docker', ['ps', '--filter', `label=${instanceLabel}`, '--format', '{{.Names}}\t{{.Label "autoship.run"}}\t{{.Label "autoship.role"}}'], { timeoutMs: 15_000 }).catch(() => '');
  const containers = listed.split('\n').filter(Boolean).map(line => { const [name, runId, role] = line.split('\t'); return { name: name!, runId: runId ?? '', role: role ?? '' }; });
  if (!containers.length) return [];
  const stats = await output('docker', ['stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}', ...containers.map(container => container.name)], { timeoutMs: 20_000 }).catch(() => '');
  const byName = new Map(stats.split('\n').filter(Boolean).map(line => {
    const [name, cpu, memory] = line.split('\t');
    const [used, limit] = (memory ?? '').split('/');
    return [name!, { cpu: Number.parseFloat(cpu ?? '0') || 0, memoryBytes: bytes(used ?? ''), memoryLimitBytes: bytes(limit ?? '') }];
  }));
  return containers.map(container => ({ ...container, ...(byName.get(container.name) ?? { cpu: 0, memoryBytes: 0, memoryLimitBytes: 0 }) }));
}

export async function autoshipImages() {
  const text = await output('docker', ['images', '--filter', 'reference=autoship/*', '--format', '{{.Repository}}:{{.Tag}}\t{{.Size}}\t{{.CreatedAt}}'], { timeoutMs: 15_000 }).catch(() => '');
  return text.split('\n').filter(Boolean).map(line => {
    const [name, size, created] = line.split('\t');
    const date = new Date((created ?? '').replace(/ [A-Z]+$/, ''));
    return { name: name!, sizeBytes: bytes(size ?? ''), createdAt: Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString() };
  });
}

export function containerUrl(url: string) {
  const parsed = new URL(url);
  if (['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) parsed.hostname = 'host.docker.internal';
  return parsed.toString().replace(/\/$/, '');
}
