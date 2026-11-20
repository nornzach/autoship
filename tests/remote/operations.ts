import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { claudeRepository, fixtureRepository, startOperationsFixture } from './operations-fixture.js';
import type { ConfigurationView, RuntimeConfiguration } from '../../packages/contracts/src/configuration.js';
import type { DeliveryView, ExecutorView, ExecutionConfig } from '../../packages/contracts/src/delivery.js';
import type { ProjectCreationReceipt, ProjectOnboarding, RepositoryInspection, SetupCheck } from '../../packages/contracts/src/onboarding.js';
import type { RunSummary } from '../../packages/contracts/src/index.js';

const workspace = process.env.WORKSPACE_ROOT, browser = process.env.AUTOSHIP_OPERATIONS_BROWSER === '1';
const piImage = process.env.PI_TEST_IMAGE, claudeImage = process.env.CLAUDE_TEST_IMAGE, verification = process.env.VERIFY_TEST_IMAGE;
if (process.env.AUTOSHIP_REMOTE_TEST !== '1' || !/^autoship_test_ops_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '')
  || !/^autoship-test-ops-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '') || !workspace?.startsWith('/home/zach/autoship/')
  || !piImage?.match(/^sha256:[a-f0-9]{64}$/) || !claudeImage?.match(/^sha256:[a-f0-9]{64}$/)
  || !verification?.match(/^sha256:[a-f0-9]{64}$/)) throw new Error('dedicated_operations_test_required');

const fixture = await startOperationsFixture();
process.env.AUTOSHIP_FIXTURE_ORIGIN = fixture.origin;
process.env.AUTOSHIP_LOCAL_EXECUTION = 'false';
await import(new URL('./operations-preload.mjs', import.meta.url).href);
const { createApp } = await import('../../apps/control/src/app.js');
const { createDatabase, createMigrationDatabase, rows } = await import('../../packages/store/src/db.js');
const { migrate } = await import('../../packages/store/src/migrate.js');
const { Store } = await import('../../packages/store/src/store.js');
const { createIntakeQueue } = await import('../../packages/queue/src/queue.js');
const pool = createDatabase(), migrations = createMigrationDatabase(), queue = createIntakeQueue();
const setupCode = randomUUID(), supervisorRoot = join(workspace, 'supervisor');
const app = createApp(new Store(pool), setupCode, queue, false);
const children: ChildProcess[] = [];
const stopPreview = new AbortController();
const stop = () => stopPreview.abort();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
let base = '', operatorToken = '';

function launch(entry: string, env: NodeJS.ProcessEnv, mock = true, args: string[] = []): void {
  const child = spawn(process.execPath, ['--import', 'tsx', ...(mock ? ['--import', './tests/remote/operations-preload.mjs'] : []), entry, ...args],
    { env, stdio: ['ignore', 'inherit', 'inherit'] });
  children.push(child);
}
async function api<Result = unknown>(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Result> {
  const response = await fetch(`${base}/api${path}`, { method, headers: { ...(operatorToken ? { authorization: `Bearer ${operatorToken}` } : {}),
    ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15000) });
  const data = await response.json();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
  return data as Result;
}
async function until<Result>(description: string, callback: () => Promise<Result | undefined>, timeout = 240000): Promise<Result> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    assert.ok(children.every(child => child.exitCode === null && child.signalCode === null), 'an application process stopped');
    assert.deepEqual(fixture.failures, []);
    const result = await callback();
    if (result !== undefined) return result;
    await delay(500);
  }
  throw new Error(`fixture_timeout: ${description}`);
}
const checked = async (checkId: string): Promise<SetupCheck> => until(`setup check ${checkId}`, async () => {
  const { check } = await api<{ check: SetupCheck }>(`/setup-checks/${checkId}`);
  assert.notEqual(check.status, 'failed', check.reason ?? 'setup check failed');
  return check.status === 'succeeded' ? check : undefined;
});

try {
  await mkdir(supervisorRoot, { recursive: true, mode: 0o700 });
  const keyPath = join(workspace, 'fixture-master-key');
  await writeFile(keyPath, randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' });
  process.env.AUTOSHIP_MASTER_KEY_FILE = keyPath;
  await migrate(migrations); await queue.waitUntilReady();
  base = await app.listen({ port: 0, host: '127.0.0.1' });
  assert.deepEqual(await api('/auth/status'), { initialized: false });
  const username = 'fixture-operator', password = randomUUID();
  await api('/auth/setup', 'POST', { setupToken: setupCode, username, password });
  operatorToken = (await api<{ token: string }>('/auth/login', 'POST', { username, password })).token;
  if (browser) {
    launch('./node_modules/vite/bin/vite.js', { ...process.env, API_PROXY: base }, false, ['preview', 'apps/web', '--host', '0.0.0.0', '--port', '4100', '--strictPort']);
    await writeFile(join(workspace, 'browser-login.json'), JSON.stringify({ username, password }), { mode: 0o600, flag: 'wx' });
  }
  const { entries } = await api<ConfigurationView>('/settings');
  const runtime = entries.find(entry => entry.key === 'runtime')!;
  const value = runtime.value as RuntimeConfiguration;
  await api('/settings/runtime', 'PUT', { revision: runtime.revision, globalRevision: runtime.globalRevision,
    value: { ...value, images: { ...value.images, verification, pi: piImage, 'claude-code': claudeImage }, agents: [
      { id: 'agent-a', name: 'Agent A · pi runner', image: piImage, tools: ['read', 'edit', 'write'], maxCalls: 12 },
      { id: 'agent-b', name: 'Agent B · Claude runner', image: claudeImage, tools: ['Read', 'Edit', 'Write'], maxCalls: 12 },
    ] }, reason: 'Configure independent registered agents for isolated execution' });
  const register = async (kind: string) => (await api<{ credential: { id: string } }>('/connections', 'POST', {
    kind, name: `Fixture ${kind}`, secret: `fixture-${kind}-${randomUUID()}`,
  })).credential.id;
  const githubCredentialId = await register('github'), decisionCredential = await register('typesafe'), codingCredential = await register('deepseek');
  assert.equal((await api<{ credential: { status: string } }>(`/connections/${githubCredentialId}/check`, 'POST')).credential.status, 'ready');
  await api('/model-budget', 'PUT', { limitMicrousd: 5000000, maxCalls: 60 });
  const decisionRoute = 'fixture-decision', codingRoute = 'fixture-coding';
  for (const route of [
    { id: decisionRoute, role: 'decision', provider: 'typesafe', endpoint: 'https://api.typesafe.ai', model: 'jev-1.14.0', credentialRef: decisionCredential },
    { id: codingRoute, role: 'coding', provider: 'openai', endpoint: 'https://api.deepseek.com', model: 'deepseek-flash', credentialRef: codingCredential },
  ]) {
    await api('/models', 'POST', { ...route, name: route.id });
    const probe = await api<{ ready: boolean }>(`/models/${route.id}/probe`, 'POST');
    assert.equal(probe.ready, true, JSON.stringify(probe));
  }
  const listed = await api<{ repositories: { fullName: string; linked: boolean }[] }>(`/repositories?credentialId=${githubCredentialId}`);
  assert.deepEqual(listed.repositories.map(repo => [repo.fullName, repo.linked]).sort(), [[claudeRepository, false], [fixtureRepository, false]]);
  launch('./apps/control/src/scheduler.ts', process.env);
  launch('./apps/supervisor/src/worker.ts', { ...process.env, WORKSPACE_ROOT: supervisorRoot });

  async function configure(repository: string, agentId: 'agent-a' | 'agent-b') {
    const inspection = await api<RepositoryInspection>('/repositories/inspect', 'POST', { credentialId: githubCredentialId, repository });
    assert.equal(inspection.setup.status, 'available');
    assert.deepEqual(inspection.toolchains, [{ kind: 'go', manifests: ['go.mod'] }]);
    const { profile } = inspection.setup;
    profile.notify = { issueComment: true, pullRequestReview: true };
    const workerRoot = join(workspace!, `executor-${agentId}`);
    await mkdir(workerRoot, { recursive: true, mode: 0o700 });
    const { executor, token } = await api<{ executor: ExecutorView; token: string }>('/executors', 'POST', { name: `Fixture ${agentId} worker`, workspaceRoot: workerRoot });
    launch('./apps/executor/src/worker.ts', { PATH: process.env.PATH, HOME: '/tmp', WORKSPACE_ROOT: workerRoot, SOURCE_ROOT: process.env.SOURCE_ROOT,
      AUTOSHIP_EXECUTOR_ID: executor.id, AUTOSHIP_EXECUTOR_TOKEN: token, AUTOSHIP_EXECUTOR_API_URL: base }, false);
    await until(`${agentId} heartbeat`, async () => (await api<{ executors: ExecutorView[] }>('/executors')).executors.find(item => item.id === executor.id && item.online), 20000);
    const { project } = await api<ProjectCreationReceipt>('/projects', 'POST', { name: `Isolated operations ${agentId} fixture`, profile, githubCredentialId,
      decisionRoute, codingRoute, agentId, executorId: executor.id }, { 'idempotency-key': randomUUID() });
    const route = `/projects/${project.id}`;
    assert.equal((await api<{ config: ExecutionConfig }>(`${route}/execution`)).config.enabled, false);
    const { entries } = await api<ConfigurationView>(`${route}/settings`);
    const workflow = entries.find(entry => entry.key === 'workflow')!;
    await api(`${route}/settings/workflow`, 'PUT', { revision: workflow.revision, globalRevision: workflow.globalRevision,
      value: { ...workflow.value, delivery: 'github', closeUndeliveredIssues: true, closeDeclinedPullRequests: true }, reason: 'Exercise intake closeouts' });
    console.log(`fixture: ${agentId} project imported and paused`);
    const harness = await checked((await api<{ checkId: string }>(`/models/${codingRoute}/agents/${agentId}/probe?executorId=${executor.id}`, 'POST')).checkId);
    assert.equal(harness.executorId, executor.id); assert.equal(harness.evidence?.agentId, agentId);
    assert.equal(harness.evidence?.agentVersion, agentId === 'agent-a' ? '0.73.1' : '2.1.325');
    assert.equal((await api<{ executors: ExecutorView[] }>('/executors')).executors.find(item => item.id === 'primary')?.online, false);
    const baseline = await checked((await api<{ checkId: string }>(`${route}/check`, 'POST')).checkId);
    assert.equal(baseline.executorId, executor.id);
    assert.equal((await api<ProjectOnboarding>(`${route}/onboarding`)).ready, true);
    const { config } = await api<{ config: ExecutionConfig }>(`${route}/execution`);
    await api(`${route}/execution`, 'PUT', { revision: config.revision, enabled: true, decisionRoute, codingRoute,
      fallbackRoute: config.fallbackRoute, agentId: config.agentId, executorId: config.executorId });
    console.log(`fixture: real ${agentId} compatibility and repository baseline passed on the selected worker`);
    return { route, executor, workerRoot, agentId, repository, project };
  }

  async function verifyProject({ route, executor, workerRoot, agentId, repository, project }: Awaited<ReturnType<typeof configure>>) {
    const completed = await until(`${agentId} automatic issue and PR delivery`, async () => {
      const { runs } = await api<{ runs: RunSummary[] }>(`${route}/runs`);
      const issue = runs.find(run => run.title === 'Add returns a-b instead of a+b');
      const review = runs.find(run => run.title === 'Update documentation');
      for (const run of [issue, review]) {
        assert.notEqual(run?.status, 'failed', JSON.stringify(run));
        if (run?.status === 'waiting_model_capacity') assert.equal(run.reason, 'decision_adapter_not_configured', JSON.stringify(run));
      }
      return issue?.status === 'succeeded' && review?.status === 'succeeded' ? { issue, review } : undefined;
    });
    assert.equal(completed.issue.reason, 'pr_created_without_ci'); assert.equal(completed.review.reason, 'pr_reviewed');
    const issue = await api<DeliveryView>(`${route}/runs/${completed.issue.id}/delivery`);
    const review = await api<DeliveryView>(`${route}/runs/${completed.review.id}/delivery`);
    assert.equal(issue.data?.verification?.passed, true);
    assert.equal(issue.data?.verification?.runs, 2);
    assert.equal(issue.data?.isolation?.executorId, executor.id);
    assert.equal(issue.data?.harness?.executorId, executor.id);
    assert.equal(issue.data?.harness?.workspaceRoot, workerRoot);
    assert.equal(issue.data?.harness?.agent, agentId);
    assert.ok(String(issue.data?.harness?.workspacePath).startsWith(`${workerRoot}/${project.id}/${completed.issue.id}/`));
    assert.equal(issue.data?.prNumber, 9);
    assert.deepEqual(issue.data?.checks, []);
    assert.match(review.data?.prReview?.githubReviewUrl ?? '', /\/pull\/8#pullrequestreview-42$/);
    assert.equal(issue.action?.status, 'confirmed');
    assert.ok(issue.followups?.some(item => item.kind === 'pr_comment' && item.status === 'confirmed'));
    assert.ok(issue.calls?.some(item => item.responseModel === 'deepseek-flash' && item.status === 'completed'));
    assert.deepEqual(issue.calls?.filter(item => item.responseModel === 'jev-1.14.0').map(item => item.purpose), ['relations']);
    assert.deepEqual(review.calls?.filter(item => item.responseModel === 'jev-1.14.0').map(item => item.purpose), ['pr_review']);
    assert.ok(issue.executionEvents?.some(event => event.kind === 'tool.finished' && event.tool === 'edit' && !event.isError));
    const jobs = await rows<{ executorId: string; status: string; step: string | null }>(pool, `SELECT executor_id AS executorId, status, payload->>'$.step' AS step
      FROM executor_jobs WHERE run_id = ?`, [completed.issue.id]);
    assert.ok(jobs.every(job => job.executorId === executor.id && job.status === 'completed'));
    assert.deepEqual(jobs.map(job => job.step ?? 'coding').sort(), ['acceptance', 'acceptance', 'acceptance', 'coding', 'isolation', 'policy', 'regression', 'regression']);
    assert.equal(fixture.requests.filter(request => request === `POST /github/repos/${repository}/pulls`).length, 1);
    await until(`${agentId} rejected submissions closed`, async () => {
      const { runs } = await api<{ runs: RunSummary[] }>(`${route}/runs`);
      const refusedIssue = runs.find(run => run.title === 'Unspecified change request');
      const refusedPull = runs.find(run => run.title === 'Unspecified pull request');
      if (refusedIssue?.reason !== 'issue_intake_denied' || refusedPull?.reason !== 'pr_declined_closed') return undefined;
      const denied = await api<DeliveryView>(`${route}/runs/${refusedIssue.id}/delivery`);
      if (denied.data?.planRejection?.closure !== 'not_planned') return undefined;
      assert.deepEqual(denied.calls?.map(call => call.responseModel), ['jev-1.14.0']);
      assert.ok(!fixture.requests.includes(`GET /github/repos/${repository}/pulls/11/files`));
      return true;
    });
    await until(`${agentId} resync after publication`, async () => {
      const [sync] = await rows<{ synced: number }>(pool, `SELECT (s.last_ok_at > DATE_ADD(a.updated_at, INTERVAL 1 SECOND)) AS synced
        FROM project_sync_health s JOIN external_actions a ON a.project_id = s.project_id
        WHERE s.project_id = ? AND a.run_id = ?`, [project.id, completed.issue.id]);
      return Number(sync?.synced) === 1 ? true : undefined;
    }, 45000);
    const reviewedSources = await rows<{ pullNumber: number }>(pool, 'SELECT pull_number AS pullNumber FROM github_pr_sources WHERE project_id = ?', [project.id]);
    assert.deepEqual(reviewedSources.map(source => source.pullNumber).sort((first, second) => first - second), [8, 11]);
    assert.deepEqual(fixture.failures, []);
    console.log(JSON.stringify({ fixture: true, githubLiveWrites: 0, paidModelCalls: 0, projectId: project.id, executorId: executor.id, agentId,
      issue: completed.issue.reason, pullRequest: completed.review.reason, executorJobs: jobs.length, checkedAttempts: issue.data?.verification?.runs,
      modelReceipts: [...(issue.calls ?? []), ...(review.calls ?? [])].length }));
  }
  const results = await Promise.all([configure(fixtureRepository, 'agent-a'), configure(claudeRepository, 'agent-b')]);
  await Promise.all(results.map(verifyProject));
  if (browser) {
    console.log('fixture: browser preview stays available for up to three minutes');
    await delay(180000, undefined, { signal: stopPreview.signal }).catch(error => { if (!stopPreview.signal.aborted) throw error; });
  }
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  for (const child of children) child.kill('SIGTERM');
  const killTimer = setTimeout(() => { for (const child of children) if (child.exitCode === null) child.kill('SIGKILL'); }, 12000);
  await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? undefined : new Promise(resolve => child.once('exit', resolve))));
  clearTimeout(killTimer);
  fixture.close(); await app.close(); await queue.close(); await pool.end(); await migrations.end();
}
