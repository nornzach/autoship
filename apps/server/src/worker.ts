import { config } from './config.js';
import { exec, rows, tx } from './db.js';
import { dockerAvailable, removeStaleContainers } from './docker.js';
import { record, touched } from './events.js';
import { activeRuns, processRun } from './flow.js';
import * as github from './github.js';
import { createRun, getProject, getSetting, listProjects, patchRun, upsertRemoteItem } from './store.js';

const lease = 'NOW(3) + INTERVAL 90 SECOND';
let stopping = false;

export const pollSeconds = 60;
export const workerStatus = {
  startedAt: new Date().toISOString(),
  sources: new Map<string, { at: string; created: number; error: string | null }>(),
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

async function claim() {
  const capacity = await getSetting('maxConcurrentRuns', 3);
  if (activeRuns().length >= capacity) return null;
  return tx(async conn => {
    const [queued] = await conn.query<any[]>(
      `SELECT id, project_id, phase FROM runs WHERE status = 'queued' ORDER BY created_at LIMIT 20 FOR UPDATE SKIP LOCKED`);
    if (!queued.length) return null;
    const [busy] = await conn.query<any[]>(`SELECT DISTINCT project_id FROM runs WHERE status = 'running' AND phase IN ('work', 'verify', 'step')`);
    const blocked = new Set(busy.map(entry => entry.project_id));
    const next = queued.find(run => !['work', 'verify', 'step'].includes(run.phase) || !blocked.has(run.project_id));
    if (!next) return null;
    await conn.query(`UPDATE runs SET status = 'running', lease_owner = ?, lease_until = ${lease} WHERE id = ?`, [config.workerId, next.id]);
    return { id: next.id as string, projectId: next.project_id as string };
  });
}

async function schedule() {
  while (!stopping) {
    try {
      await recover();
      for (let claimed = await claim(); claimed; claimed = await claim()) {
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

export async function syncProject(projectId: string) {
  try {
    const result = await syncItems(projectId);
    workerStatus.sources.set(projectId, { at: new Date().toISOString(), created: result.created, error: null });
    return result;
  } catch (error) {
    workerStatus.sources.set(projectId, { at: new Date().toISOString(), created: 0, error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

async function syncItems(projectId: string) {
  const project = await getProject(projectId);
  if (!project?.repo || project.paused) return { created: 0 };
  const start = project.settings.watch.since === 'all' ? '1970-01-01T00:00:00Z' : project.createdAt;
  const cursor: string = (await rows('SELECT github_cursor FROM projects WHERE id = ?', [projectId]))[0]?.github_cursor ?? start;
  const items = await github.updatedItems(project.repo, cursor, project.settings.watch);
  let created = 0, latest = cursor;
  for (const remote of items) {
    if (remote.updatedAt > latest) latest = remote.updatedAt;
    const saved = await upsertRemoteItem(project.id, remote);
    if (remote.state === 'closed') continue;
    const known = new Set(saved.previous.map(comment => comment.id));
    const fresh = remote.thread.filter(comment => !known.has(comment.id) && !comment.mine);
    if (!saved.created && !fresh.length) continue;
    const [last] = await rows<{ id: string; status: string; phase: string; waiting: { kind: string } | null }>(
      'SELECT id, status, phase, waiting FROM runs WHERE item_id = ? AND replay_of IS NULL ORDER BY created_at DESC LIMIT 1', [saved.id]);
    if (last && ['queued', 'running'].includes(last.status)) continue;
    if (last?.status === 'waiting' && last.waiting?.kind === 'question') {
      await patchRun(last.id, { phase: 'triage', status: 'queued', waiting: null });
      touched(last.id, project.id);
      continue;
    }
    if (last?.status === 'waiting') continue;
    const runId = await createRun(project, saved.id);
    touched(runId, project.id);
    created++;
  }
  if (latest !== cursor) await exec('UPDATE projects SET github_cursor = ? WHERE id = ?', [latest, projectId]);
  return { created };
}

async function poll() {
  while (!stopping) {
    for (const project of await listProjects().catch(() => [])) {
      if (!project.repo || project.paused) continue;
      await syncProject(project.id).catch(error => console.error(`sync ${project.name}`, error instanceof Error ? error.message : error));
    }
    await new Promise(resolve => setTimeout(resolve, pollSeconds * 1000));
  }
}

export async function startWorker() {
  if (await dockerAvailable()) await removeStaleContainers();
  await exec(`UPDATE runs SET lease_until = NULL WHERE status = 'running'`);
  void schedule();
  void heartbeat();
  void poll();
}

export function stopWorker() {
  stopping = true;
}
