import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { aborted } from 'node:util';
import { workbenchImage, type MonitorContainer, type Project } from '../../../packages/contracts/src/index.js';
import { adapters } from './agents.js';
import { config } from './config.js';
import { output, run } from './process.js';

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

export async function resolveImage(image: string, signal: AbortSignal) {
  const local = await imageId(image);
  if (local) return local;
  if (image === workbenchImage) throw new Error(`镜像 ${image} 不存在，请到「设置 → Agents」构建工作镜像`);
  await output('docker', ['pull', image], { signal });
  return output('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { signal });
}

export async function buildWorkbench(log: (text: string) => void) {
  const result = await run('docker', ['build', '-t', workbenchImage,
    '--build-arg', `PI_VERSION=${adapters.pi.version}`, '--build-arg', `CLAUDE_CODE_VERSION=${adapters['claude-code'].version}`, contextDir],
  { onLine: line => log(`${line}\n`) });
  if (result.code !== 0) throw new Error('镜像构建失败，详见日志');
}

export const instanceLabel = `autoship.instance=${config.instance}`;
export const cacheVolume = (project: Pick<Project, 'id'>) => `autoship-cache-${config.instance}-${project.id.slice(0, 8)}`;

export function environmentDockerfile(base: string) {
  return `FROM ${base}\nCOPY setup.sh /tmp/autoship-setup.sh\nRUN shell=$(command -v bash || command -v sh) && "$shell" -ex /tmp/autoship-setup.sh && rm /tmp/autoship-setup.sh\n`;
}

export const builds = new Map<string, { projectName: string; startedAt: string; signal: AbortSignal; done: Promise<void> }>();

export async function projectImage(project: Project, hooks: { start: (image: string) => void; line: (text: string) => void }, signal: AbortSignal, extraSetup = ''): Promise<{ image: string; built: boolean }> {
  signal.throwIfAborted();
  const base = project.settings.image;
  const setup = [project.settings.environment.trim(), extraSetup.trim()].filter(Boolean).join('\n\n');
  if (!setup) return { image: base, built: false };
  const baseId = await resolveImage(base, signal);
  const hash = createHash('sha256').update(`${baseId}\n${setup}`).digest('hex').slice(0, 12);
  const image = `autoship/env-${project.id.slice(0, 8)}:${hash}`;
  if (await imageExists(image)) return { image, built: false };
  const running = builds.get(image);
  if (running) {
    try { await Promise.race([running.done, aborted(signal, running)]); }
    catch (error) {
      signal.throwIfAborted();
      if (running.signal.aborted) return projectImage(project, hooks, signal, extraSetup);
      throw error;
    }
    signal.throwIfAborted();
    return { image, built: false };
  }
  hooks.start(image);
  const done = (async () => {
    const dir = path.join(config.home, 'environments', project.id, hash);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'Dockerfile'), environmentDockerfile(base));
    await writeFile(path.join(dir, 'setup.sh'), `${setup}\n`);
    const result = await run('docker', ['build', '-t', image, '--label', instanceLabel, dir], { signal, onLine: hooks.line });
    signal.throwIfAborted();
    if (result.code !== 0) throw new Error(`项目环境构建失败：${result.stderr.trim().split('\n').slice(-3).join(' ') || `退出码 ${result.code}`}`);
    if (!extraSetup.trim()) {
      const old = await output('docker', ['images', `autoship/env-${project.id.slice(0, 8)}`, '--format', '{{.Repository}}:{{.Tag}}'], { timeoutMs: 15_000 }).catch(() => '');
      const stale = old.split('\n').map(line => line.trim()).filter(tag => tag && tag !== image);
      if (stale.length) await run('docker', ['rmi', ...stale], { timeoutMs: 60_000 }).catch(() => undefined);
    }
  })();
  builds.set(image, { projectName: project.name, startedAt: new Date().toISOString(), signal, done });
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

export interface TestNetwork { network: string; memoryBytes: number; images: Record<string, string> }
export type ContainerMount = [source: string, target: string, readOnly?: boolean];

export async function containerArgs(input: { name: string; image: string; runId: string; role: string; cache: string | null; stack?: TestNetwork; dialogue?: boolean;
  mounts: ContainerMount[]; env: string[]; command: [string, ...string[]] }) {
  const limits = await containerLimits();
  const networks = [input.stack?.network, config.dockerNetwork].filter((name): name is string => Boolean(name));
  const stdin = input.dialogue ? ['-i', ...(process.platform === 'win32' ? [] : ['--user', `${os.userInfo().uid}:${os.userInfo().gid}`])] : [];
  return ['run', '--rm', ...stdin, '--name', input.name, '--label', instanceLabel, '--label', `autoship.run=${input.runId}`, '--label', `autoship.role=${input.role}`,
    ...(!config.dockerNetwork ? ['--add-host', 'host.docker.internal:host-gateway'] : []), '--security-opt', 'no-new-privileges', '--cap-drop', 'NET_RAW', '--pids-limit', '4096',
    ...(limits ? ['--cpus', String(limits.cpus), '--memory', String(input.stack?.memoryBytes ?? limits.memoryBytes)] : []),
    ...networks.flatMap(name => ['--network', name]),
    ...(input.cache ? ['-v', `${input.cache}:/cache`] : []),
    ...input.mounts.flatMap(([source, target, readOnly]) => ['-v', `${source}:${target}${readOnly ? ':ro' : ''}`]), ...input.env.flatMap(key => ['-e', key]),
    '-w', '/workspace', '--entrypoint', input.command[0], input.image, ...input.command.slice(1)];
}

export async function restoreOwnership(image: string, paths: string[], fallbackImage?: string) {
  if (process.platform === 'darwin' || !paths.length) return;
  const { uid, gid } = os.userInfo();
  const args = (target: string) => ['run', '--rm', '--network', 'none', '--user', '0:0',
    ...paths.flatMap((source, index) => ['-v', `${source}:/own/${index}`]),
    '--entrypoint', 'chown', target, '-R', `${uid}:${gid}`, ...paths.map((_, index) => `/own/${index}`)];
  // 优先用平台可信镜像，避免被项目环境脚本投毒的镜像以 root 执行；可信镜像缺失时退回本次运行镜像
  const result = await run('docker', args(image), { timeoutMs: 120_000 }).catch(() => null);
  if (result?.code === 0 || !fallbackImage || fallbackImage === image) return;
  await run('docker', args(fallbackImage), { timeoutMs: 120_000 }).catch(() => undefined);
}

export async function removeContainer(name: string) {
  await run('docker', ['rm', '-f', name], { timeoutMs: 30_000 }).catch(() => undefined);
}

export async function removeStaleContainers() {
  const result = await run('docker', ['ps', '-aq', '--filter', `label=${instanceLabel}`], { timeoutMs: 15_000 }).catch(() => null);
  const ids = result?.stdout.split('\n').map(id => id.trim()).filter(Boolean) ?? [];
  if (ids.length) await output('docker', ['rm', '-fv', ...ids], { timeoutMs: 60_000 });
  const networks = await output('docker', ['network', 'ls', '-q', '--filter', `label=${instanceLabel}`]);
  if (networks) await output('docker', ['network', 'rm', ...networks.split('\n')]);
}

const bytes = (text: string) => {
  const match = text.trim().match(/^([\d.]+)\s*([KMGT]?i?B)$/i);
  if (!match) return null;
  const unit = match[2]!.toUpperCase();
  const power = 'BKMGT'.indexOf(unit[0]!);
  return Math.round(Number(match[1]) * (unit.includes('I') ? 1024 : 1000) ** power);
};

function cachedLoader<T>(ttlMs: number, load: () => Promise<T>) {
  let entry: { value: T; at: number } | null = null;
  let inflight: Promise<T> | null = null;
  return async (): Promise<T> => {
    if (entry && Date.now() - entry.at < ttlMs) return entry.value;
    if (!inflight) {
      inflight = load().then(value => { entry = { value, at: Date.now() }; return value; }).finally(() => { inflight = null; });
    }
    return inflight;
  };
}

export const runningContainers = cachedLoader(2500, async (): Promise<(MonitorContainer & { runId: string })[]> => {
  const listed = await output('docker', ['ps', '--filter', `label=${instanceLabel}`, '--format', '{{.Names}}\t{{.Label "autoship.run"}}\t{{.Label "autoship.role"}}'], { timeoutMs: 15_000 }).catch(() => '');
  const containers = listed.split('\n').filter(Boolean).map(line => { const [name, runId, role] = line.split('\t'); return { name: name!, runId: runId ?? '', role: role ?? '' }; });
  if (!containers.length) return [];
  const stats = await output('docker', ['stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}', ...containers.map(container => container.name)], { timeoutMs: 20_000 }).catch(() => '');
  const byName = new Map(stats.split('\n').filter(Boolean).map(line => {
    const [name, cpu, memory] = line.split('\t');
    const [used, limit] = (memory ?? '').split('/');
    const percent = Number.parseFloat(cpu ?? '');
    return [name!.trim(), { cpu: Number.isFinite(percent) ? percent : null, memoryBytes: bytes(used ?? ''), memoryLimitBytes: bytes(limit ?? '') }];
  }));
  return containers.map(container => ({ ...container, ...(byName.get(container.name) ?? { cpu: null, memoryBytes: null, memoryLimitBytes: null }) }));
});

export const autoshipImages = cachedLoader(5000, async () => {
  const text = await output('docker', ['images', '--filter', 'reference=autoship/*', '--format', '{{.Repository}}:{{.Tag}}\t{{.Size}}\t{{.CreatedAt}}'], { timeoutMs: 15_000 }).catch(() => '');
  return text.split('\n').filter(Boolean).map(line => {
    const [name, size, created] = line.split('\t');
    const date = new Date((created ?? '').replace(/ [A-Z]+$/, ''));
    return { name: name!, sizeBytes: bytes(size ?? ''), createdAt: Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString() };
  });
});

export function containerUrl(url: string) {
  const parsed = new URL(url);
  if (['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) parsed.hostname = 'host.docker.internal';
  return parsed.toString().replace(/\/$/, '');
}
