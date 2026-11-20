import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createApp } from '../../apps/control/src/app.js';
import { configurationDefaults, configurationKeys } from '../../packages/contracts/src/configuration.js';
import type { ConfigurationEntry, ConfigurationHistory, ConfigurationKey, ConfigurationView } from '../../packages/contracts/src/configuration.js';
import { createDatabase, createMigrationDatabase, execute, rows } from '../../packages/store/src/db.js';
import { migrate } from '../../packages/store/src/migrate.js';
import { Store } from '../../packages/store/src/store.js';
import { decisionDigest } from '../../packages/store/src/decision-journal.js';
import { createIntakeQueue } from '../../packages/queue/src/queue.js';

if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '')
  || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')) throw new Error('dedicated_test_environment_required');

function entry(view: ConfigurationView, key: ConfigurationKey): ConfigurationEntry {
  const result = view.entries.find(item => item.key === key); assert.ok(result); return result;
}

test('configuration API persists scoped CAS, inheritance and immutable history in real MySQL', async suite => {
  const pool = createDatabase(), migrations = createMigrationDatabase(), queue = createIntakeQueue();
  queue.on('error', () => undefined);
  const setupToken = randomUUID(), app = createApp(new Store(pool), setupToken, queue, false);
  const projectId = randomUUID(), otherId = randomUUID(), suffix = randomUUID().slice(0, 8);
  const decisionId = `settings-decision-${suffix}`, codingId = `settings-coding-${suffix}`;
  const authLock = await pool.getConnection();
  const headers = { authorization: '' };
  let actorId = '', globals: { config_key: string; value_json: unknown; revision: number; updated_by: string | null; updated_at: Date }[] = [];
  const failureConstraint = `configuration_fail_${suffix}`;
  let constraintAdded = false;
  const base = (id?: string) => id ? `/api/projects/${id}/settings` : '/api/settings';
  async function view(id?: string): Promise<ConfigurationView> {
    const response = await app.inject({ url: base(id), headers });
    assert.equal(response.statusCode, 200, response.body); return response.json();
  }
  async function change(id: string | undefined, key: ConfigurationKey, value: unknown, current?: ConfigurationEntry) {
    const previous = current ?? entry(await view(id), key);
    return app.inject({ method: 'PUT', url: `${base(id)}/${key}`, headers,
      payload: { revision: previous.revision, globalRevision: previous.globalRevision, value, reason: 'Synthetic configuration integration change' } });
  }
  async function history(id: string | undefined, key: ConfigurationKey): Promise<ConfigurationHistory[]> {
    const response = await app.inject({ url: `${base(id)}/${key}/history`, headers });
    assert.equal(response.statusCode, 200, response.body); return response.json().history;
  }
  async function reset(id: string, key: ConfigurationKey, current?: ConfigurationEntry) {
    const previous = current ?? entry(await view(id), key);
    return app.inject({ method: 'POST', url: `${base(id)}/${key}/inherit`, headers,
      payload: { revision: previous.revision, globalRevision: previous.globalRevision, reason: 'Return to inherited settings' } });
  }
  async function restore(id: string | undefined, key: ConfigurationKey, historyId: string, current?: ConfigurationEntry) {
    const previous = current ?? entry(await view(id), key);
    return app.inject({ method: 'POST', url: `${base(id)}/${key}/restore`, headers,
      payload: { revision: previous.revision, globalRevision: previous.globalRevision, historyId, reason: 'Copy a previous scoped value' } });
  }
  try {
    await migrate(migrations);
    const [lock] = await rows<{ acquired: number }>(authLock, "SELECT GET_LOCK('autoship_test_auth_fixture', 60) AS acquired");
    assert.equal(Number(lock?.acquired), 1);
    const auth = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: {
      setupToken, username: `settings-${suffix}`, password: randomUUID(),
    } });
    assert.equal(auth.statusCode, 201, auth.body);
    actorId = auth.json().user.id; headers.authorization = `Bearer ${auth.json().token}`;

    const initial = await view();
    globals = await rows(pool, "SELECT config_key,value_json,revision,updated_by,updated_at FROM system_configs WHERE scope_type='system' AND scope_id='global'");
    for (const id of [projectId, otherId]) await execute(pool, 'INSERT INTO projects(id,name) VALUES (?,?)', [id, `Configuration ${suffix}`]);
    for (const [id, role] of [[decisionId, 'decision'], [codingId, 'coding']]) {
      await execute(pool, `INSERT INTO model_routes(id,name,role,provider,model,endpoint,probe_status)
        VALUES (?,?,?,'mock','database-fixture','http://mock:4200','not_probed')`, [id!, id!, role!]);
    }

    await suite.test('migrations supply the defaults; GET never creates scoped rows', async () => {
      assert.deepEqual(initial.scope, { type: 'system', id: 'global' });
      assert.deepEqual(initial.entries.map(item => item.key), [...configurationKeys]);
      // Migration 016 broadened global git.intake (labels/authors/history) for the general
      // adapter, so the seeded defaults equal configurationDefaults rather than the original
      // owner-only/autoship-label intake.
      assert.deepEqual(Object.fromEntries(initial.entries.map(item => [item.key, item.value])), configurationDefaults);
      assert.equal(globals.length, configurationKeys.length);
      const before = await view(projectId), again = await view(projectId);
      assert.deepEqual(again, before);
      for (const item of before.entries) {
        assert.equal(item.revision, 0); assert.equal(item.source, 'system');
        assert.equal(item.globalRevision, entry(initial, item.key).revision);
        assert.ok(Number.isFinite(Date.parse(item.updatedAt)));
      }
      const [count] = await rows<{ n: number }>(pool, "SELECT COUNT(*) AS n FROM system_configs WHERE scope_type='project' AND scope_id IN (?,?)", [projectId, otherId]);
      assert.equal(Number(count!.n), 0);
      const unknown = randomUUID();
      assert.equal((await app.inject({ url: base(unknown), headers })).statusCode, 404);
      assert.equal((await app.inject({ url: `${base(unknown)}/ai.nodes/history`, headers })).statusCode, 404);
      assert.equal((await change(unknown, 'git.intake', configurationDefaults['git.intake'], entry(before, 'git.intake'))).statusCode, 404);
    });

    await suite.test('missing SQL defaults fail closed without reads silently inserting replacement values', async () => {
      const { getConfigurations } = await import('../../packages/store/src/configuration-store.js');
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await execute(connection, "DELETE FROM system_configs WHERE scope_type='system' AND scope_id='global' AND config_key='runtime'");
        await assert.rejects(getConfigurations(connection, projectId), /configuration_not_initialized/);
        const missing = await rows(connection, "SELECT config_key FROM system_configs WHERE scope_type='system' AND scope_id='global' AND config_key='runtime'");
        assert.equal(missing.length, 0);
      } finally { await connection.rollback(); connection.release(); }
    });

    await suite.test('authentication, exact schemas, runtime origins and credential rejection have no writes or leaks', async () => {
      assert.equal((await app.inject({ url: base() })).statusCode, 401);
      assert.equal((await app.inject({ method: 'PUT', url: `${base()}/runtime`, payload: {} })).statusCode, 401);
      const before = await view(), beforeProject = await view(projectId);
      const [auditBefore] = await rows<{ n: number }>(pool, "SELECT COUNT(*) AS n FROM configuration_audit WHERE data->>'$.actorId' = ?", [actorId]);
      const fakeSecret = `sk-${'x'.repeat(40)}`;
      const invalid: [ConfigurationKey, unknown][] = [
        ['runtime', { ...configurationDefaults.runtime, unexpected: true }],
        ['runtime', { ...configurationDefaults.runtime, intakeConcurrency: '4' }],
        ['runtime', { ...configurationDefaults.runtime, intakeConcurrency: 0 }],
        ['runtime', { ...configurationDefaults.runtime, images: { ...configurationDefaults.runtime.images, pilot: 'floating:latest' } }],
        ['runtime', { ...configurationDefaults.runtime, allowedModelOrigins: [] }],
        ...['http://example.com', 'https://user:pass@example.com', 'https://example.com/path', 'https://example.com/',
          'https://example.com?token=x', 'https://example.com#x', 'http://mock:4200/path', 'https://example.com?', 'https://example.com#',
          'https://example.com/../', 'https://example.com\\@evil.invalid'].map(origin =>
          ['runtime', { ...configurationDefaults.runtime, allowedModelOrigins: [origin] }] as [ConfigurationKey, unknown]),
        ['git.intake', { ...configurationDefaults['git.intake'], authors: 'allowlist', allowedAuthors: [] }],
        ['ai.nodes', { ...configurationDefaults['ai.nodes'], coding: { routeId: null, prompt: 'Safe instruction', secret: fakeSecret } }],
        ['ai.nodes', { ...configurationDefaults['ai.nodes'], coding: { routeId: null, prompt: fakeSecret } }],
        ['ai.gates', { ...configurationDefaults['ai.gates'], maxRepairs: 6 }],
        ['ai.gates', { ...configurationDefaults['ai.gates'], intake: { ...configurationDefaults['ai.gates'].intake, actionableMin: 1.1 } }],
      ];
      for (const [key, value] of invalid) {
        const result = await change(undefined, key, value, entry(before, key));
        assert.equal(result.statusCode, 400, result.body); assert.equal(result.body.includes(fakeSecret), false);
      }
      for (const id of [decisionId, `missing-${suffix}`]) {
        const result = await change(projectId, 'ai.nodes', { ...configurationDefaults['ai.nodes'], planning: { routeId: id, prompt: 'Plan the change' } });
        assert.equal(result.statusCode, 400, result.body);
      }
      assert.equal((await change(projectId, 'ai.gates', { ...configurationDefaults['ai.gates'], intake: { ...configurationDefaults['ai.gates'].intake, routeId: codingId } })).statusCode, 400);
      assert.equal((await change(projectId, 'runtime', configurationDefaults.runtime)).statusCode, 400);
      assert.equal((await reset(projectId, 'runtime')).statusCode, 400);
      const runtime = entry(before, 'runtime');
      for (const extra of [{ actorId: randomUUID() }, { revision: -1 }, { globalRevision: 0 }, { reason: ' ' }, { reason: fakeSecret }]) {
        const result = await app.inject({ method: 'PUT', url: `${base()}/runtime`, headers,
          payload: { revision: runtime.revision, globalRevision: runtime.globalRevision, value: runtime.value, reason: 'Synthetic test', ...extra } });
        assert.equal(result.statusCode, 400, result.body); assert.equal(result.body.includes(fakeSecret), false);
      }
      assert.deepEqual(await view(), before); assert.deepEqual(await view(projectId), beforeProject);
      const [auditAfter] = await rows<{ n: number }>(pool, "SELECT COUNT(*) AS n FROM configuration_audit WHERE data->>'$.actorId' = ?", [actorId]);
      assert.equal(Number(auditAfter!.n), Number(auditBefore!.n));
      assert.equal(JSON.stringify(await history(projectId, 'ai.nodes')).includes(fakeSecret), false);
    });

    await suite.test('concurrent first saves have one CAS winner, correct actor and independent projects', async () => {
      const old = entry(await view(projectId), 'git.intake');
      const values = ['first', 'second', 'third', 'fourth'].map(label => ({ ...configurationDefaults['git.intake'], labels: [label] }));
      const results = await Promise.all(values.map(value => change(projectId, 'git.intake', value, old)));
      assert.deepEqual(results.map(result => result.statusCode).sort(), [200, 409, 409, 409]);
      const winner = values[results.findIndex(result => result.statusCode === 200)];
      const saved = entry(await view(projectId), 'git.intake');
      assert.deepEqual(saved.value, winner); assert.equal(saved.revision, 1); assert.equal(saved.source, 'project');
      assert.deepEqual(entry(await view(otherId), 'git.intake').value, configurationDefaults['git.intake']);
      const log = await history(projectId, 'git.intake'); assert.equal(log.length, 1);
      assert.equal(log[0]!.actorId, actorId); assert.equal(log[0]!.before, null);
      assert.deepEqual(log[0]!.after, winner); assert.equal(log[0]!.revision, 1);
      assert.deepEqual(log[0]!.scope, { type: 'project', id: projectId });
      const parallel = await Promise.all([change(projectId, 'git.intake', winner), change(otherId, 'git.intake', { ...configurationDefaults['git.intake'], labels: ['other'] })]);
      assert.deepEqual(parallel.map(result => result.statusCode), [200, 200]);
      assert.notDeepEqual(entry(await view(projectId), 'git.intake').value, entry(await view(otherId), 'git.intake').value);
    });

    await suite.test('concurrent system edits also have one winner and cannot ignore globalRevision', async () => {
      const previous = entry(await view(), 'runtime');
      const results = await Promise.all([5, 6, 7].map(intakeConcurrency =>
        change(undefined, 'runtime', { ...configurationDefaults.runtime, intakeConcurrency }, previous)));
      assert.deepEqual(results.map(result => result.statusCode).sort(), [200, 409, 409]);
      const saved = entry(await view(), 'runtime');
      assert.equal(saved.revision, previous.revision + 1); assert.equal(saved.globalRevision, saved.revision);
      assert.equal((await change(undefined, 'runtime', saved.value, { ...saved, globalRevision: previous.globalRevision })).statusCode, 409);
    });

    await suite.test('local and global revisions both fence edits, resets and restores even for overrides', async () => {
      const stale = entry(await view(otherId), 'git.intake');
      const global = entry(await view(), 'git.intake');
      assert.equal((await change(undefined, 'git.intake', { ...configurationDefaults['git.intake'], labels: ['new-system'] })).statusCode, 200);
      assert.equal((await change(undefined, 'git.intake', global.value, global)).statusCode, 409);
      assert.equal((await change(otherId, 'git.intake', stale.value, stale)).statusCode, 409);
      assert.equal((await reset(otherId, 'git.intake', stale)).statusCode, 409);
      const log = await history(otherId, 'git.intake');
      assert.equal((await restore(otherId, 'git.intake', log[0]!.id, stale)).statusCode, 409);
      const current = entry(await view(otherId), 'git.intake');
      assert.equal(current.revision, stale.revision); assert.equal(current.globalRevision, global.revision + 1);
      assert.equal(current.source, 'project');
    });

    await suite.test('inherit tombstones prevent reset/recreate ABA and snapshots bind effective source versions', async () => {
      const before = entry(await view(projectId), 'git.intake');
      assert.equal((await reset(projectId, 'git.intake', before)).statusCode, 200);
      const inherited = entry(await view(projectId), 'git.intake');
      assert.equal(inherited.source, 'system'); assert.equal(inherited.revision, before.revision + 1);
      assert.deepEqual(inherited.value, entry(await view(), 'git.intake').value);
      const [row] = await rows<{ value_json: unknown; revision: number }>(pool,
        "SELECT value_json,revision FROM system_configs WHERE scope_type='project' AND scope_id=? AND config_key='git.intake'", [projectId]);
      assert.equal(row!.value_json, null); assert.equal(Number(row!.revision), inherited.revision);
      assert.equal((await change(projectId, 'git.intake', before.value, { ...before, revision: 0 })).statusCode, 409);
      assert.equal((await reset(projectId, 'git.intake', before)).statusCode, 409);
      // Dynamic import keeps the pre-implementation red focused on the API.
      const { resolveConfiguration, getConfigurations } = await import('../../packages/store/src/configuration-store.js');
      const snapshot = await resolveConfiguration(pool, projectId);
      assert.deepEqual(snapshot.revisions['git.intake'], { source: 'system', revision: inherited.globalRevision });
      assert.deepEqual(snapshot.values['git.intake'], inherited.value);
      assert.equal(snapshot.digest, decisionDigest({ values: snapshot.values, revisions: snapshot.revisions }));
      assert.deepEqual(await getConfigurations(pool, projectId), await view(projectId));
      assert.equal((await change(projectId, 'git.intake', before.value, inherited)).statusCode, 200);
      assert.equal(entry(await view(projectId), 'git.intake').revision, inherited.revision + 1);
      assert.equal((await change(projectId, 'git.intake', before.value, inherited)).statusCode, 409);
      assert.equal((await reset(otherId, 'ai.nodes')).statusCode, 200);
      assert.equal(entry(await view(otherId), 'ai.nodes').revision, 1);
    });

    await suite.test('history restore copies scoped after values, including tombstones, without rewriting history', async () => {
      const old = await history(projectId, 'git.intake');
      const first = old.find(item => item.revision === 1)!, tombstone = old.find(item => item.after === null)!;
      assert.ok(first); assert.ok(tombstone);
      assert.equal((await restore(otherId, 'git.intake', first.id)).statusCode, 404);
      assert.equal((await restore(projectId, 'ai.nodes', first.id)).statusCode, 404);
      assert.equal((await restore(undefined, 'git.intake', first.id)).statusCode, 404);
      assert.equal((await restore(projectId, 'git.intake', '18446744073709551615')).statusCode, 404);
      const before = entry(await view(projectId), 'git.intake');
      assert.equal((await restore(projectId, 'git.intake', first.id, before)).statusCode, 200);
      assert.deepEqual(entry(await view(projectId), 'git.intake').value, first.after);
      assert.equal(entry(await view(projectId), 'git.intake').revision, before.revision + 1);
      const next = await history(projectId, 'git.intake');
      assert.deepEqual(next.slice(1), old);
      assert.equal((await restore(projectId, 'git.intake', tombstone.id)).statusCode, 200);
      assert.equal(entry(await view(projectId), 'git.intake').source, 'system');
      assert.equal((await history(projectId, 'git.intake'))[0]!.after, null);
      const globalLog = await history(undefined, 'git.intake');
      assert.equal((await restore(undefined, 'git.intake', globalLog[0]!.id)).statusCode, 200);
    });

    await suite.test('unprobed role-correct routes and null selectors save, but do not become probe evidence', async () => {
      const nodes = structuredClone(configurationDefaults['ai.nodes']);
      nodes.planning.routeId = codingId; nodes.acceptance.routeId = codingId;
      assert.equal((await change(projectId, 'ai.nodes', nodes)).statusCode, 200);
      const gates = structuredClone(configurationDefaults['ai.gates']); gates.intake.routeId = decisionId;
      assert.equal((await change(projectId, 'ai.gates', gates)).statusCode, 200);
      assert.deepEqual(entry(await view(projectId), 'ai.nodes').value, nodes);
      assert.deepEqual(entry(await view(projectId), 'ai.gates').value, gates);
      const probes = await rows<{ probe_status: string }>(pool, 'SELECT probe_status FROM model_routes WHERE id IN (?,?)', [codingId, decisionId]);
      assert.ok(probes.every(route => route.probe_status === 'not_probed'));
      const previous = (await history(projectId, 'ai.nodes'))[0]!;
      await execute(pool, "UPDATE model_routes SET role='decision' WHERE id=?", [codingId]);
      try { assert.equal((await restore(projectId, 'ai.nodes', previous.id)).statusCode, 400); }
      finally { await execute(pool, "UPDATE model_routes SET role='coding' WHERE id=?", [codingId]); }
    });

    await suite.test('late audit failure rolls back both an update and a new scoped insert', async () => {
      const before = await view(projectId), other = await view(otherId), log = await history(projectId, 'git.intake');
      const rejectedReason = `audit-rejection-${suffix}`;
      await pool.query(`ALTER TABLE configuration_audit ADD CONSTRAINT ${failureConstraint}
        CHECK (COALESCE(JSON_UNQUOTE(JSON_EXTRACT(data, '$.reason')), '') <> '${rejectedReason}')`);
      constraintAdded = true;
      try {
        for (const [id, key, inherit] of [[projectId, 'git.intake', false], [otherId, 'ai.gates', false], [projectId, 'ai.nodes', true]] as const) {
          const previous = entry(id === projectId ? before : other, key);
          const result = await app.inject({ method: inherit ? 'POST' : 'PUT', url: `${base(id)}/${key}${inherit ? '/inherit' : ''}`, headers,
            payload: { revision: previous.revision, globalRevision: previous.globalRevision, reason: rejectedReason,
              ...(inherit ? {} : { value: configurationDefaults[key] }) } });
          assert.equal(result.statusCode, 503, result.body);
        }
      } finally { await pool.query(`ALTER TABLE configuration_audit DROP CHECK ${failureConstraint}`); constraintAdded = false; }
      assert.deepEqual(await view(projectId), before); assert.deepEqual(await view(otherId), other);
      assert.deepEqual(await history(projectId, 'git.intake'), log);
    });

    await suite.test('history is bounded to 30 and the migration never resets edited globals on replay', async () => {
      for (let index = 0; index < 32; index++) {
        assert.equal((await change(otherId, 'git.intake', { ...configurationDefaults['git.intake'], labels: [`bounded-${index}`] })).statusCode, 200);
      }
      const log = await history(otherId, 'git.intake'); assert.equal(log.length, 30);
      assert.ok(log.every(item => item.scope.type === 'project' && item.scope.id === otherId && item.key === 'git.intake'));
      assert.ok(log.every((item, index) => index === 0 || item.revision < log[index - 1]!.revision));
      const before = await view();
      const source = await readFile(new URL('../../migrations/012_system_configs.sql', import.meta.url), 'utf8');
      const connection = await migrations.getConnection();
      try { await connection.query(source); await connection.query(source); }
      finally { connection.release(); }
      assert.deepEqual(await view(), before);
    });
  } finally {
    if (constraintAdded) await pool.query(`ALTER TABLE configuration_audit DROP CHECK ${failureConstraint}`);
    if (globals.length) {
      for (const saved of globals) await execute(pool, `UPDATE system_configs SET value_json=?,revision=?,updated_by=?,updated_at=?
        WHERE scope_type='system' AND scope_id='global' AND config_key=?`, [JSON.stringify(saved.value_json), saved.revision, saved.updated_by, saved.updated_at, saved.config_key]);
      await execute(pool, "DELETE FROM system_configs WHERE scope_type='project' AND scope_id IN (?,?)", [projectId, otherId]);
    }
    await execute(pool, 'DELETE FROM model_routes WHERE id IN (?,?)', [decisionId, codingId]);
    await execute(pool, 'DELETE FROM projects WHERE id IN (?,?)', [projectId, otherId]);
    if (actorId) {
      await execute(pool, "DELETE FROM configuration_audit WHERE data->>'$.actorId'=? OR (kind LIKE 'auth.%' AND data->>'$.userId'=?)", [actorId, actorId]);
      await execute(pool, 'DELETE FROM auth_users WHERE id=?', [actorId]);
    }
    await authLock.query("SELECT RELEASE_LOCK('autoship_test_auth_fixture')"); authLock.release();
    await app.close(); await queue.close(); await pool.end(); await migrations.end();
  }
});
