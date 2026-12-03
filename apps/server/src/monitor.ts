import type { Monitor, MonitorActive, MonitorQueued } from '../../../packages/contracts/src/index.js';
import { config } from './config.js';
import { autoshipImages, builds, containerLimits, dockerInfo, runningContainers } from './docker.js';
import { getSetting, listProjects, liveRuns, todayCostUsd, waitingCount } from './store.js';
import { pollSeconds, workerStatus } from './worker.js';

const coding = ['work', 'verify', 'step'];
const short = (text: string, length = 120) => text.replace(/\s+/g, ' ').trim().slice(0, length);

function describe(type: string, data: Record<string, any>) {
  if (type === 'tool') {
    const input = data.input ?? {};
    const argument = input.command ?? input.path ?? input.file_path ?? input.pattern ?? input.url ?? input.description ?? '';
    return short(`${data.name} ${typeof argument === 'string' ? argument : ''}`);
  }
  if (type === 'command') return short(`${data.purpose === 'environment' ? '' : '验证 $ '}${data.command}`);
  if (type === 'phase') return data.phase === 'step' ? `节点：${data.step}` : `进入${{ analyze: '深度分析', review: '交叉审查', triage: '判断', work: '编码', verify: '验证', deliver: '交付', done: '完成' }[String(data.phase)] ?? data.phase}`;
  if (type === 'message') return short(String(data.text ?? ''));
  return short(String(data.message ?? data.summary ?? ''));
}

export async function monitor(): Promise<Monitor> {
  const [capacity, dailyCapUsd, todayCost, live, waiting, host, limits, containers, images, projects] = await Promise.all([
    getSetting('maxConcurrentRuns', 3), getSetting<number | null>('maxDailyCostUsd', null), todayCostUsd(),
    liveRuns(), waitingCount(), dockerInfo(), containerLimits(), runningContainers(), autoshipImages(), listProjects(),
  ]);
  const running = live.filter(entry => entry.run.status === 'running');
  const busy = new Set(running.filter(entry => coding.includes(entry.run.phase)).map(entry => entry.run.projectId));
  const active: MonitorActive[] = running.map(entry => ({
    run: entry.run, title: entry.title, phaseStartedAt: entry.phaseStartedAt,
    session: entry.session && { role: entry.session.role, label: entry.label, agent: entry.session.agent, model: entry.session.model, startedAt: entry.session.startedAt },
    activity: entry.activity && { text: describe(entry.activity.type, entry.activity.data), at: entry.activity.at },
    heartbeatAt: entry.leaseUntil ? new Date(new Date(entry.leaseUntil).getTime() - 90_000).toISOString() : null,
    containers: containers.filter(container => container.runId === entry.run.id).map(({ runId: _, ...container }) => container),
  }));
  const paused = new Set(projects.filter(project => project.paused).map(project => project.id));
  const initializing = new Set(live.filter(entry => entry.kind === 'onboarding').map(entry => entry.run.projectId));
  const queued: MonitorQueued[] = live.filter(entry => entry.run.status === 'queued').map(entry => ({
    run: entry.run, title: entry.title,
    reason: entry.kind !== 'acceptance' && paused.has(entry.run.projectId) ? 'project_paused' : entry.run.phase === 'deliver' && entry.leaseUntil && Date.parse(entry.leaseUntil) > Date.now() ? 'ci'
      : entry.kind !== 'onboarding' && entry.kind !== 'acceptance' && initializing.has(entry.run.projectId) ? 'onboarding' : coding.includes(entry.run.phase) && busy.has(entry.run.projectId) ? 'project_busy'
      : running.length >= capacity ? 'capacity' : 'next',
  }));
  return {
    worker: { id: config.workerId, capacity, active: running.length, startedAt: workerStatus.startedAt, pollSeconds },
    usage: { todayCostUsd: todayCost, dailyCapUsd },
    docker: { available: Boolean(host), version: host?.version ?? null, cpus: host?.cpus ?? null, memoryBytes: host?.memoryBytes ?? null, limits },
    sources: projects.filter(project => project.repo).map(project => {
      const status = workerStatus.sources.get(project.id);
      return { projectId: project.id, projectName: project.name, at: status?.at ?? null, checked: status?.checked ?? 0, updated: status?.updated ?? 0, created: status?.created ?? 0, error: project.paused ? '项目已暂停' : status?.error ?? null };
    }),
    active, queued, waiting,
    builds: [...builds.entries()].map(([image, build]) => ({ image, projectName: build.projectName, startedAt: build.startedAt })),
    images,
  };
}
