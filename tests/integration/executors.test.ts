import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabase, createMigrationDatabase, execute, rows } from '../../packages/store/src/db.js';
import { migrate } from '../../packages/store/src/migrate.js';
import { ExecutorStore } from '../../packages/store/src/executor-store.js';
import { Store } from '../../packages/store/src/store.js';

if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '')
  || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')) throw new Error('dedicated_test_environment_required');

// setupJob inserts asynchronously and returns a completion promise; a real worker polls
// claimNext until the queued job is visible. Mirror that instead of assuming the insert is
// committed the instant setupJob is called.
const claimEventually = async (store: ExecutorStore, executorId: string) => {
  for (let attempt = 0; attempt < 60; attempt++) {
    const job = await store.claimNext(executorId);
    if (job) return job;
    await delay(50);
  }
  return null;
};

test('executor credentials, job leases and revocation are fenced in MySQL', async () => {
  const pool = createDatabase(), migrations = createMigrationDatabase();
  const store = new ExecutorStore(pool), projectId = randomUUID();
  let executorId = '';
  let projectCreated = false;
  try {
    await migrate(migrations);
    const created = await store.create({ name: `Executor ${projectId.slice(0, 8)}`, workspaceRoot: '/var/tmp/autoship-workspaces' });
    executorId = created.executor.id;
    assert.match(created.token, /^[A-Za-z0-9_-]{43}$/);
    const [credential] = await rows<{ token_hash: string }>(pool, 'SELECT token_hash FROM executors WHERE id = ?', [created.executor.id]);
    assert.ok(credential?.token_hash);
    assert.notEqual(credential.token_hash, created.token);
    assert.equal(await store.authenticate(created.executor.id, created.token), true);
    assert.equal(await store.authenticate(created.executor.id, `${created.token}x`), false);
    await assert.rejects(store.heartbeat(created.executor.id, 'invalid-token', '/var/tmp/autoship-workspaces', {}), /executor_unauthorized/);
    await store.heartbeat(created.executor.id, created.token, '/var/tmp/autoship-workspaces', { agents: ['pi'], concurrency: 1 });
    assert.equal((await store.list()).find(item => item.id === created.executor.id)?.online, true);

    const completedPromise = store.setupJob(created.executor.id, 'harness_probe', { routeId: 'route-a' }, AbortSignal.timeout(15000));
    const completedJob = await claimEventually(store, created.executor.id);
    assert.ok(completedJob);
    assert.equal(completedJob.kind, 'harness_probe');
    assert.equal(completedJob.claim, null);
    assert.equal(await store.complete(completedJob.id, created.executor.id, randomUUID(), { ready: true }), false);
    assert.equal(await store.complete(completedJob.id, created.executor.id, completedJob.owner, { ready: true }), true);
    assert.deepEqual(await completedPromise, { ready: true });

    const catalog = 'a'.repeat(2_200_000);
    await assert.rejects(store.setupJob(created.executor.id, 'harness_probe', { catalog }, AbortSignal.timeout(15000)), /executor_payload_too_large/);
    await assert.rejects(store.setupJob(created.executor.id, 'repository_check', { catalog: 'a'.repeat(8 * 1024 * 1024) }, AbortSignal.timeout(15000)), /executor_payload_too_large/);
    const expiredPromise = store.setupJob(created.executor.id, 'repository_check', { files: { 'data/catalog.json': catalog } }, AbortSignal.timeout(15000));
    const expiredRejection = assert.rejects(expiredPromise, /executor_lease_expired/);
    const expiredJob = await claimEventually(store, created.executor.id);
    assert.ok(expiredJob);
    assert.deepEqual(expiredJob.payload, { files: { 'data/catalog.json': catalog } });
    await execute(pool, 'UPDATE executor_jobs SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?', [expiredJob.id]);
    assert.equal((await store.renewJob(expiredJob.id, created.executor.id, expiredJob.owner)).active, false);
    assert.equal(await store.complete(expiredJob.id, created.executor.id, expiredJob.owner, { passed: true }), false);
    await expiredRejection;

    await execute(pool, 'INSERT INTO projects(id,name) VALUES(?,?)', [projectId, `Executor project ${projectId.slice(0, 8)}`]);
    projectCreated = true;
    await execute(pool, `INSERT INTO project_execution(project_id,revision,enabled,mode,repository,base_branch,decision_route,coding_route,agent_id,executor_id)
      VALUES(?,1,TRUE,'live',?,'main','decision','coding','pi',?)`, [projectId, `executor-test/${projectId.slice(0, 8)}`, created.executor.id]);
    const revokedPromise = store.setupJob(created.executor.id, 'harness_probe', { routeId: 'route-b' }, AbortSignal.timeout(15000));
    const revokedJob = await claimEventually(store, created.executor.id);
    assert.ok(revokedJob);
    await store.revoke(created.executor.id);
    const [execution] = await rows<{ enabled: number; revision: number }>(pool,
      'SELECT enabled,revision FROM project_execution WHERE project_id = ?', [projectId]);
    assert.equal(Number(execution?.enabled), 0);
    assert.equal(Number(execution?.revision), 2);
    assert.equal(await store.authenticate(created.executor.id, created.token), false);
    assert.equal(await store.complete(revokedJob.id, created.executor.id, revokedJob.owner, { ready: true }), false);
    await assert.rejects(revokedPromise, /executor_revoked/);
  } finally {
    if (projectCreated) {
      await execute(pool, 'DELETE FROM project_execution WHERE project_id = ?', [projectId]);
      await execute(pool, 'DELETE FROM configuration_audit WHERE project_id = ?', [projectId]);
      await execute(pool, 'DELETE FROM projects WHERE id = ?', [projectId]);
    }
    await execute(pool, 'DELETE FROM executor_jobs WHERE executor_id = ?', [executorId]).catch(() => undefined);
    await execute(pool, 'DELETE FROM executors WHERE id = ?', [executorId]).catch(() => undefined);
    await pool.end();
    await migrations.end();
  }
});

test('workflow jobs reuse exact steps and reject stale results on the selected executor', async () => {
  const pool = createDatabase(), migrations = createMigrationDatabase();
  const workflow = new Store(pool), jobs = new ExecutorStore(pool), projectId = randomUUID();
  const executorIds: string[] = [];
  const pending: Promise<unknown>[] = [];
  const controller = new AbortController(), signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
  try {
    await migrate(migrations);
    const migration = await readFile(new URL('../../migrations/018_executor_job_steps.sql', import.meta.url), 'utf8');
    await migrations.query(migration);
    for (const name of ['selected', 'other']) {
      const { executor, token } = await jobs.create({ name, workspaceRoot: '/var/tmp/autoship-workspaces' });
      executorIds.push(executor.id);
      await jobs.heartbeat(executor.id, token, '/var/tmp/autoship-workspaces', {});
    }
    const [executorId, otherId] = executorIds as [string, string];
    await workflow.ensureProject(projectId, `Job steps ${projectId.slice(0, 8)}`);
    const unitId = randomUUID(), runId = randomUUID(), workItemId = randomUUID();
    await execute(pool, 'INSERT INTO change_units (id, project_id, title) VALUES (?, ?, ?)', [unitId, projectId, 'Verification fixture']);
    await execute(pool, "INSERT INTO unit_runs (id, project_id, unit_id, stage, status) VALUES (?, ?, ?, 'verification', 'queued')", [runId, projectId, unitId]);
    await execute(pool, "INSERT INTO work_items (id, project_id, run_id, stage, status) VALUES (?, ?, ?, 'verification', 'queued')", [workItemId, projectId, runId]);
    await execute(pool, 'INSERT INTO delivery_runs (run_id, project_id, config, data) VALUES (?, ?, ?, JSON_OBJECT())', [runId, projectId, JSON.stringify({ executorId })]);
    const claim = await workflow.claim({ projectId, workItemId, generation: 1, dispatchSeq: 1, stage: 'verification' }, randomUUID());
    assert.ok(claim);
    const acceptance = { step: 'acceptance', suffix: 'verification-0', files: { 'main.go': 'source', 'data/catalog.json': 'a'.repeat(2_200_000) } };
    await assert.rejects(jobs.enqueueVerification(claim, otherId, acceptance, signal), /executor_not_ready/);
    await assert.rejects(jobs.enqueueVerification(claim, executorId, { ...acceptance, suffix: 'unbounded' }, signal), /invalid_executor_job_step/);

    const first = jobs.enqueueVerification(claim, executorId, acceptance, signal);
    const replay = jobs.enqueueVerification(claim, executorId, { files: acceptance.files, suffix: acceptance.suffix, step: 'acceptance' }, signal);
    const second = jobs.enqueueVerification(claim, executorId, { ...acceptance, suffix: 'verification-1' }, signal);
    pending.push(first, replay, second);
    const outcomes = Promise.allSettled(pending);
    for (;;) {
      const created = await rows(pool, 'SELECT id FROM executor_jobs WHERE attempt_id = ?', [claim.attemptId]);
      if (created.length >= 2) { assert.equal(created.length, 2); break; }
      await delay(25, undefined, { signal });
    }
    await assert.rejects(jobs.enqueueVerification(claim, executorId, { ...acceptance, files: {} }, signal), /executor_job_input_changed/);
    assert.equal(await jobs.claimNext(otherId), null);
    const claimed = await Promise.all([jobs.claimNext(executorId), jobs.claimNext(executorId), jobs.claimNext(executorId)]);
    const firstJob = claimed.find(job => job?.payload.suffix === 'verification-0');
    const secondJob = claimed.find(job => job?.payload.suffix === 'verification-1');
    assert.ok(firstJob && secondJob);
    assert.equal(claimed.filter(Boolean).length, 2);
    assert.deepEqual(firstJob.payload.files, acceptance.files);
    assert.equal(await jobs.complete(firstJob.id, otherId, firstJob.owner, { passed: true }), false);
    assert.equal(await jobs.complete(firstJob.id, executorId, firstJob.owner, { passed: true }), true);
    assert.deepEqual(await first, { id: firstJob.id, passed: true });
    assert.deepEqual(await replay, await first);

    assert.equal(await workflow.cancel(projectId, runId), true);
    assert.equal(await jobs.complete(secondJob.id, executorId, secondJob.owner, { passed: true }), false);
    await assert.rejects(second, /workflow_lease_lost/);
    await assert.rejects(jobs.enqueueVerification(claim, executorId, acceptance, signal), /lease_lost/);
    await outcomes;
  } finally {
    controller.abort();
    await Promise.allSettled(pending);
    for (const table of ['executor_jobs', 'delivery_runs', 'audit_events', 'attempts', 'work_items', 'unit_runs', 'change_units']) {
      await execute(pool, `DELETE FROM ${table} WHERE project_id = ?`, [projectId]);
    }
    await execute(pool, 'DELETE FROM projects WHERE id = ?', [projectId]);
    for (const id of executorIds) await execute(pool, 'DELETE FROM executors WHERE id = ?', [id]);
    await pool.end();
    await migrations.end();
  }
});
