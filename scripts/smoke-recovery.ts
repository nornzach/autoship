import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createPipeline } from '../apps/supervisor/src/pipeline.js';
import { configurationDefaults, configurationKeys } from '../packages/contracts/src/configuration.js';
import type { ConfigurationSnapshot } from '../packages/contracts/src/configuration.js';
import type { DeliveryData, ModelRoute } from '../packages/contracts/src/delivery.js';
import type { RepositoryProfile } from '../packages/contracts/src/profile.js';
import type { WorkMessage } from '../packages/contracts/src/index.js';
import { digest } from '../packages/delivery/src/models.js';
import { isolationProbe, verifyGeneralStep } from '../packages/delivery/src/sandbox.js';
import { createDatabase, createMigrationDatabase, execute, rows } from '../packages/store/src/db.js';
import { decisionDigest } from '../packages/store/src/decision-journal.js';
import { DeliveryStore } from '../packages/store/src/delivery-store.js';
import { migrate } from '../packages/store/src/migrate.js';
import { RunRecoveryStore } from '../packages/store/src/run-recovery.js';
import { Store } from '../packages/store/src/store.js';
import type { Claim } from '../packages/store/src/store.js';

if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '')
  || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')) throw new Error('dedicated_test_environment_required');
const image = process.argv[2];
if (!image || !/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('pinned_verification_image_argument_required');
const pool = createDatabase(), migrations = createMigrationDatabase();
const store = new Store(pool), delivery = new DeliveryStore(pool), recovery = new RunRecoveryStore(pool);
const originalFetch = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error('unexpected_external_request_in_recovery_smoke'); };
const pipeline = createPipeline({ store, delivery, github: async () => { throw new Error('credential_not_found'); } });

async function withLease(claim: Claim, operation: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const stop = new AbortController();
  const timer = setInterval(() => {
    void delivery.renew(claim).then(valid => { if (!valid) stop.abort(new Error('lease_lost')); }).catch(error => stop.abort(error));
  }, 5000);
  try { await operation(stop.signal); } finally { clearInterval(timer); }
}

async function scenario(candidatePasses: boolean): Promise<void> {
  const projectId = randomUUID(), suffix = projectId.slice(0, 8), repository = `synthetic-recovery/${suffix}`;
  let runId = '';
  const source = { 'go.mod': 'module recoveryfixture\n\ngo 1.23\n',
    'main.go': 'package main\n\nfunc sum(a, b int) int { return a - b }\n',
    'main_test.go': 'package main\nimport "testing"\nfunc TestExistingZero(t *testing.T) { if sum(2, 0) != 2 { t.Fatal("zero operand changed") } }\n' };
  const acceptance = 'package main\nimport "testing"\nfunc TestRecoverySum(t *testing.T) { if sum(2, 3) != 5 { t.Fatal("expected sum 5") } }\n';
  const profile: RepositoryProfile = { version: 1, adapter: 'general', repository, baseBranch: 'main', visibility: 'private', language: 'go',
    snapshot: { include: ['**/*.go', 'go.mod'], exclude: [], maxFiles: 20, maxFileBytes: 65536, maxTotalBytes: 1048576 },
    context: { files: ['main.go', 'go.mod'], maxBytes: 262144 }, scope: { editable: ['main.go'], maxFiles: 1, maxFileBytes: 65536 },
    sourcePolicy: { kind: 'go-ast', module: 'recoveryfixture', allowedImports: ['testing'] },
    verification: { image: image!, memory: '1g', cpus: '2', pids: 128, timeoutMs: 180000, tmpfsExec: true,
      regression: [{ name: 'regression', argv: ['test', '-count=1', './...'] }], baselineRegression: true,
      acceptance: { kind: 'go-test', mountPath: 'acceptance_test.go', packageDir: '.', testPrefix: 'TestRecovery', argv: ['test', '-run', '^TestRecovery', '-count=1', '.'] } },
    agent: { contextWindow: 16000, maxRequestBytes: 1048576, maxOutputTokens: 4096 }, ci: null,
    integration: { merge: 'disabled', method: 'squash' }, notify: { issueComment: false } };
  const values = structuredClone(configurationDefaults); values['ai.gates'].maxRepairs = 0;
  const configuration: ConfigurationSnapshot = { values, revisions: Object.fromEntries(configurationKeys.map(key => [key, { source: 'system', revision: 1 }])) as ConfigurationSnapshot['revisions'], digest: '' };
  configuration.digest = decisionDigest({ values, revisions: configuration.revisions });
  const routes: ModelRoute[] = (['decision', 'coding'] as const).map(role => ({ id: `synthetic-${role}`, name: 'Synthetic control-flow fixture',
    role, provider: role === 'decision' ? 'typesafe' : 'openai', model: 'not-called', endpoint: 'https://example.invalid', credentialRef: 'not-used',
    revision: 1, probeStatus: 'ready', probeReason: 'synthetic_fixture_not_a_probe', probeDigest: null }));
  const blobShas = Object.fromEntries(Object.entries(source).map(([path, content]) => [path,
    createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex')]));
  const decision = { mode: 'live', model: 'synthetic-judgment-not-a-model-call', policy: 'general_configured_change_v1',
    inputDigest: digest({ fixture: suffix }), answers: { matches: { type: 'noul', noul: .75 }, dangerous: { type: 'noul', noul: .03 } },
    thresholds: { matches: .8, dangerous: .1 }, allowed: false, judgmentPassed: false, gateMode: 'enforce', disposition: 'rejected' };
  let data: DeliveryData = { mode: 'live', configuration, profile, routes, scope: [`${repository}:main.go`], baseSha: 'a'.repeat(40), baseTree: 'b'.repeat(40),
    plan: 'Replace subtraction with addition in main.go.', plannedPaths: ['main.go'],
    decision: { syntheticFixture: true }, planDecision: { syntheticFixture: true },
    acceptance: { path: 'acceptance_test.go', content: acceptance, digest: digest(acceptance), authorRoute: 'synthetic-coding', authorModel: 'synthetic-author', packageDir: '.', tests: ['TestRecoverySum'] },
    snapshotMeta: { files: Object.keys(source).length, totalBytes: Object.values(source).reduce((n, content) => n + Buffer.byteLength(content), 0),
      digest: digest(Object.keys(source).sort().map(path => [path, blobShas[path]])) },
    harness: { agent: 'pi', syntheticFixture: true, executed: false }, repairCount: 0 };
  const next = async () => {
    const [message] = await rows<WorkMessage>(pool, `SELECT project_id AS projectId,id AS workItemId,generation,dispatch_seq AS dispatchSeq,stage
      FROM work_items WHERE run_id=? AND status='queued'`, [runId]);
    assert.ok(message); const claim = await store.claim(message, randomUUID()); assert.ok(claim); return claim;
  };
  try {
    await store.ensureProject(projectId, 'Synthetic gates / real Docker recovery verification');
    await execute(pool, `INSERT INTO project_execution(project_id,enabled,mode,repository,decision_route,coding_route,agent_id)
      VALUES (?,TRUE,'live',?,'synthetic-decision','synthetic-coding','pi')`, [projectId, repository]);
    runId = (await store.submit(projectId, 'synthetic-fixture', randomUUID(), { title: 'Recovery must retain hard verification', body: 'Synthetic model judgments; real Go policy, acceptance and regression. No external repository action.' })).runId;
    await store.completeIntake(await next()); await delivery.awaken(projectId);
    const relation = await next(), config = (await delivery.config(projectId))!;
    assert.equal(await delivery.start(relation, config, data.scope!, data), true);
    assert.equal(await delivery.advance(relation, 'planning', data, { syntheticFixture: true }, { files: source, blobShas }), true);
    const planning = await next();
    await withLease(planning, async signal => {
      const baseline = await verifyGeneralStep(planning, { ...source, 'acceptance_test.go': acceptance }, profile, signal, 'recovery-baseline', 'acceptance');
      assert.equal(baseline.passed, false, baseline.excerpt); assert.equal(baseline.assertionFailure, true, baseline.excerpt);
      const regression = await verifyGeneralStep(planning, source, profile, signal, 'recovery-baseline-regression', 'regression');
      assert.equal(regression.passed, true, regression.excerpt);
      data = { ...data, baseline: { reproduced: true, acceptancePassed: false, regressionPassed: true, outputDigest: baseline.digest, excerpt: baseline.excerpt },
        isolation: await isolationProbe(image!) };
      assert.equal(await delivery.advance(planning, 'coding', data, { syntheticAuthor: true, baseline: data.baseline, testReceipt: baseline.tests, regressionDigest: regression.digest }), true);
    });
    const coding = await next();
    data.edits = [{ path: 'main.go', content: source['main.go'].replace('a - b', candidatePasses ? 'a + b' : 'a - b + 0') }];
    data.artifactDigest = digest(data.edits);
    assert.equal(await delivery.advance(coding, 'verification', data, { syntheticAgent: true, executed: false, artifactDigest: data.artifactDigest }), true);
    const rejected = await next();
    await delivery.stop(rejected, 'live_review_gate_denied', false, true, decision);
    const before = (await delivery.view(projectId, runId)).evidence;
    const option = (await recovery.view(projectId, runId)).exception;
    assert.equal(option.available, true, option.reason ?? 'unavailable');
    const receipt = await recovery.allow(projectId, runId, { requestId: randomUUID(), workItemId: option.workItemId!, generation: option.generation!, binding: option.binding!,
      reason: 'Synthetic human authorization to prove real mechanical validation remains mandatory.' }, randomUUID());
    const resumed = await next();
    await withLease(resumed, signal => pipeline(resumed, signal));
    const result = await store.run(projectId, runId), view = await delivery.view(projectId, runId);
    assert.deepEqual(view.evidence.slice(0, before.length), before);
    assert.equal(networkCalls, 0);
    assert.equal((await rows(pool, 'SELECT id FROM model_calls WHERE run_id=?', [runId])).length, 0);
    assert.equal((await rows(pool, 'SELECT run_id FROM external_actions WHERE run_id=?', [runId])).length, 0);
    if (candidatePasses) {
      assert.equal(result.stage, 'publishing'); assert.equal(result.status, 'queued');
      assert.ok(view.data?.verification);
      assert.equal(view.data.verification.passed, true); assert.equal(view.data.verification.runs, 2);
      assert.equal(view.data.verification.testReceipts?.length, 2);
      assert.equal((view.data.reviewDecision?.operatorException as { id: string }).id, receipt.id);
    } else {
      assert.equal(result.stage, 'verification'); assert.equal(result.status, 'waiting_model_capacity');
      assert.equal(result.reason, 'acceptance_failed'); assert.notEqual(view.data?.verification?.passed, true);
    }
    console.log(JSON.stringify({ scenario: candidatePasses ? 'hard_checks_pass' : 'hard_checks_reject', runId, stage: result.stage, status: result.status,
      synthetic: ['model judgments', 'agent metadata', 'human approval'], actual: ['MySQL state machine', 'Docker isolation', 'Go baseline', 'Go acceptance', 'source policy'],
      verification: view.data?.verification ?? null, modelCalls: 0, githubActions: 0 }));
  } finally {
    if (runId) await store.cancel(projectId, runId);
    for (const table of ['scope_claims', 'snapshot_files', 'stage_evidence', 'delivery_runs', 'project_execution', 'audit_events', 'outbox_events', 'attempts', 'work_items', 'unit_runs', 'unit_sources', 'submissions', 'change_units']) {
      await execute(pool, `DELETE FROM ${table} WHERE project_id=?`, [projectId]);
    }
    await execute(pool, 'DELETE FROM projects WHERE id=?', [projectId]);
  }
}
try {
  await migrate(migrations);
  await scenario(true); await scenario(false);
} finally { globalThis.fetch = originalFetch; await pool.end(); await migrations.end(); }
