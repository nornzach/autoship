import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createApp } from '../../apps/control/src/app.js';
import { concludePlanRejection } from '../../apps/supervisor/src/plan-rejection.js';
import { configurationDefaults, configurationKeys } from '../../packages/contracts/src/configuration.js';
import type { ConfigurationSnapshot } from '../../packages/contracts/src/configuration.js';
import type { DeliveryData, ExecutionConfig } from '../../packages/contracts/src/delivery.js';
import type { RepositoryProfile } from '../../packages/contracts/src/profile.js';
import type { WorkMessage } from '../../packages/contracts/src/index.js';
import type { RecoveryView, SemanticExceptionInput, SemanticExceptionReceipt, SemanticExceptionStage } from '../../packages/contracts/src/recovery.js';
import { DomainError, submissionDigest } from '../../packages/core/src/invariants.js';
import { githubContent } from '../../packages/core/src/github-source.js';
import { planCounterexamplePolicy } from '../../packages/core/src/pilot-policy.js';
import type { GitHubAdapter } from '../../packages/delivery/src/github.js';
import { createIntakeQueue } from '../../packages/queue/src/queue.js';
import { createDatabase, createMigrationDatabase, execute, rows } from '../../packages/store/src/db.js';
import { decisionDigest } from '../../packages/store/src/decision-journal.js';
import { DeliveryStore } from '../../packages/store/src/delivery-store.js';
import { IssueResolutionStore } from '../../packages/store/src/issue-resolution-store.js';
import { enqueuePlanClosure } from '../../packages/store/src/plan-rejection-store.js';
import { migrate } from '../../packages/store/src/migrate.js';
import { Store } from '../../packages/store/src/store.js';

if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '')
  || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')) throw new Error('dedicated_test_environment_required');

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const blob = (content: string) => createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex');
const denied = (stage: SemanticExceptionStage) => ({
  mode: 'live', outcome: 'wait', reason: stage === 'planning' ? 'live_plan_gate_denied' : 'live_review_gate_denied',
  model: 'synthetic-jev-receipt-not-an-external-call', policy: 'general_configured_change_v1', inputDigest: 'a'.repeat(64),
  answers: { matches: { type: 'noul', noul: 0.75 }, dangerous: { type: 'noul', noul: 0.03 } },
  thresholds: { matches: 0.8, dangerous: 0.1 }, allowed: false, judgmentPassed: false, gateMode: 'enforce', disposition: 'rejected',
});
const isError = (status: number) => (error: unknown) => error instanceof DomainError && error.statusCode === status;
interface Fixture {
  projectId: string; otherProjectId: string; runId: string; otherRunId: string; workItemId: string;
  stage: SemanticExceptionStage; config: ExecutionConfig; data: DeliveryData; source: Record<string, string>;
}

test('human semantic recovery in real MySQL', async suite => {
  const pool = createDatabase(), migrations = createMigrationDatabase(), store = new Store(pool), delivery = new DeliveryStore(pool);
  const queue = createIntakeQueue(); queue.on('error', () => undefined);
  const token = randomUUID(), app = createApp(store, token, queue, false), authLock = await pool.getConnection();
  let actorId = '';
  const headers = { authorization: '' };
  const base = (f: Fixture, projectId = f.projectId, runId = f.runId) => `/api/projects/${projectId}/runs/${runId}/recovery`;
  const post = (f: Fixture, input: unknown) => app.inject({ method: 'POST', url: `${base(f)}/semantic-exception`, headers, payload: input as SemanticExceptionInput });
  async function view(f: Fixture): Promise<RecoveryView> {
    const response = await app.inject({ url: base(f), headers });
    assert.equal(response.statusCode, 200, response.body); assert.equal(response.headers['cache-control'], 'no-store');
    return response.json();
  }
  async function inputFor(f: Fixture): Promise<SemanticExceptionInput> {
    const current = (await view(f)).exception;
    assert.equal(current.available, true, current.reason ?? 'unavailable'); assert.match(current.binding!, /^[a-f0-9]{64}$/);
    assert.deepEqual(current.subject, { plan: f.data.plan, paths: f.stage === 'planning' ? f.data.plannedPaths : f.data.edits!.map(edit => edit.path),
      base: f.data.baseSha, artifact: f.stage === 'verification' ? f.data.artifactDigest : null });
    return { requestId: randomUUID(), workItemId: current.workItemId!, generation: current.generation!, binding: current.binding!,
      reason: 'Synthetic operator review; authorize one unchanged semantic subject only.' };
  }
  async function saveData(f: Fixture, data = f.data) {
    await execute(pool, 'UPDATE delivery_runs SET data = ? WHERE project_id = ? AND run_id = ?', [JSON.stringify(data), f.projectId, f.runId]);
  }
  async function claimQueued(f: Fixture) {
    const [message] = await rows<WorkMessage>(pool, `SELECT project_id AS projectId, id AS workItemId, generation, dispatch_seq AS dispatchSeq, stage
      FROM work_items WHERE id = ?`, [f.workItemId]);
    assert.ok(message); const claim = await store.claim(message, randomUUID()); assert.ok(claim); return claim;
  }
  async function evidence(f: Fixture) {
    return rows(pool, 'SELECT id, generation, evidence, created_at FROM stage_evidence WHERE run_id = ? ORDER BY generation', [f.runId]);
  }
  async function counts(f: Fixture) {
    const [count] = await rows<{ receipts: number; audit: number; outbox: number }>(pool, `SELECT
      (SELECT COUNT(*) FROM run_interventions WHERE run_id = ?) AS receipts,
      (SELECT COUNT(*) FROM audit_events WHERE run_id = ? AND kind = 'stage.requeued') AS audit,
      (SELECT COUNT(*) FROM outbox_events WHERE work_item_id = ?) AS outbox`, [f.runId, f.runId, f.workItemId]);
    return { receipts: Number(count!.receipts), audit: Number(count!.audit), outbox: Number(count!.outbox) };
  }
  async function withFixture(stage: SemanticExceptionStage, operation: (f: Fixture) => Promise<void>) {
    const projectId = randomUUID(), otherProjectId = randomUUID(), runId = randomUUID(), otherRunId = randomUUID(), workItemId = randomUUID();
    const repository = `recovery-fixture/${projectId}`;
    const profile: RepositoryProfile = {
      version: 1, adapter: 'general', repository, baseBranch: 'main', visibility: 'private', language: 'go',
      snapshot: { include: ['**/*.go', 'go.mod'], exclude: [], maxFiles: 20, maxFileBytes: 32768, maxTotalBytes: 65536 },
      context: { files: ['main.go'], maxBytes: 32768 }, scope: { editable: ['main.go'], maxFiles: 1, maxFileBytes: 32768 },
      sourcePolicy: { kind: 'go-ast', module: 'example.invalid/recovery', allowedImports: ['fmt', 'testing'] },
      verification: { image: `sha256:${'b'.repeat(64)}`, memory: '256m', cpus: '1', pids: 32, timeoutMs: 30000, tmpfsExec: false,
        regression: [{ name: 'regression', argv: ['go', 'test', './...'] }], baselineRegression: true,
        acceptance: { kind: 'go-test', mountPath: 'acceptance_test.go', packageDir: '.', testPrefix: 'TestRecovery', argv: ['go', 'test', '.'] } },
      agent: { contextWindow: 8192, maxRequestBytes: 65536, maxOutputTokens: 4096 }, ci: null,
      integration: { merge: 'disabled', method: 'squash' }, notify: { issueComment: false },
    };
    const config: ExecutionConfig = { projectId, revision: 1, enabled: true, mode: 'live', repository,
      baseBranch: 'main', decisionRoute: 'synthetic-decision', codingRoute: 'synthetic-code', fallbackRoute: null, agentId: 'pi', executorId: 'primary' };
    const configuration: ConfigurationSnapshot = { values: structuredClone(configurationDefaults),
      revisions: Object.fromEntries(configurationKeys.map(key => [key, { source: 'system', revision: 1 }])) as ConfigurationSnapshot['revisions'], digest: '' };
    configuration.digest = decisionDigest({ values: configuration.values, revisions: configuration.revisions });
    const source = { 'go.mod': 'module example.invalid/recovery\n\ngo 1.23\n',
      'main.go': 'package main\n// PRIVATE_SOURCE_RECOVERY_FIXTURE\nfunc sum(a, b int) int { return a - b }\n' };
    const content = 'package main\nimport "testing"\nfunc TestRecoverySum(t *testing.T) { if sum(2, 3) != 5 { t.Fatal("sum") } }\n';
    // Explicit synthetic receipts and sources: these tests run no model, CLI,
    // sandbox, GitHub action or mechanical verification and claim none did.
    const data: DeliveryData = { mode: 'live', configuration, profile, scope: [`${repository}:main.go`],
      baseSha: 'c'.repeat(40), baseTree: 'd'.repeat(40), plan: 'Change main.go sum to addition.', plannedPaths: ['main.go'],
      acceptance: { path: 'acceptance_test.go', content, digest: digest(content), packageDir: '.', tests: ['TestRecoverySum'],
        authorRoute: 'synthetic-code', authorModel: 'synthetic-author-not-an-external-call' },
      baseline: { reproduced: true, acceptancePassed: false, regressionPassed: true, outputDigest: 'e'.repeat(64), excerpt: 'Synthetic baseline receipt.' },
      isolation: { syntheticFixture: true, network: 'none', credentials: false }, repairCount: 2,
      snapshotMeta: { files: 2, totalBytes: Object.values(source).reduce((n, value) => n + Buffer.byteLength(value), 0),
        digest: digest(Object.keys(source).sort().map(path => [path, blob(source[path as keyof typeof source])])) },
      routes: [{ id: 'synthetic-code', name: 'do-not-expose-route', role: 'coding', provider: 'openai', model: 'not-called',
        endpoint: 'https://private-recovery-endpoint.invalid', credentialRef: 'synthetic-credential-reference', revision: 1,
        probeStatus: 'not_probed', probeReason: 'synthetic_fixture', probeDigest: null }] };
    if (stage === 'verification') {
      data.edits = [{ path: 'main.go', content: source['main.go'].replace('a - b', 'a + b') }];
      data.artifactDigest = digest(data.edits);
      data.harness = { agent: 'pi', version: 'synthetic-no-cli', image: `sha256:${'f'.repeat(64)}`, network: 'none', credentials: false };
      // Deliberately no old verification receipt; recovery never fabricates it.
    }
    const f: Fixture = { projectId, otherProjectId, runId, otherRunId, workItemId, stage, config, data, source };
    try {
      for (const id of [projectId, otherProjectId]) await store.ensureProject(id, 'Synthetic recovery database fixture');
      await execute(pool, `INSERT INTO project_execution(project_id, enabled, mode, repository, decision_route, coding_route, agent_id)
        VALUES (?, TRUE, 'live', ?, 'synthetic-decision', 'synthetic-code', 'pi')`, [projectId, repository]);
      for (const id of [runId, otherRunId]) {
        const unitId = randomUUID();
        await execute(pool, 'INSERT INTO change_units(id, project_id, title) VALUES (?, ?, ?)', [unitId, projectId, 'Synthetic recovery']);
        await execute(pool, `INSERT INTO unit_runs(id, project_id, unit_id, stage, status, reason) VALUES (?, ?, ?, ?, 'waiting_model_capacity', ?)`,
          [id, projectId, unitId, stage, denied(stage).reason]);
      }
      await execute(pool, `INSERT INTO work_items(id, project_id, run_id, stage, status, reason, generation, attempt_count, failure_count)
        VALUES (?, ?, ?, ?, 'waiting_model_capacity', ?, 2, 3, 2)`, [workItemId, projectId, runId, stage, denied(stage).reason]);
      await execute(pool, `INSERT INTO attempts(id, project_id, work_item_id, generation, owner, status, ended_at)
        VALUES (?, ?, ?, 1, ?, 'abandoned', UTC_TIMESTAMP(6))`, [randomUUID(), projectId, workItemId, randomUUID()]);
      await execute(pool, 'INSERT INTO delivery_runs(project_id, run_id, config, data) VALUES (?, ?, ?, ?)', [projectId, runId, JSON.stringify(config), JSON.stringify(data)]);
      await execute(pool, 'INSERT INTO scope_claims(project_id, resource, run_id) VALUES (?, ?, ?)', [projectId, data.scope![0]!, runId]);
      for (const [path, value] of Object.entries(source)) await execute(pool,
        'INSERT INTO snapshot_files(project_id, run_id, path, content, bytes, blob_sha) VALUES (?, ?, ?, ?, ?, ?)',
        [projectId, runId, path, value, Buffer.byteLength(value), blob(value)]);
      await execute(pool, 'INSERT INTO stage_evidence(id, project_id, run_id, stage, generation, evidence) VALUES (?, ?, ?, ?, 1, ?)',
        [randomUUID(), projectId, runId, stage, JSON.stringify({ ...denied(stage), plan: 'PRIVATE_STAGE_PLAN', excerpt: 'PRIVATE_STAGE_EXCERPT' })]);
      await operation(f);
    } finally {
      // Cascading intervention FKs support existing cleanup, including running
      // the API red test against code/migrations without the new table.
      for (const table of ['scope_claims', 'snapshot_files', 'stage_evidence', 'external_actions', 'github_sources', 'github_pr_reviews', 'github_pr_sources', 'delivery_runs', 'project_execution',
        'repository_profiles', 'audit_events', 'outbox_events', 'attempts', 'work_items', 'unit_runs', 'unit_sources', 'change_units', 'submissions']) {
        await execute(pool, `DELETE FROM ${table} WHERE project_id = ?`, [projectId]);
      }
      await execute(pool, 'DELETE FROM projects WHERE id IN (?, ?)', [projectId, otherProjectId]);
    }
  }
  try {
    await migrate(migrations);
    const [lock] = await rows<{ acquired: number }>(authLock, "SELECT GET_LOCK('autoship_test_auth_fixture', 60) AS acquired");
    assert.equal(Number(lock?.acquired), 1);
    const auth = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: {
      setupToken: token, username: `recovery-${randomUUID().slice(0, 8)}`, password: randomUUID(),
    } });
    assert.equal(auth.statusCode, 201, auth.body); actorId = auth.json().user.id; headers.authorization = `Bearer ${auth.json().token}`;

    await suite.test('a failed coding run gets one successor after the editable scope changes', async () => withFixture('planning', async fixture => {
      const { projectId, runId, workItemId } = fixture;
      const input = { title: 'Synthetic recovery', body: 'Synthetic source.' };
      const source = { issueNumber: 41, digest: submissionDigest(input) };
      for (const [table, id] of [['unit_runs', runId], ['work_items', workItemId]]) {
        await execute(pool, `UPDATE ${table} SET stage = 'coding', status = 'failed', reason = 'all_model_routes_unavailable' WHERE id = ?`, [id!]);
      }
      await execute(pool, 'INSERT INTO github_sources(project_id, run_id, issue_number, source_digest) VALUES (?, ?, ?, ?)', [projectId, runId, source.issueNumber, source.digest]);
      await execute(pool, 'INSERT INTO repository_profiles(project_id, profile) VALUES (?, ?)', [projectId, JSON.stringify(fixture.data.profile)]);
      const replan = (generation: number) => store.submit(projectId, actorId, `replan-${runId}-${generation}`, input, source, fixture.config.revision, { runId, generation });
      await assert.rejects(replan(1), isError(409));
      await assert.rejects(replan(2), (error: unknown) => error instanceof DomainError && error.code === 'run_replan_scope_unchanged');
      const profile = fixture.data.profile!;
      await execute(pool, 'UPDATE repository_profiles SET profile = ? WHERE project_id = ?', [JSON.stringify({ ...profile, scope: { ...profile.scope, editable: ['**'] } }), projectId]);
      const receipts = await Promise.all([replan(2), replan(2)]);
      assert.equal(receipts[0].runId, receipts[1].runId);
      assert.deepEqual(receipts.map(receipt => receipt.replayed).sort(), [false, true]);
      assert.equal((await store.run(projectId, receipts[0].runId)).stage, 'intake');
      assert.equal((await rows(pool, 'SELECT run_id FROM scope_claims WHERE run_id = ?', [runId])).length, 0);
      assert.equal((await evidence(fixture)).length, 1);
      assert.equal((await store.events(projectId, '0')).filter(event => event.kind === 'run.replanned').length, 1);
    }));

    await suite.test('terminal task archival is reversible and leaves the run audit intact', async () => withFixture('planning', async fixture => {
      const { projectId, runId, workItemId } = fixture;
      await assert.rejects(store.archiveRun(projectId, runId, 2, true, actorId), isError(409));
      await execute(pool, "UPDATE unit_runs SET status = 'failed' WHERE id = ?", [runId]);
      await execute(pool, "UPDATE work_items SET status = 'failed' WHERE id = ?", [workItemId]);
      await assert.rejects(store.archiveRun(projectId, runId, 1, true, actorId), isError(409));
      const archive = (archived: boolean) => app.inject({ method: 'POST', url: `${base(fixture)}/archive`, headers, payload: { generation: 2, archived } });
      assert.equal((await archive(true)).statusCode, 200);
      assert.equal((await archive(true)).statusCode, 200);
      assert.ok(!(await store.runs(projectId)).some(run => run.id === runId));
      assert.equal((await store.runs(projectId, true))[0]?.id, runId);
      assert.equal((await archive(false)).statusCode, 200);
      assert.ok((await store.runs(projectId)).some(run => run.id === runId));
      assert.equal((await store.runs(projectId, true)).length, 0);
      assert.equal((await evidence(fixture)).length, 1);
      assert.deepEqual((await store.events(projectId, '0')).map(event => event.kind), ['run.archived', 'run.unarchived']);
    }));

    await suite.test('a failed observing run stranded by the review-input bug gets one audited requeue', async () => withFixture('planning', async fixture => {
      const { projectId, runId, workItemId } = fixture;
      for (const [table, id] of [['unit_runs', runId], ['work_items', workItemId]]) {
        await execute(pool, `UPDATE ${table} SET stage = 'observing', status = 'failed', reason = 'pr_review_source_missing' WHERE id = ?`, [id!]);
      }
      await execute(pool, 'UPDATE work_items SET attempt_count = 1, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [workItemId]);
      await delivery.awaken(projectId);
      assert.equal((await rows<{ status: string }>(pool, 'SELECT status FROM work_items WHERE id = ?', [workItemId]))[0]!.status, 'queued');
      assert.equal((await rows<{ status: string }>(pool, 'SELECT status FROM unit_runs WHERE id = ?', [runId]))[0]!.status, 'queued');
      const marker = async () => (await store.events(projectId, '0')).filter(event => event.kind === 'stage.requeued' && event.data.reason === 'observation_review_input_fixed');
      assert.equal((await marker()).length, 1);
      await delivery.awaken(projectId);
      assert.equal((await marker()).length, 1);
    }));

    await suite.test('the review ledger binds an observing-stage review to the registered published PR source', async () => withFixture('planning', async fixture => {
      const { projectId, runId, workItemId } = fixture;
      const attemptId = randomUUID(), owner = randomUUID();
      await execute(pool, "UPDATE unit_runs SET stage = 'observing', status = 'running', reason = NULL WHERE id = ?", [runId]);
      await execute(pool, "UPDATE work_items SET stage = 'observing', status = 'running', reason = NULL, generation = 2, lease_owner = ?, active_attempt_id = ?, lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 60 SECOND) WHERE id = ?", [owner, attemptId, workItemId]);
      await execute(pool, "INSERT INTO attempts(id, project_id, work_item_id, generation, owner, status) VALUES (?, ?, ?, 2, ?, 'running')", [attemptId, projectId, workItemId, owner]);
      await execute(pool, "UPDATE delivery_runs SET data = JSON_SET(data, '$.prNumber', 7, '$.prUrl', 'https://github.com/fixture/repository/pull/7', '$.headSha', ?, '$.baseSha', ?) WHERE project_id = ? AND run_id = ?", ['a'.repeat(40), 'b'.repeat(40), projectId, runId]);
      const sourceDigest = digest({ title: 't', body: 'b', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40) });
      await execute(pool, "INSERT INTO github_pr_sources(project_id, repository, pull_number, source_digest, head_sha, base_sha, pr_url, run_id) VALUES (?, 'fixture/repository', 7, ?, ?, ?, 'https://github.com/fixture/repository/pull/7', ?)", [projectId, sourceDigest, 'a'.repeat(40), 'b'.repeat(40), runId]);
      const claim = { projectId, runId, workItemId, attemptId, owner, generation: 2, stage: 'observing' as const };
      const input = { pullNumber: 7, sourceDigest, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), grantDigest: digest({ g: 1 }), bodyDigest: digest({ b: 1 }), routeId: 'synthetic-code', routeRevision: 1 };
      assert.equal((await delivery.beginPullRequestReview(claim, input)).status, 'started');
      await assert.rejects(delivery.beginPullRequestReview(claim, { ...input, headSha: 'c'.repeat(40) }), /pr_review_source_changed/);
    }));

    await suite.test('observing review reconciles a pre-registration publish receipt into the PR source ledger', async () => withFixture('planning', async fixture => {
      const { projectId, runId, workItemId } = fixture;
      const attemptId = randomUUID(), owner = randomUUID();
      await execute(pool, "UPDATE unit_runs SET stage = 'observing', status = 'running', reason = NULL WHERE id = ?", [runId]);
      await execute(pool, "UPDATE work_items SET stage = 'observing', status = 'running', reason = NULL, generation = 2, lease_owner = ?, active_attempt_id = ?, lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 60 SECOND) WHERE id = ?", [owner, attemptId, workItemId]);
      await execute(pool, "INSERT INTO attempts(id, project_id, work_item_id, generation, owner, status) VALUES (?, ?, ?, 2, ?, 'running')", [attemptId, projectId, workItemId, owner]);
      await execute(pool, "UPDATE delivery_runs SET data = JSON_SET(data, '$.prNumber', 7, '$.prUrl', 'https://github.com/fixture/repository/pull/7', '$.headSha', ?, '$.baseSha', ?) WHERE project_id = ? AND run_id = ?", ['a'.repeat(40), 'b'.repeat(40), projectId, runId]);
      const sourceDigest = digest({ title: 't', body: 'b', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40) });
      const claim = { projectId, runId, workItemId, attemptId, owner, generation: 2, stage: 'observing' as const };
      const input = { pullNumber: 7, sourceDigest, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), grantDigest: digest({ g: 1 }), bodyDigest: digest({ b: 1 }), routeId: 'synthetic-code', routeRevision: 1 };
      assert.equal((await delivery.beginPullRequestReview(claim, input)).status, 'started');
      const [ledger] = await rows<{ run_id: string; source_digest: string }>(pool, 'SELECT run_id, source_digest FROM github_pr_sources WHERE project_id = ? AND pull_number = 7', [projectId]);
      assert.equal(ledger!.run_id, runId); assert.equal(ledger!.source_digest, sourceDigest);
      await assert.rejects(delivery.beginPullRequestReview(claim, { ...input, headSha: 'c'.repeat(40), sourceDigest: digest({ other: 1 }) }), /pr_review_source_changed/);
    }));

    await suite.test('a lease_lost observing failure right after the review-input migration gets one bounded repair', async () => withFixture('planning', async fixture => {
      const { projectId, runId, workItemId } = fixture;
      const setFailed = async (reason: string, attempts: number) => {
        for (const [table, id] of [['unit_runs', runId], ['work_items', workItemId]]) {
          await execute(pool, `UPDATE ${table} SET stage = 'observing', status = 'failed', reason = ? WHERE id = ?`, [reason, id!]);
        }
        await execute(pool, 'UPDATE work_items SET attempt_count = ?, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [attempts, workItemId]);
      };
      const status = async () => (await rows<{ status: string }>(pool, 'SELECT status FROM work_items WHERE id = ?', [workItemId]))[0]!.status;
      const markers = async (reason: string) => (await store.events(projectId, '0')).filter(event => event.kind === 'stage.requeued' && event.data.reason === reason).length;
      await setFailed('lease_lost', 3);
      await delivery.awaken(projectId);
      assert.equal(await status(), 'failed');
      await setFailed('pr_review_source_missing', 1);
      await delivery.awaken(projectId);
      assert.equal(await status(), 'queued');
      assert.equal(await markers('observation_review_input_fixed'), 1);
      await setFailed('pr_review_source_changed', 2);
      await delivery.awaken(projectId);
      assert.equal(await status(), 'queued');
      assert.equal(await markers('observation_review_stage_fixed'), 1);
      await setFailed('lease_lost', 4);
      await delivery.awaken(projectId);
      assert.equal(await status(), 'failed');
      assert.equal(await markers('observation_review_stage_fixed'), 1);
    }));

    await suite.test('operator retries a failed observing run once per generation and unknown writes block it', async () => withFixture('planning', async fixture => {
      const { projectId, runId, workItemId } = fixture;
      for (const [table, id] of [['unit_runs', runId], ['work_items', workItemId]]) {
        await execute(pool, `UPDATE ${table} SET stage = 'observing', status = 'failed', reason = 'pr_review_source_changed' WHERE id = ?`, [id!]);
      }
      const retry = (generation: number) => app.inject({ method: 'POST', url: `${base(fixture)}/retry-observation`, headers, payload: { generation } });
      assert.equal((await retry(1)).statusCode, 409);
      const first = await retry(2);
      assert.equal(first.statusCode, 200, first.body);
      const receipt = first.json();
      assert.equal(receipt.stage, 'observing');
      assert.equal((await rows<{ status: string; generation: number }>(pool, 'SELECT status, generation FROM work_items WHERE id = ?', [workItemId]))[0]!.status, 'queued');
      assert.equal((await rows<{ status: string }>(pool, 'SELECT status FROM unit_runs WHERE id = ?', [runId]))[0]!.status, 'queued');
      assert.equal((await store.events(projectId, '0')).filter(event => event.kind === 'stage.requeued' && event.data.reason === 'operator_observation_retry').length, 1);
      const again = await retry(2);
      assert.equal(again.statusCode, 200);
      assert.equal(again.json().id, receipt.id);
      assert.equal((await store.events(projectId, '0')).filter(event => event.kind === 'stage.requeued' && event.data.reason === 'operator_observation_retry').length, 1);
      for (const [table, id] of [['unit_runs', runId], ['work_items', workItemId]]) {
        await execute(pool, `UPDATE ${table} SET status = 'failed', reason = 'pr_review_source_changed' WHERE id = ?`, [id!]);
      }
      await execute(pool, "INSERT INTO external_actions(run_id, project_id, grant_digest, branch, status) VALUES (?, ?, 'grant', 'branch', 'unknown')", [runId, projectId]);
      assert.equal((await retry(3)).statusCode, 409);
      assert.equal((await rows<{ status: string }>(pool, 'SELECT status FROM work_items WHERE id = ?', [workItemId]))[0]!.status, 'failed');
    }));

    await suite.test('operator retries an invalid browser acceptance spec but not a go-test one', async () => withFixture('planning', async fixture => {
      const { projectId, runId, workItemId } = fixture;
      const setWait = async (kind: 'browser' | 'go-test') => {
        fixture.data.profile!.verification.acceptance = kind === 'browser'
          ? { kind: 'browser', mountPath: 'acceptance.spec.json', packageDir: '.', testPrefix: 'Acceptance', argv: ['node', 'test'] }
          : { kind: 'go-test', mountPath: 'acceptance_test.go', packageDir: '.', testPrefix: 'TestRecovery', argv: ['go', 'test', '.'] };
        await execute(pool, 'UPDATE delivery_runs SET data = ? WHERE project_id = ? AND run_id = ?', [JSON.stringify(fixture.data), projectId, runId]);
        await execute(pool, 'INSERT INTO repository_profiles(project_id, profile) VALUES (?, ?) ON DUPLICATE KEY UPDATE profile = VALUES(profile)', [projectId, JSON.stringify(fixture.data.profile)]);
        await execute(pool, "UPDATE unit_runs SET stage = 'planning', status = 'waiting_model_capacity', reason = 'acceptance_invalid' WHERE id = ?", [runId]);
        await execute(pool, "UPDATE work_items SET stage = 'planning', status = 'waiting_model_capacity', reason = 'acceptance_invalid', generation = 2, lease_owner = NULL, lease_expires_at = NULL, active_attempt_id = NULL WHERE id = ?", [workItemId]);
      };
      const retry = (generation: number) => app.inject({ method: 'POST', url: `${base(fixture)}/retry-planning`, headers, payload: { generation } });
      await setWait('go-test');
      assert.equal((await retry(2)).statusCode, 409);
      await setWait('browser');
      const first = await retry(2);
      assert.equal(first.statusCode, 200, first.body);
      assert.equal(first.json().stage, 'planning');
      assert.equal((await rows<{ status: string }>(pool, 'SELECT status FROM work_items WHERE id = ?', [workItemId]))[0]!.status, 'queued');
      assert.equal((await store.events(projectId, '0')).filter(event => event.kind === 'stage.requeued' && event.data.reason === 'operator_planning_retry').length, 1);
    }));

    await suite.test('operator replans a browser-acceptance-rejected planning wait without a scope change', async () => withFixture('planning', async fixture => {
      const { projectId, runId, workItemId } = fixture;
      for (const [table, id] of [['unit_runs', runId], ['work_items', workItemId]]) {
        await execute(pool, `UPDATE ${table} SET reason = 'browser_acceptance_rejected' WHERE id = ?`, [id!]);
      }
      const input = { title: 'Synthetic recovery', body: 'Synthetic source.' };
      const source = { issueNumber: 41, digest: submissionDigest(input) };
      await execute(pool, 'INSERT INTO github_sources(project_id, run_id, issue_number, source_digest) VALUES (?, ?, 41, ?)', [projectId, runId, source.digest]);
      await execute(pool, 'INSERT INTO repository_profiles(project_id, profile) VALUES (?, ?)', [projectId, JSON.stringify(fixture.data.profile)]);
      const receipt = await store.submit(projectId, actorId, `replan-browser-${runId}`, input, source, fixture.config.revision, { runId, generation: 2 });
      assert.notEqual(receipt.runId, runId);
      assert.equal((await store.run(projectId, receipt.runId)).stage, 'intake');
      assert.equal((await store.events(projectId, '0')).filter(event => event.kind === 'run.replanned').length, 1);
      await assert.rejects(store.submit(projectId, actorId, `replan-browser-${runId}-again`, input, source, fixture.config.revision, { runId, generation: 2 }), /run_replan_unavailable/);
      const nextWork = (await rows<{ id: string }>(pool, 'SELECT id FROM work_items WHERE run_id = ?', [receipt.runId]))[0]!.id;
      for (const [table, id] of [['unit_runs', receipt.runId], ['work_items', nextWork]]) {
        await execute(pool, `UPDATE ${table} SET stage = 'planning', status = 'waiting_model_capacity', reason = 'browser_acceptance_rejected' WHERE id = ?`, [id!]);
      }
      const retryUrl = `/api/projects/${projectId}/runs/${receipt.runId}/recovery/retry-planning`;
      const firstRetry = await app.inject({ method: 'POST', url: retryUrl, headers, payload: { generation: 1 } });
      assert.equal(firstRetry.statusCode, 200, firstRetry.body);
      assert.equal((await rows<{ status: string }>(pool, 'SELECT status FROM work_items WHERE id = ?', [nextWork]))[0]!.status, 'queued');
      const againRetry = await app.inject({ method: 'POST', url: retryUrl, headers, payload: { generation: 1 } });
      assert.equal(againRetry.json().id, firstRetry.json().id);
      assert.equal((await store.events(projectId, '0')).filter(event => event.kind === 'stage.requeued' && event.data.reason === 'operator_planning_retry').length, 1);
      assert.equal((await rows<{ status: string }>(pool, 'SELECT status FROM unit_runs WHERE id = ?', [runId]))[0]!.status, 'cancelled');
    }));

    await suite.test('unknown external writes block the observing migration', async () => withFixture('planning', async fixture => {
      const { projectId, runId, workItemId } = fixture;
      for (const [table, id] of [['unit_runs', runId], ['work_items', workItemId]]) {
        await execute(pool, `UPDATE ${table} SET stage = 'observing', status = 'failed', reason = 'pr_review_source_missing' WHERE id = ?`, [id!]);
      }
      await execute(pool, 'UPDATE work_items SET attempt_count = 1, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [workItemId]);
      await execute(pool, "INSERT INTO external_actions(run_id, project_id, grant_digest, branch, status) VALUES (?, ?, 'grant', 'branch', 'unknown')", [runId, projectId]);
      await delivery.awaken(projectId);
      assert.equal((await rows<{ status: string }>(pool, 'SELECT status FROM work_items WHERE id = ?', [workItemId]))[0]!.status, 'failed');
    }));

    await suite.test('a completed internal rejection can post and close once under current GitHub authority, even after lost write responses', async () => withFixture('planning', async fixture => {
      const remote = { title: 'Synthetic recovery', body: 'Synthetic source.', state: 'open', state_reason: null as string | null,
        html_url: 'https://github.com/fixture/repository/issues/1' };
      const decisionId = randomUUID(), callId = randomUUID(), sourceDigest = submissionDigest(githubContent(remote.title, remote.body));
      const configuredWorkflow = fixture.data.configuration!;
      fixture.data.profile!.notify.issueComment = true;
      const receipt = { ...denied('planning'), decisionId, policy: planCounterexamplePolicy };
      const response = { model: receipt.model, answers: receipt.answers, usage: { input_tokens: 1, output_tokens: 1 } };
      try {
        await saveData(fixture);
        await execute(pool, "INSERT INTO system_configs(scope_type, scope_id, config_key, value_json) VALUES ('project', ?, 'workflow', ?)",
          [fixture.projectId, JSON.stringify({ ...configuredWorkflow.values.workflow, delivery: 'github' })]);
        await execute(pool, 'INSERT INTO repository_profiles(project_id, profile) VALUES (?, ?)', [fixture.projectId, JSON.stringify(fixture.data.profile)]);
        await execute(pool, 'INSERT INTO github_sources(project_id, run_id, issue_number, source_digest) VALUES (?, ?, 1, ?)', [fixture.projectId, fixture.runId, sourceDigest]);
        await execute(pool, 'INSERT INTO model_budgets(id, limit_microusd, max_calls) VALUES (?, 1, 1)', [callId]);
        await execute(pool, `INSERT INTO model_calls(id, budget_id, route_id, route_revision, purpose, request_digest, status, charged_microusd)
          VALUES (?, ?, 'synthetic-decision', 1, 'planning', ?, 'completed', 1)`, [callId, callId, sourceDigest]);
        await execute(pool, `INSERT INTO decision_journal(id, project_id, run_id, attempt_id, generation, policy, request_digest, route_id, route_revision,
          route_digest, model_call_id, status, response, response_digest)
          SELECT ?, project_id, ?, id, 1, ?, ?, 'synthetic-decision', 1, ?, ?, 'completed', ?, ? FROM attempts WHERE work_item_id = ?`,
        [decisionId, fixture.runId, planCounterexamplePolicy, sourceDigest, sourceDigest, callId, JSON.stringify(response), decisionDigest(response), fixture.workItemId]);
        await execute(pool, 'UPDATE stage_evidence SET evidence = ? WHERE run_id = ?', [JSON.stringify(receipt), fixture.runId]);
        await Promise.all([delivery.awaken(fixture.projectId), delivery.awaken(fixture.projectId)]);
        const comments: { user: { id: number }; body: string; html_url: string }[] = [];
        let closes = 0;
        const github = async () => ({ target: () => ({ owner: 'fixture', repo: 'repository' }), authenticatedActor: async () => 1,
          assertSourceFresh: async () => undefined, api: { issues: { listComments: () => undefined,
            createComment: async ({ body }: { body: string }) => {
              comments.push({ user: { id: 1 }, body, html_url: 'https://github.com/fixture/repository/issues/1#issuecomment-1' });
              throw new Error('lost_response');
            }, update: async ({ state, state_reason }: { state: string; state_reason: string }) => {
              assert.equal(comments.length, 1);
              assert.equal(state_reason, 'not_planned');
              closes++;
              Object.assign(remote, { state, state_reason });
              throw new Error('lost_close_response');
            }, get: async () => ({ data: remote }) }, paginate: async () => comments } } as unknown as GitHubAdapter);
        const conclude = async (current: Awaited<ReturnType<typeof claimQueued>>) => concludePlanRejection({ claim: current, config: fixture.config,
          data: (await delivery.view(fixture.projectId, fixture.runId)).data!, delivery, github, signal: new AbortController().signal });
        await conclude(await claimQueued(fixture));
        assert.equal((await delivery.view(fixture.projectId, fixture.runId)).data?.planRejection?.notification, 'internal');
        assert.equal(comments.length, 0);
        const enqueue = () => enqueuePlanClosure(pool, fixture.config, fixture.runId, { issue_number: 1, source_digest: sourceDigest }, 1);
        const requeued = await Promise.all([enqueue(), enqueue()]);
        assert.equal(requeued.filter(Boolean).length, 1);
        const claim = await claimQueued(fixture);
        const basis = (await delivery.view(fixture.projectId, fixture.runId)).data?.planRejection;
        assert.deepEqual(basis && 'blockedBy' in basis ? basis.blockedBy : null, ['matches']);
        await assert.rejects(() => conclude(claim), /issue_plan_comment_unknown/);
        await assert.rejects(() => store.cancel(fixture.projectId, fixture.runId), /external_action_reconciliation_required/);
        const retry = async (current: typeof claim, reason: string) => {
          await delivery.stop(current, reason, false, true);
          await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [fixture.workItemId]);
          await delivery.awaken(fixture.projectId);
        };
        await retry(claim, 'issue_plan_comment_unknown');
        const closing = await claimQueued(fixture);
        await assert.rejects(() => conclude(closing), /issue_plan_close_unknown/);
        await retry(closing, 'issue_plan_close_unknown');
        await conclude(await claimQueued(fixture));
        const [result] = await rows(pool, 'SELECT status, reason FROM unit_runs WHERE project_id = ? AND id = ?', [fixture.projectId, fixture.runId]);
        assert.deepEqual(result, { status: 'succeeded', reason: 'issue_plan_declined' });
        assert.equal(comments.length, 1);
        assert.equal(closes, 1);
        assert.match(comments[0]!.body, /75%, minimum 80%/);
        const rejection = (await delivery.view(fixture.projectId, fixture.runId)).data?.planRejection;
        assert.equal(rejection?.commentUrl, comments[0]!.html_url);
        assert.equal(rejection?.issueUrl, remote.html_url);
        assert.equal(rejection?.closure, 'not_planned');
        assert.equal(await enqueue(), false);
        assert.equal((await rows(pool, 'SELECT run_id FROM scope_claims WHERE run_id = ?', [fixture.runId])).length, 0);
      } finally {
        for (const table of ['github_issue_plan_closures', 'github_issue_plan_comments', 'github_sources', 'decision_journal', 'repository_profiles']) {
          await execute(pool, `DELETE FROM ${table} WHERE project_id = ?`, [fixture.projectId]);
        }
        await execute(pool, 'DELETE FROM model_calls WHERE id = ?', [callId]);
        await execute(pool, 'DELETE FROM model_budgets WHERE id = ?', [callId]);
        await execute(pool, 'DELETE FROM system_configs WHERE scope_type = ? AND scope_id = ?', ['project', fixture.projectId]);
      }
    }));

    await suite.test('partially released issue requires a confirmed release and explicit closure authority', async () => withFixture('planning', async fixture => {
      const { projectId, runId, config, data } = fixture;
      const sourceDigest = 'a'.repeat(64), releaseSha = 'b'.repeat(40), decisionId = randomUUID(), callId = randomUUID();
      const releaseUrl = 'https://github.com/example/repo/releases/tag/fixture';
      const response = { model: 'synthetic', usage: { input_tokens: 1, output_tokens: 1 } };
      const workflow = { ...data.configuration!.values.workflow, delivery: 'github' };
      try {
        data.profile!.notify.issueComment = true;
        data.prNumber = 7;
        data.release = { id: 1, tag: 'fixture', url: releaseUrl, commitSha: releaseSha };
        data.requirementDecision = { outcome: 'compatible_subset', policy: 'issue_compatibility_v7', baseSha: data.baseSha!, sourceDigest,
          relatedIssues: [], inputDigest: sourceDigest, model: 'synthetic', decisionId, answers: {}, coverageConfirmed: false,
          clauses: [{ request: 'Unverified case', disposition: 'unknown', contract: 'Unknown', path: '', quote: '' }] };
        await saveData(fixture);
        await execute(pool, "UPDATE unit_runs SET stage = 'observing', status = 'succeeded', reason = 'released' WHERE project_id = ? AND id = ?", [projectId, runId]);
        await execute(pool, "UPDATE work_items SET stage = 'observing', status = 'succeeded', reason = NULL WHERE id = ?", [fixture.workItemId]);
        await execute(pool, 'INSERT INTO github_sources(project_id, run_id, issue_number, source_digest) VALUES (?, ?, 1, ?)', [projectId, runId, sourceDigest]);
        await execute(pool, 'INSERT INTO repository_profiles(project_id, profile) VALUES (?, ?)', [projectId, JSON.stringify(data.profile)]);
        await execute(pool, "INSERT INTO system_configs(scope_type, scope_id, config_key, value_json) VALUES ('project', ?, 'workflow', ?)", [projectId, JSON.stringify(workflow)]);
        await execute(pool, 'INSERT INTO model_budgets(id, limit_microusd, max_calls) VALUES (?, 1, 1)', [callId]);
        await execute(pool, `INSERT INTO model_calls(id, budget_id, route_id, route_revision, purpose, request_digest, status, charged_microusd)
          VALUES (?, ?, 'synthetic-decision', 1, 'planning', ?, 'completed', 1)`, [callId, callId, sourceDigest]);
        await execute(pool, `INSERT INTO decision_journal(id, project_id, run_id, attempt_id, generation, policy, request_digest, route_id, route_revision,
          route_digest, model_call_id, status, response, response_digest)
          SELECT ?, project_id, ?, id, 1, 'issue_compatibility_v7', ?, 'synthetic-decision', 1, ?, ?, 'completed', ?, ? FROM attempts WHERE work_item_id = ?`,
        [decisionId, runId, sourceDigest, sourceDigest, callId, JSON.stringify(response), decisionDigest(response), fixture.workItemId]);
        await execute(pool, `INSERT INTO external_actions(run_id, project_id, grant_digest, branch, status, pr_number)
          VALUES (?, ?, ?, 'autoship/fixture', 'confirmed', 7)`, [runId, projectId, sourceDigest]);
        const enqueue = () => enqueuePlanClosure(pool, config, runId, { issue_number: 1, source_digest: sourceDigest }, 1);
        assert.equal(await enqueue(), false);
        for (const [kind, ref] of [['merge', releaseSha], ['release', releaseUrl]] as const) {
          await execute(pool, `INSERT INTO followup_actions(id, project_id, run_id, kind, grant_digest, status, ref)
            VALUES (?, ?, ?, ?, ?, 'confirmed', ?)`, [randomUUID(), projectId, runId, kind, sourceDigest, ref]);
        }
        assert.equal(await enqueue(), false);
        await execute(pool, `UPDATE system_configs SET value_json = ? WHERE scope_type = 'project' AND scope_id = ? AND config_key = 'workflow'`,
          [JSON.stringify({ ...workflow, closeUndeliveredIssues: true }), projectId]);
        const scheduled = await Promise.all([enqueue(), enqueue()]);
        assert.equal(scheduled.filter(Boolean).length, 1);
        const basis = (await delivery.view(projectId, runId)).data?.planRejection;
        assert.equal(basis?.kind, 'partial');
        assert.equal(basis?.kind === 'partial' && basis.remainder, 'unverified');
      } finally {
        for (const table of ['followup_actions', 'github_sources', 'decision_journal', 'repository_profiles']) {
          await execute(pool, `DELETE FROM ${table} WHERE project_id = ?`, [projectId]);
        }
        await execute(pool, 'DELETE FROM model_calls WHERE id = ?', [callId]);
        await execute(pool, 'DELETE FROM model_budgets WHERE id = ?', [callId]);
        await execute(pool, "DELETE FROM system_configs WHERE scope_type = 'project' AND scope_id = ?", [projectId]);
      }
    }));

    await suite.test('a browser issue already satisfied on main requeues and closes only under bound review authority', async () => withFixture('planning', async fixture => {
      const { projectId, runId, config, data } = fixture;
      const frozenContent = '{"version":1,"cases":[{"name":"MobileStacked","path":"/","width":390,"height":800,"ready":"body","actions":[],"assertions":[{"kind":"noHorizontalOverflow"}],"captures":[]}]}';
      const acceptanceDigest = digest(frozenContent);
      const browser = { policy: 'browser_geometry_v1' as const, specDigest: acceptanceDigest, browserVersion: 'synthetic-not-a-real-browser', observations: [] };
      const frozenEvidence = { mode: 'live', reason: 'issue_not_reproducible', acceptance: frozenContent, acceptanceDigest,
        tests: { expected: ['MobileStacked'], passed: ['MobileStacked'], failed: [], skipped: [] }, browser };
      const reviewDecisionId = randomUUID(), callId = randomUUID(), sourceDigest = 'a'.repeat(64);
      const workflow = { ...data.configuration!.values.workflow, delivery: 'github' };
      const satisfied = { mainSha: data.baseSha!, acceptanceDigest, outputDigests: ['e'.repeat(64)], browser,
        tests: { expected: ['MobileStacked'], passed: ['MobileStacked'], failed: [] }, reviewDecisionId };
      const commentUrl = 'https://github.com/fixture/repository/issues/1#issuecomment-1', issueUrl = 'https://github.com/fixture/repository/issues/1';
      try {
        data.profile!.verification.acceptance = { kind: 'browser', mountPath: 'acceptance.spec.json', packageDir: '.', testPrefix: 'Acceptance', argv: ['node', 'test'] };
        data.profile!.integration.merge = 'auto';
        data.profile!.notify.issueComment = true;
        data.decision = { outcome: 'as_requested' };
        data.browserReview = { policy: 'browser_acceptance_v3', allowed: true, acceptanceDigest, baselineDigest: digest(browser),
          inputDigest: sourceDigest, model: 'synthetic-not-an-external-call', decisionId: reviewDecisionId, browser, checks: { coverage: true, regions: true, outputs: true } };
        data.issueResolution = { issueNumber: 1, sourceDigest, executionRevision: 1, workflowRevision: 1, authorizationEvidenceVersion: 3,
          historical: true, historicalReplayVersion: 2, candidates: [] };
        await saveData(fixture);
        const setWaiting = async () => {
          await execute(pool, "UPDATE unit_runs SET status='waiting_model_capacity', reason='issue_resolution_not_verified' WHERE project_id=? AND id=?", [projectId, runId]);
          await execute(pool, "UPDATE work_items SET status='waiting_model_capacity', reason='issue_resolution_not_verified', lease_owner=NULL, lease_expires_at=NULL, active_attempt_id=NULL WHERE id=?", [fixture.workItemId]);
        };
        await setWaiting();
        await execute(pool, 'UPDATE stage_evidence SET evidence=? WHERE run_id=?', [JSON.stringify(frozenEvidence), runId]);
        await execute(pool, 'INSERT INTO github_sources(project_id, run_id, issue_number, source_digest) VALUES (?,?,1,?)', [projectId, runId, sourceDigest]);
        await execute(pool, 'INSERT INTO repository_profiles(project_id, profile) VALUES (?,?)', [projectId, JSON.stringify(data.profile)]);
        await execute(pool, "INSERT INTO system_configs(scope_type, scope_id, config_key, value_json) VALUES ('project',?,'workflow',?)", [projectId, JSON.stringify(workflow)]);
        const resolutions = new IssueResolutionStore(pool);
        const enqueue = () => resolutions.enqueue(config, runId, 1, sourceDigest, 1, 'Synthetic recovery');
        // A denied browser review must never auto-close the issue.
        await execute(pool, "UPDATE delivery_runs SET data=JSON_SET(data, '$.browserReview.allowed', FALSE) WHERE project_id=? AND run_id=?", [projectId, runId]);
        assert.equal(await enqueue(), false);
        await execute(pool, "UPDATE delivery_runs SET data=JSON_SET(data, '$.browserReview.allowed', TRUE) WHERE project_id=? AND run_id=?", [projectId, runId]);
        // Without the frozen not-reproducible acceptance there is nothing to recheck on main.
        await execute(pool, "UPDATE stage_evidence SET evidence=JSON_SET(evidence, '$.reason', 'acceptance_invalid') WHERE run_id=?", [runId]);
        assert.equal(await enqueue(), false);
        await execute(pool, 'UPDATE stage_evidence SET evidence=? WHERE run_id=?', [JSON.stringify(frozenEvidence), runId]);
        // An already-satisfied resolution is not requeued again.
        await execute(pool, "UPDATE delivery_runs SET data=JSON_SET(data, '$.issueResolution.satisfied', CAST(? AS JSON)) WHERE project_id=? AND run_id=?", [JSON.stringify(satisfied), projectId, runId]);
        assert.equal(await enqueue(), false);
        await execute(pool, "UPDATE delivery_runs SET data=JSON_REMOVE(data, '$.issueResolution.satisfied') WHERE project_id=? AND run_id=?", [projectId, runId]);
        await setWaiting();
        assert.equal(await enqueue(), true);
        const [requeued] = await rows(pool, 'SELECT status, reason FROM unit_runs WHERE id=?', [runId]);
        assert.deepEqual(requeued, { status: 'queued', reason: null });
        const markers = (await store.events(projectId, '0')).filter(event => event.kind === 'stage.requeued' && event.data.reason === 'issue_resolution_satisfied_retry');
        assert.equal(markers.length, 1);
        // The closure ledger binds the completed browser review decision, not a fabricated PR judgment.
        const claim = await claimQueued(fixture);
        const saved = (await delivery.view(projectId, runId)).data!;
        saved.issueResolution!.satisfied = satisfied;
        await execute(pool, 'UPDATE delivery_runs SET data=? WHERE project_id=? AND run_id=?', [JSON.stringify(saved), projectId, runId]);
        await assert.rejects(() => resolutions.begin(claim, config, saved.issueResolution!, 'comment', 1), /issue_resolution_authority_changed/);
        await execute(pool, 'INSERT INTO model_budgets(id, limit_microusd, max_calls) VALUES (?,1,1)', [callId]);
        await execute(pool, "INSERT INTO model_calls(id, budget_id, route_id, route_revision, purpose, request_digest, status, charged_microusd) VALUES (?,?, 'synthetic-decision',1,'planning',?,'completed',1)", [callId, callId, sourceDigest]);
        const response = { model: 'synthetic', answers: {}, usage: { input_tokens: 1, output_tokens: 1 } };
        await execute(pool, `INSERT INTO decision_journal(id, project_id, run_id, attempt_id, generation, policy, request_digest, route_id, route_revision, route_digest, model_call_id, status, response, response_digest)
          SELECT ?, project_id, ?, id, 1, 'browser_acceptance_v3', ?, 'synthetic-decision', 1, ?, ?, 'completed', ?, ? FROM attempts WHERE work_item_id=? LIMIT 1`,
          [reviewDecisionId, runId, sourceDigest, sourceDigest, callId, JSON.stringify(response), decisionDigest(response), fixture.workItemId]);
        assert.equal(await resolutions.begin(claim, config, saved.issueResolution!, 'comment', 1), true);
        // The terminal advance requires the satisfied evidence and both confirmed GitHub receipts.
        const advanceData = { ...saved, issueResolution: { ...saved.issueResolution!, commentUrl, issueUrl } };
        const withoutSatisfied = { ...advanceData.issueResolution! };
        delete withoutSatisfied.satisfied;
        await assert.rejects(() => delivery.advance(claim, null, { ...advanceData, issueResolution: withoutSatisfied }, { outcome: 'issue_already_satisfied_on_main' }), /issue_resolution_receipt_missing/);
        await resolutions.confirm(claim, 'comment', commentUrl);
        assert.equal(await resolutions.begin(claim, config, saved.issueResolution!, 'close', 1), true);
        await resolutions.confirm(claim, 'close', issueUrl);
        assert.equal(await delivery.advance(claim, null, advanceData, { outcome: 'issue_already_satisfied_on_main' }), true);
        const [closed] = await rows(pool, 'SELECT status, reason FROM unit_runs WHERE id=?', [runId]);
        assert.deepEqual(closed, { status: 'succeeded', reason: 'issue_already_satisfied_on_main' });
      } finally {
        for (const table of ['github_issue_resolution_actions', 'github_sources', 'decision_journal', 'repository_profiles']) {
          await execute(pool, `DELETE FROM ${table} WHERE project_id=?`, [projectId]);
        }
        await execute(pool, 'DELETE FROM model_calls WHERE id=?', [callId]);
        await execute(pool, 'DELETE FROM model_budgets WHERE id=?', [callId]);
        await execute(pool, "DELETE FROM system_configs WHERE scope_type='project' AND scope_id=?", [projectId]);
      }
    }));

    await suite.test('a private submission gets one automatic counterexample attempt while it owns its scope', async () => withFixture('planning', async fixture => {
      const rejection = { ...denied('planning'), planVersion: 'general_plan_v6', policy: 'general_configured_plan_v3',
        plan: fixture.data.plan, baseSha: fixture.data.baseSha, counterexampleEligible: true, resolveAfterPlanRecovery: true };
      const runStatus = async () => (await rows<{ status: string }>(pool,
        'SELECT status FROM unit_runs WHERE project_id = ? AND id = ?', [fixture.projectId, fixture.runId]))[0]?.status;
      await execute(pool, 'UPDATE stage_evidence SET evidence = ? WHERE run_id = ?', [JSON.stringify(rejection), fixture.runId]);
      const [scope] = fixture.data.scope!;
      await execute(pool, 'UPDATE scope_claims SET run_id = ? WHERE project_id = ? AND resource = ?', [fixture.otherRunId, fixture.projectId, scope!]);
      await delivery.awaken(fixture.projectId);
      assert.equal(await runStatus(), 'waiting_model_capacity');
      await execute(pool, 'UPDATE scope_claims SET run_id = ? WHERE project_id = ? AND resource = ?', [fixture.runId, fixture.projectId, scope!]);
      await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [fixture.workItemId]);
      await Promise.all([delivery.awaken(fixture.projectId), delivery.awaken(fixture.projectId)]);
      assert.deepEqual(await counts(fixture), { receipts: 0, audit: 1, outbox: 1 });
      const claim = await claimQueued(fixture);
      assert.equal(claim.stage, 'planning');
      assert.equal(claim.generation, 2);
      await delivery.stop(claim, 'live_plan_gate_denied', false, true, rejection);
      await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [fixture.workItemId]);
      await delivery.awaken(fixture.projectId);
      assert.equal(await runStatus(), 'waiting_model_capacity');
      assert.deepEqual(await counts(fixture), { receipts: 0, audit: 1, outbox: 1 });
    }));

    await suite.test('API auth, validation and project scoping', async () => withFixture('planning', async f => {
      for (const method of ['GET', 'POST'] as const) {
        const response = await app.inject({ method, url: method === 'GET' ? base(f) : `${base(f)}/semantic-exception` });
        assert.equal(response.statusCode, 401); assert.equal(response.headers['cache-control'], 'no-store');
      }
      const input = await inputFor(f);
      for (const url of [base(f, f.otherProjectId), base(f, randomUUID()), base(f, f.projectId, randomUUID())]) {
        assert.equal((await app.inject({ url, headers })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: `${url}/semantic-exception`, headers, payload: input })).statusCode, 404);
      }
      assert.equal((await app.inject({ url: base(f, 'not-a-uuid'), headers })).statusCode, 400);
      assert.equal((await post(f, { ...input, workItemId: randomUUID() })).statusCode, 404);
      for (const invalid of [{ ...input, actorId }, { ...input, requestId: 'invalid' }, { ...input, reason: ' \n ' },
        { ...input, reason: 'x'.repeat(1001) }, { ...input, binding: 'not-a-digest' }, { ...input, generation: 0 }]) {
        const result = await post(f, invalid); assert.equal(result.statusCode, 400, result.body);
      }
      assert.equal((await post(f, { ...input, binding: '0'.repeat(64) })).statusCode, 409);
      await execute(pool, "UPDATE snapshot_files SET content = REPLACE(content, 'a - b', 'a * b') WHERE run_id = ? AND path = 'main.go'", [f.runId]);
      assert.notEqual((await view(f)).exception.binding, input.binding);
      assert.equal((await post(f, input)).statusCode, 409);
      await execute(pool, "UPDATE snapshot_files SET content = ? WHERE run_id = ? AND path = 'main.go'", [f.source['main.go']!, f.runId]);
      const result = await view(f);
      assert.deepEqual(result.history, []); assert.equal(result.exception.stage, 'planning');
      for (const marker of ['PRIVATE_SOURCE', 'private-recovery-endpoint', 'synthetic-credential-reference', 'routes', 'configuration']) {
        assert.equal(JSON.stringify(result).includes(marker), false);
      }
      assert.deepEqual(await counts(f), { receipts: 0, audit: 0, outbox: 0 });
    }));

    await suite.test('two-operator CAS queues one audited generation', async () => withFixture('planning', async f => {
      const { RunRecoveryStore } = await import('../../packages/store/src/run-recovery.js');
      const recovery = new RunRecoveryStore(pool), input = await inputFor(f), before = await evidence(f);
      const results = await Promise.allSettled([
        recovery.allow(f.projectId, f.runId, input, actorId),
        recovery.allow(f.projectId, f.runId, { ...input, requestId: randomUUID() }, randomUUID()),
      ]);
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
      const rejected = results.find(result => result.status === 'rejected'); assert.ok(rejected && rejected.status === 'rejected');
      assert.ok(isError(409)(rejected.reason));
      const result = results.find(result => result.status === 'fulfilled'); assert.ok(result && result.status === 'fulfilled');
      assert.equal(result.value.generation, input.generation + 1); assert.equal(result.value.stage, 'planning');
      assert.deepEqual(await counts(f), { receipts: 1, audit: 1, outbox: 1 });
      const [work] = await rows<{ status: string; generation: number; attempt_count: number; failure_count: number; lease_owner: string | null }>(pool,
        'SELECT status, generation, attempt_count, failure_count, lease_owner FROM work_items WHERE id = ?', [f.workItemId]);
      assert.deepEqual(work, { status: 'queued', generation: result.value.generation, attempt_count: 3, failure_count: 2, lease_owner: null });
      const [run] = await rows(pool, 'SELECT stage, status, reason FROM unit_runs WHERE id = ?', [f.runId]);
      assert.deepEqual(run, { stage: 'planning', status: 'queued', reason: null });
      const [outbox] = await rows<{ generation: number; stage: string }>(pool, 'SELECT generation, stage FROM outbox_events WHERE work_item_id = ?', [f.workItemId]);
      assert.deepEqual(outbox, { generation: result.value.generation, stage: 'planning' });
      const [event] = await rows<{ data: Record<string, unknown> }>(pool, "SELECT data FROM audit_events WHERE run_id = ? AND kind = 'stage.requeued'", [f.runId]);
      assert.equal(event!.data.reason, 'operator_semantic_exception');
      assert.deepEqual(await evidence(f), before);
      assert.deepEqual((await delivery.view(f.projectId, f.runId)).data, f.data);
      const history = (await view(f)).history; assert.deepEqual(history, [result.value]);
      assert.deepEqual(history[0]!.decision, denied(f.stage));
      for (const marker of ['PRIVATE_SOURCE', 'PRIVATE_STAGE', 'private-recovery-endpoint', 'synthetic-credential-reference']) assert.equal(JSON.stringify(history).includes(marker), false);
    }));

    await suite.test('outbox failure rolls back receipt, audit and state', async () => withFixture('planning', async f => {
      const { RunRecoveryStore } = await import('../../packages/store/src/run-recovery.js');
      const recovery = new RunRecoveryStore(pool), input = await inputFor(f), before = await evidence(f), collisionId = randomUUID();
      // The real outbox UNIQUE constraint fails after the receipt/state/audit
      // writes, exercising rollback without triggers or global DB changes.
      await execute(pool, 'INSERT INTO outbox_events(id, project_id, work_item_id, generation, dispatch_seq, stage) VALUES (?, ?, ?, ?, 1, ?)',
        [collisionId, f.projectId, f.workItemId, input.generation + 1, f.stage]);
      await assert.rejects(recovery.allow(f.projectId, f.runId, input, actorId), (error: unknown) => objectCode(error) === 'ER_DUP_ENTRY');
      assert.deepEqual(await counts(f), { receipts: 0, audit: 0, outbox: 1 });
      assert.equal((await view(f)).exception.generation, input.generation); assert.equal((await view(f)).exception.available, true);
      assert.deepEqual(await evidence(f), before);
      await execute(pool, 'DELETE FROM outbox_events WHERE id = ?', [collisionId]);
      await recovery.allow(f.projectId, f.runId, input, actorId);
      assert.deepEqual(await counts(f), { receipts: 1, audit: 1, outbox: 1 });
    }));

    await suite.test('idempotent replay binds payload and actor after advancement', async () => withFixture('planning', async f => {
      const { RunRecoveryStore } = await import('../../packages/store/src/run-recovery.js');
      const recovery = new RunRecoveryStore(pool), input = await inputFor(f), before = await evidence(f);
      const response = await post(f, input); assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.headers['cache-control'], 'no-store');
      const receipt = response.json<SemanticExceptionReceipt>(); assert.equal(receipt.actorId, actorId);
      const claim = await claimQueued(f); assert.deepEqual(await recovery.exceptionFor(claim), receipt);
      assert.equal(await delivery.advance(claim, 'coding', f.data, { syntheticFixture: true, outcome: 'test_only' }), true);
      assert.equal(await recovery.exceptionFor(claim), null);
      await execute(pool, 'UPDATE project_execution SET enabled = FALSE WHERE project_id = ?', [f.projectId]);
      assert.deepEqual((await post(f, input)).json(), receipt);
      await assert.rejects(recovery.allow(f.projectId, f.runId, input, randomUUID()), isError(409));
      for (const changed of [{ ...input, reason: 'Different reason' }, { ...input, generation: input.generation + 1 },
        { ...input, binding: '0'.repeat(64) }, { ...input, workItemId: randomUUID() }]) assert.equal((await post(f, changed)).statusCode, 409);
      assert.equal((await post(f, { ...input, requestId: randomUUID() })).statusCode, 409);
      assert.deepEqual(await counts(f), { receipts: 1, audit: 1, outbox: 1 });
      assert.deepEqual((await evidence(f)).slice(0, 1), before);
      assert.deepEqual((await view(f)).history, [receipt]);
    }));

    await suite.test('unsafe states refuse recovery without changing rejection history', async () => {
      const mutations: [string, (f: Fixture) => Promise<unknown>][] = [
        ['cancelled', f => store.cancel(f.projectId, f.runId)],
        ['paused', f => execute(pool, 'UPDATE project_execution SET enabled = FALSE WHERE project_id = ?', [f.projectId])],
        ['active', async f => {
          await execute(pool, "UPDATE work_items SET status = 'queued', reason = NULL WHERE id = ?", [f.workItemId]);
          await execute(pool, "UPDATE unit_runs SET status = 'queued', reason = NULL WHERE id = ?", [f.runId]);
          await claimQueued(f);
        }],
        ['missing scope', f => execute(pool, 'DELETE FROM scope_claims WHERE run_id = ?', [f.runId])],
        ['transferred scope', f => execute(pool, 'UPDATE scope_claims SET run_id = ? WHERE run_id = ?', [f.otherRunId, f.runId])],
        ['run reason mismatch', f => execute(pool, "UPDATE unit_runs SET reason = 'other_wait' WHERE id = ?", [f.runId])],
        ...['prepared', 'unknown', 'confirmed'].map(status => [`external action ${status}`, (f: Fixture) => execute(pool,
          'INSERT INTO external_actions(run_id, project_id, grant_digest, branch, status) VALUES (?, ?, ?, ?, ?)',
          [f.runId, f.projectId, '1'.repeat(64), 'synthetic-no-remote-action', status])] as [string, (f: Fixture) => Promise<unknown>]),
      ];
      for (const [name, mutate] of mutations) await withFixture('verification', async f => {
        const input = await inputFor(f), before = await evidence(f); await mutate(f);
        const current = await view(f); assert.equal(current.exception.available, false, name); assert.ok(current.exception.reason, name);
        assert.equal((await post(f, input)).statusCode, 409, name);
        assert.deepEqual(current.history, []); assert.deepEqual(await evidence(f), before, name);
        assert.deepEqual(await counts(f), { receipts: 0, audit: 0, outbox: 0 }, name);
      });
    });

    await suite.test('legacy evidence fails closed except complete review checkpoints', async () => {
      for (const stage of ['planning', 'verification'] as const) await withFixture(stage, async f => {
        delete f.data.configuration; await saveData(f);
        const current = await view(f);
        if (stage === 'planning') {
          assert.equal(current.exception.available, false); assert.equal(current.exception.reason, 'recovery_plan_evidence_missing');
        } else {
          assert.equal(current.exception.available, true); assert.equal(f.data.verification, undefined);
          const input = await inputFor(f), result = await post(f, input); assert.equal(result.statusCode, 200, result.body);
          const { RunRecoveryStore } = await import('../../packages/store/src/run-recovery.js');
          const recovery = new RunRecoveryStore(pool), claim = await claimQueued(f);
          assert.deepEqual(await recovery.exceptionFor(claim), result.json());
          assert.equal((await delivery.view(f.projectId, f.runId)).data?.verification, undefined);
          // Even a subsequent row claiming to be a denial at the authorized
          // generation must not turn a prior human exception into a model denial.
          await delivery.stop(claim, denied(stage).reason, false, true, denied(stage));
          assert.equal((await view(f)).exception.available, false);
          assert.equal((await view(f)).history.length, 1);
        }
      });
      const invalidData: [string, (data: DeliveryData) => void][] = [
        ['partial configuration', data => { data.configuration = { digest: 'a'.repeat(64) } as ConfigurationSnapshot; }],
        ['missing artifact', data => { delete data.edits; }],
        ['missing acceptance manifest', data => { delete data.acceptance!.tests; }],
      ];
      for (const [name, mutate] of invalidData) await withFixture('verification', async f => {
        mutate(f.data); await saveData(f); assert.equal((await view(f)).exception.available, false, name);
      });
      for (const patch of [{ answers: {} }, { inputDigest: 'invalid' }, { outcome: 'repair_scheduled' }, { recovery: 'operator' }]) {
        await withFixture('planning', async f => {
          await execute(pool, 'UPDATE stage_evidence SET evidence = ? WHERE run_id = ?', [JSON.stringify({ ...denied(f.stage), ...patch }), f.runId]);
          assert.equal((await view(f)).exception.available, false);
        });
      }
    });

    await suite.test('claim fencing and actual subject binding survive mechanical reruns', async () => withFixture('verification', async f => {
      const { RunRecoveryStore } = await import('../../packages/store/src/run-recovery.js');
      const recovery = new RunRecoveryStore(pool), input = await inputFor(f), receipt = await recovery.allow(f.projectId, f.runId, input, actorId);
      const claim = await claimQueued(f), original = structuredClone(f.data);
      assert.deepEqual(await recovery.exceptionFor(claim), receipt);
      f.data.verification = { passed: false, baselineFailed: true, image: f.data.profile!.verification.image,
        digest: '9'.repeat(64), runs: 1 }; f.data.repairCount = 4;
      f.data.harness = { ...f.data.harness, attemptId: randomUUID(), createdAt: new Date().toISOString() };
      await saveData(f); assert.deepEqual(await recovery.exceptionFor(claim), receipt);
      const changes: [string, (data: DeliveryData) => void][] = [
        ['plan', data => { data.plan += ' Different scope intent.'; }],
        ['acceptance source', data => { data.acceptance!.content += '// changed\n'; data.acceptance!.digest = digest(data.acceptance!.content); }],
        ['acceptance manifest', data => { data.acceptance!.tests = ['TestRecoveryOther']; }],
        ['profile', data => { data.profile!.verification.timeoutMs += 1000; }],
        ['configuration', data => {
          data.configuration!.values['ai.nodes'].coding.prompt += ' Changed.';
          data.configuration!.digest = decisionDigest({ values: data.configuration!.values, revisions: data.configuration!.revisions });
        }],
        ['artifact with stale digest', data => { data.edits![0]!.content += '// changed\n'; }],
        ['artifact with recomputed digest', data => { data.edits![0]!.content += '// changed\n'; data.artifactDigest = digest(data.edits); }],
        ['harness', data => { data.harness!.image = `sha256:${'2'.repeat(64)}`; }],
      ];
      for (const [name, mutate] of changes) {
        assert.equal(await delivery.renew(claim), true);
        const changed = structuredClone(original); mutate(changed); await saveData(f, changed);
        assert.equal(await recovery.exceptionFor(claim), null, name);
      }
      await saveData(f, original);
      await execute(pool, 'UPDATE delivery_runs SET config = ? WHERE run_id = ?', [JSON.stringify({ ...f.config, revision: 2 }), f.runId]);
      assert.equal(await recovery.exceptionFor(claim), null);
      await execute(pool, 'UPDATE delivery_runs SET config = ? WHERE run_id = ?', [JSON.stringify(f.config), f.runId]);
      // Same byte count and unchanged input/artifact digests: only binding the
      // actual source catches this mutation (metadata alone cannot).
      await execute(pool, "UPDATE snapshot_files SET content = REPLACE(content, 'a - b', 'a * b') WHERE run_id = ? AND path = 'main.go'", [f.runId]);
      assert.equal(await recovery.exceptionFor(claim), null);
      await execute(pool, "UPDATE snapshot_files SET content = ? WHERE run_id = ? AND path = 'main.go'", [f.source['main.go']!, f.runId]);
      await execute(pool, "UPDATE snapshot_files SET blob_sha = ? WHERE run_id = ? AND path = 'main.go'", ['4'.repeat(40), f.runId]);
      assert.equal(await recovery.exceptionFor(claim), null);
      await execute(pool, "UPDATE snapshot_files SET blob_sha = ? WHERE run_id = ? AND path = 'main.go'", [blob(f.source['main.go']!), f.runId]);
      assert.deepEqual(await recovery.exceptionFor(claim), receipt);
      assert.equal(await recovery.exceptionFor({ ...claim, projectId: f.otherProjectId }), null);
      assert.equal(await recovery.exceptionFor({ ...claim, runId: f.otherRunId }), null);
      assert.equal(await recovery.exceptionFor({ ...claim, owner: randomUUID() }), null);
      assert.equal(await recovery.exceptionFor({ ...claim, attemptId: randomUUID() }), null);
      await execute(pool, 'UPDATE work_items SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?', [f.workItemId]);
      assert.equal(await recovery.exceptionFor(claim), null);
      await execute(pool, 'UPDATE work_items SET generation = generation + 1, lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 SECOND) WHERE id = ?', [f.workItemId]);
      assert.equal(await recovery.exceptionFor(claim), null);
      assert.equal(await recovery.exceptionFor({ ...claim, generation: claim.generation + 1 }), null);
      assert.deepEqual((await view(f)).history, [receipt]);
    }));
  } finally {
    try {
      await app.close(); await queue.close();
      if (actorId) {
        await execute(pool, 'DELETE FROM auth_sessions WHERE user_id = ?', [actorId]);
        await execute(pool, "DELETE FROM configuration_audit WHERE data->>'$.userId' = ?", [actorId]);
        await execute(pool, 'DELETE FROM auth_users WHERE id = ?', [actorId]);
      }
    } finally {
      await authLock.query("SELECT RELEASE_LOCK('autoship_test_auth_fixture')"); authLock.release();
      await pool.end(); await migrations.end();
    }
  }
});

function objectCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : null;
}
