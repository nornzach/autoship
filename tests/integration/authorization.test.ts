import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { ClosedPullRequest, DeliveryData, FollowupKind } from '../../packages/contracts/src/delivery.js';
import type { RepositoryProfile } from '../../packages/contracts/src/profile.js';
import type { WorkMessage } from '../../packages/contracts/src/index.js';
import { DomainError, submissionDigest } from '../../packages/core/src/invariants.js';
import { createDatabase, createMigrationDatabase, execute, rows, transaction } from '../../packages/store/src/db.js';
import { migrate } from '../../packages/store/src/migrate.js';
import { validClaim } from '../../packages/store/src/claim.js';
import { Store } from '../../packages/store/src/store.js';
import type { Claim, WorkRow } from '../../packages/store/src/store.js';
import { DeliveryStore } from '../../packages/store/src/delivery-store.js';
import { assertWriteScope, revokeClosedPullRequest } from '../../packages/store/src/delivery-authorization.js';

if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '') || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')) throw new Error('dedicated_test_environment_required');

interface Fixture { claim: Claim; data: DeliveryData; observation: ClosedPullRequest; }

function profile(repository: string, scope: string[], issueComment: boolean): RepositoryProfile {
  return {
    version: 1, adapter: 'general', repository, baseBranch: 'main', visibility: 'private', language: 'go',
    snapshot: { include: ['**'], exclude: [], maxFiles: 20, maxFileBytes: 32768, maxTotalBytes: 262144 },
    context: { files: [], maxBytes: 32768 }, scope: { editable: scope, maxFiles: 2, maxFileBytes: 32768 },
    sourcePolicy: { kind: 'go-ast', module: 'fixture', allowedImports: ['fmt'] },
    verification: {
      image: `sha256:${'a'.repeat(64)}`, memory: '256m', cpus: '1', pids: 64, timeoutMs: 10000, tmpfsExec: false,
      regression: [{ name: 'regression', argv: ['go', 'test', './...'] }],
      acceptance: { kind: 'go-test', mountPath: 'acceptance_test.go', packageDir: '.', testPrefix: 'TestAcceptance', argv: ['go', 'test', './...'] },
      baselineRegression: true,
    },
    agent: { contextWindow: 8192, maxRequestBytes: 32768, maxOutputTokens: 1024 },
    ci: { workflowPath: '.github/workflows/checks.yml', jobs: ['regression'] },
    integration: { merge: 'auto', method: 'squash' }, notify: { issueComment },
  };
}

test('closed PR authorization and scope handoff use durable MySQL receipts', async suite => {
  const pool = createDatabase(), migrations = createMigrationDatabase(), store = new Store(pool), delivery = new DeliveryStore(pool);
  const projectId = randomUUID(), otherProjectId = randomUUID(), suffix = randomUUID();
  const decision = `auth-decision-${suffix}`, coding = `auth-coding-${suffix}`;
  let prNumber = 100;
  const nextClaim = async (runId: string): Promise<Claim> => {
    const [message] = await rows<WorkMessage>(pool, `SELECT project_id AS projectId, id AS workItemId, generation, dispatch_seq AS dispatchSeq, stage
      FROM work_items WHERE run_id = ? AND status = 'queued'`, [runId]);
    assert.ok(message);
    const claim = await store.claim(message, randomUUID()); assert.ok(claim); return claim;
  };
  const prepare = async (owner = projectId, issueComment = true): Promise<Fixture> => {
    const receipt = await store.submit(owner, 'authorization-test', randomUUID(), { title: '[sum] authorization fixture', body: 'Database-only authorization boundary.' });
    assert.equal(await store.completeIntake(await nextClaim(receipt.runId)), true);
    await delivery.awaken(owner);
    let claim = await nextClaim(receipt.runId);
    const config = (await delivery.config(owner))!, scope = [`authorization/${claim.runId}/one.go`, `authorization/${claim.runId}/two.go`];
    let data: DeliveryData = { mode: 'mock', scope, profile: profile(config.repository, scope, issueComment) };
    assert.equal(await delivery.start(claim, config, scope, data), true);
    for (const stage of ['planning', 'coding', 'verification', 'publishing'] as const) {
      assert.equal(await delivery.advance(claim, stage, data, { databaseFixture: true }), true);
      claim = await nextClaim(claim.runId);
    }
    const observation: ClosedPullRequest = { projectId: owner, runId: claim.runId, repository: config.repository, baseBranch: config.baseBranch,
      grantDigest: 'a'.repeat(64), branch: `autoship/${claim.runId}`, headSha: 'b'.repeat(40), prNumber: ++prNumber,
      prUrl: `https://github.invalid/${config.repository}/pull/${prNumber}`, merged: false, mergeSha: null };
    await delivery.action(claim, observation.grantDigest, observation.branch, observation.headSha);
    await delivery.confirmAction(claim, observation.prNumber, observation.prUrl);
    data = { ...data, grantDigest: observation.grantDigest, headSha: observation.headSha, prNumber: observation.prNumber, prUrl: observation.prUrl };
    assert.equal(await delivery.advance(claim, 'observing', data, { databaseFixture: true }), true);
    return { claim: await nextClaim(claim.runId), data, observation };
  };
  const wait = async (fixture: Fixture) => {
    await delivery.stop(fixture.claim, 'github_checks_timeout', false, true);
    await execute(pool, 'UPDATE work_items SET next_attempt_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 DAY) WHERE id = ?', [fixture.claim.workItemId]);
  };
  const saveData = async (fixture: Fixture, data: DeliveryData) => {
    await execute(pool, 'UPDATE delivery_runs SET data = ? WHERE project_id = ? AND run_id = ?', [JSON.stringify(data), fixture.claim.projectId, fixture.claim.runId]);
    fixture.data = data;
  };
  const journal = async (fixture: Fixture, kind: FollowupKind, status: 'prepared' | 'unknown' | 'confirmed', ref: string | null) => {
    await execute(pool, `INSERT INTO followup_actions(id, project_id, run_id, kind, grant_digest, status, ref) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE status = VALUES(status), ref = VALUES(ref)`,
    [randomUUID(), fixture.claim.projectId, fixture.claim.runId, kind, 'd'.repeat(64), status, ref]);
  };
  const owned = (fixture: Fixture) => rows<{ resource: string }>(pool,
    'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ? ORDER BY resource', [fixture.claim.projectId, fixture.claim.runId]);
  const snapshot = async (fixture: Fixture) => {
    const { projectId: owner, runId } = fixture.claim;
    return {
      run: await rows(pool, 'SELECT * FROM unit_runs WHERE project_id = ? AND id = ?', [owner, runId]),
      delivery: await rows(pool, 'SELECT * FROM delivery_runs WHERE project_id = ? AND run_id = ?', [owner, runId]),
      action: await rows(pool, 'SELECT * FROM external_actions WHERE project_id = ? AND run_id = ?', [owner, runId]),
      work: await rows<WorkRow>(pool, 'SELECT * FROM work_items WHERE project_id = ? AND run_id = ? ORDER BY id', [owner, runId]),
      attempts: await rows(pool, `SELECT a.* FROM attempts a JOIN work_items w ON w.id = a.work_item_id
        WHERE w.project_id = ? AND w.run_id = ? ORDER BY a.id`, [owner, runId]),
      scopes: await rows(pool, 'SELECT * FROM scope_claims WHERE project_id = ? ORDER BY resource', [owner]),
      followups: await rows(pool, 'SELECT * FROM followup_actions WHERE project_id = ? AND run_id = ? ORDER BY id', [owner, runId]),
      events: await rows(pool, 'SELECT * FROM audit_events WHERE project_id = ? AND run_id = ? ORDER BY seq', [owner, runId]),
      outbox: await rows(pool, `SELECT o.* FROM outbox_events o JOIN work_items w ON w.id = o.work_item_id
        WHERE w.project_id = ? AND w.run_id = ? ORDER BY o.id`, [owner, runId]),
      eventHead: await store.eventHead(owner),
    };
  };
  const held = async (fixture: Fixture, observation = fixture.observation) => {
    const before = await snapshot(fixture);
    assert.equal(await revokeClosedPullRequest(pool, observation), false);
    assert.deepEqual(await snapshot(fixture), before);
  };
  const authorize = (claim: Claim) => transaction(pool, async connection => {
    assert.ok(await validClaim(connection, claim));
    await assertWriteScope(connection, claim);
  });
  const rejectsWrite = (claim: Claim, code: string) => assert.rejects(authorize(claim),
    (error: unknown) => error instanceof DomainError && error.code === code && error.statusCode === 409);
  try {
    await migrate(migrations);
    for (const owner of [projectId, otherProjectId]) await store.ensureProject(owner, 'Authorization boundaries');
    for (const [id, role] of [[decision, 'decision'], [coding, 'coding']] as const) await execute(pool,
      "INSERT INTO model_routes(id, name, role, provider, model, endpoint, probe_status) VALUES (?, ?, ?, 'mock', 'fixture', 'http://mock.invalid', 'ready')", [id, id, role]);
    for (const owner of [projectId, otherProjectId]) await execute(pool,
      'INSERT INTO project_execution(project_id, enabled, repository, decision_route, coding_route) VALUES (?, TRUE, ?, ?, ?)',
      [owner, `fixture/${owner}`, decision, coding]);

    await suite.test('running workers block release even after lease expiry until normal reconciliation', async () => {
      const fixture = await prepare();
      await held(fixture);
      await execute(pool, 'UPDATE work_items SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?', [fixture.claim.workItemId]);
      await held(fixture);
      await store.reconcile(projectId);
      const [attempt] = await rows<{ status: string }>(pool, 'SELECT status FROM attempts WHERE id = ?', [fixture.claim.attemptId]);
      assert.equal(attempt?.status, 'abandoned');
      assert.equal(await revokeClosedPullRequest(pool, fixture.observation), true);
      assert.equal((await owned(fixture)).length, 0);
      assert.equal((await store.run(projectId, fixture.claim.runId)).status, 'cancelled');
      assert.equal(await delivery.advance(fixture.claim, null, fixture.data, {}), false);
    });

    await suite.test('every immutable identity mismatch is inert and current configuration cannot reinterpret the PR', async () => {
      const fixture = await prepare(), foreign = await prepare(otherProjectId);
      await wait(fixture); await wait(foreign);
      const before = await snapshot(fixture), foreignBefore = await snapshot(foreign);
      const mismatches: Partial<ClosedPullRequest>[] = [
        { projectId: otherProjectId }, { projectId: randomUUID() }, { runId: foreign.claim.runId }, { runId: randomUUID() },
        { repository: 'fixture/wrong' }, { baseBranch: 'other' }, { grantDigest: 'c'.repeat(64) },
        { branch: 'autoship/wrong' }, { headSha: 'c'.repeat(40) }, { prNumber: fixture.observation.prNumber + 1 },
        { prUrl: `${fixture.observation.prUrl}/wrong` },
      ];
      for (const mismatch of mismatches) assert.equal(await revokeClosedPullRequest(pool, { ...fixture.observation, ...mismatch }), false);
      assert.deepEqual(await snapshot(fixture), before); assert.deepEqual(await snapshot(foreign), foreignBefore);
      await execute(pool, "UPDATE project_execution SET repository = ?, base_branch = 'changed' WHERE project_id = ?", [`fixture/moved-${suffix}`, projectId]);
      try {
        await held(fixture, { ...fixture.observation, repository: `fixture/moved-${suffix}`, baseBranch: 'changed' });
        assert.equal(await revokeClosedPullRequest(pool, fixture.observation), true);
      } finally {
        await execute(pool, 'UPDATE project_execution SET repository = ?, base_branch = ? WHERE project_id = ?',
          [fixture.observation.repository, fixture.observation.baseBranch, projectId]);
      }
    });

    await suite.test('prepared and unknown followups retain scopes and authorization', async () => {
      const fixture = await prepare(); await wait(fixture);
      for (const kind of ['pr_comment', 'merge', 'pr_comment_final'] as const) {
        for (const status of ['prepared', 'unknown'] as const) {
          await journal(fixture, kind, status, null);
          await held(fixture);
        }
        await execute(pool, 'DELETE FROM followup_actions WHERE project_id = ? AND run_id = ? AND kind = ?', [projectId, fixture.claim.runId, kind]);
      }
      assert.equal(await revokeClosedPullRequest(pool, fixture.observation), true);
    });

    await suite.test('unmerged closure atomically fences waiting work and hands off only its remaining scopes once', async () => {
      const fixture = await prepare(), successor = await prepare(), foreign = await prepare(otherProjectId);
      await wait(fixture); await wait(successor); await wait(foreign);
      const [released, transferred] = fixture.data.scope!;
      await execute(pool, 'UPDATE scope_claims SET run_id = ? WHERE project_id = ? AND resource = ?', [successor.claim.runId, projectId, transferred!]);
      await execute(pool, 'INSERT INTO scope_claims(project_id, resource, run_id) VALUES (?, ?, ?)', [otherProjectId, released!, foreign.claim.runId]);
      const before = await snapshot(fixture), foreignScopes = await owned(foreign), successorScopes = await owned(successor);
      const results = await Promise.all([revokeClosedPullRequest(pool, fixture.observation), revokeClosedPullRequest(pool, fixture.observation)]);
      assert.equal(results.filter(Boolean).length, 1);
      const run = await store.run(projectId, fixture.claim.runId), after = await snapshot(fixture);
      assert.equal(run.status, 'cancelled'); assert.equal(run.reason, 'pr_closed_without_merge');
      assert.equal(run.stage, 'observing');
      const oldWork = before.work.find(item => item.id === fixture.claim.workItemId)!;
      const newWork = after.work.find(item => item.id === fixture.claim.workItemId)!;
      assert.equal(newWork.status, 'cancelled'); assert.equal(newWork.generation, oldWork.generation + 1);
      assert.equal(newWork.reason, 'pr_closed_without_merge');
      assert.equal(newWork.lease_owner, null); assert.equal(newWork.active_attempt_id, null);
      const [lease] = await rows<{ lease_expires_at: Date | null }>(pool, 'SELECT lease_expires_at FROM work_items WHERE id = ?', [newWork.id]);
      assert.equal(lease?.lease_expires_at, null);
      assert.deepEqual(after.work.filter(item => item.id !== newWork.id), before.work.filter(item => item.id !== oldWork.id));
      assert.deepEqual(after.attempts, before.attempts); assert.deepEqual(after.delivery, before.delivery);
      assert.deepEqual(after.outbox, before.outbox);
      assert.equal(BigInt(after.eventHead), BigInt(before.eventHead) + 1n);
      const [event] = await rows<{ data: { reason: string; stage: string } }>(pool,
        "SELECT data FROM audit_events WHERE project_id = ? AND run_id = ? AND kind = 'delivery.authorization_revoked'", [projectId, fixture.claim.runId]);
      assert.deepEqual(event?.data, { reason: 'pr_closed_without_merge', stage: 'observing' });
      const [action] = await rows<{ revoked: number; status: string }>(pool,
        'SELECT authorization_revoked_at IS NOT NULL AS revoked, status FROM external_actions WHERE project_id = ? AND run_id = ?', [projectId, fixture.claim.runId]);
      assert.equal(Number(action?.revoked), 1); assert.equal(action?.status, 'confirmed');
      assert.deepEqual(await owned(fixture), []); assert.deepEqual(await owned(successor), successorScopes); assert.deepEqual(await owned(foreign), foreignScopes);
      assert.equal(await delivery.renew(fixture.claim), false);
      assert.equal(await delivery.advance(fixture.claim, null, fixture.data, {}), false);
      assert.equal(await store.claim({ projectId, workItemId: oldWork.id, generation: oldWork.generation, dispatchSeq: oldWork.dispatch_seq, stage: oldWork.stage }, randomUUID()), null);
      await execute(pool, 'INSERT INTO scope_claims(project_id, resource, run_id) VALUES (?, ?, ?)', [projectId, released!, successor.claim.runId]);
      await held(fixture);
      assert.ok((await owned(successor)).some(item => item.resource === released));
    });

    await suite.test('unmerged closure preserves succeeded history but rejects contradictory merge evidence', async () => {
      const fixture = await prepare();
      assert.equal(await delivery.advance(fixture.claim, null, fixture.data, { databaseFixture: true }), true);
      const original = fixture.data;
      await saveData(fixture, { ...original, integration: { merged: true, mergeSha: 'c'.repeat(40) } });
      await held(fixture);
      await saveData(fixture, { ...original, integration: { merged: false, mergeSha: 'c'.repeat(40) } });
      await held(fixture);
      await saveData(fixture, original);
      await journal(fixture, 'merge', 'confirmed', null); await held(fixture);
      await journal(fixture, 'merge', 'confirmed', 'c'.repeat(40)); await held(fixture);
      await execute(pool, "DELETE FROM followup_actions WHERE project_id = ? AND run_id = ? AND kind = 'merge'", [projectId, fixture.claim.runId]);
      const before = await snapshot(fixture);
      assert.equal(await revokeClosedPullRequest(pool, fixture.observation), true);
      const after = await snapshot(fixture);
      assert.deepEqual(after.run, before.run); assert.deepEqual(after.work, before.work);
      assert.deepEqual(after.attempts, before.attempts); assert.deepEqual(after.delivery, before.delivery);
      assert.equal((await store.run(projectId, fixture.claim.runId)).reason, 'mock_pr_verified');
    });

    await suite.test('merged release requires succeeded state, exact merge and final comment receipts from the frozen profile', async () => {
      const fixture = await prepare(), mergeSha = 'c'.repeat(40), commentUrl = `${fixture.observation.prUrl}#issuecomment-1`;
      await execute(pool, 'INSERT INTO github_sources(project_id, issue_number, run_id, source_digest) VALUES (?, ?, ?, ?)', [projectId, fixture.observation.prNumber, fixture.claim.runId, 'f'.repeat(64)]);
      fixture.observation = { ...fixture.observation, merged: true, mergeSha };
      await saveData(fixture, { ...fixture.data, integration: { merged: true, mergeSha, commented: true, commentUrl } });
      await journal(fixture, 'merge', 'confirmed', mergeSha);
      await journal(fixture, 'pr_comment', 'confirmed', commentUrl);
      await wait(fixture);
      await held(fixture);
      await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [fixture.claim.workItemId]);
      await delivery.awaken(projectId); fixture.claim = await nextClaim(fixture.claim.runId);
      assert.equal(await delivery.advance(fixture.claim, null, fixture.data, { databaseFixture: true }), true);
      await execute(pool, `INSERT INTO repository_profiles(project_id, profile) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE profile = VALUES(profile)`, [projectId, JSON.stringify({ ...fixture.data.profile!, notify: { issueComment: false } })]);
      await held(fixture);
      await journal(fixture, 'pr_comment_final', 'confirmed', commentUrl);
      await held(fixture);
      await saveData(fixture, { ...fixture.data, integration: { merged: true, mergeSha, commented: false, commentPhase: 'merged', commentUrl } });
      await held(fixture);
      await saveData(fixture, { ...fixture.data, integration: { merged: true, mergeSha, commented: true, commentPhase: 'merged', commentUrl: `${commentUrl}-wrong` } });
      await held(fixture);
      await saveData(fixture, { ...fixture.data, integration: { merged: true, mergeSha, commented: true, commentPhase: 'merged', commentUrl } });
      await held(fixture, { ...fixture.observation, mergeSha: 'e'.repeat(40) });
      await journal(fixture, 'merge', 'confirmed', 'e'.repeat(40)); await held(fixture);
      await execute(pool, "DELETE FROM followup_actions WHERE project_id = ? AND run_id = ? AND kind = 'merge'", [projectId, fixture.claim.runId]);
      await held(fixture);
      await journal(fixture, 'merge', 'confirmed', mergeSha);
      await journal(fixture, 'pr_comment_final', 'confirmed', `${commentUrl}-wrong`); await held(fixture);
      await journal(fixture, 'pr_comment_final', 'confirmed', commentUrl);
      const before = await snapshot(fixture);
      assert.equal(await revokeClosedPullRequest(pool, fixture.observation), true);
      const after = await snapshot(fixture);
      assert.deepEqual(after.run, before.run); assert.deepEqual(after.work, before.work);
      assert.deepEqual(after.attempts, before.attempts); assert.deepEqual(after.delivery, before.delivery);
      assert.deepEqual(after.followups, before.followups); assert.deepEqual(await owned(fixture), []);
      await held(fixture);
    });

    await suite.test('reconciled legacy final comments and frozen notification opt-out remain releasable', async () => {
      for (const issueComment of [true, false]) {
        const fixture = await prepare(projectId, issueComment), mergeSha = 'c'.repeat(40), commentUrl = `${fixture.observation.prUrl}#issuecomment-2`;
        if (issueComment) await execute(pool, 'INSERT INTO github_sources(project_id, issue_number, run_id, source_digest) VALUES (?, ?, ?, ?)', [projectId, fixture.observation.prNumber, fixture.claim.runId, 'f'.repeat(64)]);
        fixture.observation = { ...fixture.observation, merged: true, mergeSha };
        await saveData(fixture, { ...fixture.data, integration: { merged: true, mergeSha,
          ...(issueComment ? { commented: true, commentPhase: 'merged' as const, commentUrl } : {}) } });
        await journal(fixture, 'merge', 'confirmed', mergeSha);
        if (issueComment) await journal(fixture, 'pr_comment', 'confirmed', commentUrl);
        assert.equal(await delivery.advance(fixture.claim, null, fixture.data, { databaseFixture: true }), true);
        assert.equal(await revokeClosedPullRequest(pool, fixture.observation), true);
        assert.deepEqual(await owned(fixture), []);
      }
    });

    await suite.test('merged manual run without a linked issue releases scope without a comment receipt', async () => {
      const fixture = await prepare(), mergeSha = 'c'.repeat(40);
      fixture.observation = { ...fixture.observation, merged: true, mergeSha };
      // notify.issueComment is true but no github_sources row exists: the pipeline
      // skipped the comment, so release must not demand a receipt that cannot exist.
      await saveData(fixture, { ...fixture.data, integration: { merged: true, mergeSha } });
      await journal(fixture, 'merge', 'confirmed', mergeSha);
      assert.equal(await delivery.advance(fixture.claim, null, fixture.data, { databaseFixture: true }), true);
      assert.equal(await revokeClosedPullRequest(pool, fixture.observation), true);
      assert.deepEqual(await owned(fixture), []);
      // With a linked issue the final comment receipt is still mandatory.
      const linked = await prepare(), linkedSha = 'd'.repeat(40);
      linked.observation = { ...linked.observation, merged: true, mergeSha: linkedSha };
      await execute(pool, 'INSERT INTO github_sources(project_id, issue_number, run_id, source_digest) VALUES (?, ?, ?, ?)', [projectId, linked.observation.prNumber, linked.claim.runId, 'f'.repeat(64)]);
      await saveData(linked, { ...linked.data, integration: { merged: true, mergeSha: linkedSha } });
      await journal(linked, 'merge', 'confirmed', linkedSha);
      assert.equal(await delivery.advance(linked.claim, null, linked.data, { databaseFixture: true }), true);
      await held(linked);
    });

    await suite.test('a revoked unmerged PR permits only one new intake for the same Issue and exact generation', async () => {
      await execute(pool, "UPDATE project_execution SET mode = 'live' WHERE project_id = ?", [projectId]);
      try {
        const fixture = await prepare(), config = (await delivery.config(projectId))!;
        const input = { title: 'Issue restart fixture', body: 'Database-only redispatch boundary.' };
        const source = { issueNumber: 17, digest: submissionDigest(input) };
        await execute(pool, 'INSERT INTO github_sources(project_id, issue_number, run_id, source_digest) VALUES (?, ?, ?, ?)',
          [projectId, source.issueNumber, fixture.claim.runId, source.digest]);
        const redispatch = (actorId: string, generation: number) => store.submit(projectId, actorId, `restart-${fixture.claim.runId}-${generation}`, input,
          { ...source, restart: { runId: fixture.claim.runId, generation } }, config.revision);
        await assert.rejects(redispatch('operator', fixture.claim.generation), /issue_restart_unavailable/);
        await wait(fixture);
        assert.equal(await revokeClosedPullRequest(pool, fixture.observation), true);
        const old = await store.run(projectId, fixture.claim.runId);
        const generation = old.workItems.find(item => item.stage === old.stage)!.generation;
        await assert.rejects(redispatch('operator', generation - 1), /issue_restart_unavailable/);
        const [first, second] = await Promise.all([redispatch('operator', generation), redispatch('operator', generation)]);
        assert.equal(first.runId, second.runId); assert.notEqual(first.replayed, second.replayed);
        await assert.rejects(redispatch('other-operator', generation), /issue_restart_unavailable/);
        assert.equal((await store.run(projectId, first.runId)).stage, 'intake');
        assert.deepEqual(await store.run(projectId, fixture.claim.runId), old);
        assert.equal(await delivery.renew(fixture.claim), false);
        const [link] = await rows<{ dispatch_kind: number }>(pool, 'SELECT dispatch_kind FROM github_sources WHERE project_id = ? AND run_id = ?', [projectId, first.runId]);
        assert.equal(link?.dispatch_kind, 2);
      } finally { await execute(pool, "UPDATE project_execution SET mode = 'mock' WHERE project_id = ?", [projectId]); }
    });

    await suite.test('new writes require every frozen scope and unrevoked authorization, without fencing confirmations', async () => {
      const fixture = await prepare(), successor = await prepare(), original = fixture.data;
      await authorize(fixture.claim);
      await saveData(fixture, { ...original, scope: [] });
      await rejectsWrite(fixture.claim, 'scope_not_owned');
      const missingScope = { ...original }; delete missingScope.scope;
      await saveData(fixture, missingScope); await rejectsWrite(fixture.claim, 'scope_not_owned');
      await saveData(fixture, original);
      const resource = original.scope![0]!;
      await execute(pool, 'DELETE FROM scope_claims WHERE project_id = ? AND resource = ?', [projectId, resource]);
      await rejectsWrite(fixture.claim, 'scope_not_owned');
      await execute(pool, 'INSERT INTO scope_claims(project_id, resource, run_id) VALUES (?, ?, ?)', [projectId, resource, successor.claim.runId]);
      await rejectsWrite(fixture.claim, 'scope_not_owned');
      const commentUrl = `${fixture.observation.prUrl}#issuecomment-3`;
      await journal(fixture, 'pr_comment', 'unknown', null);
      await delivery.confirmFollowup(fixture.claim, 'pr_comment', commentUrl);
      await delivery.confirmAction(fixture.claim, fixture.observation.prNumber, fixture.observation.prUrl);
      assert.ok((await owned(successor)).some(item => item.resource === resource));
      await execute(pool, 'UPDATE scope_claims SET run_id = ? WHERE project_id = ? AND resource = ?', [fixture.claim.runId, projectId, resource]);
      await authorize(fixture.claim);
      await execute(pool, 'UPDATE external_actions SET authorization_revoked_at = UTC_TIMESTAMP(6) WHERE project_id = ? AND run_id = ?', [projectId, fixture.claim.runId]);
      await rejectsWrite(fixture.claim, 'external_authorization_revoked');
      await execute(pool, 'DELETE FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, fixture.claim.runId]);
      await rejectsWrite(fixture.claim, 'external_authorization_revoked');
    });
  } finally {
    try {
      for (const table of ['followup_actions', 'snapshot_files', 'external_actions', 'stage_evidence', 'scope_claims', 'github_sources', 'delivery_runs',
        'repository_profiles', 'project_execution', 'configuration_audit', 'audit_events', 'outbox_events', 'attempts', 'work_items', 'unit_runs', 'unit_sources', 'submissions', 'change_units']) {
        await execute(pool, `DELETE FROM ${table} WHERE project_id IN (?, ?)`, [projectId, otherProjectId]);
      }
      await execute(pool, 'DELETE FROM projects WHERE id IN (?, ?)', [projectId, otherProjectId]);
      await execute(pool, 'DELETE FROM model_routes WHERE id IN (?, ?)', [decision, coding]);
    } finally { await pool.end(); await migrations.end(); }
  }
});
