import { access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Project, SyncResult } from '../../../packages/contracts/src/index.js';
import { pruneSessions } from './auth.js';
import { config } from './config.js';
import { exec, rows, tx } from './db.js';
import { dockerAvailable, removeStaleContainers } from './docker.js';
import { record, touched } from './events.js';
import { activeRuns, processRun } from './flow.js';
import { pruneRunWorkspace, runDir } from './git.js';
import * as github from './github.js';
import {
  applyPrFeedback, createRun, findRunForPr, getProject, getSetting, listProjects, prunableRunIds, upsertRemoteItem,
} from './store.js';

const lease = 'NOW(3) + INTERVAL 90 SECOND';
let stopping = false;

export const pollSeconds = 60;
export const workerStatus = {
  startedAt: new Date().toISOString(),
  sources: new Map<string, SyncResult & { at: string; error: string | null }>(),
};

async function recover() {
  const stale = await rows<{ id: string; project_id: string }>(
    `SELECT id, project_id FROM runs WHERE status = 'running' AND (lease_until IS NULL OR lease_until < NOW(3))`);
  for (const run of stale) {
    await exec(`UPDATE sessions SET status = 'interrupted', finished_at = NOW(3) WHERE run_id = ? AND status = 'running'`, [run.id]);
    await exec(`UPDATE runs SET status = 'queued', lease_owner = NULL, lease_until = NULL WHERE id = ? AND status = 'running'`, [run.id]);
    await record(run.id, 'note', { kind: 'recovered', message: '服务重启，从当前阶段继续' });
    touched(run.id, run.project_id);
  }
}

export async function claimRun() {
  const capacity = await getSetting('maxConcurrentRuns', 3);
  const active = activeRuns();
  if (active.length >= capacity) return null;
  return tx(async conn => {
    const [queued] = await conn.query<any[]>(
      `SELECT r.id, r.project_id, r.phase FROM runs r JOIN projects p ON p.id = r.project_id JOIN items i ON i.id = r.item_id
       WHERE r.status = 'queued' AND (p.paused = 0 OR i.kind = 'acceptance')
         AND (r.lease_until IS NULL OR r.lease_until <= NOW(3) OR r.lease_owner IS NOT NULL)
         AND (r.phase NOT IN ('work', 'verify', 'step') OR NOT EXISTS (
           SELECT 1 FROM runs busy WHERE busy.project_id = r.project_id AND busy.status = 'running' AND busy.phase IN ('work', 'verify', 'step')))
         AND (i.kind IN ('onboarding', 'acceptance') OR NOT EXISTS (
           SELECT 1 FROM runs init JOIN items item ON item.id = init.item_id
           WHERE init.project_id = r.project_id AND init.status IN ('queued', 'running') AND item.kind = 'onboarding'))
         ${active.length ? 'AND r.id NOT IN (?)' : ''}
       ORDER BY (i.kind = 'onboarding') DESC, r.created_at, r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`, active.length ? [active] : []);
    const [next] = queued;
    if (!next) return null;
    if (['work', 'verify', 'step'].includes(next.phase)) {
      await conn.query('SELECT id FROM projects WHERE id = ? FOR UPDATE', [next.project_id]);
      const [busy] = await conn.query<any[]>(
        `SELECT id FROM runs WHERE project_id = ? AND id <> ? AND status = 'running' AND phase IN ('work', 'verify', 'step') LIMIT 1`,
        [next.project_id, next.id]);
      if (busy.length) return null;
    }
    await conn.query(`UPDATE runs SET status = 'running', lease_owner = ?, lease_until = ${lease} WHERE id = ?`, [config.workerId, next.id]);
    return { id: next.id as string, projectId: next.project_id as string };
  });
}

async function schedule() {
  while (!stopping) {
    try {
      await recover();
      for (const entry of await rows(`SELECT DISTINCT f.run_id, r.project_id FROM pr_feedback f JOIN runs r ON r.id = f.run_id JOIN projects p ON p.id=r.project_id WHERE f.consumed = FALSE AND r.feedback IS NULL AND p.paused=0 AND r.status NOT IN ('running','cancelled')`)) {
        if (await applyPrFeedback(entry.run_id)) touched(entry.run_id, entry.project_id);
      }
      for (let claimed = await claimRun(); claimed; claimed = await claimRun()) {
        touched(claimed.id, claimed.projectId);
        void processRun(claimed.id);
      }
    } catch (error) {
      console.error('scheduler', error);
    }
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
}

async function heartbeat() {
  while (!stopping) {
    const active = activeRuns();
    if (active.length) {
      await exec(`UPDATE runs SET lease_until = ${lease} WHERE id IN (?) AND lease_owner = ?`, [active, config.workerId]).catch(error => console.error('heartbeat', error));
    }
    await new Promise(resolve => setTimeout(resolve, 20_000));
  }
}

const syncing = new Map<string, { source: string; result: Promise<SyncResult> }>();

export async function syncProject(projectId: string, manual = false): Promise<SyncResult> {
  const project = await getProject(projectId);
  if (!project?.repo || project.paused) return { checked: 0, created: 0, updated: 0 };
  const source = JSON.stringify([project.repo, project.settings.watch]);
  const active = syncing.get(projectId);
  if (active) return !manual && active.source === source ? active.result : active.result.catch(() => undefined).then(() => syncProject(projectId));
  const result = syncAndReport(project, project.repo).finally(() => syncing.delete(projectId));
  syncing.set(projectId, { source, result });
  return result;
}

async function syncAndReport(project: Project, repo: string) {
  try {
    const result = await syncItems(project, repo);
    workerStatus.sources.set(project.id, { ...result, at: new Date().toISOString(), error: null });
    return result;
  } catch (error) {
    workerStatus.sources.set(project.id, { at: new Date().toISOString(), checked: 0, created: 0, updated: 0, error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

async function syncItems(project: Project, repo: string) {
  const projectId = project.id;
  const start = project.settings.watch.since === 'all' ? null : project.createdAt;
  const stored: string | null = (await rows('SELECT github_cursor FROM projects WHERE id = ?', [projectId]))[0]?.github_cursor ?? null;
  const cursor = stored ?? start;
  let latest = cursor ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const tracked = cursor && project.settings.watch.pulls ? await rows<{ number: number; remote_head: string | null }>(`SELECT number, remote_head FROM items WHERE project_id=? AND kind='pull_request' AND state='open' AND url LIKE CONCAT('https://github.com/', ?, '/pull/%')`, [projectId, repo]) : [];
  const items = await github.updatedItems(repo, cursor, project.settings.watch, new Map(tracked.map(item => [item.number, item.remote_head])));
  const current = await getProject(projectId);
  if (current?.repo !== repo || current.paused || JSON.stringify(current.settings.watch) !== JSON.stringify(project.settings.watch)) return { checked: 0, created: 0, updated: 0 };
  let created = 0, updated = 0;
  for (const remote of items) {
    if (remote.updatedAt > latest) latest = remote.updatedAt;
    const ownPrRun = remote.kind === 'pull_request' ? await findRunForPr(repo, remote.number) : null;
    const saved = await upsertRemoteItem(project.id, remote, ownPrRun);
    if (saved.updated) updated++;
    if (!saved.newRun) continue;
    const runId = await createRun(project, saved.id);
    touched(runId, project.id);
    created++;
  }
  if (latest !== cursor) await exec(`UPDATE projects SET github_cursor = ? WHERE id = ? AND github_cursor <=> ? AND repo = ? AND settings->'$.watch' = CAST(? AS JSON)`, [latest, projectId, stored, project.repo, JSON.stringify(project.settings.watch)]);
  return { checked: items.length, created, updated };
}

async function poll() {
  const concurrency = 4;
  while (!stopping) {
    const queue = (await listProjects().catch(() => [])).filter(project => project.repo && !project.paused);
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (!stopping) {
        const project = queue.shift();
        if (!project) break;
        await syncProject(project.id).catch(error => console.error(`sync ${project.name}`, error instanceof Error ? error.message : error));
      }
    });
    await Promise.all(workers);
    await new Promise(resolve => setTimeout(resolve, pollSeconds * 1000));
  }
}

async function gc() {
  await new Promise(resolve => setTimeout(resolve, 30_000));
  while (!stopping) {
    try {
      await pruneSessions();
      for (const id of await prunableRunIds(7, true)) {
        const hasBundle = await access(path.join(runDir(id), 'bundle.tar.gz')).then(() => true, () => false);
        if (hasBundle) await pruneRunWorkspace(id);
      }
      for (const id of await prunableRunIds(30, false)) await pruneRunWorkspace(id);
    } catch (error) {
      console.error('gc', error);
    }
    await new Promise(resolve => setTimeout(resolve, 6 * 3600_000));
  }
}

export async function startWorker() {
  if (await dockerAvailable()) await removeStaleContainers();
  // 只立即回收本机历史进程遗留的租约，避免多机部署时误抢其他存活实例的任务
  await exec(`UPDATE runs SET lease_until = NULL WHERE status = 'running' AND (lease_owner IS NULL OR lease_owner LIKE CONCAT(?, ':%'))`, [os.hostname()]);
  void schedule();
  void heartbeat();
  void poll();
  void gc();
}

export function stopWorker() {
  stopping = true;
}
