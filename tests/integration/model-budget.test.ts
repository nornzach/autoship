import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDatabase, createMigrationDatabase, execute, rows } from '../../packages/store/src/db.js';
import { migrate } from '../../packages/store/src/migrate.js';
import { reserveCall, finishCall } from '../../packages/store/src/model-budget.js';
import type { ModelRoute } from '../../packages/contracts/src/delivery.js';
import { configurationDefaults, configurationKeys } from '../../packages/contracts/src/configuration.js';
import type { ConfigurationSnapshot } from '../../packages/contracts/src/configuration.js';
import { Store } from '../../packages/store/src/store.js';
import { DeliveryStore } from '../../packages/store/src/delivery-store.js';
import type { WorkMessage } from '../../packages/contracts/src/index.js';
if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '') || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')) throw new Error('dedicated_test_environment_required');
test('paid model reservations serialize, settle once, retain unknown cost and fence cancellation', async () => {
  const pool = createDatabase(), migrations = createMigrationDatabase();
  const route: ModelRoute = { id: 'budget-test', name: 'test', role: 'coding', provider: 'openai', model: 'deepseek-flash', endpoint: 'https://api.deepseek.com', credentialRef: 'CODE_MODEL_API_KEY', revision: 1, probeStatus: 'ready', probeReason: null, probeDigest: null };
  const context = { pool, purpose: 'integration' };
  const projectId = randomUUID(), store = new Store(pool);
  try {
    await migrate(migrations);
    await execute(pool, "DELETE FROM model_calls WHERE budget_id = 'live-pilot'");
    await execute(pool, "DELETE FROM model_budgets WHERE id = 'live-pilot'");
    await execute(pool, "INSERT INTO model_budgets(id, limit_microusd, max_calls) VALUES ('live-pilot', 100000, 10)");
    const reservations = await Promise.allSettled([1,2,3].map(() => reserveCall(context, route, 'a'.repeat(64))));
    const ids = reservations.filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled').map(r => r.value);
    assert.equal(ids.length, 2);
    const settled = { input: 10, output: 5, model: route.model, digest: 'b'.repeat(64), cost: 9 };
    await Promise.all([finishCall(context, ids[0]!, settled, null), finishCall(context, ids[0]!, settled, null)]);
    await finishCall(context, ids[1]!, null, 'timeout');
    const [budget] = await rows<{ committed_microusd: number }>(pool, "SELECT committed_microusd FROM model_budgets WHERE id = 'live-pilot'");
    assert.equal(Number(budget?.committed_microusd), 50009);
    await assert.rejects(reserveCall(context, route, 'c'.repeat(64)), /model_budget_exhausted/);
    const largeContext = { ...context, limits: { maxRequestBytes: 1048576, maxCalls: 12, maxOutputTokens: 16384 } };
    await execute(pool, "UPDATE model_budgets SET limit_microusd = 200000 WHERE id = 'live-pilot'");
    await assert.rejects(reserveCall(largeContext, route, 'e'.repeat(64)), /model_budget_exhausted/);
    await execute(pool, "UPDATE model_budgets SET limit_microusd = 500000 WHERE id = 'live-pilot'");
    const largeCall = await reserveCall(largeContext, route, 'f'.repeat(64));
    const [largeHold] = await rows<{ charged_microusd: number }>(pool, 'SELECT charged_microusd FROM model_calls WHERE id = ?', [largeCall]);
    assert.ok(largeHold!.charged_microusd >= Math.ceil(1048576 * 0.3 + 16384 * 1.2));
    await finishCall(largeContext, largeCall, settled, null);
    const [afterLarge] = await rows<{ committed_microusd: number }>(pool, "SELECT committed_microusd FROM model_budgets WHERE id = 'live-pilot'");
    assert.equal(Number(afterLarge?.committed_microusd), 50018);
    await execute(pool, "UPDATE model_budgets SET limit_microusd = 100000 WHERE id = 'live-pilot'");
    await store.ensureProject(projectId, 'Budget cancellation');
    const receipt = await store.submit(projectId, 'test', randomUUID(), { title: 'Budget cancellation', body: 'Must not call model after cancellation.' });
    const [message] = await rows<WorkMessage>(pool, 'SELECT project_id AS projectId, id AS workItemId, generation, dispatch_seq AS dispatchSeq, stage FROM work_items WHERE run_id = ?', [receipt.runId]);
    const claim = await store.claim(message!, randomUUID()); assert.ok(claim);
    await store.completeIntake(claim);
    const delivery = new DeliveryStore(pool);
    await execute(pool, `INSERT INTO project_execution(project_id, enabled, mode, repository, decision_route, coding_route)
      VALUES (?, TRUE, 'live', ?, 'budget-decision', 'budget-coding')`, [projectId, `budget/${projectId}`]);
    await delivery.awaken(projectId);
    const [work] = await rows<WorkMessage>(pool, "SELECT project_id AS projectId, id AS workItemId, generation, dispatch_seq AS dispatchSeq, stage FROM work_items WHERE run_id = ? AND status = 'queued'", [claim.runId]);
    const waiting = await store.claim(work!, randomUUID()); assert.ok(waiting);
    await delivery.stop(waiting, 'model_budget_exhausted', false, true);
    await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [waiting.workItemId]);
    await delivery.awaken(projectId);
    assert.equal((await store.run(projectId, waiting.runId)).status, 'waiting_model_capacity');
    await execute(pool, "UPDATE model_budgets SET limit_microusd = 150000 WHERE id = 'live-pilot'");
    await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [waiting.workItemId]);
    await Promise.all([delivery.awaken(projectId), delivery.awaken(projectId)]);
    assert.equal((await store.run(projectId, waiting.runId)).status, 'queued');
    const [retryMessage] = await rows<WorkMessage>(pool, 'SELECT project_id AS projectId, id AS workItemId, generation, dispatch_seq AS dispatchSeq, stage FROM work_items WHERE id = ?', [waiting.workItemId]);
    const retry = await store.claim(retryMessage!, randomUUID()); assert.ok(retry);
    const cappedRun = { ...context, claim: retry, limits: { maxRequestBytes: 65536, maxCalls: 3, maxOutputTokens: 4096, maxRunCalls: 0 } };
    await assert.rejects(reserveCall(cappedRun, route, 'f'.repeat(64)), /run_model_call_limit/);
    await execute(pool, "UPDATE model_budgets SET max_calls = NULL, limit_microusd = NULL WHERE id = 'live-pilot'");
    const unlimitedCall = await reserveCall(cappedRun, route, 'f'.repeat(64));
    await finishCall(cappedRun, unlimitedCall, settled, null);
    await execute(pool, "UPDATE model_budgets SET max_calls = 10, limit_microusd = 150000 WHERE id = 'live-pilot'");
    const snapshot: ConfigurationSnapshot = { values: { ...configurationDefaults, runtime: { ...configurationDefaults.runtime, maxRunModelCalls: null } },
      revisions: Object.fromEntries(configurationKeys.map(key => [key, { source: 'system', revision: 1 }])) as ConfigurationSnapshot['revisions'], digest: 'test' };
    const uncapped = await reserveCall({ ...cappedRun, configuration: snapshot }, route, '9'.repeat(64));
    await finishCall({ ...cappedRun, configuration: snapshot }, uncapped, settled, null);
    await delivery.stop(retry, 'run_model_call_limit', false, true);
    await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [retry.workItemId]);
    await delivery.awaken(projectId);
    assert.equal((await store.run(projectId, retry.runId)).status, 'waiting_model_capacity');
    await store.cancel(projectId, claim.runId);
    await assert.rejects(reserveCall({ ...context, claim }, route, 'd'.repeat(64)), /lease_lost/);
  } finally {
    await execute(pool, "DELETE FROM model_calls WHERE budget_id = 'live-pilot'");
    await execute(pool, "DELETE FROM model_budgets WHERE id = 'live-pilot'");
    for (const table of ['project_execution', 'audit_events', 'outbox_events', 'attempts', 'work_items', 'unit_runs', 'unit_sources', 'submissions', 'change_units', 'configuration_audit']) await execute(pool, `DELETE FROM ${table} WHERE project_id = ?`, [projectId]);
    await execute(pool, 'DELETE FROM projects WHERE id = ?', [projectId]);
    await pool.end(); await migrations.end();
  }
});

test('decision requests reuse receipts and never resample uncertain results', async suite => {
  const { decisionRequest } = await import('../../packages/delivery/src/live-models.js');
  const pool = createDatabase(), migrations = createMigrationDatabase(), store = new Store(pool);
  const delivery = new DeliveryStore(pool), projectId = randomUUID();
  const route: ModelRoute = { id: 'journal-test', name: 'test', role: 'decision', provider: 'typesafe', model: 'jev-1.14.0', endpoint: 'https://api.typesafe.ai',
    credentialRef: 'TYPESAFE_API_KEY', revision: 1, probeStatus: 'ready', probeReason: null, probeDigest: null };
  const signal = new AbortController().signal;
  const response = (matches = 0.1) => ({ model: 'jev-1.14.0', usage: { input_tokens: 100, output_tokens: 0 },
    answers: { matches: { type: 'noul', noul: matches }, dangerous: { type: 'noul', noul: 0 } } });
  async function context() {
    const receipt = await store.submit(projectId, 'test', randomUUID(), { title: 'Decision journal', body: 'Identical gate inputs must not be resampled.' });
    const next = async () => {
      const [message] = await rows<WorkMessage>(pool, 'SELECT project_id AS projectId,id AS workItemId,generation,dispatch_seq AS dispatchSeq,stage FROM work_items WHERE run_id = ? AND status = ?', [receipt.runId, 'queued']);
      const claim = await store.claim(message!, randomUUID()); assert.ok(claim); return claim;
    };
    await store.completeIntake(await next()); await delivery.awaken(projectId);
    return { pool, purpose: 'relations', claim: await next() };
  }
  try {
    await migrate(migrations); await store.ensureProject(projectId, 'Decision journal');
    await execute(pool, "INSERT INTO model_budgets(id,limit_microusd,max_calls) VALUES ('live-pilot',10000000,100)");
    await execute(pool, "INSERT INTO project_execution(project_id,enabled,mode,repository,decision_route,coding_route) VALUES (?,TRUE,'live','fixture/journal','journal-test','coding-test')", [projectId]);
    await suite.test('a denied response is replayed across attempts and runs without a second charge', async () => {
      let calls = 0;
      const exchange = async () => response(++calls === 1 ? 0.1 : 0.99);
      const first = await decisionRequest(route, { state: { issue: 'same', plan: 'same' } }, await context(), signal, 'test_v1', 'a'.repeat(64), exchange);
      const second = await decisionRequest(route, { state: { plan: 'same', issue: 'same' } }, await context(), signal, 'test_v1', 'a'.repeat(64), exchange);
      assert.equal(calls, 1);
      assert.deepEqual(second.result, first.result); assert.equal(second.receipt.reused, true);
      const [count] = await rows<{ count: string }>(pool, 'SELECT COUNT(*) AS count FROM model_calls WHERE project_id = ?', [projectId]);
      assert.equal(Number(count?.count), 1);
    });
    await suite.test('concurrent equal inputs allow only one external request', async () => {
      const firstContext = await context(), secondContext = await context();
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; }), barrier = new Promise<void>(resolve => { release = resolve; });
      let calls = 0;
      const exchange = async () => { calls++; entered(); if (calls === 1) await barrier; return response(); };
      const first = decisionRequest(route, { state: 'concurrent' }, firstContext, signal, 'test_v1', 'b'.repeat(64), exchange);
      try {
        await started;
        const pending = await decisionRequest(route, { state: 'concurrent' }, secondContext, signal, 'test_v1', 'b'.repeat(64), exchange).catch(error => error);
        assert.equal(pending.message, 'decision_outcome_unknown');
        await delivery.stop(secondContext.claim, pending.message, false, true, { decisionId: pending.decisionId });
        await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [secondContext.claim.workItemId]);
        await delivery.awaken(projectId);
        assert.equal((await store.run(projectId, secondContext.claim.runId)).status, 'waiting_model_capacity');
        release(); await first;
        await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [secondContext.claim.workItemId]);
        await delivery.awaken(projectId);
        assert.equal((await store.run(projectId, secondContext.claim.runId)).status, 'queued');
        const [message] = await rows<WorkMessage>(pool, 'SELECT project_id AS projectId,id AS workItemId,generation,dispatch_seq AS dispatchSeq,stage FROM work_items WHERE id = ?', [secondContext.claim.workItemId]);
        const claim = await store.claim(message!, randomUUID()); assert.ok(claim);
        const replay = await decisionRequest(route, { state: 'concurrent' }, { ...secondContext, claim }, signal, 'test_v1', 'b'.repeat(64), exchange);
        assert.equal(replay.receipt.reused, true);
      } finally { release(); await first; }
      assert.equal(calls, 1);
    });
    await suite.test('unknown results retain their reservation and cannot be sampled again', async () => {
      const ctx = await context(); let calls = 0;
      const exchange = async () => { calls++; throw new Error('simulated_disconnect'); };
      await assert.rejects(decisionRequest(route, { state: 'unknown' }, ctx, signal, 'test_v1', 'c'.repeat(64), exchange), /decision_outcome_unknown/);
      await assert.rejects(decisionRequest(route, { state: 'unknown' }, ctx, signal, 'test_v1', 'c'.repeat(64), exchange), /decision_outcome_unknown/);
      assert.equal(calls, 1);
      const [call] = await rows<{ status: string; charged_microusd: number }>(pool, 'SELECT status,charged_microusd FROM model_calls WHERE run_id = ?', [ctx.claim.runId]);
      assert.equal(call?.status, 'unknown'); assert.equal(call?.charged_microusd, 50000);
    });
    await suite.test('an unknown planning decision yields scope and resumes only with its original receipt and free scope', async () => {
      const { decisionDigest } = await import('../../packages/store/src/decision-journal.js');
      const holder = await context(), successor = await context(), config = (await delivery.config(projectId))!;
      const resource = 'fixture/journal:calc.go', scope = [resource], input = { state: 'planning-scope' }, legacyDigest = '9'.repeat(64);
      assert.equal(await delivery.start(holder.claim, config, scope, { scope }), true);
      assert.equal(await delivery.advance(holder.claim, 'planning', { scope }, {}), true);
      const [message] = await rows<WorkMessage>(pool, `SELECT project_id AS projectId, id AS workItemId, generation, dispatch_seq AS dispatchSeq, stage
        FROM work_items WHERE run_id = ? AND stage = 'planning'`, [holder.claim.runId]);
      const claim = await store.claim(message!, randomUUID()); assert.ok(claim);
      let calls = 0;
      const exchange = async () => { calls++; throw new Error('simulated_disconnect'); };
      await assert.rejects(decisionRequest(route, input, { ...holder, claim }, signal, 'test_v1', legacyDigest, exchange),
        (error: Error & { decisionId?: string }) => error.message === 'decision_outcome_unknown' && !!error.decisionId);
      const [decision] = await rows<{ id: string }>(pool, 'SELECT id FROM decision_journal WHERE run_id = ?', [claim.runId]);
      assert.ok(decision);
      await delivery.stop(claim, 'decision_outcome_unknown', false, true, { decisionId: decision.id });
      assert.equal(await delivery.start(successor.claim, config, scope, { scope }), false);
      const makeDue = () => execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [claim.workItemId]);
      await makeDue();
      await Promise.all([delivery.awaken(projectId), delivery.awaken(projectId)]);
      assert.equal(await delivery.start(successor.claim, config, scope, { scope }), true);
      assert.equal((await store.run(projectId, claim.runId)).reason, 'decision_outcome_unknown');
      assert.equal(await delivery.renew(claim), false);
      assert.equal((await store.events(projectId, '0')).filter(event => event.runId === claim.runId
        && event.data.outcome === 'unknown_decision_scope_released').length, 1);

      const original = response();
      await execute(pool, "UPDATE decision_journal SET status = 'completed', response = ?, response_digest = ? WHERE id = ?",
        [JSON.stringify(original), decisionDigest(original), decision.id]);
      await makeDue(); await delivery.awaken(projectId);
      assert.equal((await store.run(projectId, claim.runId)).reason, 'decision_outcome_unknown');
      assert.equal(await delivery.advance(successor.claim, null, { scope }, { outcome: 'internally_verified' }), true);
      await makeDue(); await delivery.awaken(projectId);
      const [queued] = await rows<WorkMessage>(pool, `SELECT project_id AS projectId, id AS workItemId, generation, dispatch_seq AS dispatchSeq, stage
        FROM work_items WHERE id = ? AND status = 'queued'`, [claim.workItemId]);
      assert.ok(queued);
      const resumed = await store.claim(queued, randomUUID()); assert.ok(resumed);
      assert.equal(resumed.generation, claim.generation + 1);
      const [owner] = await rows<{ run_id: string }>(pool, 'SELECT run_id FROM scope_claims WHERE project_id = ? AND resource = ?', [projectId, resource]);
      assert.equal(owner?.run_id, claim.runId);
      const replay = await decisionRequest(route, input, { ...holder, claim: resumed }, signal, 'test_v1', legacyDigest, exchange);
      assert.equal(replay.receipt.reused, true);
      assert.equal(calls, 1);
    });
    await suite.test('a post-merge audit can yield source scope only after external actions are confirmed', async () => {
      const holder = await context(), config = (await delivery.config(projectId))!;
      const resource = 'fixture/journal:release.go', scope = [resource];
      const mergeSha = 'a'.repeat(40), headSha = 'b'.repeat(40), grant = 'c'.repeat(64);
      const data = { scope, integration: { merged: true, mergeSha } };
      const next = async () => {
        const [message] = await rows<WorkMessage>(pool, `SELECT project_id AS projectId, id AS workItemId, generation, dispatch_seq AS dispatchSeq, stage
          FROM work_items WHERE run_id = ? AND status = 'queued'`, [holder.claim.runId]);
        assert.ok(message);
        const claim = await store.claim(message, randomUUID()); assert.ok(claim); return claim;
      };
      assert.equal(await delivery.start(holder.claim, config, scope, { scope }), true);
      assert.equal(await delivery.advance(holder.claim, 'publishing', { scope }, {}), true);
      const publishing = await next();
      await delivery.action(publishing, grant, `autoship/${publishing.runId}`, headSha);
      await delivery.confirmAction(publishing, 99, 'https://github.com/fixture/journal/pull/99');
      assert.equal(await delivery.advance(publishing, 'observing', data, {}), true);
      const claim = await next();
      await delivery.followupAction(claim, 'merge', grant, mergeSha);
      const error = await decisionRequest(route, { state: 'release-audit' }, { ...holder, claim }, signal, 'test_v1', '6'.repeat(64), async () => {
        throw new Error('simulated_disconnect');
      }).catch((error: unknown) => error);
      assert.ok(error instanceof Error && 'decisionId' in error && typeof error.decisionId === 'string');
      await delivery.recordEvent(claim, 'stage.progress', { outcome: 'workflow_audit_interrupted', boundary: 'before_release', decisionId: error.decisionId });
      await delivery.stop(claim, 'decision_outcome_unknown', false, true, { decisionId: error.decisionId });
      await delivery.awaken(projectId);
      const held = () => rows(pool, 'SELECT run_id FROM scope_claims WHERE project_id = ? AND resource = ?', [projectId, resource]);
      assert.equal((await held()).length, 1);
      await execute(pool, "UPDATE followup_actions SET status = 'confirmed' WHERE project_id = ? AND run_id = ? AND kind = 'merge'", [projectId, claim.runId]);
      await delivery.awaken(projectId);
      assert.equal((await held()).length, 0);
      assert.equal((await store.run(projectId, claim.runId)).reason, 'decision_outcome_unknown');
      assert.equal(await delivery.renew(claim), false);
    });
    await suite.test('route aliases, revision changes and damaged stored responses cannot enable resampling', async () => {
      const ctx = await context(); const exchange = async () => { assert.fail('must not call model'); return response(); };
      const body = { state: { issue: 'same', plan: 'same' } };
      for (const changed of [{ ...route, id: 'alias' }, { ...route, revision: 2 }]) {
        await assert.rejects(decisionRequest(changed, body, ctx, signal, 'test_v1', 'a'.repeat(64), exchange), /decision_route_changed/);
      }
      const { decisionDigest } = await import('../../packages/store/src/decision-journal.js');
      await execute(pool, "UPDATE decision_journal SET response_digest = ? WHERE project_id = ? AND request_digest = ?", ['f'.repeat(64), projectId, decisionDigest(body)]);
      await assert.rejects(decisionRequest(route, body, ctx, signal, 'test_v1', 'a'.repeat(64), exchange), /decision_response_unavailable/);
    });
    await suite.test('budget rejection rolls back the decision placeholder and allows a later funded request', async () => {
      const ctx = await context(); let calls = 0;
      const exchange = async () => { calls++; return response(); };
      await execute(pool, "UPDATE model_budgets SET limit_microusd = committed_microusd WHERE id = 'live-pilot'");
      await assert.rejects(decisionRequest(route, { state: 'funded' }, ctx, signal, 'test_v1', 'd'.repeat(64), exchange), /model_budget_exhausted/);
      const [count] = await rows<{ count: string }>(pool, 'SELECT COUNT(*) AS count FROM decision_journal WHERE run_id = ?', [ctx.claim.runId]);
      assert.equal(Number(count?.count), 0); assert.equal(calls, 0);
      await execute(pool, "UPDATE model_budgets SET limit_microusd = 10000000 WHERE id = 'live-pilot'");
      await decisionRequest(route, { state: 'funded' }, ctx, signal, 'test_v1', 'd'.repeat(64), exchange);
      assert.equal(calls, 1);
    });
    await suite.test('a cancelled attempt settles usage but cannot publish a decision or permit another sample', async () => {
      const ctx = await context(); let calls = 0;
      const exchange = async () => { calls++; await store.cancel(projectId, ctx.claim.runId); return response(); };
      await assert.rejects(decisionRequest(route, { state: 'cancelled' }, ctx, signal, 'test_v1', 'e'.repeat(64), exchange), /lease_lost/);
      const [stored] = await rows<{ status: string; response: unknown }>(pool, 'SELECT status,response FROM decision_journal WHERE run_id = ?', [ctx.claim.runId]);
      assert.equal(stored?.status, 'reserved'); assert.equal(stored?.response, null);
      const [call] = await rows<{ status: string; input_tokens: number }>(pool, 'SELECT status,input_tokens FROM model_calls WHERE run_id = ?', [ctx.claim.runId]);
      assert.equal(call?.status, 'completed'); assert.equal(call?.input_tokens, 100);
      await assert.rejects(decisionRequest(route, { state: 'cancelled' }, await context(), signal, 'test_v1', 'e'.repeat(64), exchange), /decision_outcome_unknown/);
      assert.equal(calls, 1);
    });
    await suite.test('a reserved crash window stays fenced after expiry and receipt ownership cannot be forged', async () => {
      const { decisionDigest, reserveDecision, settleDecision } = await import('../../packages/store/src/decision-journal.js');
      const ctx = await context(), body = { state: 'crash-window' };
      const reservation = await reserveDecision(ctx, route, 'test_v1', decisionDigest(body), '8'.repeat(64));
      const result = response(), settlement = { input: 100, output: 0, model: result.model, digest: decisionDigest(result), cost: 5 };
      await assert.rejects(settleDecision({ ...ctx, claim: { ...ctx.claim, owner: randomUUID() } }, reservation, result, settlement, null), /decision_receipt_mismatch/);
      await assert.rejects(settleDecision(ctx, { ...reservation, callId: randomUUID() }, result, settlement, null), /decision_receipt_mismatch/);
      await execute(pool, 'UPDATE work_items SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?', [ctx.claim.workItemId]);
      assert.equal(await settleDecision(ctx, reservation, result, settlement, null), false);
      let calls = 0;
      await assert.rejects(decisionRequest(route, body, await context(), signal, 'test_v1', '8'.repeat(64), async () => { calls++; return result; }), /decision_outcome_unknown/);
      assert.equal(calls, 0);
    });
    await suite.test('completed decision receipts are immutable and idempotent', async () => {
      const { decisionDigest, reserveDecision, settleDecision } = await import('../../packages/store/src/decision-journal.js');
      const ctx = await context();
      const reservation = await reserveDecision(ctx, route, 'test_v1', decisionDigest({ state: 'immutable' }), '7'.repeat(64));
      const result = response(), settlement = { input: 100, output: 0, model: result.model, digest: decisionDigest(result), cost: 5 };
      assert.equal(await settleDecision(ctx, reservation, result, settlement, null), true);
      assert.equal(await settleDecision(ctx, reservation, result, settlement, null), true);
      assert.equal(await settleDecision(ctx, reservation, response(0.99), settlement, null), false);
      assert.equal(await settleDecision(ctx, reservation, null, null, 'late_error'), false);
      const replay = await reserveDecision(ctx, route, 'test_v1', decisionDigest({ state: 'immutable' }), '7'.repeat(64));
      assert.equal(replay.status, 'completed');
      if (replay.status === 'completed') assert.deepEqual(replay.response, result);
    });
    await suite.test('legacy direct and nested evidence is not silently resampled after migration', async () => {
      for (const nested of [false, true]) {
        const ctx = await context(), legacy = { policy: `legacy_${nested}`, inputDigest: '9'.repeat(64), answers: response().answers };
        await execute(pool, 'INSERT INTO stage_evidence(id,project_id,run_id,stage,generation,evidence) VALUES (?,?,?,?,?,?)',
          [randomUUID(), projectId, ctx.claim.runId, ctx.claim.stage, ctx.claim.generation, JSON.stringify(nested ? { decision: legacy } : legacy)]);
        const exchange = async () => { assert.fail('legacy decision must be reconciled'); return response(); };
        await assert.rejects(decisionRequest(route, { state: `legacy_${nested}` }, ctx, signal, legacy.policy, legacy.inputDigest, exchange), /decision_legacy_evidence_requires_reconciliation/);
      }
    });
  } finally {
    const [journal] = await rows(pool, "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'decision_journal'");
    if (journal) await execute(pool, 'DELETE FROM decision_journal WHERE project_id = ?', [projectId]);
    await execute(pool, 'DELETE FROM model_calls WHERE project_id = ?', [projectId]);
    await execute(pool, "DELETE FROM model_budgets WHERE id = 'live-pilot'");
    for (const table of ['stage_evidence','scope_claims','followup_actions','external_actions','delivery_runs','project_execution','audit_events','outbox_events','attempts','work_items','unit_runs','unit_sources','submissions','change_units','configuration_audit']) await execute(pool, `DELETE FROM ${table} WHERE project_id = ?`, [projectId]);
    await execute(pool, 'DELETE FROM projects WHERE id = ?', [projectId]);
    await pool.end(); await migrations.end();
  }
});
