import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Octokit } from '@octokit/rest';
import { createDatabase, createMigrationDatabase, execute, rows } from '../../packages/store/src/db.js';
import { migrate } from '../../packages/store/src/migrate.js';
import { Store } from '../../packages/store/src/store.js';
import { DeliveryStore } from '../../packages/store/src/delivery-store.js';
import { resolveConfiguration } from '../../packages/store/src/configuration-store.js';
import type { Claim } from '../../packages/store/src/store.js';
import type { WorkMessage } from '../../packages/contracts/src/index.js';
import type { DeliveryData } from '../../packages/contracts/src/delivery.js';
import { planVersion, codingVersion } from '../../packages/core/src/pilot-policy.js';
import { taskObservability, projectMonitor, taskArtifact, recordSyncHealth } from '../../packages/store/src/observability.js';
import { digest } from '../../packages/delivery/src/models.js';
import { modelBroker } from '../../packages/delivery/src/model-broker.js';
import { request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createApp } from '../../apps/control/src/app.js';
import { createIntakeQueue, createDeliveryQueue, createDeliveryWorker, publish } from '../../packages/queue/src/queue.js';
import { syncIssues } from '../../apps/supervisor/src/issue-sync.js';

if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '') || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')) throw new Error('dedicated_test_environment_required');
test('remote delivery fencing and configuration boundaries', async suite => {
  const pool = createDatabase(), migrations = createMigrationDatabase(), store = new Store(pool), delivery = new DeliveryStore(pool);
  const projectId = randomUUID(), suffix = randomUUID().slice(0, 8);
  const decision = `decision-${suffix}`, coding = `coding-${suffix}`;
  const nextClaim = async (runId: string): Promise<Claim> => {
    const [work] = await rows<WorkMessage>(pool, `SELECT project_id AS projectId, id AS workItemId, generation, dispatch_seq AS dispatchSeq, stage
      FROM work_items WHERE run_id = ? AND status = 'queued'`, [runId]);
    assert.ok(work);
    const claim = await store.claim(work, randomUUID()); assert.ok(claim); return claim;
  };
  const intake = async () => {
    const receipt = await store.submit(projectId, 'test', randomUUID(), { title: '[sum] test', body: 'Sum two numbers.' });
    await store.completeIntake(await nextClaim(receipt.runId)); await delivery.awaken(projectId);
    return nextClaim(receipt.runId);
  };
  try {
    await migrate(migrations);
    await migrate(migrations);
    await store.ensureProject(projectId, 'Delivery boundaries');
    for (const [id, role] of [[decision, 'decision'], [coding, 'coding']]) await execute(pool,
      "INSERT INTO model_routes(id, name, role, provider, model, endpoint, probe_status) VALUES (?, ?, ?, 'mock', 'fixture', 'http://mock:4200', 'ready')", [id!, id!, role!]);
    await execute(pool, `INSERT INTO project_execution(project_id, enabled, repository, decision_route, coding_route) VALUES (?, TRUE, ?, ?, ?)`, [projectId, `fixture/${suffix}`, decision, coding]);
    await suite.test('explicit delivery concurrency ignores env and lowering it drains active work without cancelling', async () => {
      const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
      const gates = [deferred(), deferred()], started = [deferred(), deferred()], firstCompleted = deferred(), allCompleted = deferred();
      const messages: WorkMessage[] = Array.from({ length: 3 }, () => ({ projectId, workItemId: randomUUID(), generation: 1, dispatchSeq: 1, stage: 'coding' }));
      const env = { ...process.env, QUEUE_PREFIX: `autoship-test-capacity-${suffix}`, DELIVERY_CONCURRENCY: '99' };
      const queue = createDeliveryQueue(env);
      let completed = 0, secondReleased = false;
      const worker = createDeliveryWorker(async message => {
        const index = messages.findIndex(item => item.workItemId === message.workItemId);
        if (index < 2) { started[index]!.resolve(); await gates[index]!.promise; }
        else assert.equal(secondReleased, true, 'third job started while the reduced slot was still occupied');
      }, 2, env);
      worker.on('error', () => undefined); queue.on('error', () => undefined);
      worker.on('completed', job => {
        if (job.data.workItemId === messages[0]!.workItemId) firstCompleted.resolve();
        if (++completed === 3) allCompleted.resolve();
      });
      const within = async (promise: Promise<void>) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try { await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('concurrency_test_timeout')), 8000); })]); }
        finally { clearTimeout(timer); }
      };
      try {
        await worker.waitUntilReady();
        assert.equal(worker.concurrency, 2);
        await Promise.all(messages.slice(0, 2).map(message => publish(queue, message)));
        await within(Promise.all(started.map(start => start.promise)).then(() => undefined));
        worker.concurrency = 1;
        await publish(queue, messages[2]!);
        gates[0]!.resolve(); await within(firstCompleted.promise);
        assert.equal((await queue.getJobCounts('active')).active, 1);
        secondReleased = true; gates[1]!.resolve();
        await within(allCompleted.promise);
        assert.equal(completed, 3); assert.equal(worker.concurrency, 1);
      } finally {
        gates.forEach(gate => gate.resolve());
        await worker.close(); await queue.obliterate({ force: true }); await queue.close();
      }
    });
    await suite.test('configuration compare-and-swap rejects lost updates and unprobed agents', async () => {
      const config = (await delivery.config(projectId))!;
      await delivery.select(projectId, { ...config, agentId: 'patch-agent-strict' });
      await assert.rejects(delivery.select(projectId, config), /configuration_changed_reload/);
      await assert.rejects(delivery.select(projectId, { ...config, revision: config.revision + 1, agentId: 'codex' }), /agent_not_probed/);
    });
    await suite.test('pausing remains available when a selected route loses readiness', async () => {
      const config = (await delivery.config(projectId))!;
      await execute(pool, "UPDATE model_routes SET probe_status = 'not_probed' WHERE id = ?", [coding]);
      try {
        const paused = await delivery.select(projectId, { ...config, enabled: false });
        assert.equal(paused.enabled, false);
        assert.equal(paused.codingRoute, config.codingRoute);
        await assert.rejects(delivery.select(projectId, { ...paused, enabled: true }), /route_not_ready_for_profile/);
        await assert.rejects(delivery.select(projectId, { ...config, enabled: false }), /configuration_changed_reload/);
      } finally {
        await execute(pool, "UPDATE model_routes SET probe_status = 'ready' WHERE id = ?", [coding]);
        await execute(pool, 'UPDATE project_execution SET enabled = TRUE WHERE project_id = ?', [projectId]);
      }
    });
    await suite.test('normal scope waits do not consume the bounded failure retry budget', async () => {
      let claim = await intake();
      try {
        for (let i = 0; i < 4; i++) {
          await delivery.stop(claim, 'overlapping_scope_waiting', false, true);
          await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [claim.workItemId]);
          await delivery.awaken(projectId);
          claim = await nextClaim(claim.runId);
        }
        for (let failures = 1; failures <= 3; failures++) {
          await delivery.stop(claim, 'transient_transport_failure', true);
          assert.equal((await store.run(projectId, claim.runId)).status, failures < 3 ? 'queued' : 'failed');
          if (failures < 3) {
            await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [claim.workItemId]);
            claim = await nextClaim(claim.runId);
          }
        }
      } finally { await store.cancel(projectId, claim.runId); }
    });
    await suite.test('CI polling resumes only observation while unchanged gate denials remain waiting', async () => {
      let observing = await intake();
      const config = (await delivery.config(projectId))!;
      const data = { fixture: 'sum' as const, scope: [`ci/${observing.runId}`] };
      await delivery.start(observing, config, data.scope, data);
      for (const stage of ['planning', 'coding', 'verification', 'publishing', 'observing'] as const) {
        await delivery.advance(observing, stage, data, {}); observing = await nextClaim(observing.runId);
      }
      const denied = await intake();
      await delivery.stop(denied, 'live_issue_gate_denied', false, true);
      await delivery.stop(observing, 'github_checks_timeout', false, true);
      await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id IN (?, ?)', [observing.workItemId, denied.workItemId]);
      try {
        await Promise.all([delivery.awaken(projectId), delivery.awaken(projectId)]);
        const run = await store.run(projectId, observing.runId);
        assert.equal(run.stage, 'observing'); assert.equal(run.status, 'queued');
        assert.equal((await store.run(projectId, denied.runId)).status, 'waiting_model_capacity');
        assert.equal((await nextClaim(observing.runId)).generation, observing.generation + 1);
        assert.equal(await delivery.advance(observing, null, data, {}), false);
      } finally {
        await store.cancel(projectId, observing.runId); await store.cancel(projectId, denied.runId);
      }
    });
    await suite.test('overlapping scopes cannot acquire two effective writers', async () => {
      const first = await intake(), second = await intake(), config = (await delivery.config(projectId))!;
      const results = await Promise.all([delivery.start(first, config, ['src/sum.mjs'], { fixture: 'sum' }), delivery.start(second, config, ['src/sum.mjs'], { fixture: 'sum' })]);
      assert.equal(results.filter(Boolean).length, 1);
      await store.cancel(projectId, first.runId); await store.cancel(projectId, second.runId);
    });
    await suite.test('a failed scope start persists the assessed decision for queue retries', async () => {
      const first = await intake(), second = await intake(), config = (await delivery.config(projectId))!;
      assert.equal(await delivery.start(first, config, ['src/sum.mjs'], { fixture: 'sum' }), true);
      const decision = { model: 'fixture', answers: { actionable: 0.9 }, policy: 'general_issue_gate_v1', inputDigest: 'a'.repeat(64) };
      assert.equal(await delivery.start(second, config, ['src/sum.mjs'], { decision }), false);
      const [saved] = await rows<{ data: { decision?: { inputDigest?: string } } }>(pool,
        'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [projectId, second.runId]);
      assert.equal(saved?.data?.decision?.inputDigest, decision.inputDigest);
      await store.cancel(projectId, first.runId); await store.cancel(projectId, second.runId);
    });
    await suite.test('cancelled attempt cannot renew, advance or authorize a PR', async () => {
      const claim = await intake(), config = (await delivery.config(projectId))!;
      assert.equal(await delivery.start(claim, config, ['src/sum.mjs'], { fixture: 'sum' }), true);
      await store.cancel(projectId, claim.runId);
      assert.equal(await delivery.renew(claim), false);
      assert.equal(await delivery.advance(claim, 'planning', {}, {}), false);
      await assert.rejects(delivery.action(claim, 'a'.repeat(64), 'autoship/test'), /lease_lost/);
    });
    await suite.test('planning checkpoint atomically persists data and snapshot and fences stale or cancelled claims', async () => {
      let claim = await intake(); const config = (await delivery.config(projectId))!;
      const initial: DeliveryData = { mode: 'mock', scope: [`checkpoint/${claim.runId}`] };
      try {
        assert.equal(await delivery.start(claim, config, initial.scope!, initial), true);
        assert.equal(await delivery.advance(claim, 'planning', initial, { synthetic: true }), true);
        claim = await nextClaim(claim.runId);
        // Synthetic storage evidence only: no models, Docker or acceptance execution.
        const snapshot = { files: { 'calc.go': '// Synthetic source fixture\n', 'go.mod': '// Synthetic module fixture\n' },
          blobShas: { 'calc.go': 'a'.repeat(40), 'go.mod': 'b'.repeat(40) } };
        const plan = 'Synthetic plan; not model-generated', content = '// Synthetic acceptance; not executed\n';
        const data: DeliveryData = { ...initial, baseSha: 'c'.repeat(40), baseTree: 'd'.repeat(40),
          snapshotMeta: { files: 2, totalBytes: Object.values(snapshot.files).reduce((sum, file) => sum + Buffer.byteLength(file), 0), digest: digest(snapshot.files) },
          plan, plannedPaths: ['calc.go'], planAuthor: { route: 'synthetic', model: 'synthetic-no-model-call', digest: digest(plan) },
          acceptance: { path: 'acceptance_test.go', content, digest: digest(content), authorRoute: 'synthetic',
            authorModel: 'synthetic-no-model-call', packageDir: '.', tests: ['TestSyntheticAcceptance'] },
          baseline: { reproduced: true, acceptancePassed: false, regressionPassed: true,
            outputDigest: digest('synthetic baseline'), excerpt: 'Synthetic baseline receipt; no tests executed' },
          isolation: { synthetic: true, executed: false } };
        const expectedRows = Object.entries(snapshot.files).map(([path, content]) => ({
          path, content, bytes: Buffer.byteLength(content), blobSha: snapshot.blobShas[path as keyof typeof snapshot.blobShas],
        }));
        const assertSaved = async () => {
          assert.deepEqual((await delivery.view(projectId, claim.runId)).data, data);
          assert.deepEqual(await delivery.snapshotFiles(claim.runId), snapshot.files);
          assert.deepEqual(await rows(pool, 'SELECT path, content, bytes, blob_sha AS blobSha FROM snapshot_files WHERE run_id = ? ORDER BY path', [claim.runId]), expectedRows);
        };
        assert.equal(await delivery.checkpoint(claim, data, snapshot), true);
        await assertSaved();
        const run = await store.run(projectId, claim.runId);
        assert.equal(run.stage, 'planning'); assert.equal(run.status, 'running');
        assert.equal((await delivery.view(projectId, claim.runId)).evidence.some(item => item.stage === 'planning'), false);
        assert.equal(await delivery.checkpoint(claim, data), true);
        await assertSaved(); // Omitting the optional snapshot must not clear it.
        const checkpointEvents = await rows<{ data: Record<string, unknown> }>(pool,
          "SELECT data FROM audit_events WHERE run_id = ? AND kind = 'delivery.checkpointed' ORDER BY seq", [claim.runId]);
        assert.deepEqual(checkpointEvents.map(event => event.data), Array.from({ length: 2 }, () => ({
          stage: 'planning', attemptId: claim.attemptId, generation: claim.generation,
        })));
        const changed = { ...data, plan: 'Synthetic rewrite that must not persist' };
        const replacement = { files: { 'calc.go': '// Synthetic replacement\n' }, blobShas: { 'calc.go': 'e'.repeat(40) } };
        const cursor = await store.eventHead(projectId);
        // Fail the second INSERT after deleting the old snapshot and inserting a replacement row.
        await assert.rejects(delivery.checkpoint(claim, changed, {
          files: { ...replacement.files, ['x'.repeat(513)]: 'Synthetic overlong path' }, blobShas: replacement.blobShas,
        }), { code: 'ER_DATA_TOO_LONG' });
        await assertSaved();
        assert.equal(await store.eventHead(projectId), cursor);

        const evidence = (await delivery.view(projectId, claim.runId)).evidence;
        const assertFenced = async (stale: Claim) => {
          const cursor = await store.eventHead(projectId);
          for (const rejected of [replacement, { files: {}, blobShas: {} }]) {
            assert.equal(await delivery.checkpoint(stale, changed, rejected), false);
            await assertSaved();
          }
          assert.equal(await store.eventHead(projectId), cursor);
          assert.deepEqual((await delivery.view(projectId, claim.runId)).evidence, evidence);
        };
        const expired = claim;
        await execute(pool, 'UPDATE work_items SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?', [claim.workItemId]);
        await assertFenced(expired);
        await store.reconcile(projectId);
        await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [claim.workItemId]);
        claim = await nextClaim(claim.runId);
        assert.equal(claim.generation, expired.generation + 1);
        await assertFenced(expired); // The old attempt cannot write while its successor owns the stage.
        assert.equal(await delivery.renew(claim), true);
        assert.equal(await store.cancel(projectId, claim.runId), true);
        await assertFenced(claim);
      } finally { await store.cancel(projectId, claim.runId); }
    });
    await suite.test('PR review preserves its revision and reconciles an unknown write under a fresh lease', async () => {
      const sourceDigest = 'a'.repeat(64), headSha = 'b'.repeat(40), baseSha = 'c'.repeat(40);
      const receipt = await store.submit(projectId, 'github-poller', `review-${randomUUID().slice(0, 12)}`,
        { title: 'Review this change', body: 'Inspect behavior and correctness.' },
        { pullNumber: 41, repository: `fixture/${suffix}`, digest: sourceDigest, headSha, baseSha, url: 'https://github.com/fixture/repo/pull/41' });
      const intakeClaim = await nextClaim(receipt.runId);
      assert.equal(intakeClaim.stage, 'intake');
      assert.equal(await store.completeIntake(intakeClaim), true);
      const claim = await nextClaim(receipt.runId);
      assert.equal(claim.stage, 'pr_review');
      const binding = { pullNumber: 41, sourceDigest, headSha, baseSha, grantDigest: 'd'.repeat(64), bodyDigest: 'e'.repeat(64), routeId: coding, routeRevision: 1 };
      assert.deepEqual(await delivery.beginPullRequestReview(claim, binding), { status: 'started' });
      assert.deepEqual(await delivery.beginPullRequestReview(claim, binding), { status: 'started' });
      await delivery.markPullRequestReviewUnknown(claim, binding);
      assert.deepEqual(await delivery.beginPullRequestReview(claim, binding), { status: 'unknown' });
      const result = { summary: 'One confirmed-by-model observation.', findings: [{ path: 'src/main.ts', line: 8,
        severity: 'medium' as const, issue: 'An unchecked value may be absent.', recommendation: 'Handle the absent value.' }],
        model: 'synthetic-fixture', usage: { input_tokens: 10, output_tokens: 5 }, headSha, baseSha, sourceDigest,
        inputDigest: binding.bodyDigest };
      assert.equal(await delivery.completePullRequestReview(claim, { pullNumber: 41, sourceDigest,
        grantDigest: binding.grantDigest, bodyDigest: binding.bodyDigest, result }), true);
      assert.deepEqual(await delivery.beginPullRequestReview(claim, binding), { status: 'confirmed', result });
      assert.deepEqual((await delivery.confirmedPullRequestReview(claim))?.result, result);
      const persisted = await rows<{ status: string; review_json: typeof result }>(pool,
        'SELECT status, review_json FROM github_pr_reviews WHERE project_id = ? AND pull_number = ? AND source_digest = ?',
        [projectId, 41, sourceDigest]);
      assert.equal(persisted[0]?.status, 'confirmed');
      assert.deepEqual(persisted[0]?.review_json, result);

      const actionBinding = { pullNumber: 41, sourceDigest, headSha, baseSha, grantDigest: '7'.repeat(64), bodyDigest: '8'.repeat(64) };
      assert.deepEqual(await delivery.beginPullRequestReviewAction(claim, actionBinding), { status: 'started' });
      assert.deepEqual(await delivery.beginPullRequestReviewAction(claim, actionBinding), { status: 'started' });
      const write = { ...actionBinding, actorId: '42' };
      await delivery.markPullRequestReviewActionUnknown(claim, write);
      await assert.rejects(delivery.markPullRequestReviewActionUnknown(claim, write), /pr_review_action_binding_changed/);
      assert.deepEqual(await delivery.beginPullRequestReviewAction(claim, actionBinding), { status: 'unknown', actorId: write.actorId });
      await assert.rejects(store.cancel(projectId, receipt.runId), /external_action_reconciliation_required/);
      const actionReceipt = { ...actionBinding, reviewId: '981234567890123456', reviewUrl: 'https://github.com/fixture/repo/pull/41#pullrequestreview-981234567890123456' };
      await execute(pool, 'UPDATE work_items SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?', [claim.workItemId]);
      assert.equal(await delivery.confirmPullRequestReviewAction(claim, actionReceipt), false);
      await store.reconcile(projectId);
      await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [claim.workItemId]);
      const resumed = await nextClaim(receipt.runId);
      assert.deepEqual(await delivery.beginPullRequestReviewAction(resumed, actionBinding), { status: 'unknown', actorId: write.actorId });
      await delivery.stop(resumed, 'pr_review_write_unknown', false, true);
      await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [claim.workItemId]);
      await delivery.awaken(projectId);
      const polling = await nextClaim(receipt.runId);
      assert.equal(await delivery.confirmPullRequestReviewAction(resumed, actionReceipt), false);
      assert.equal(await delivery.confirmPullRequestReviewAction(polling, actionReceipt), true);
      assert.deepEqual(await delivery.beginPullRequestReviewAction(polling, actionBinding), {
        status: 'confirmed', reviewId: actionReceipt.reviewId, reviewUrl: actionReceipt.reviewUrl,
      });
      await assert.rejects(delivery.beginPullRequestReviewAction(polling, { ...actionBinding, bodyDigest: 'f'.repeat(64) }), /pr_review_action_binding_changed/);
      await assert.rejects(store.cancel(projectId, receipt.runId), /external_action_reconciliation_required/);
      assert.equal(await delivery.advance(polling, null, { prReview: result }, { outcome: 'pr_reviewed', headSha, baseSha }), true);
      assert.equal((await store.run(projectId, receipt.runId)).reason, 'pr_reviewed');
      const actionView = await taskObservability(pool, projectId, receipt.runId, await delivery.view(projectId, receipt.runId));
      assert.equal(actionView.pullRequestReviewAction?.status, 'confirmed');
      assert.equal(actionView.pullRequestReviewAction?.reviewUrl, actionReceipt.reviewUrl);

      const nextHeadSha = 'f'.repeat(40), nextSourceDigest = '9'.repeat(64);
      await store.submit(projectId, 'github-poller', `review-next-${randomUUID().slice(0, 12)}`,
        { title: 'Updated review revision', body: 'The pull request changed.' },
        { pullNumber: 41, repository: `fixture/${suffix}`, digest: nextSourceDigest, headSha: nextHeadSha, baseSha, url: 'https://github.com/fixture/repo/pull/41' });
      await store.submit(projectId, 'github-poller', `issue-revision-a-${randomUUID().slice(0, 12)}`,
        { title: 'Issue revision one', body: 'Original issue content.' }, { issueNumber: 57, digest: '1'.repeat(64) });
      await store.submit(projectId, 'github-poller', `issue-revision-b-${randomUUID().slice(0, 12)}`,
        { title: 'Issue revision two', body: 'Updated issue content.' }, { issueNumber: 57, digest: '2'.repeat(64) });
      const prRevisions = await rows<{ head_sha: string }>(pool,
        'SELECT head_sha FROM github_pr_sources WHERE project_id = ? AND pull_number = ? ORDER BY head_sha', [projectId, 41]);
      const issueRevisions = await rows<{ source_digest: string }>(pool,
        'SELECT source_digest FROM github_sources WHERE project_id = ? AND issue_number = ? ORDER BY source_digest', [projectId, 57]);
      assert.deepEqual(prRevisions.map(row => row.head_sha), [headSha, nextHeadSha].sort());
      assert.deepEqual(issueRevisions.map(row => row.source_digest), ['1'.repeat(64), '2'.repeat(64)].sort());
    });
    await suite.test('GitHub issue and PR discovery persist every revision and route PRs to review', async () => {
      const repository = `fixture/${suffix}`;
      const issue = { number: 58, title: 'Discovered issue', body: 'Handle the reported behavior.',
        created_at: new Date().toISOString(), user: { login: 'contributor' } };
      const pull = (headSha: string) => ({ number: 59, title: 'Discovered pull request', body: 'Please review this change.',
        created_at: new Date().toISOString(), html_url: `https://github.com/${repository}/pull/59`, user: { login: 'contributor' },
        head: { sha: headSha }, base: { sha: 'a'.repeat(40) } });
      let currentPull = pull('b'.repeat(40));
      const api = new Octokit({ request: { fetch: async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname.endsWith('/issues')) return new Response(JSON.stringify([issue]), { headers: { 'content-type': 'application/json' } });
        if (url.pathname.endsWith('/pulls')) return new Response(JSON.stringify([currentPull]), { headers: { 'content-type': 'application/json' } });
        throw new Error(`unexpected_github_read:${url.pathname}`);
      } }, log: { debug() {}, info() {}, warn() {}, error() {} } });
      const github = { api, assertPrivate: async () => undefined, target: () => ({ owner: 'fixture', repo: suffix }),
        releaseClosedScopes: async () => undefined };
      await syncIssues(store, delivery, async () => github as unknown as import('../../packages/delivery/src/github.js').GitHubAdapter);
      await syncIssues(store, delivery, async () => github as unknown as import('../../packages/delivery/src/github.js').GitHubAdapter);
      currentPull = pull('c'.repeat(40));
      await syncIssues(store, delivery, async () => github as unknown as import('../../packages/delivery/src/github.js').GitHubAdapter);

      const issueSources = await rows<{ run_id: string }>(pool,
        'SELECT run_id FROM github_sources WHERE project_id = ? AND issue_number = 58 ORDER BY source_digest', [projectId]);
      const pullSources = await rows<{ run_id: string; head_sha: string }>(pool,
        'SELECT run_id, head_sha FROM github_pr_sources WHERE project_id = ? AND pull_number = 59 ORDER BY head_sha', [projectId]);
      assert.equal(issueSources.length, 1, 'unchanged issues are not re-ingested');
      assert.deepEqual(pullSources.map(source => source.head_sha), ['b'.repeat(40), 'c'.repeat(40)]);
      for (const source of [...issueSources, ...pullSources]) {
        assert.equal(await store.completeIntake(await nextClaim(source.run_id)), true);
      }
      const issueRun = await store.run(projectId, issueSources[0]!.run_id);
      assert.equal(issueRun.stage, 'relations');
      assert.equal(issueRun.status, 'waiting_model_capacity');
      for (const source of pullSources) {
        const run = await store.run(projectId, source.run_id);
        assert.equal(run.stage, 'pr_review');
        assert.equal(run.status, 'queued');
        assert.ok(run.workItems.some(item => item.stage === 'pr_review' && item.status === 'queued'));
      }
    });
    await suite.test('Issue delivery and its budget recovery preserve earlier runs and dispatch once', async () => {
      const input = { title: 'Verified internally', body: 'Deliver the verified behavior to GitHub.' };
      const source = { issueNumber: 60, digest: digest(input) };
      const prior = await store.submit(projectId, 'github-poller', 'internal-issue-60', input, source);
      await store.completeIntake(await nextClaim(prior.runId));
      await delivery.awaken(projectId);
      const relations = await nextClaim(prior.runId);
      await execute(pool, "UPDATE project_execution SET mode = 'live' WHERE project_id = ?", [projectId]);
      const config = (await delivery.config(projectId))!;
      const configuration = await resolveConfiguration(pool, projectId);
      const data: DeliveryData = { mode: 'live', configuration };
      try {
        await delivery.start(relations, config, [`internal:${prior.runId}`], data);
        await delivery.advance(relations, 'verification', data, {});
        await delivery.advance(await nextClaim(prior.runId), null, data, { outcome: 'internally_verified' });
        const promote = () => store.submit(projectId, 'github-poller', 'internal-issue-60-delivery', input,
          { ...source, promoteFrom: prior.runId }, config.revision);
        await assert.rejects(promote, /github_dispatch_changed/);
        await execute(pool, "INSERT INTO system_configs(scope_type, scope_id, config_key, value_json) VALUES ('project', ?, 'workflow', ?)",
          [projectId, JSON.stringify({ ...configuration.values.workflow, delivery: 'github' })]);
        const cursor = await store.eventHead(projectId);
        const [first, second] = await Promise.all([promote(), promote()]);
        assert.equal(first.runId, second.runId);
        assert.notEqual(first.runId, prior.runId);
        assert.equal(Number(first.replayed) + Number(second.replayed), 1);
        assert.equal((await store.run(projectId, prior.runId)).reason, 'internally_verified');
        assert.equal((await delivery.view(projectId, prior.runId)).data?.configuration?.values.workflow.delivery, 'internal');
        assert.equal((await store.run(projectId, first.runId)).stage, 'intake');
        assert.ok((await store.events(projectId, cursor)).some(event => event.runId === first.runId && event.data.previousRunId === prior.runId));
        await store.cancel(projectId, first.runId);
        await assert.rejects(() => store.submit(projectId, 'github-poller', 'duplicate-delivery-60', input,
          { ...source, promoteFrom: prior.runId }, config.revision), /github_dispatch_changed/);

        const exhausted = await store.submit(projectId, 'github-poller', 'internal-issue-60-new-base-fixture', input);
        const baseSha = 'a'.repeat(40);
        await execute(pool, 'INSERT INTO github_sources(project_id, issue_number, source_digest, run_id, dispatch_kind) VALUES (?, ?, ?, ?, 3)',
          [projectId, source.issueNumber, source.digest, exhausted.runId]);
        await store.completeIntake(await nextClaim(exhausted.runId));
        await delivery.awaken(projectId);
        const exhaustedRelations = await nextClaim(exhausted.runId);
        const exhaustedData: DeliveryData = { mode: 'live', baseSha, scope: ['budget/main.go'],
          baseline: { reproduced: true, acceptancePassed: false, regressionPassed: true, outputDigest: 'b'.repeat(64), excerpt: '' } };
        assert.equal(await delivery.start(exhaustedRelations, config, exhaustedData.scope!, exhaustedData), true);
        await delivery.advance(exhaustedRelations, 'coding', exhaustedData, {});
        await delivery.stop(await nextClaim(exhausted.runId), 'run_model_call_limit', false, true);
        const resume = (key: string) => store.submit(projectId, 'github-poller', key, input,
          { ...source, retryOnBase: { runId: exhausted.runId, baseSha, unlimited: true } }, config.revision);
        await execute(pool, "INSERT INTO model_budgets(id, limit_microusd, max_calls) VALUES ('live-pilot', NULL, 100)");
        try {
          await delivery.awaken(projectId);
          await assert.rejects(() => resume('internal-issue-60-current-budget'), /github_dispatch_changed/);
          await execute(pool, "UPDATE model_budgets SET max_calls = NULL WHERE id = 'live-pilot'");
          const recoveryCursor = await store.eventHead(projectId);
          const resumed = await Promise.all([resume('internal-issue-60-current-budget'), resume('internal-issue-60-current-budget')]);
          assert.equal(resumed[0].runId, resumed[1].runId);
          assert.equal(resumed.filter(result => result.replayed).length, 1);
          assert.equal((await store.run(projectId, exhausted.runId)).reason, 'run_model_call_limit');
          assert.ok((await store.events(projectId, recoveryCursor)).some(event => event.runId === exhausted.runId
            && event.kind === 'issue.redispatched' && event.data.nextRunId === resumed[0].runId));
          await store.cancel(projectId, resumed[0].runId);
          await assert.rejects(() => resume('duplicate-current-budget-60'), /github_dispatch_changed/);
        } finally {
          await execute(pool, "DELETE FROM model_budgets WHERE id = 'live-pilot'");
        }
      } finally {
        await execute(pool, "DELETE FROM system_configs WHERE scope_type = 'project' AND scope_id = ? AND config_key = 'workflow'", [projectId]);
        await execute(pool, "UPDATE project_execution SET mode = 'mock' WHERE project_id = ?", [projectId]);
      }
    });
    await suite.test('an exhausted pre-publication run releases scope without being retried', async () => {
      const holder = await intake(), successor = await intake();
      const config = (await delivery.config(projectId))!;
      const scope = [`exhaustion/${holder.runId}`];
      assert.equal(await delivery.start(holder, config, scope, { scope }), true);
      await delivery.advance(holder, 'coding', { scope }, {});
      const coding = await nextClaim(holder.runId);
      await delivery.stop(coding, 'run_model_call_limit', false, true);
      assert.equal(await delivery.start(successor, config, scope, { scope }), false);
      await delivery.stop(successor, 'overlapping_scope_waiting', false, true);
      await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [successor.workItemId]);
      const cursor = await store.eventHead(projectId);
      await delivery.awaken(projectId);
      const resumed = await nextClaim(successor.runId);
      assert.equal(await delivery.start(resumed, config, scope, { scope }), true);
      assert.equal((await store.run(projectId, holder.runId)).reason, 'run_model_call_limit');
      assert.equal(await delivery.renew(coding), false);
      assert.ok((await store.events(projectId, cursor)).some(event => event.runId === holder.runId && event.data.outcome === 'exhausted_scope_released'));
      await store.cancel(projectId, successor.runId);
    });
    await suite.test('task monitoring preserves historical models and attempts while excluding private route and source data', async () => {
      const claim = await intake(), config = (await delivery.config(projectId))!;
      const route = (await delivery.routes()).find(r => r.id === coding)!;
      const data = { fixture: 'sum' as const, files: { 'src/sum.mjs': 'private-source-marker' }, routes: [{ ...route, model: 'historical-model', endpoint: 'http://private-endpoint.invalid', credentialRef: 'PRIVATE_REFERENCE' }] };
      await delivery.start(claim, config, [`monitor/${claim.runId}`], data);
      await execute(pool, "UPDATE model_routes SET model = 'new-default' WHERE id = ?", [coding]);
      const projected = await taskObservability(pool, projectId, claim.runId, await delivery.view(projectId, claim.runId));
      assert.equal(projected.routeSnapshots?.[0]?.model, 'historical-model');
      assert.ok(projected.attempts?.some(a => a.id === claim.attemptId && a.stage === 'relations' && a.leaseExpiresAt));
      assert.ok(projected.events?.every(e => e.runId === claim.runId));
      for (const forbidden of ['private-source-marker', 'private-endpoint.invalid', 'PRIVATE_REFERENCE']) assert.equal(JSON.stringify(projected).includes(forbidden), false);
      const active = await projectMonitor(pool, projectId, process.env.QUEUE_PREFIX!);
      assert.equal(active.active.find(a => a.runId === claim.runId)?.leaseValid, true);
      assert.equal(typeof active.counts[0]!.count, 'number');
      await store.cancel(projectId, claim.runId);
      assert.equal((await projectMonitor(pool, projectId, process.env.QUEUE_PREFIX!)).active.some(a => a.runId === claim.runId), false);
    });
    await suite.test('execution events deduplicate atomically and fence sessions, generations and cancellation', async () => {
      let claim = await intake(); const config = (await delivery.config(projectId))!;
      await delivery.start(claim, config, [`telemetry/${claim.runId}`], { fixture: 'sum' });
      for (const stage of ['planning', 'coding'] as const) { await delivery.advance(claim, stage, {}, {}); claim = await nextClaim(claim.runId); }
      const session = randomUUID(), nextSession = randomUUID(), cursor = await store.eventHead(projectId);
      const start = { sequence: 1, kind: 'session.started', attemptId: 'forged', secret: 'private-marker' };
      assert.deepEqual(await Promise.all([delivery.recordExecution(claim, start, session, coding), delivery.recordExecution(claim, start, session, coding)]), [true, true]);
      await assert.rejects(delivery.recordExecution(claim, { sequence: 1, kind: 'session.finished' }, session, coding), /execution_event_conflict/);
      await assert.rejects(delivery.recordExecution(claim, { sequence: 3, kind: 'session.finished' }, session, coding), /execution_event_order/);
      await delivery.recordExecution(claim, { sequence: 2, kind: 'tool.started', tool: 'read', toolCallId: 'call_1', path: 'src/sum.mjs', args: 'private-source' }, session, coding);
      await delivery.recordExecution(claim, { sequence: 3, kind: 'tool.finished', tool: 'read', toolCallId: 'call_1', isError: false }, session, coding);
      await delivery.recordExecution(claim, { sequence: 4, kind: 'session.finished' }, session, coding);
      await assert.rejects(delivery.recordExecution(claim, { sequence: 5, kind: 'turn.finished', turn: 1 }, session, coding), /execution_event_order/);
      await delivery.recordExecution(claim, start, nextSession, coding);
      const projected = await taskObservability(pool, projectId, claim.runId, await delivery.view(projectId, claim.runId));
      assert.equal(projected.executionEvents?.length, 5);
      assert.ok(projected.executionEvents?.every(e => e.attemptId === claim.attemptId && e.generation === claim.generation && e.source === 'harness'));
      assert.equal(projected.events?.some(e => e.kind === 'agent.activity'), false);
      for (const forbidden of ['private-marker', 'private-source', 'forged']) assert.equal(JSON.stringify(projected).includes(forbidden), false);
      const replay = (await store.events(projectId, cursor)).filter(e => e.runId === claim.runId && e.kind === 'agent.activity');
      assert.equal(replay.length, 5);
      assert.ok(replay.every((e, i) => i === 0 || BigInt(e.id) > BigInt(replay[i - 1]!.id)));
      assert.equal(await delivery.recordExecution({ ...claim, generation: claim.generation + 1 }, start, randomUUID(), coding), false);
      assert.equal(await delivery.recordExecution({ ...claim, owner: randomUUID() }, start, randomUUID(), coding), false);
      await store.cancel(projectId, claim.runId);
      assert.equal(await delivery.recordExecution(claim, { sequence: 2, kind: 'session.finished' }, nextSession, coding), false);
    });
    await suite.test('attempt socket persists telemetry without model calls and rejects expired leases', async () => {
      let claim = await intake(); const config = (await delivery.config(projectId))!;
      await delivery.start(claim, config, [`socket/${claim.runId}`], { fixture: 'sum' });
      for (const stage of ['planning', 'coding'] as const) { await delivery.advance(claim, stage, {}, {}); claim = await nextClaim(claim.runId); }
      const directory = await mkdtemp(`${tmpdir()}/autoship-events-`), route = (await delivery.routes()).find(r => r.id === coding)!;
      const broker = await modelBroker(directory, route, { pool, purpose: 'coding', claim }, new AbortController().signal);
      const send = (event: unknown) => new Promise<number>((resolve, reject) => {
        const req = request({ socketPath: `${directory}/broker/model.sock`, path: '/v1/execution-events', method: 'POST' }, res => {
          res.resume(); res.on('end', () => resolve(res.statusCode!));
        }); req.on('error', reject); req.end(JSON.stringify(event));
      });
      try {
        assert.equal(await send({ sequence: 1, kind: 'session.started' }), 204);
        assert.equal(await send({ sequence: 2, kind: 'tool.started', tool: 'bash', toolCallId: 'call_1' }), 400);
        assert.equal(await send({ sequence: 2, kind: 'tool.started', tool: 'read', toolCallId: 'call_1', path: 'src/sum.mjs' }), 204);
        assert.equal(broker.count(), 0);
        await execute(pool, 'UPDATE work_items SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?', [claim.workItemId]);
        assert.equal(await send({ sequence: 3, kind: 'session.finished' }), 409);
        assert.equal((await taskObservability(pool, projectId, claim.runId, await delivery.view(projectId, claim.runId))).executionEvents?.length, 2);
      } finally { await broker.close(); await rm(directory, { recursive: true, force: true }); await store.cancel(projectId, claim.runId); }
    });
    await suite.test('finished-only exec telemetry from codex-style harnesses persists and projects', async () => {
      let claim = await intake(); const config = (await delivery.config(projectId))!;
      await delivery.start(claim, config, [`exec/${claim.runId}`], { fixture: 'sum' });
      for (const stage of ['planning', 'coding'] as const) { await delivery.advance(claim, stage, {}, {}); claim = await nextClaim(claim.runId); }
      const directory = await mkdtemp(`${tmpdir()}/autoship-exec-`), route = (await delivery.routes()).find(r => r.id === coding)!;
      const broker = await modelBroker(directory, route, { pool, purpose: 'coding', claim }, new AbortController().signal);
      const send = (event: unknown) => new Promise<number>((resolve, reject) => {
        const req = request({ socketPath: `${directory}/broker/model.sock`, path: '/v1/execution-events', method: 'POST' }, res => {
          res.resume(); res.on('end', () => resolve(res.statusCode!));
        }); req.on('error', reject); req.end(JSON.stringify(event));
      });
      try {
        assert.equal(await send({ sequence: 1, kind: 'session.started' }), 204);
        assert.equal(await send({ sequence: 2, kind: 'tool.finished', tool: 'exec', toolCallId: 'item_1', isError: false, aggregatedOutput: 'private-output' }), 204);
        assert.equal(await send({ sequence: 3, kind: 'tool.finished', tool: 'edit', isError: false }), 400);
        assert.equal(await send({ sequence: 3, kind: 'tool.finished', tool: 'edit', toolCallId: 'item_2_3_0', path: 'src/sum.mjs', isError: false }), 204);
        assert.equal(await send({ sequence: 4, kind: 'turn.finished', turn: 1 }), 204);
        assert.equal(await send({ sequence: 5, kind: 'session.finished' }), 204);
        const projected = await taskObservability(pool, projectId, claim.runId, await delivery.view(projectId, claim.runId));
        assert.equal(projected.executionEvents?.length, 5);
        assert.ok(projected.executionEvents?.some(e => e.kind === 'tool.finished' && e.tool === 'exec' && e.toolCallId === 'item_1'));
        assert.equal(JSON.stringify(projected).includes('private-output'), false);
      } finally { await broker.close(); await rm(directory, { recursive: true, force: true }); await store.cancel(projectId, claim.runId); }
    });
    await suite.test('artifact access requires auth, run ownership and the imported approved digest', async () => {
      const claim = await intake(), config = (await delivery.config(projectId))!, token = randomUUID();
      const edits = [{ path: 'src/sum.mjs', content: 'export function sum(a, b) { return a + b; }' }];
      const data = { fixture: 'sum' as const, baseSha: 'a'.repeat(40), artifactDigest: digest(edits), edits,
        files: { 'src/sum.mjs': 'export function sum(a, b) { return `${a}${b}`; }', '.env': 'private-marker' } };
      await delivery.start(claim, config, [`artifact/${claim.runId}`], data);
      const queue = createIntakeQueue(), app = createApp(store, token, queue, false);
      const url = `/api/projects/${projectId}/runs/${claim.runId}/artifact`;
      const authLock = await pool.getConnection();
      let authUserId = '';
      try {
        const [lock] = await rows<{ acquired: number }>(authLock, "SELECT GET_LOCK('autoship_test_auth_fixture', 60) AS acquired");
        assert.equal(Number(lock?.acquired), 1);
        const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: {
          setupToken: token, username: `artifact-${suffix}`, password: randomUUID(),
        } });
        assert.equal(setup.statusCode, 201);
        authUserId = setup.json().user.id;
        const headers = { authorization: `Bearer ${setup.json().token}` };
        const oldConcurrency = process.env.DELIVERY_CONCURRENCY;
        process.env.DELIVERY_CONCURRENCY = '99';
        try {
          const execution = await app.inject({ url: `/api/projects/${projectId}/execution`, headers });
          assert.equal(execution.statusCode, 200, execution.body);
          assert.equal(execution.json().executor.concurrency, (await resolveConfiguration(pool)).values.runtime.deliveryConcurrency);
        } finally {
          if (oldConcurrency === undefined) delete process.env.DELIVERY_CONCURRENCY; else process.env.DELIVERY_CONCURRENCY = oldConcurrency;
        }
        assert.equal((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } })).statusCode, 401);
        assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
        assert.equal((await app.inject({ method: 'GET', url: `/api/projects/${randomUUID()}/runs/${claim.runId}/artifact`, headers })).statusCode, 404);
        const response = await app.inject({ method: 'GET', url, headers });
        assert.equal(response.statusCode, 200); assert.equal(response.headers['cache-control'], 'no-store');
        assert.equal(response.json().files[0].after, edits[0]!.content);
        assert.equal(response.body.includes('private-marker'), false);
        const projection = await taskObservability(pool, projectId, claim.runId, await delivery.view(projectId, claim.runId));
        assert.equal(projection.data?.files, undefined); assert.equal(projection.data?.edits, undefined);
        await execute(pool, 'UPDATE delivery_runs SET data = ? WHERE run_id = ?', [JSON.stringify({ ...data, artifactDigest: 'f'.repeat(64) }), claim.runId]);
        await assert.rejects(taskArtifact(pool, projectId, claim.runId), /artifact_unavailable/);
        const invalid = [{ path: '.env', content: 'private-marker' }];
        await execute(pool, 'UPDATE delivery_runs SET data = ? WHERE run_id = ?', [JSON.stringify({ ...data, edits: invalid, artifactDigest: digest(invalid) }), claim.runId]);
        assert.equal((await app.inject({ method: 'GET', url, headers })).statusCode, 409);
      } finally {
        await app.close(); await queue.close();
        if (authUserId) {
          await execute(pool, 'DELETE FROM auth_users WHERE id = ?', [authUserId]);
          await execute(pool, "DELETE FROM configuration_audit WHERE kind LIKE 'auth.%' AND data->>'$.userId' = ?", [authUserId]);
        }
        await authLock.query("SELECT RELEASE_LOCK('autoship_test_auth_fixture')"); authLock.release();
        await store.cancel(projectId, claim.runId);
      }
    });
    await suite.test('expired lease fences heartbeats and immutable stage evidence', async () => {
      const claim = await intake();
      await execute(pool, 'UPDATE work_items SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?', [claim.workItemId]);
      assert.equal(await delivery.renew(claim), false);
      assert.equal(await delivery.advance(claim, 'planning', {}, {}), false);
      await store.reconcile(projectId);
      assert.equal(await delivery.renew(claim), false);
      await store.cancel(projectId, claim.runId);
    });
    await suite.test('plan policy update re-evaluates an old denial once without bypassing cancellation or attempt limits', async () => {
      const denied = async (version?: string) => {
        const relation = await intake(), config = (await delivery.config(projectId))!;
        await delivery.start(relation, config, [`scope/${relation.runId}`], { fixture: 'greet' });
        await delivery.advance(relation, 'planning', { fixture: 'greet' }, {});
        const claim = await nextClaim(relation.runId);
        await delivery.recordEvidence(claim, { outcome: 'wait', ...(version ? { planVersion: version } : {}) });
        await delivery.stop(claim, 'live_plan_gate_denied', false, true);
        // Other fixtures also call awaken during intake. Keep this denial out
        // of the due set until all scenarios are ready for the same sweep.
        await execute(pool, 'UPDATE work_items SET next_attempt_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 DAY) WHERE id = ?', [claim.workItemId]);
        return claim;
      };
      const old = await denied(), cancelled = await denied(), exhausted = await denied(), future = await denied('pilot_plan_v99');
      await store.cancel(projectId, cancelled.runId);
      await execute(pool, 'UPDATE work_items SET attempt_count = 3 WHERE id = ?', [exhausted.workItemId]);
      await execute(pool, "UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE project_id = ? AND stage = 'planning'", [projectId]);
      await execute(pool, 'UPDATE project_execution SET enabled = FALSE WHERE project_id = ?', [projectId]);
      await delivery.awaken(projectId);
      assert.equal((await store.run(projectId, old.runId)).status, 'waiting_model_capacity');
      await execute(pool, 'UPDATE project_execution SET enabled = TRUE WHERE project_id = ?', [projectId]);
      await Promise.all([delivery.awaken(projectId), delivery.awaken(projectId)]);
      assert.equal((await store.run(projectId, old.runId)).status, 'queued');
      assert.equal((await store.run(projectId, cancelled.runId)).status, 'cancelled');
      assert.equal((await store.run(projectId, exhausted.runId)).status, 'waiting_model_capacity');
      assert.equal((await store.run(projectId, future.runId)).status, 'waiting_model_capacity');
      const retry = await nextClaim(old.runId);
      assert.equal(retry.generation, old.generation + 1);
      assert.equal(await delivery.advance(old, 'coding', {}, {}), false);
      await delivery.recordEvidence(retry, { outcome: 'wait', planVersion });
      await delivery.stop(retry, 'live_plan_gate_denied', false, true);
      await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [retry.workItemId]);
      await delivery.awaken(projectId);
      assert.equal((await store.run(projectId, old.runId)).status, 'waiting_model_capacity');
      assert.equal((await delivery.view(projectId, old.runId)).evidence.filter(item => item.stage === 'planning').length, 2);
      for (const claim of [old, exhausted, future]) await store.cancel(projectId, claim.runId);
    });
    await suite.test('repository-wide and legacy file claims exclude one another', async () => {
      const narrow = await intake();
      const broad = await intake();
      const laterNarrow = await intake();
      const config = (await delivery.config(projectId))!;
      const narrowScope = [`${config.repository}:web/app.css`];
      const broadScope = [`${config.repository}:**`];
      try {
        assert.equal(await delivery.start(narrow, config, narrowScope, {}), true);
        assert.equal(await delivery.start(broad, config, broadScope, {}), false);
        await store.cancel(projectId, narrow.runId);
        assert.equal(await delivery.start(broad, config, broadScope, {}), true);
        assert.equal(await delivery.start(laterNarrow, config, narrowScope, {}), false);
      } finally {
        for (const claim of [narrow, broad, laterNarrow]) await store.cancel(projectId, claim.runId);
      }
    });
    await suite.test('external action grant is immutable and cancellation requires reconciliation', async () => {
      let claim = await intake(); const config = (await delivery.config(projectId))!;
      const data = { fixture: 'sum' as const, scope: ['src/sum.mjs'] };
      await delivery.start(claim, config, data.scope, data);
      // Move through persistent stages without external calls to test action fencing.
      for (const stage of ['planning', 'coding', 'verification', 'publishing'] as const) {
        assert.equal(await delivery.advance(claim, stage, data, { boundaryTest: true }), true);
        claim = await nextClaim(claim.runId);
      }
      await delivery.action(claim, 'a'.repeat(64), 'autoship/test', 'b'.repeat(40));
      await assert.rejects(delivery.action(claim, 'c'.repeat(64), 'autoship/test'), /grant_changed/);
      await assert.rejects(store.cancel(projectId, claim.runId), /external_action_reconciliation_required/);
    });
    await suite.test('receipt confirmation cannot manufacture a missing action journal', async () => {
      const claim = await intake();
      try {
        const results = await Promise.allSettled([
          delivery.confirmAction(claim, 7, 'https://example.invalid/pr/7'),
          delivery.confirmFollowup(claim, 'merge', 'a'.repeat(40)),
        ]);
        assert.ok(results.every(result => result.status === 'rejected' && /journal_missing/.test(String(result.reason))));
      } finally { await store.cancel(projectId, claim.runId); }
    });
    await suite.test('external writes require scope still owned by the same run', async () => {
      let claim = await intake(); const config = (await delivery.config(projectId))!;
      const data = { fixture: 'sum' as const, scope: [`release/${claim.runId}`] };
      await delivery.start(claim, config, data.scope, data);
      for (const stage of ['planning', 'coding', 'verification', 'publishing'] as const) {
        await delivery.advance(claim, stage, data, {}); claim = await nextClaim(claim.runId);
      }
      await execute(pool, 'DELETE FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, claim.runId]);
      await assert.rejects(delivery.action(claim, 'a'.repeat(64), `autoship/${claim.runId}`, 'b'.repeat(40)), /scope_not_owned/);
      await store.cancel(projectId, claim.runId);
    });
    await suite.test('legacy coding policy recovery requires retained scopes and records its single migration', async () => {
      const legacyFailure = async () => {
        let claim = await intake(); const config = (await delivery.config(projectId))!;
        const data = { fixture: 'greet' as const, scope: [`legacy/${claim.runId}`] };
        await delivery.start(claim, { ...config, mode: 'live' }, data.scope, data);
        for (const stage of ['planning', 'coding'] as const) {
          await delivery.advance(claim, stage, data, {}); claim = await nextClaim(claim.runId);
        }
        await delivery.stop(claim, 'source_policy_denied');
        await execute(pool, 'UPDATE work_items SET next_attempt_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 DAY) WHERE id = ?', [claim.workItemId]);
        return claim;
      };
      const eligible = await legacyFailure(), released = await legacyFailure();
      await execute(pool, 'DELETE FROM scope_claims WHERE run_id = ?', [released.runId]);
      // A failed run can lose its scope when another run starts; restore only
      // the eligible fixture's original ownership to represent a retained scope.
      await execute(pool, 'INSERT IGNORE INTO scope_claims(project_id, resource, run_id) VALUES (?, ?, ?)',
        [projectId, `legacy/${eligible.runId}`, eligible.runId]);
      await execute(pool, "UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE project_id = ? AND stage = 'coding'", [projectId]);
      await Promise.all([delivery.awaken(projectId), delivery.awaken(projectId)]);
      assert.equal((await store.run(projectId, eligible.runId)).status, 'queued');
      assert.equal((await store.run(projectId, released.runId)).status, 'failed');
      const retry = await nextClaim(eligible.runId);
      assert.equal(await delivery.advance(eligible, 'verification', {}, {}), false);
      await delivery.recordEvidence(retry, { mode: 'live', codingVersion, outcome: 'wait', rule: 'plain_parameter' });
      await delivery.stop(retry, 'source_policy_denied', false, true);
      await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [retry.workItemId]);
      await delivery.awaken(projectId);
      assert.equal((await store.run(projectId, eligible.runId)).status, 'waiting_model_capacity');
      const evidence = (await delivery.view(projectId, eligible.runId)).evidence.filter(item => item.stage === 'coding');
      assert.equal(evidence.length, 2);
      assert.equal(evidence[0]!.evidence.detailsUnavailable, true);
      await store.cancel(projectId, eligible.runId);
    });
    await suite.test('review-gate denial rolls back to coding with bounded repairs and retained scope', async () => {
      let claim = await intake(); const config = (await delivery.config(projectId))!;
      const data = { fixture: 'greet' as const, scope: [`review/${claim.runId}`], plan: 'only main' };
      await delivery.start(claim, { ...config, mode: 'live' }, data.scope, data);
      for (const stage of ['planning', 'coding', 'verification'] as const) { await delivery.advance(claim, stage, data, {}); claim = await nextClaim(claim.runId); }
      const gate = { model: 'jev-test', answers: { matches: { type: 'noul', noul: 0.4 } }, inputDigest: 'gate-digest', policy: 'general_change_gate_v2' };
      assert.equal(await delivery.repair(claim, 'live_review_gate_denied', { ...gate, excerpt: 'rejected' }), true);
      let run = await store.run(projectId, claim.runId);
      assert.equal(run.stage, 'coding'); assert.equal(run.status, 'queued');
      let view = await delivery.view(projectId, claim.runId);
      assert.equal(view.data?.repairCount, 1);
      assert.equal(view.data?.repairContext?.[0]?.reason, 'live_review_gate_denied');
      // The original gate judgment survives the rollback as repair_scheduled evidence.
      assert.ok(view.evidence.some(e => e.stage === 'verification' && e.evidence.outcome === 'repair_scheduled' && e.evidence.model === 'jev-test'));
      claim = await nextClaim(claim.runId);
      await delivery.advance(claim, 'verification', (await delivery.view(projectId, claim.runId)).data!, {});
      claim = await nextClaim(claim.runId);
      assert.equal(await delivery.repair(claim, 'live_review_gate_denied', { ...gate, excerpt: 'rejected again' }), true);
      claim = await nextClaim(claim.runId);
      await delivery.advance(claim, 'verification', (await delivery.view(projectId, claim.runId)).data!, {});
      claim = await nextClaim(claim.runId);
      // Third denial exceeds the bounded repair budget: no further rollback.
      assert.equal(await delivery.repair(claim, 'live_review_gate_denied', { ...gate, excerpt: 'third' }), false);
      await delivery.recordEvidence(claim, { ...gate, outcome: 'wait' });
      await delivery.stop(claim, 'live_review_gate_denied', false, true);
      run = await store.run(projectId, claim.runId);
      assert.equal(run.status, 'waiting_model_capacity');
      view = await delivery.view(projectId, claim.runId);
      assert.equal(view.data?.repairCount, 2);
      await store.cancel(projectId, claim.runId);
    });
    await suite.test('mainline advance replans once against the new base and fences scope, journal and cancellation', async () => {
      let claim = await intake(); const config = (await delivery.config(projectId))!;
      const scope = [`replan/${claim.runId}`];
      const baseData: DeliveryData = { mode: 'live', scope, decision: { decisionId: 'intake-kept', inputDigest: 'issue' },
        baseSha: 'old-base', baseTree: 'old-tree', plan: 'stale plan', plannedPaths: ['main.go'],
        acceptance: { path: 'acceptance_test.go', content: 'package main', digest: 'acc', authorRoute: 'coding', authorModel: 'fixture', packageDir: '.' },
        verification: { passed: true, baselineFailed: true, image: `sha256:${'a'.repeat(64)}`, digest: 'artifact', runs: 2 } };
      await delivery.start(claim, { ...config, mode: 'live' }, scope, baseData);
      for (const stage of ['planning', 'coding', 'verification', 'publishing'] as const) {
        await delivery.advance(claim, stage, baseData, {}); claim = await nextClaim(claim.runId);
      }
      await delivery.checkpoint(claim, baseData, { files: { 'main.go': 'package main' }, blobShas: { 'main.go': 'blob' } });
      assert.equal(await delivery.replan(claim, 'base_revision_changed_replan_required', { baseSha: 'old-base' }), true);
      let run = await store.run(projectId, claim.runId);
      assert.equal(run.stage, 'planning'); assert.equal(run.status, 'queued');
      let view = await delivery.view(projectId, claim.runId);
      assert.equal(view.data?.replanCount, 1);
      // Base-dependent artifacts are dropped; intake decision, scope and mode survive.
      assert.equal(view.data?.baseSha, undefined); assert.equal(view.data?.plan, undefined);
      assert.equal(view.data?.acceptance, undefined); assert.equal(view.data?.verification, undefined);
      assert.deepEqual(view.data?.scope, scope); assert.equal(view.data?.decision?.decisionId, 'intake-kept');
      assert.equal((await delivery.snapshotFiles(claim.runId))['main.go'], undefined);
      assert.ok(view.evidence.some(e => e.stage === 'publishing' && e.evidence.outcome === 'replan_scheduled'));
      const replanEvents = await rows(pool, "SELECT seq FROM audit_events WHERE run_id = ? AND kind = 'stage.replan_scheduled'", [claim.runId]);
      assert.equal(replanEvents.length, 1);
      const held = await rows<{ resource: string }>(pool, 'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, claim.runId]);
      assert.deepEqual(held.map(row => row.resource), scope);
      // Re-advance to publishing; a second base advance exceeds the bounded replan budget.
      claim = await nextClaim(claim.runId);
      for (const stage of ['coding', 'verification', 'publishing'] as const) {
        await delivery.advance(claim, stage, { ...baseData, replanCount: 1 }, {}); claim = await nextClaim(claim.runId);
      }
      assert.equal(await delivery.replan(claim, 'base_revision_changed_replan_required', { baseSha: 'old-base-again' }), false);
      await store.cancel(projectId, claim.runId);
    });
    await suite.test('replan refuses a run with an external action journal, a released scope, or a cancelled claim', async () => {
      const config = (await delivery.config(projectId))!;
      const toPublishing = async (prefix: string) => {
        const claim = await intake(); const scope = [`${prefix}/${claim.runId}`];
        await delivery.start(claim, { ...config, mode: 'live' }, scope, { mode: 'live', scope });
        let current = claim;
        for (const stage of ['planning', 'coding', 'verification', 'publishing'] as const) {
          await delivery.advance(current, stage, { mode: 'live', scope }, {}); current = await nextClaim(current.runId);
        }
        return current;
      };
      // Existing PR journal: a live PR must be reconciled by an operator, not reset.
      let claim = await toPublishing('replan-journal');
      await execute(pool, "INSERT INTO external_actions(run_id, project_id, grant_digest, branch, status, head_sha) VALUES (?, ?, 'grant', ?, 'prepared', 'head')", [claim.runId, projectId, `autoship/${claim.runId}`]);
      assert.equal(await delivery.replan(claim, 'base_revision_changed_replan_required', {}), false);
      // A journaled run cannot be cancelled without reconciliation; drop the test journal first.
      await execute(pool, 'DELETE FROM external_actions WHERE project_id = ? AND run_id = ?', [projectId, claim.runId]);
      await store.cancel(projectId, claim.runId);
      // Released scope: never steal a scope transferred to another run.
      claim = await toPublishing('replan-released');
      await execute(pool, 'DELETE FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, claim.runId]);
      assert.equal(await delivery.replan(claim, 'base_revision_changed_replan_required', {}), false);
      await store.cancel(projectId, claim.runId);
      // Cancelled claim: validClaim fences the rollback.
      claim = await toPublishing('replan-cancel');
      await store.cancel(projectId, claim.runId);
      assert.equal(await delivery.replan(claim, 'base_revision_changed_replan_required', {}), false);
    });
    await suite.test('in-stage author retries journal progress without consuming the immutable stage result', async () => {
      let claim = await intake(); const config = (await delivery.config(projectId))!;
      await delivery.start(claim, config, [`progress/${claim.runId}`], { fixture: 'sum' });
      await delivery.advance(claim, 'planning', { fixture: 'sum' }, {});
      claim = await nextClaim(claim.runId);
      await delivery.recordEvent(claim, 'stage.progress', { outcome: 'author_retry', attempt: 1 });
      await delivery.recordEvent(claim, 'stage.progress', { outcome: 'author_retry', attempt: 2 });
      assert.equal(await delivery.advance(claim, 'coding', { fixture: 'sum' }, { authorAttempts: 2 }), true);
      const evidence = (await delivery.view(projectId, claim.runId)).evidence.filter(item => item.stage === 'planning');
      assert.equal(evidence.length, 1);
      const progress = await rows(pool, "SELECT seq FROM audit_events WHERE run_id = ? AND kind = 'stage.progress'", [claim.runId]);
      assert.equal(progress.length, 2);
      await store.cancel(projectId, claim.runId);
    });
    await suite.test('git intake sync health records failures without erasing the last success', async () => {
      await recordSyncHealth(pool, projectId, true, null);
      let [health] = await rows<{ status: string; reason: string | null; okAt: string | null }>(pool, "SELECT status, reason, DATE_FORMAT(last_ok_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS okAt FROM project_sync_health WHERE project_id = ?", [projectId]);
      assert.equal(health!.status, 'ok'); assert.ok(health!.okAt);
      const okAt = health!.okAt;
      await recordSyncHealth(pool, projectId, false, 'credential_not_found');
      [health] = await rows(pool, "SELECT status, reason, DATE_FORMAT(last_ok_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS okAt FROM project_sync_health WHERE project_id = ?", [projectId]);
      assert.equal(health!.status, 'error'); assert.equal(health!.reason, 'credential_not_found'); assert.equal(health!.okAt, okAt);
      const failed = await projectMonitor(pool, projectId, process.env.QUEUE_PREFIX!);
      assert.equal(failed.sync?.status, 'error'); assert.equal(failed.sync?.reason, 'credential_not_found');
      await recordSyncHealth(pool, projectId, true, null);
      const recovered = await projectMonitor(pool, projectId, process.env.QUEUE_PREFIX!);
      assert.equal(recovered.sync?.status, 'ok'); assert.equal(recovered.sync?.reason, null);
    });
  } finally {
    for (const table of ['project_sync_health', 'snapshot_files', 'external_actions', 'stage_evidence', 'scope_claims', 'github_pr_review_actions', 'github_pr_reviews', 'github_pr_sources', 'github_sources', 'delivery_runs', 'project_execution', 'configuration_audit', 'audit_events', 'outbox_events', 'attempts', 'work_items', 'unit_runs', 'unit_sources', 'submissions', 'change_units']) await execute(pool, `DELETE FROM ${table} WHERE project_id = ?`, [projectId]).catch(() => undefined);
    await execute(pool, 'DELETE FROM projects WHERE id = ?', [projectId]);
    await execute(pool, 'DELETE FROM model_routes WHERE id IN (?, ?)', [decision, coding]);
    await pool.end(); await migrations.end();
  }
});
