import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDatabase, createMigrationDatabase, execute, rows } from '../../packages/store/src/db.js';
import { migrate } from '../../packages/store/src/migrate.js';
import { Store } from '../../packages/store/src/store.js';
import { DeliveryStore } from '../../packages/store/src/delivery-store.js';
import { ConfigurationStore, resolveConfiguration } from '../../packages/store/src/configuration-store.js';
import { executionCapabilities, registeredAgentDigest } from '../../packages/store/src/execution-capabilities.js';
import { configurationDefaults } from '../../packages/contracts/src/configuration.js';
import type { ConfigurationKey, ConfigurationValues } from '../../packages/contracts/src/configuration.js';
import type { WorkMessage } from '../../packages/contracts/src/index.js';
import type { DeliveryData, ExecutionConfig } from '../../packages/contracts/src/delivery.js';

if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '')
  || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')) throw new Error('dedicated_test_environment_required');

test('execution freezes the complete effective settings before work and refuses stale input', async () => {
  const pool = createDatabase(), migrations = createMigrationDatabase();
  const store = new Store(pool), delivery = new DeliveryStore(pool), settings = new ConfigurationStore(pool);
  const projectId = randomUUID(), suffix = randomUUID().slice(0, 8);
  const routeIds = [`config-decision-${suffix}`, `config-code-${suffix}`];
  try {
    await migrate(migrations); await store.ensureProject(projectId, 'Configuration freeze test');
    for (const [index, role] of ['decision', 'coding'].entries()) await execute(pool,
      "INSERT INTO model_routes(id,name,role,provider,model,endpoint,probe_status) VALUES (?,?,?,'mock','test-only','http://mock:4200','ready')",
      [routeIds[index]!, routeIds[index]!, role]);
    await execute(pool, `INSERT INTO project_execution(project_id,enabled,mode,repository,decision_route,coding_route)
      VALUES (?,TRUE,'mock',?,?,?)`, [projectId, `config-fixture/${suffix}`, ...routeIds]);
    const receipt = await store.submit(projectId, 'test', randomUUID(), { title: 'Freeze configuration', body: 'Database fixture only, no external execution.' });
    const next = async () => {
      const [message] = await rows<WorkMessage>(pool, `SELECT project_id AS projectId,id AS workItemId,generation,dispatch_seq AS dispatchSeq,stage
        FROM work_items WHERE run_id = ? AND status = 'queued'`, [receipt.runId]);
      assert.ok(message); const claim = await store.claim(message, randomUUID()); assert.ok(claim); return claim;
    };
    await store.completeIntake(await next()); await delivery.awaken(projectId);
    const claim = await next(), config = (await delivery.config(projectId))!;
    const frozen = await resolveConfiguration(pool, projectId);
    const data: DeliveryData = { mode: 'mock', configuration: frozen, routes: (await delivery.routes()).filter(route => routeIds.includes(route.id)) };
    const current = (await settings.view(projectId)).entries.find(entry => entry.key === 'ai.nodes')!;
    const changed = structuredClone(frozen.values['ai.nodes']); changed.planning.prompt = 'A deliberately different project plan instruction.';
    await settings.save('ai.nodes', { revision: current.revision, globalRevision: current.globalRevision, value: changed, reason: 'Test concurrent configuration edit' }, null, projectId);
    await assert.rejects(delivery.freeze(claim, config, data), /configuration_changed_reload/);
    assert.equal((await delivery.view(projectId, receipt.runId)).data, null);
    data.configuration = await resolveConfiguration(pool, projectId);
    assert.equal(await delivery.freeze(claim, config, data), true);
    const recorded = await delivery.view(projectId, receipt.runId);
    assert.equal(recorded.data?.configuration?.values['ai.nodes'].planning.prompt, changed.planning.prompt);
    const latest = (await settings.view(projectId)).entries.find(entry => entry.key === 'ai.nodes')!;
    changed.planning.prompt = 'A later setting that must not alter the running task.';
    await settings.save('ai.nodes', { revision: latest.revision, globalRevision: latest.globalRevision, value: changed, reason: 'New-task policy only' }, null, projectId);
    assert.deepEqual((await delivery.view(projectId, receipt.runId)).data?.configuration, recorded.data?.configuration);
    const scope = [`config-fixture/${suffix}:main.go`];
    assert.equal(await delivery.start(claim, config, scope, data), true);
    assert.deepEqual((await delivery.view(projectId, receipt.runId)).data?.scope, scope);
    await store.cancel(projectId, receipt.runId);
    assert.equal(await delivery.freeze(claim, config, data), false);
  } finally {
    for (const table of ['scope_claims', 'delivery_runs', 'project_execution', 'audit_events', 'outbox_events', 'attempts', 'work_items', 'unit_runs', 'unit_sources', 'submissions', 'change_units', 'configuration_audit']) {
      await execute(pool, `DELETE FROM ${table} WHERE project_id = ?`, [projectId]);
    }
    await execute(pool, "DELETE FROM system_configs WHERE scope_type='project' AND scope_id=?", [projectId]);
    await execute(pool, 'DELETE FROM projects WHERE id=?', [projectId]);
    await execute(pool, 'DELETE FROM model_routes WHERE id IN (?,?)', routeIds);
    await pool.end(); await migrations.end();
  }
});

test('capability readiness follows effective configuration in real MySQL database fixtures', async suite => {
  const pool = createDatabase(), migrations = createMigrationDatabase(), connection = await pool.getConnection();
  const projectId = randomUUID(), suffix = randomUUID().slice(0, 8);
  const ids = { decision: `ready-decision-${suffix}`, coding: `ready-code-${suffix}`, gate: `ready-gate-${suffix}`,
    direct: `ready-direct-${suffix}`, override: `ready-override-${suffix}`, fallback: `ready-fallback-${suffix}` };
  const config: ExecutionConfig = { projectId, revision: 1, enabled: false, mode: 'live', repository: `database-fixture/${suffix}`,
    baseBranch: 'main', decisionRoute: ids.decision, codingRoute: ids.coding, fallbackRoute: null, agentId: 'pi', executorId: 'primary' };
  const agentImage = `sha256:${'a'.repeat(64)}`, verificationImage = `sha256:${'b'.repeat(64)}`, otherImage = `sha256:${'c'.repeat(64)}`;
  const runtime = { ...configurationDefaults.runtime, images: { ...configurationDefaults.runtime.images, pi: agentImage, verification: verificationImage } };
  // Synthetic database state only: no model, CLI, image or external probe is run.
  // Keep global changes uncommitted and roll back all fixtures, including between cases.
  const setFixtureConfiguration = async <K extends ConfigurationKey>(key: K, value: ConfigurationValues[K] | null, scopeId: string | null = projectId) => {
    await execute(connection, `INSERT INTO system_configs(scope_type,scope_id,config_key,value_json) VALUES (?,?,?,?)
      ON DUPLICATE KEY UPDATE value_json=VALUES(value_json),revision=revision+1`,
    [scopeId === null ? 'system' : 'project', scopeId ?? 'global', key, value === null ? null : JSON.stringify(value)]);
  };
  const probe = async (routeId: string, revision = 2, image = agentImage, verifier = verificationImage) => {
    await execute(connection, `INSERT INTO harness_probes(agent_id,image,route_id,route_revision,evidence) VALUES ('pi',?,?,?,?)
      ON DUPLICATE KEY UPDATE evidence=VALUES(evidence)`,
    [image, routeId, revision, JSON.stringify({ databaseFixture: true, verificationImage: verifier })]);
  };
  const assertReadiness = async (routesReady: boolean, readyAgents: string[], selection = config) => {
    const actual = await executionCapabilities(connection, selection);
    assert.equal(actual.routesReady, routesReady);
    assert.deepEqual(actual.agents.filter(agent => agent.status === 'ready').map(agent => agent.id).sort(), [...readyAgents].sort());
  };
  try {
    await migrate(migrations);
    const [lock] = await rows<{ acquired: number }>(connection, "SELECT GET_LOCK('autoship_test_auth_fixture', 60) AS acquired");
    assert.equal(Number(lock?.acquired), 1);
    await connection.beginTransaction();
    await execute(connection, 'INSERT INTO projects(id,name) VALUES (?,?)', [projectId, 'Capability database fixture']);
    await setFixtureConfiguration('runtime', runtime, null);
    await setFixtureConfiguration('ai.nodes', configurationDefaults['ai.nodes'], null);
    await setFixtureConfiguration('ai.gates', configurationDefaults['ai.gates'], null);
    for (const [key, id] of Object.entries(ids)) {
      const decision = key === 'decision' || key === 'gate';
      await execute(connection, `INSERT INTO model_routes(id,name,role,provider,model,endpoint,revision,probe_status,probe_reason)
        VALUES (?,?,?,?,'database-fixture-only','https://example.invalid',2,?,'database_fixture_not_external_evidence')`,
      [id, id, decision ? 'decision' : 'coding', decision ? 'typesafe' : 'openai', ['gate', 'direct'].includes(key) ? 'not_probed' : 'ready']);
    }
    await probe(ids.coding);
    await assertReadiness(true, ['pi']);
    suite.beforeEach(async () => { await connection.query('SAVEPOINT readiness_fixture'); });
    suite.afterEach(async () => { await connection.query('ROLLBACK TO SAVEPOINT readiness_fixture'); });

    await suite.test('every decision gate override requires a ready route with the live decision role/provider', async () => {
      for (const phase of ['intake', 'plan', 'review'] as const) {
        const gates = structuredClone(configurationDefaults['ai.gates']); gates[phase].routeId = ids.gate;
        await setFixtureConfiguration('ai.gates', gates);
        await assertReadiness(false, []);
        await execute(connection, "UPDATE model_routes SET probe_status='ready' WHERE id=?", [ids.gate]);
        await assertReadiness(true, ['pi']);
        await execute(connection, "UPDATE model_routes SET probe_status='not_probed' WHERE id=?", [ids.gate]);
      }
      await execute(connection, "UPDATE model_routes SET probe_status='ready',role='coding' WHERE id=?", [ids.gate]);
      await assertReadiness(false, []);
      for (const provider of ['mock', 'openai']) {
        await execute(connection, "UPDATE model_routes SET role='decision',provider=? WHERE id=?", [provider, ids.gate]);
        await assertReadiness(false, []);
      }
      await execute(connection, 'DELETE FROM model_routes WHERE id=?', [ids.gate]);
      await assertReadiness(false, []);
    });

    await suite.test('planning and acceptance require model readiness without any CLI probe', async () => {
      for (const phase of ['planning', 'acceptance'] as const) {
        const nodes = structuredClone(configurationDefaults['ai.nodes']); nodes[phase].routeId = ids.direct;
        await setFixtureConfiguration('ai.nodes', nodes);
        await assertReadiness(false, []);
        await execute(connection, "UPDATE model_routes SET probe_status='ready' WHERE id=?", [ids.direct]);
        await assertReadiness(true, ['pi']);
        await execute(connection, "UPDATE model_routes SET probe_status='not_probed' WHERE id=?", [ids.direct]);
      }
      assert.equal((await rows(connection, 'SELECT agent_id FROM harness_probes WHERE route_id=?', [ids.direct])).length, 0);
      await execute(connection, "UPDATE model_routes SET probe_status='ready',role='decision' WHERE id=?", [ids.direct]);
      await assertReadiness(false, []);
      for (const provider of ['mock', 'typesafe']) {
        await execute(connection, "UPDATE model_routes SET role='coding',provider=? WHERE id=?", [provider, ids.direct]);
        await assertReadiness(false, []);
      }
    });

    await suite.test('coding overrides and optional fallback bind CLI probes to current route revisions and runtime images', async () => {
      const nodes = structuredClone(configurationDefaults['ai.nodes']); nodes.coding.routeId = ids.override;
      await setFixtureConfiguration('ai.nodes', nodes);
      await assertReadiness(true, []);
      await probe(ids.override, 1); await assertReadiness(true, []);
      await probe(ids.override, 2, otherImage); await assertReadiness(true, []);
      await probe(ids.override, 2, agentImage, otherImage); await assertReadiness(true, []);
      await probe(ids.override); await assertReadiness(true, ['pi']);
      // The default is now used only by direct planning/acceptance calls.
      await execute(connection, 'DELETE FROM harness_probes WHERE route_id=?', [ids.coding]);
      await assertReadiness(true, ['pi']);
      await execute(connection, 'UPDATE model_routes SET revision=3 WHERE id=?', [ids.override]);
      await assertReadiness(true, []);
      await probe(ids.override, 3); await assertReadiness(true, ['pi']);
      for (const images of [{ ...runtime.images, pi: null }, { ...runtime.images, pi: otherImage },
        { ...runtime.images, verification: null }, { ...runtime.images, verification: otherImage }]) {
        await setFixtureConfiguration('runtime', { ...runtime, images }, null);
        await assertReadiness(true, []);
      }
      await setFixtureConfiguration('runtime', runtime, null);
      await assertReadiness(true, ['pi']);
      const withFallback = { ...config, fallbackRoute: ids.fallback };
      await assertReadiness(true, [], withFallback);
      await probe(ids.fallback); await assertReadiness(true, ['pi'], withFallback);
      await execute(connection, "UPDATE model_routes SET probe_status='not_probed' WHERE id=?", [ids.fallback]);
      await assertReadiness(false, [], withFallback);
      await assertReadiness(true, ['pi']);
      // Retain model-readiness checks on original defaults as well as overrides.
      await execute(connection, "UPDATE model_routes SET probe_status='not_probed' WHERE id=?", [ids.coding]);
      await assertReadiness(false, []);
    });

    await suite.test('registered agents bind readiness to their definition, image, route and executor independently', async () => {
      const agent = { id: 'agent-a', name: 'Agent A', image: agentImage, tools: ['read_source', 'edit_source'], maxCalls: 12 };
      await setFixtureConfiguration('runtime', { ...runtime, agents: [agent] }, null);
      const custom = { ...config, agentId: agent.id };
      await assertReadiness(true, ['pi'], custom);
      await execute(connection, `INSERT INTO harness_probes(agent_id,image,route_id,route_revision,evidence,agent_digest) VALUES (?,?,?,?,?,?)`,
        [agent.id, agentImage, ids.coding, 2, JSON.stringify({ databaseFixture: true, verificationImage, agentDefinition: agent }),
          registeredAgentDigest({ ...runtime, agents: [agent] }, agent.id)]);
      await assertReadiness(true, ['pi', agent.id], custom);
      await assertReadiness(true, [], { ...custom, executorId: randomUUID() });
      await setFixtureConfiguration('runtime', { ...runtime, agents: [{ ...agent, tools: ['different_tool'] }] }, null);
      await assertReadiness(true, ['pi'], custom);
      await setFixtureConfiguration('runtime', { ...runtime, agents: [{ ...agent, image: otherImage }] }, null);
      await assertReadiness(true, ['pi'], custom);
      await setFixtureConfiguration('runtime', runtime, null);
      assert.ok(!(await executionCapabilities(connection, custom)).agents.some(item => item.id === agent.id));
    });

    await suite.test('changing system/project sources recomputes readiness without changing execution selection', async () => {
      const nodes = structuredClone(configurationDefaults['ai.nodes']); nodes.planning.routeId = ids.direct;
      await setFixtureConfiguration('ai.nodes', nodes, null);
      assert.equal((await resolveConfiguration(connection, projectId)).revisions['ai.nodes'].source, 'system');
      await assertReadiness(false, []);
      await setFixtureConfiguration('ai.nodes', configurationDefaults['ai.nodes']);
      assert.equal((await resolveConfiguration(connection, projectId)).revisions['ai.nodes'].source, 'project');
      await assertReadiness(true, ['pi']);
      await setFixtureConfiguration('ai.nodes', null);
      assert.equal((await resolveConfiguration(connection, projectId)).revisions['ai.nodes'].source, 'system');
      await assertReadiness(false, []);
      await setFixtureConfiguration('ai.nodes', configurationDefaults['ai.nodes'], null);
      await assertReadiness(true, ['pi']);
    });

    await suite.test('mock routes stay separate from live providers and only expose existing patch agents', async () => {
      await execute(connection, "UPDATE model_routes SET provider='mock' WHERE id IN (?,?)", [ids.decision, ids.coding]);
      await execute(connection, 'DELETE FROM harness_probes WHERE route_id=?', [ids.coding]);
      await assertReadiness(false, []);
      const mock = { ...config, mode: 'mock' as const };
      await assertReadiness(true, ['patch-agent', 'patch-agent-strict'], mock);
      const nodes = structuredClone(configurationDefaults['ai.nodes']); nodes.coding.routeId = ids.override;
      await setFixtureConfiguration('ai.nodes', nodes);
      await assertReadiness(false, [], mock);
      await execute(connection, "UPDATE model_routes SET provider='mock' WHERE id=?", [ids.override]);
      await assertReadiness(true, ['patch-agent', 'patch-agent-strict'], mock);
      const gates = structuredClone(configurationDefaults['ai.gates']); gates.intake.routeId = ids.gate;
      await setFixtureConfiguration('ai.gates', gates);
      await execute(connection, "UPDATE model_routes SET probe_status='ready' WHERE id=?", [ids.gate]);
      await assertReadiness(false, [], mock);
    });
  } finally {
    await connection.rollback();
    await connection.query("SELECT RELEASE_LOCK('autoship_test_auth_fixture')"); connection.release();
    await pool.end(); await migrations.end();
  }
});
