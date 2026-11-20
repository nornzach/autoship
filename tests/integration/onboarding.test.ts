import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase, createMigrationDatabase, execute, rows } from '../../packages/store/src/db.js';
import { migrate } from '../../packages/store/src/migrate.js';
import { OnboardingStore, onboardingDigest, onboardingOptions } from '../../packages/store/src/onboarding-store.js';
import { ConfigurationStore, resolveConfiguration } from '../../packages/store/src/configuration-store.js';
import { syncIssues } from '../../apps/supervisor/src/issue-sync.js';
import type { GitHubAdapter } from '../../packages/delivery/src/github.js';
import { inspectRepository, validateRepositoryForOnboarding } from '../../packages/delivery/src/repository-onboarding.js';
import { createCredential } from '../../packages/store/src/credentials.js';
import { executionCapabilities } from '../../packages/store/src/execution-capabilities.js';
import { projectMonitor } from '../../packages/store/src/observability.js';
import type { ProjectCreationInput } from '../../packages/contracts/src/onboarding.js';
import { DeliveryStore } from '../../packages/store/src/delivery-store.js';
import { Store } from '../../packages/store/src/store.js';
import { ExecutorStore } from '../../packages/store/src/executor-store.js';
import type { WorkMessage } from '../../packages/contracts/src/index.js';
import type { ExecutionConfig } from '../../packages/contracts/src/delivery.js';
import type { RuntimeConfiguration } from '../../packages/contracts/src/configuration.js';

if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '')
  || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')) throw new Error('dedicated_test_environment_required');

test('onboarding uses atomic MySQL creation and owned, isolated, non-retrying checks', async suite => {
  const pool = createDatabase(), migrationPool = createMigrationDatabase();
  const suffix = randomUUID().slice(0, 8), prefix = `autoship-test-onboarding-${suffix}`, otherPrefix = `${prefix}-other`;
  const supervisorId = randomUUID();
  const setup = new OnboardingStore(pool, prefix), other = new OnboardingStore(pool, otherPrefix);
  const delivery = new DeliveryStore(pool), store = new Store(pool);
  const credentialId = randomUUID(), replacementId = randomUUID(), modelCredentialId = randomUUID();
  const decisionId = `onboard-decision-${suffix}`, codingId = `onboard-coding-${suffix}`;
  const oldVerify = process.env.AUTOSHIP_VERIFY_IMAGE, oldAgent = process.env.PI_SANDBOX_IMAGE, oldPrefix = process.env.QUEUE_PREFIX;
  process.env.QUEUE_PREFIX = prefix;
  const image = `sha256:${'a'.repeat(64)}`, agentImage = `sha256:${'b'.repeat(64)}`;
  process.env.AUTOSHIP_VERIFY_IMAGE = image; process.env.PI_SANDBOX_IMAGE = agentImage;
  const namePrefix = `Onboarding ${suffix}`;
  const input: ProjectCreationInput = {
    name: namePrefix, githubCredentialId: credentialId, decisionRoute: decisionId, codingRoute: codingId, agentId: 'pi', executorId: 'primary',
    profile: {
      version: 1, adapter: 'general', repository: `onboarding-test/repo-${suffix}`, baseBranch: 'main', visibility: 'private', language: 'go',
      snapshot: { include: ['**/*.go', 'go.mod'], exclude: [], maxFiles: 10, maxFileBytes: 1048576, maxTotalBytes: 1048576 },
      context: { files: ['main.go', 'go.mod'], maxBytes: 262144 }, scope: { editable: ['main.go'], maxFiles: 1, maxFileBytes: 262144 },
      sourcePolicy: { kind: 'go-ast', module: 'test', allowedImports: ['testing'] },
      verification: { image, memory: '1g', cpus: '2', pids: 128, timeoutMs: 180000, tmpfsExec: true,
        regression: [{ name: 'go-test', argv: ['test', '-count=1', './...'] }],
        acceptance: { kind: 'go-test', mountPath: 'zz_autoship_acceptance_test.go', packageDir: '.', testPrefix: 'TestAutoshipAcceptance',
          argv: ['test', '-run', '^TestAutoshipAcceptance', '-count=1', '.'] }, baselineRegression: true },
      agent: { contextWindow: 16000, maxRequestBytes: 1048576, maxOutputTokens: 4096 },
      ci: null, integration: { merge: 'disabled', method: 'squash' }, notify: { issueComment: false },
    },
  };
  // These receipts are database fixtures, never real model/GitHub probe evidence.
  const passBaseline = async (id: string) => {
    const check = await setup.claim(await setup.queueRepository(id)); assert.ok(check);
    assert.equal(await setup.finish(check, 'succeeded', null, { regression: { passed: true }, databaseFixture: true }), true);
  };
  const liveProject = async (name: string) => {
    const project = await setup.createProject(randomUUID(), { ...input, name: `${namePrefix} ${name}`,
      profile: { ...input.profile, repository: `onboarding-test/${name}-${suffix}` } });
    await passBaseline(project.project.id);
    return delivery.select(project.project.id, { ...(await delivery.config(project.project.id))!, enabled: true });
  };
  const relationsClaim = async (id: string) => {
    const receipt = await store.submit(id, 'test', randomUUID(), { title: 'Lifecycle fixture', body: 'Database fencing only.' });
    const claimNext = async () => {
      const [work] = await rows<WorkMessage>(pool, `SELECT project_id AS projectId, id AS workItemId, generation, dispatch_seq AS dispatchSeq, stage
        FROM work_items WHERE run_id = ? AND status = 'queued'`, [receipt.runId]);
      assert.ok(work); const claim = await store.claim(work, randomUUID()); assert.ok(claim); return claim;
    };
    await store.completeIntake(await claimNext()); await delivery.awaken(id);
    return claimNext();
  };
  // Share the existing integration lock with configuration/API fixtures, since
  // runtime is global. Restore every column, not just the configured value.
  const runtimeLock = await pool.getConnection();
  type RuntimeRow = { value_json: RuntimeConfiguration; revision: number; updated_by: string | null; updated_at: Date };
  let savedRuntime: RuntimeRow | undefined;
  const setImages = async (images: Partial<RuntimeConfiguration['images']>) => {
    const current = (await resolveConfiguration(pool)).values.runtime;
    await execute(pool, `UPDATE system_configs SET value_json = ?, revision = revision + 1
      WHERE scope_type = 'system' AND scope_id = 'global' AND config_key = 'runtime'`,
    [JSON.stringify({ ...current, images: { ...current.images, ...images } })]);
  };
  let projectId = '';
  const failureConstraint = `onboarding_fail_${suffix}`;
  let constraintAdded = false;
  try {
    await migrate(migrationPool);
    await execute(pool, `INSERT INTO service_heartbeats(instance_id, service, queue_prefix, last_seen_at)
      VALUES (?, 'supervisor', ?, UTC_TIMESTAMP(6))`, [supervisorId, prefix]);
    const [lock] = await rows<{ acquired: number }>(runtimeLock, "SELECT GET_LOCK('autoship_test_auth_fixture', 60) AS acquired");
    assert.equal(Number(lock?.acquired), 1);
    [savedRuntime] = await rows<RuntimeRow>(pool, `SELECT value_json, revision, updated_by, updated_at
      FROM system_configs WHERE scope_type = 'system' AND scope_id = 'global' AND config_key = 'runtime'`);
    assert.ok(savedRuntime);
    await execute(pool, `UPDATE system_configs SET value_json = ?, revision = revision + 1
      WHERE scope_type = 'system' AND scope_id = 'global' AND config_key = 'runtime'`,
    [JSON.stringify({ ...savedRuntime.value_json, deliveryConcurrency: 3,
      images: { pilot: null, verification: null, pi: null, codex: null, 'claude-code': null } })]);
    await suite.test('runtime consumers use persisted images and capacity, never environment fallbacks', async () => {
      const runtime = (await resolveConfiguration(pool)).values.runtime;
      const oldConcurrency = process.env.DELIVERY_CONCURRENCY;
      process.env.DELIVERY_CONCURRENCY = '99';
      try {
        const options = await onboardingOptions(pool);
        assert.equal(options.verificationImage, null);
        assert.equal(options.verificationImage, runtime.images.verification);
        for (const agent of options.agents) assert.equal(agent.image, runtime.images[agent.id as 'pi' | 'codex' | 'claude-code']);
        const monitor = await projectMonitor(pool, randomUUID(), prefix);
        assert.equal(monitor.capacity.slotsPerSupervisor, runtime.deliveryConcurrency);
      } finally {
        if (oldConcurrency === undefined) delete process.env.DELIVERY_CONCURRENCY; else process.env.DELIVERY_CONCURRENCY = oldConcurrency;
      }
    });
    await suite.test('repository inspection identifies real manifest paths before checking execution availability', async subtest => {
      const directory = await mkdtemp(join(tmpdir(), 'autoship-inspect-'));
      const previousKey = process.env.AUTOSHIP_MASTER_KEY_FILE;
      const keyPath = join(directory, 'key'), fixtureId = randomUUID();
      process.env.AUTOSHIP_MASTER_KEY_FILE = keyPath;
      subtest.after(async () => {
        if (previousKey === undefined) delete process.env.AUTOSHIP_MASTER_KEY_FILE;
        else process.env.AUTOSHIP_MASTER_KEY_FILE = previousKey;
        await execute(pool, 'DELETE FROM credentials WHERE id = ?', [fixtureId]);
        await rm(directory, { recursive: true, force: true });
        await setImages({ verification: null });
      });
      await writeFile(keyPath, Buffer.alloc(32, 5).toString('base64'), { mode: 0o600 });
      const secret = 'synthetic-test-token-not-a-real-secret';
      await createCredential(pool, { name: 'Repository inspection fixture', secret, kind: 'github' }, fixtureId);
      const repository = 'fixture/inspection', baseSha = 'a'.repeat(40), baseTree = 'b'.repeat(40);
      const request = { credentialId: fixtureId, repository };
      let fixtureFiles = { 'apps/web/package.json': '{}', 'vendor/go.mod': 'module vendor' } as Record<string, string>;
      let blobReads = 0;
      subtest.mock.method(globalThis, 'fetch', async (resource: string | URL | Request, init?: RequestInit) => {
        const call = new Request(resource, init), url = new URL(call.url);
        assert.equal(url.origin, 'https://api.github.com');
        assert.equal(call.method, 'GET');
        assert.equal(call.headers.get('Authorization'), `token ${secret}`);
        const entries = Object.entries(fixtureFiles).map(([path, content], index) => ({ path, content, sha: String(index + 1).padStart(40, '0') }));
        const root = '/repos/fixture/inspection';
        if (url.pathname === root) return Response.json({ full_name: repository, private: true, default_branch: 'main' });
        if (url.pathname === '/user') return Response.json({ login: 'fixture-user' });
        if (decodeURIComponent(url.pathname) === `${root}/git/ref/heads/main`) return Response.json({ object: { type: 'commit', sha: baseSha } });
        if (url.pathname === `${root}/git/commits/${baseSha}`) return Response.json({ tree: { sha: baseTree } });
        if (url.pathname === `${root}/git/trees/${baseTree}`) return Response.json({ tree: entries.map(({ path, content, sha }) =>
          ({ path, sha, size: Buffer.byteLength(content), mode: '100644', type: 'blob' })) });
        const blob = entries.find(entry => url.pathname === `${root}/git/blobs/${entry.sha}`);
        assert.ok(blob, `unexpected fixture route: ${url.pathname}`);
        blobReads++;
        return Response.json({ encoding: 'base64', content: Buffer.from(blob.content).toString('base64') });
      });
      const nodeRepository = await inspectRepository(pool, request);
      assert.deepEqual(nodeRepository.toolchains, [{ kind: 'node', manifests: ['apps/web/package.json'] }]);
      assert.deepEqual(nodeRepository.setup, { status: 'blocked', reason: 'repository_toolchain_unsupported' });
      fixtureFiles = { 'go.mod': 'module example.test/check\n\ngo 1.25\n', 'pkg/check/code.go': 'package check\nimport "fmt"\n',
        'web/index.html': '<main>Test</main>', 'ui/theme.css': 'main { color: black; }', '.github/workflows/ci.yml': 'name: CI' };
      const noImage = await inspectRepository(pool, request);
      assert.deepEqual(noImage.setup, { status: 'blocked', reason: 'verification_image_not_ready' });
      assert.equal(blobReads, 0);
      await setImages({ verification: image });
      const goRepository = await inspectRepository(pool, request);
      assert.equal(goRepository.baseSha, baseSha);
      assert.equal(goRepository.setup.status, 'available');
      const profile = goRepository.setup.profile;
      assert.equal(profile.sourcePolicy.module, 'example.test/check');
      assert.deepEqual(profile.scope.editable, ['**']);
      assert.ok(goRepository.paths.some(file => file.path === 'web/index.html' && file.editable));
      assert.ok(goRepository.paths.some(file => file.path === 'ui/theme.css' && file.editable));
      const ciEntry = goRepository.paths.find(file => file.path === '.github/workflows/ci.yml');
      assert.ok(ciEntry && !ciEntry.editable);
      assert.equal(profile.verification.acceptance.packageDir, 'pkg/check');
      assert.equal(profile.verification.acceptance.mountPath, 'pkg/check/zz_autoship_acceptance_test.go');
      assert.equal(profile.ci, null);
      await validateRepositoryForOnboarding(pool, fixtureId, profile);

      fixtureFiles['web/package.json'] = '{}';
      assert.deepEqual((await inspectRepository(pool, request)).setup, { status: 'blocked', reason: 'repository_toolchain_mixed' });
      await assert.rejects(validateRepositoryForOnboarding(pool, fixtureId, profile), /repository_toolchain_mixed/);
      delete fixtureFiles['web/package.json'];
      fixtureFiles['nested/go.mod'] = 'module nested';
      assert.deepEqual((await inspectRepository(pool, request)).setup, { status: 'blocked', reason: 'repository_go_workspace_unsupported' });
    });
    await setImages({ verification: image, pi: agentImage });
    // Invalid ciphertext is deliberately never decrypted: these tests cover
    // database identity/transactions, not a fake GitHub or encryption probe.
    for (const [id, kind] of [[credentialId, 'github'], [replacementId, 'github'], [modelCredentialId, 'deepseek']]) {
      await execute(pool, `INSERT INTO credentials(id, name, kind, ciphertext, iv, tag, masked)
        VALUES (?, 'onboarding test reference', ?, ?, ?, ?, '****')`,
      [id!, kind!, Buffer.from([1]), Buffer.alloc(12), Buffer.alloc(16)]);
    }
    for (const [id, role, provider] of [[decisionId, 'decision', 'typesafe'], [codingId, 'coding', 'openai']]) {
      await execute(pool, `INSERT INTO model_routes(id, name, role, provider, model, endpoint, probe_status)
        VALUES (?, ?, ?, ?, 'database-test-only', 'https://example.invalid', 'not_probed')`, [id!, id!, role!, provider!]);
    }
    await suite.test('concurrent identical requests create exactly one paused project and replay canonical payloads', async () => {
      const key = randomUUID();
      const receipts = await Promise.all(Array.from({ length: 4 }, () => setup.createProject(key, input)));
      projectId = receipts[0]!.project.id;
      assert.equal(new Set(receipts.map(receipt => receipt.project.id)).size, 1);
      assert.equal(receipts.filter(receipt => !receipt.replayed).length, 1);
      const reordered = Object.fromEntries(Object.entries(input).reverse()) as unknown as ProjectCreationInput;
      assert.deepEqual(await setup.replayProject(key.toUpperCase(), reordered), { project: { id: projectId, name: input.name }, replayed: true });
      await assert.rejects(setup.createProject(key, { ...input, name: `${namePrefix} changed` }), /idempotency_key_conflict/);
      const [execution] = await rows<{ enabled: number; mode: string; github_credential_id: string }>(pool, 'SELECT enabled, mode, github_credential_id FROM project_execution WHERE project_id = ?', [projectId]);
      assert.equal(Number(execution!.enabled), 0); assert.equal(execution!.mode, 'live'); assert.equal(execution!.github_credential_id, credentialId);
      const [profile] = await rows<{ profile: unknown }>(pool, 'SELECT profile FROM repository_profiles WHERE project_id = ?', [projectId]);
      assert.equal(onboardingDigest(profile!.profile), onboardingDigest(input.profile));
      const [audit] = await rows<{ n: number }>(pool, "SELECT COUNT(*) AS n FROM configuration_audit WHERE project_id = ? AND kind = 'project.created'", [projectId]);
      assert.equal(Number(audit!.n), 1);
      const [calls] = await rows<{ n: number }>(pool, 'SELECT COUNT(*) AS n FROM model_calls WHERE project_id = ?', [projectId]);
      assert.equal(Number(calls!.n), 0);
    });
    await suite.test('duplicate repository and late audit failure roll back project, profile, execution and request mapping', async () => {
      const duplicateKey = randomUUID();
      await assert.rejects(setup.createProject(duplicateKey, { ...input, name: `${namePrefix} duplicate` }), /repository_already_exists/);
      assert.equal(await setup.replayProject(duplicateKey, { ...input, name: `${namePrefix} duplicate` }), null);
      const failedKey = randomUUID(), failedInput = { ...input, name: `${namePrefix} failure`,
        profile: { ...input.profile, repository: `onboarding-test/failure-${suffix}` } };
      await pool.query(`ALTER TABLE configuration_audit ADD CONSTRAINT ${failureConstraint}
        CHECK (kind <> 'project.created' OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(data, '$.profileDigest')), '') <> '${onboardingDigest(failedInput.profile)}')`);
      constraintAdded = true;
      try { await assert.rejects(setup.createProject(failedKey, failedInput), new RegExp(failureConstraint)); }
      finally { await pool.query(`ALTER TABLE configuration_audit DROP CHECK ${failureConstraint}`); constraintAdded = false; }
      assert.equal(await setup.replayProject(failedKey, failedInput), null);
      const [orphans] = await rows<{ n: number }>(pool, 'SELECT COUNT(*) AS n FROM projects WHERE name IN (?, ?)', [`${namePrefix} failure`, `${namePrefix} duplicate`]);
      assert.equal(Number(orphans!.n), 0);
      const recovered = await setup.createProject(failedKey, failedInput);
      assert.equal(recovered.replayed, false);
    });
    await suite.test('active clicks deduplicate and concurrent claimers cannot share or steal ownership', async () => {
      await execute(pool, "UPDATE model_routes SET probe_status = 'ready' WHERE id = ?", [codingId]);
      const ids = await Promise.all(Array.from({ length: 4 }, () => setup.queueHarness(codingId, 'pi')));
      assert.equal(new Set(ids).size, 1);
      const claims = await Promise.all(Array.from({ length: 4 }, () => setup.claim(ids[0]!)));
      const owned = claims.filter(claim => claim !== null);
      assert.equal(owned.length, 1);
      const claim = owned[0]!;
      assert.equal(claim.request.kind, 'harness');
      if (claim.request.kind === 'harness') {
        assert.equal(claim.request.route.id, codingId); assert.equal(claim.request.route.revision, 1);
        assert.equal(claim.request.agentImage, agentImage); assert.equal(claim.request.verificationImage, image);
      }
      assert.equal(await setup.finish({ ...claim, owner: randomUUID() }, 'failed', 'wrong_owner', null), false);
      assert.equal((await setup.get(claim.id))!.status, 'running');
      assert.equal(await setup.finish(claim, 'failed', 'test_completed_without_external_execution', null), true);
      assert.equal(await setup.finish(claim, 'succeeded', null, {}), false);
      const repositoryIds = await Promise.all([setup.queueRepository(projectId), setup.queueRepository(projectId)]);
      assert.equal(repositoryIds[0], repositoryIds[1]);
      const repository = await setup.claim(repositoryIds[0]!); assert.ok(repository);
      assert.equal(repository.request.kind, 'repository');
      if (repository.request.kind === 'repository') assert.equal(repository.request.profileDigest, onboardingDigest(input.profile));
      await setup.finish(repository, 'failed', 'test_completed_without_external_execution', null);
    });
    await suite.test('queue prefixes isolate active identities, queries, claims and result writes', async () => {
      const first = await setup.queueHarness(codingId, 'pi'), second = await other.queueHarness(codingId, 'pi');
      assert.notEqual(first, second);
      assert.equal(await setup.get(second), null); assert.equal(await other.get(first), null);
      assert.equal(await setup.claim(second), null); assert.equal(await other.claim(first), null);
      assert.ok(!(await setup.list()).some(check => check.id === second));
      const owned = await other.claim(second); assert.ok(owned);
      assert.equal(await setup.finish(owned, 'failed', 'wrong_queue', null), false);
      assert.equal(await other.finish(owned, 'failed', 'test_completed_without_external_execution', null), true);
      const primary = await setup.claim(first); assert.ok(primary);
      await setup.finish(primary, 'failed', 'test_completed_without_external_execution', null);
    });
    await suite.test('expired running checks fail permanently without requeue, old-owner writes or model charges', async () => {
      const id = await setup.queueHarness(codingId, 'pi'), owned = await setup.claim(id); assert.ok(owned);
      await execute(pool, 'UPDATE setup_checks SET started_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 11 MINUTE), expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE) WHERE id = ?', [id]);
      assert.equal(await setup.claim(), null);
      assert.equal(await setup.claim(id), null);
      const expired = await setup.get(id);
      assert.equal(expired!.status, 'failed'); assert.equal(expired!.reason, 'probe_interrupted');
      assert.equal(await setup.finish(owned, 'succeeded', null, {}), false);
      const [calls] = await rows<{ n: number }>(pool, 'SELECT COUNT(*) AS n FROM model_calls WHERE route_id = ?', [codingId]);
      assert.equal(Number(calls!.n), 0);
      const [probes] = await rows<{ n: number }>(pool, 'SELECT COUNT(*) AS n FROM harness_probes WHERE route_id = ?', [codingId]);
      assert.equal(Number(probes!.n), 0);
      assert.equal((await setup.get(id))!.reason, 'probe_interrupted');
    });
    await execute(pool, "UPDATE model_routes SET probe_status = 'ready' WHERE id IN (?, ?)", [decisionId, codingId]);
    const harness = await setup.claim(await setup.queueHarness(codingId, 'pi')); assert.ok(harness);
    assert.equal(await setup.finish(harness, 'succeeded', null, { databaseFixture: true }), true);
    await suite.test('a control-only supervisor cannot advertise or start primary execution', async () => {
      const previous = process.env.AUTOSHIP_LOCAL_EXECUTION;
      process.env.AUTOSHIP_LOCAL_EXECUTION = 'false';
      try {
        assert.equal((await new ExecutorStore(pool, prefix).list()).find(item => item.id === 'primary')?.online, false);
        await assert.rejects(setup.queueHarness(codingId, 'pi'), /executor_not_ready/);
        await assert.rejects(setup.queueRepository(projectId), /executor_not_ready/);
      } finally {
        if (previous === undefined) delete process.env.AUTOSHIP_LOCAL_EXECUTION; else process.env.AUTOSHIP_LOCAL_EXECUTION = previous;
      }
    });
    await suite.test('capability and probe finalization bind current database agent and verifier images', async () => {
      const config = (await delivery.config(projectId))!;
      const ready = async () => (await executionCapabilities(pool, config)).agents.find(agent => agent.id === 'pi')!.status;
      assert.equal(await ready(), 'ready');
      const pending = await setup.claim(await setup.queueHarness(codingId, 'pi')); assert.ok(pending);
      try {
        await setImages({ pi: null });
        assert.equal(await ready(), 'unavailable');
        await assert.rejects(setup.queueHarness(codingId, 'pi'), /agent_image_not_configured/);
        await setImages({ pi: `sha256:${'d'.repeat(64)}` });
        assert.equal(await ready(), 'unavailable');
        assert.equal(await setup.finish(pending, 'succeeded', null, { databaseFixture: true }), true);
        assert.equal((await setup.get(pending.id))?.reason, 'probe_configuration_changed');
        await setImages({ pi: agentImage, verification: `sha256:${'c'.repeat(64)}` });
        assert.equal(await ready(), 'unavailable');
      } finally { await setImages({ pi: agentImage, verification: image }); }
      assert.equal(await ready(), 'ready');
    });

    await suite.test('custom Agent setup freezes its definition and rejects stale probe completion', async () => {
      const original = (await resolveConfiguration(pool)).values.runtime;
      const agent = { id: 'agent-a', name: 'Agent A', image: agentImage, tools: ['read', 'edit', 'write'], maxCalls: 12 };
      const configure = async (tools: string[]) => execute(pool, `UPDATE system_configs SET value_json = ?, revision = revision + 1
        WHERE scope_type = 'system' AND scope_id = 'global' AND config_key = 'runtime'`, [JSON.stringify({ ...original, agents: [{ ...agent, tools }] })]);
      try {
        await configure(agent.tools);
        const custom = await setup.createProject(randomUUID(), { ...input, agentId: agent.id, name: `${namePrefix} custom`,
          profile: { ...input.profile, repository: `onboarding-test/custom-${suffix}` } });
        assert.equal((await delivery.config(custom.project.id))?.agentId, agent.id);
        const first = await setup.claim(await setup.queueHarness(codingId, agent.id)); assert.ok(first);
        assert.deepEqual(first.request.kind === 'harness' && first.request.agentDefinition, agent);
        await configure(['read', 'write']);
        const second = await setup.queueHarness(codingId, agent.id);
        assert.notEqual(first.id, second);
        assert.equal(await setup.finish(first, 'succeeded', null, { databaseFixture: true }), true);
        assert.equal((await setup.get(first.id))?.reason, 'probe_configuration_changed');
        assert.equal((await rows(pool, 'SELECT agent_id FROM harness_probes WHERE agent_id = ? AND route_id = ?', [agent.id, codingId])).length, 0);
        await assert.rejects(setup.queueHarness(codingId, 'not-registered'), /agent_not_supported/);
        const current = await setup.claim(second); assert.ok(current);
        await setup.finish(current, 'succeeded', null, { databaseFixture: true });
        await configure(agent.tools);
        const originalVersion = await setup.claim(await setup.queueHarness(codingId, agent.id)); assert.ok(originalVersion);
        await setup.finish(originalVersion, 'succeeded', null, { databaseFixture: true });
        const receipts = await rows<{ agent_digest: string }>(pool, 'SELECT agent_digest FROM harness_probes WHERE agent_id = ? AND route_id = ?', [agent.id, codingId]);
        assert.equal(receipts.length, 2);
        assert.equal(new Set(receipts.map(receipt => receipt.agent_digest)).size, 2);
      } finally {
        await execute(pool, `UPDATE system_configs SET value_json = ?, revision = revision + 1
          WHERE scope_type = 'system' AND scope_id = 'global' AND config_key = 'runtime'`, [JSON.stringify(original)]);
      }
    });

    await suite.test('live rule edits pause and fence stale starts/CAS without rewriting frozen runs or scopes', async () => {
      const config = await liveProject('rules'), id = config.projectId, profile = (await delivery.profile(id))!;
      const started = await relationsClaim(id), pending = await relationsClaim(id);
      assert.equal(await delivery.start(started, config, ['main.go'], { profile }), true);
      const frozen = await delivery.view(id, started.runId);
      const changed = { ...profile, notify: { issueComment: true } };
      await delivery.saveProfile(id, changed, 1);
      const paused = (await delivery.config(id))!;
      assert.equal(paused.enabled, false); assert.equal(paused.revision, config.revision + 1);
      assert.equal(await delivery.start(pending, config, ['other.go'], { profile }), false);
      await assert.rejects(delivery.select(id, config), /configuration_changed_reload/);
      await assert.rejects(delivery.saveProfile(id, profile, 1), /configuration_changed_reload/);
      await assert.rejects(delivery.select(id, { ...paused, enabled: true }), /repository_check_required/);
      assert.deepEqual(await delivery.view(id, started.runId), frozen);
      const scopes = await rows<{ run_id: string }>(pool, 'SELECT run_id FROM scope_claims WHERE project_id = ?', [id]);
      assert.deepEqual(scopes.map(scope => scope.run_id), [started.runId]);
      const [audit] = await rows<{ n: number }>(pool, "SELECT COUNT(*) AS n FROM configuration_audit WHERE project_id = ? AND kind = 'execution.paused' AND data->>'$.reason' = 'profile_changed'", [id]);
      assert.equal(Number(audit!.n), 1);
      await passBaseline(id);
      await delivery.select(id, { ...paused, enabled: true });
      assert.equal(await delivery.start(pending, config, ['other.go'], { profile }), false);
    });
    await suite.test('unchanged profiles and mock rule edits do not unnecessarily pause execution', async () => {
      const config = await liveProject('unchanged'), id = config.projectId, profile = (await delivery.profile(id))!;
      await delivery.saveProfile(id, Object.fromEntries(Object.entries(profile).reverse()) as typeof profile, 1);
      assert.deepEqual(await delivery.config(id), config);
      await execute(pool, "UPDATE project_execution SET mode = 'mock' WHERE project_id = ?", [id]);
      await delivery.saveProfile(id, { ...profile, notify: { issueComment: true } }, 2);
      const after = (await delivery.config(id))!;
      assert.equal(after.enabled, true); assert.equal(after.revision, config.revision);
    });
    await suite.test('baseline rechecks atomically pause once, deduplicate clicks and invalidate stale enable CAS', async () => {
      const config = await liveProject('recheck'), id = config.projectId;
      const checks = await Promise.all(Array.from({ length: 4 }, () => setup.queueRepository(id)));
      assert.equal(new Set(checks).size, 1);
      const paused = (await delivery.config(id))!;
      assert.equal(paused.enabled, false); assert.equal(paused.revision, config.revision + 1);
      const [audit] = await rows<{ n: number }>(pool, "SELECT COUNT(*) AS n FROM configuration_audit WHERE project_id = ? AND kind = 'execution.paused' AND data->>'$.reason' = 'repository_check_requested'", [id]);
      assert.equal(Number(audit!.n), 1);
      await assert.rejects(delivery.select(id, config), /configuration_changed_reload/);
      await assert.rejects(delivery.select(id, { ...paused, enabled: true }), /repository_check_required/);
      const claim = await setup.claim(checks[0]!); assert.ok(claim);
      await setup.finish(claim, 'failed', 'repository_regression_failed', null);
      await assert.rejects(delivery.select(id, { ...paused, enabled: true }), /repository_check_required/);
    });
    await suite.test('Git replacement forces pause, validates saved kind and cannot reuse the previous baseline', async () => {
      const config = await liveProject('git'), id = config.projectId;
      for (const invalid of [randomUUID(), modelCredentialId]) {
        await assert.rejects(delivery.select(id, { ...config, enabled: false, githubCredentialId: invalid }), /github_credential_required/);
        assert.deepEqual(await delivery.config(id), config);
      }
      // Even a caller asking to stay enabled cannot swap a binding and silently enable it.
      const paused = await delivery.select(id, { ...config, githubCredentialId: replacementId });
      assert.equal(paused.enabled, false); assert.equal(paused.revision, config.revision + 1);
      assert.equal((await delivery.config(id))!.githubCredentialId, replacementId);
      await assert.rejects(delivery.select(id, config), /configuration_changed_reload/);
      assert.equal(await setup.latestRepository(id, onboardingDigest((await delivery.profile(id))!), replacementId), null);
      await assert.rejects(delivery.select(id, { ...paused, enabled: true }), /repository_check_required/);
      await passBaseline(id);
      assert.equal((await delivery.select(id, { ...paused, enabled: true })).enabled, true);
    });
    await suite.test('repository active identity and lookup bind the frozen Git credential', async () => {
      const config = await liveProject('git-identity'), id = config.projectId, profile = (await delivery.profile(id))!;
      const first = await setup.queueRepository(id);
      // Isolate identity/query behavior from the selection mutation under test above.
      await execute(pool, 'UPDATE project_execution SET github_credential_id = ? WHERE project_id = ?', [replacementId, id]);
      assert.equal(await setup.latestRepository(id, onboardingDigest(profile), replacementId), null);
      const second = await setup.queueRepository(id);
      assert.notEqual(second, first);
      const claim = await setup.claim(first); assert.ok(claim);
      assert.equal(claim.request.kind === 'repository' && claim.request.githubCredentialId, credentialId);
      await setup.finish(claim, 'succeeded', null, { regression: { passed: true }, databaseFixture: true });
      assert.equal((await setup.latestRepository(id, onboardingDigest(profile), replacementId))!.id, second);
      await assert.rejects(delivery.select(id, { ...(await delivery.config(id))!, enabled: true }), /repository_check_required/);
    });
    await suite.test('credential-only paused changes work with unready models and preserve legacy absence', async () => {
      const config = await liveProject('unready-git'), id = config.projectId;
      await execute(pool, "UPDATE model_routes SET probe_status = 'not_probed' WHERE id = ?", [codingId]);
      try {
        const paused = await delivery.select(id, { ...config, enabled: false, githubCredentialId: replacementId });
        assert.equal(paused.enabled, false); assert.equal(paused.revision, config.revision + 1);
        assert.equal((await delivery.config(id))!.githubCredentialId, replacementId);
        await assert.rejects(delivery.select(id, { ...paused, enabled: true }), /route_not_ready_for_profile/);
        await assert.rejects(delivery.select(id, { ...paused, codingRoute: decisionId, githubCredentialId: credentialId }), /route_not_ready_for_profile/);
        const { githubCredentialId: omitted, ...legacyPayload } = paused;
        assert.ok(omitted);
        await delivery.select(id, legacyPayload);
        assert.equal((await delivery.config(id))!.githubCredentialId, replacementId);
        await execute(pool, 'UPDATE project_execution SET github_credential_id = NULL WHERE project_id = ?', [id]);
        const legacy = (await delivery.config(id))!;
        assert.equal(Object.hasOwn(legacy, 'githubCredentialId'), false);
        const saved: ExecutionConfig = await delivery.select(id, legacy);
        assert.equal(Object.hasOwn(saved, 'githubCredentialId'), false);
      } finally { await execute(pool, "UPDATE model_routes SET probe_status = 'ready' WHERE id = ?", [codingId]); }
    });
    await suite.test('Git intake accepts all open issues and legacy policy edits cannot replay a denied gate', async () => {
      const config = await liveProject('sync'), id = config.projectId;
      const settings = new ConfigurationStore(pool), intakeStore = new Store(pool);
      intakeStore.projects = async () => [{ id, name: `${namePrefix} sync` }];
      const saveIntake = async (history: 'since_connection' | 'all') => {
        const current = (await settings.view(id)).entries.find(entry => entry.key === 'git.intake')!;
        await settings.save('git.intake', { revision: current.revision, globalRevision: current.globalRevision,
          value: { labels: ['ready-for-autoship'], authors: 'allowlist', allowedAuthors: ['Trusted'], history },
          reason: 'Synthetic Git intake fixture' }, null, id);
      };
      const queryLabels: (string | undefined)[] = [];
      const label = { name: 'ready-for-autoship' };
      const listForRepo = () => undefined;
      const github = {
        assertProfile: async () => undefined, target: () => ({ owner: 'onboarding-test', repo: `sync-${suffix}` }),
        api: { issues: { listForRepo }, pulls: { list() {} }, paginate: { iterator: async function* (method: unknown, query: { labels?: string }) {
          if (method !== listForRepo) return;
          queryLabels.push(query.labels);
          yield { data: [
            { number: 1, user: { login: 'tRuStEd' }, title: 'Historical requirement', body: 'Import only after an explicit history policy change.', created_at: '2000-01-01T00:00:00Z', labels: [label] },
            { number: 2, user: { login: 'Trusted' }, title: 'Current requirement', body: 'Keep a denied gate and its run unchanged on every later poll.', created_at: '2100-01-01T00:00:00Z', labels: [label] },
            { number: 3, user: { login: 'onboarding-test' }, title: 'Not allowlisted', body: 'Owner must not bypass a configured author allowlist.', created_at: '2100-01-01T00:00:00Z', labels: [label] },
          ] };
        } } }, releaseClosedScopes: async () => undefined,
      } as unknown as GitHubAdapter;
      const sources = () => rows<{ issue_number: number; run_id: string }>(pool,
        'SELECT issue_number, run_id FROM github_sources WHERE project_id = ? ORDER BY issue_number', [id]);
      await saveIntake('since_connection');
      await syncIssues(intakeStore, delivery, async () => github);
      const initial = await sources(); assert.deepEqual(initial.map(row => row.issue_number), [1, 2, 3]);
      const source = initial.find(row => row.issue_number === 2); assert.ok(source);
      const [work] = await rows<WorkMessage>(pool, `SELECT project_id AS projectId, id AS workItemId, generation, dispatch_seq AS dispatchSeq, stage
        FROM work_items WHERE run_id = ? AND status = 'queued'`, [source.run_id]);
      assert.ok(work); const intake = await store.claim(work, randomUUID()); assert.ok(intake);
      await store.completeIntake(intake); await delivery.awaken(id);
      const [next] = await rows<WorkMessage>(pool, `SELECT project_id AS projectId, id AS workItemId, generation, dispatch_seq AS dispatchSeq, stage
        FROM work_items WHERE run_id = ? AND status = 'queued'`, [source.run_id]);
      assert.ok(next); const claim = await store.claim(next, randomUUID()); assert.ok(claim);
      await delivery.stop(claim, 'live_issue_gate_denied', false, true);
      const denied = await store.run(id, source.run_id);
      await saveIntake('all');
      await syncIssues(intakeStore, delivery, async () => github);
      await syncIssues(intakeStore, delivery, async () => github);
      assert.deepEqual(await sources(), initial);
      assert.deepEqual(await store.run(id, source.run_id), denied);
      assert.deepEqual(queryLabels, [undefined, undefined, undefined]);
    });
    await suite.test('harness active identity includes the frozen verification image', async () => {
      const first = await setup.queueHarness(codingId, 'pi');
      const nextImage = `sha256:${'c'.repeat(64)}`;
      await setImages({ verification: nextImage });
      try {
        const second = await setup.queueHarness(codingId, 'pi');
        assert.notEqual(second, first);
        assert.equal((await setup.latestHarness(codingId, 1, 'pi', 'primary', agentImage, nextImage))!.id, second);
      } finally { await setImages({ verification: image }); }
    });
  } finally {
    await execute(pool, 'DELETE FROM service_heartbeats WHERE instance_id = ?', [supervisorId]).catch(() => undefined);
    if (constraintAdded) await pool.query(`ALTER TABLE configuration_audit DROP CHECK ${failureConstraint}`);
    await execute(pool, 'DELETE FROM setup_checks WHERE queue_prefix IN (?, ?)', [prefix, otherPrefix]);
    await execute(pool, 'DELETE FROM project_creation_requests WHERE queue_prefix IN (?, ?)', [prefix, otherPrefix]);
    const projects = await rows<{ id: string }>(pool, 'SELECT id FROM projects WHERE name LIKE ?', [`${namePrefix}%`]);
    for (const project of projects) {
      await execute(pool, "DELETE FROM system_configs WHERE scope_type = 'project' AND scope_id = ?", [project.id]);
      for (const table of ['github_sources', 'scope_claims', 'delivery_runs', 'configuration_audit', 'repository_profiles', 'project_execution',
        'audit_events', 'outbox_events', 'attempts', 'work_items', 'unit_runs', 'unit_sources', 'submissions', 'change_units']) {
        await execute(pool, `DELETE FROM ${table} WHERE project_id = ?`, [project.id]);
      }
      await execute(pool, 'DELETE FROM projects WHERE id = ?', [project.id]);
    }
    await execute(pool, 'DELETE FROM harness_probes WHERE route_id = ?', [codingId]);
    await execute(pool, 'DELETE FROM model_routes WHERE id IN (?, ?)', [decisionId, codingId]);
    await execute(pool, 'DELETE FROM credentials WHERE id IN (?, ?, ?)', [credentialId, replacementId, modelCredentialId]);
    if (oldPrefix === undefined) delete process.env.QUEUE_PREFIX; else process.env.QUEUE_PREFIX = oldPrefix;
    if (oldVerify === undefined) delete process.env.AUTOSHIP_VERIFY_IMAGE; else process.env.AUTOSHIP_VERIFY_IMAGE = oldVerify;
    if (oldAgent === undefined) delete process.env.PI_SANDBOX_IMAGE; else process.env.PI_SANDBOX_IMAGE = oldAgent;
    if (savedRuntime) await execute(pool, `UPDATE system_configs SET value_json = ?, revision = ?, updated_by = ?, updated_at = ?
      WHERE scope_type = 'system' AND scope_id = 'global' AND config_key = 'runtime'`,
    [JSON.stringify(savedRuntime.value_json), savedRuntime.revision, savedRuntime.updated_by, savedRuntime.updated_at]);
    await runtimeLock.query("SELECT RELEASE_LOCK('autoship_test_auth_fixture')"); runtimeLock.release();
    await pool.end(); await migrationPool.end();
  }
});
