import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabase, createMigrationDatabase, execute } from '../packages/store/src/db.js';
import { migrate } from '../packages/store/src/migrate.js';
import { Store } from '../packages/store/src/store.js';
import { createIntakeQueue } from '../packages/queue/src/queue.js';
import { eventParser } from '../packages/contracts/src/sse.js';
import type { ProjectEvent, RunDetail, RuntimeHealth, SubmissionReceipt } from '../packages/contracts/src/index.js';

// One main-chain probe with real processes and middleware. No mocked handler,
// fake decision, direct Store.claim/complete call or production-schema fallback.
if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '')) {
  throw new Error('smoke_requires_dedicated_autoship_test_database');
}
const prefix = `autoship-test-smoke-${randomUUID().slice(0, 8)}`;
const port = Number(process.env.SMOKE_API_PORT ?? 14101);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('invalid_smoke_port');
const setupToken = randomUUID() + randomUUID();
let token = '', authUserId: string | null = null;
const childEnv = { ...process.env, QUEUE_PREFIX: prefix, API_TOKEN: setupToken, API_HOST: '127.0.0.1', API_PORT: String(port) };
const pool = createDatabase(childEnv);
const migrationPool = createMigrationDatabase(childEnv);
const store = new Store(pool);
const queue = createIntakeQueue(childEnv);
queue.on('error', () => undefined);
const projectId = randomUUID();
const address = `http://127.0.0.1:${port}`;
const children = new Set<ChildProcess>();
const proof: string[] = [];
let lastLogs = '';

function launch(entry: 'api' | 'scheduler') {
  const child = spawn(process.execPath, [`dist/apps/control/src/${entry}.js`], {
    env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  const capture = (chunk: Buffer) => { lastLogs = (lastLogs + chunk.toString()).slice(-12000); };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);
  child.on('error', () => { lastLogs += '\nchild_launch_failed'; });
  return child;
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) { children.delete(child); return; }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    child.once('exit', () => { clearTimeout(timer); children.delete(child); resolve(); });
    child.kill('SIGTERM');
  });
}

async function until(condition: () => Promise<boolean>, label: string, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`service_exited:${label}`);
    }
    if (await condition()) return;
    await delay(150);
  }
  throw new Error(`smoke_timeout:${label}`);
}

async function request<T>(path: string, init: RequestInit = {}, expected = 200): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${address}/api${path}`, { ...init, headers, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, expected, `${init.method ?? 'GET'} ${path}`);
  return response.json() as Promise<T>;
}

const base = `/projects/${projectId}`;
async function submit(title: string, key = randomUUID(), expected = 201) {
  return request<SubmissionReceipt>(`${base}/submissions`, {
    method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify({ title, body: 'Smoke probe: preserve this requirement and expose durable progress.' }),
  }, expected);
}
async function completed(runId: string) {
  const run = await request<RunDetail>(`${base}/runs/${runId}`);
  return run.status === 'waiting_model_capacity' && run.reason === 'decision_adapter_not_configured'
    && run.workItems.some((work) => work.stage === 'intake' && work.status === 'succeeded' && work.attemptCount === 1);
}

try {
  await migrate(migrationPool);
  await store.ensureProject(projectId, 'Main-chain smoke');
  let api = launch('api');
  const awaitApi = async () => until(async () => {
    try {
      const response = await fetch(`${address}/healthz`, { signal: AbortSignal.timeout(1000) });
      return response.status === 200;
    } catch { return false; }
  }, 'api_started');
  await awaitApi();
  const status = await fetch(`${address}/api/auth/status`).then(response => response.json()) as { initialized: boolean };
  assert.equal(status.initialized, false, 'smoke requires an empty test account store');
  const initialized = await fetch(`${address}/api/auth/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setupToken, username: `smoke-${randomUUID().slice(0, 8)}`, password: randomUUID() + randomUUID() }) });
  assert.equal(initialized.status, 201);
  const session = await initialized.json() as { token: string; user: { id: string } };
  token = session.token; authUserId = session.user.id;
  const legacy = await fetch(`${address}/api/projects`, { headers: { Authorization: `Bearer ${setupToken}` } });
  assert.equal(legacy.status, 401);
  proof.push('administrator setup creates a session; initialization code cannot access business APIs');
  const initial = await request<RuntimeHealth>('/runtime');
  assert.equal(initial.checks.scheduler, false);
  await request('/ready', {}, 503);
  proof.push('readiness detects missing scheduler');

  const key = randomUUID();
  const first = await submit('A: survive API restart', key);
  assert.equal((await submit('A: survive API restart', key, 200)).runId, first.runId);
  const cancelled = await submit('B: cancel before dispatch');
  await request(`${base}/runs/${cancelled.runId}/cancel`, { method: 'POST' });
  assert.equal((await request<RunDetail>(`${base}/runs/${first.runId}`)).status, 'queued');
  proof.push('HTTP intake, request replay and queued cancellation');

  await stop(api);
  api = launch('api');
  await awaitApi();
  assert.equal((await request<RunDetail>(`${base}/runs/${first.runId}`)).status, 'queued');
  proof.push('accepted work survives a real API process restart');

  let scheduler = launch('scheduler');
  await until(async () => (await request<RuntimeHealth>('/runtime')).status === 'ready', 'scheduler_ready');
  await until(() => completed(first.runId), 'outbox_queue_intake');
  assert.equal((await request<RunDetail>(`${base}/runs/${cancelled.runId}`)).status, 'cancelled');
  proof.push('real scheduler consumes MySQL outbox through BullMQ and commits intake result');

  // Exercise HTTP streaming and durable replay independently of the page.
  const controller = new AbortController();
  const events: ProjectEvent[] = [];
  try {
    const response = await fetch(`${address}/api${base}/events`, {
      headers: { Authorization: `Bearer ${token}`, 'Last-Event-ID': '0' },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const parse = eventParser((_id, data) => events.push(JSON.parse(data) as ProjectEvent));
    try {
      while (!events.some((event) => event.runId === first.runId && event.kind === 'intake.completed')) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        parse(decoder.decode(chunk.value, { stream: true }));
      }
    } finally { await reader.cancel(); reader.releaseLock(); }
  } finally { controller.abort(); }
  assert.equal(events.filter((event) => event.runId === first.runId && event.kind === 'intake.started').length, 1);
  proof.push('SSE replays committed progress without duplicate execution');

  await stop(scheduler);
  await until(async () => !(await request<RuntimeHealth>('/runtime')).checks.scheduler, 'scheduler_stopped');
  const afterStop = await submit('C: survive scheduler downtime');
  scheduler = launch('scheduler');
  await until(() => completed(afterStop.runId), 'scheduler_restart');
  proof.push('work accepted during scheduler downtime progresses after restart');

  await mkdir('.local', { recursive: true });
  await writeFile('.local/smoke.json', JSON.stringify({
    passedAt: new Date().toISOString(), scope: 'intake', projectId, proof,
    decisions: 'not_exercised', coding: 'not_exercised', release: 'not_exercised',
  }, null, 2) + '\n');
  console.log('Intake main-chain smoke passed:', proof.join('; '));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'smoke_failed');
  console.error(lastLogs);
  process.exitCode = 1;
} finally {
  await Promise.all([...children].map(stop));
  await queue.obliterate({ force: true }).catch(() => undefined);
  await queue.close();
  for (const table of ['audit_events', 'outbox_events', 'attempts', 'work_items', 'unit_runs', 'unit_sources', 'submissions', 'change_units']) {
    await execute(pool, `DELETE FROM ${table} WHERE project_id = ?`, [projectId]).catch(() => undefined);
  }
  await execute(pool, 'DELETE FROM projects WHERE id = ?', [projectId]).catch(() => undefined);
  await execute(pool, 'DELETE FROM service_heartbeats WHERE queue_prefix = ?', [prefix]).catch(() => undefined);
  if (authUserId) {
    await execute(pool, 'DELETE FROM auth_sessions WHERE user_id = ?', [authUserId]);
    await execute(pool, 'DELETE FROM auth_users WHERE id = ?', [authUserId]);
  }
  await pool.end();
  await migrationPool.end();
}
