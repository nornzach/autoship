import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabase, createMigrationDatabase, execute, rows } from '../../packages/store/src/db.js';
import { migrate } from '../../packages/store/src/migrate.js';
import { Store } from '../../packages/store/src/store.js';
import { createIntakeQueue, createIntakeWorker, publish } from '../../packages/queue/src/queue.js';
import { createApp } from '../../apps/control/src/app.js';
import type { WorkMessage } from '../../packages/contracts/src/index.js';
import { eventParser } from '../../packages/contracts/src/sse.js';

// Explicit opt-in to a dedicated test schema, never the development/production DB.
if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '')
  || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')) {
  throw new Error('integration_requires_dedicated_MYSQL_DATABASE_and_QUEUE_PREFIX');
}

test('account entry does not accept the initialization code as a session', async (suite) => {
  const pool = createDatabase(), migrations = createMigrationDatabase(), store = new Store(pool), queue = createIntakeQueue();
  queue.on('error', () => undefined);
  const setupToken = randomUUID();
  const app = createApp(store, setupToken, queue, false);
  try {
    await queue.waitUntilReady();
    await migrate(migrations);
    await suite.test('public status endpoint exists even with the old Bearer header', async () => {
      const response = await app.inject({ url: '/api/auth/status', headers: { authorization: `Bearer ${setupToken}` } });
      assert.equal(response.statusCode, 200);
      assert.equal(typeof response.json().initialized, 'boolean');
    });
    await suite.test('initialization code cannot read business projects', async () => {
      const response = await app.inject({ url: '/api/projects', headers: { authorization: `Bearer ${setupToken}` } });
      assert.equal(response.statusCode, 401);
      assert.deepEqual(response.json(), { error: 'unauthorized' });
    });
  } finally { await app.close(); await queue.close(); await pool.end(); await migrations.end(); }
});

test('persistent intake and queue failure boundaries', { timeout: 120000 }, async (suite) => {
  const pool = createDatabase();
  const migrationPool = createMigrationDatabase();
  const store = new Store(pool);
  const projectId = randomUUID(), otherProjectId = randomUUID();
  const queue = createIntakeQueue();
  queue.on('error', () => undefined);
  const token = randomUUID().slice(0, 6);
  const app = createApp(store, token, queue, false);
  const headers = { authorization: '' };
  let username = `maintainer-${randomUUID()}`, password = randomUUID(), authUserId = '', address = '';
  // A single-maintainer schema is deliberately global. Serialize only fixtures
  // which bootstrap accounts; never delete another suite's account to reset it.
  const authLock = await pool.getConnection();
  const login = (remoteAddress = '127.0.0.30') => app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress,
    payload: { username, password } });
  const input = { title: 'Retain settings', body: 'After restarting, the selected theme is retained.' };
  const submit = () => store.submit(projectId, 'test-operator', randomUUID(), input);
  const messageFor = async (runId: string): Promise<WorkMessage> => {
    const [work] = await rows<{ id: string; generation: number; dispatch_seq: number }>(pool,
      "SELECT id, generation, dispatch_seq FROM work_items WHERE run_id = ? AND stage = 'intake'", [runId]);
    return { projectId, workItemId: work!.id, generation: work!.generation, dispatchSeq: work!.dispatch_seq, stage: 'intake' };
  };
  try {
    await migrate(migrationPool);
    await store.ensureProject(projectId, 'Integration project');
    await store.ensureProject(otherProjectId, 'Other project');
    await suite.test('migrations are safely repeatable', async () => { await migrate(migrationPool); });
    const [lock] = await rows<{ acquired: number }>(authLock, "SELECT GET_LOCK('autoship_test_auth_fixture', 60) AS acquired");
    assert.equal(Number(lock?.acquired), 1);

    await suite.test('uninitialized accounts deny business access and validate setup credentials', async () => {
      const status = await app.inject({ url: '/api/auth/status' });
      assert.equal(status.statusCode, 200);
      assert.deepEqual(status.json(), { initialized: false });
      assert.equal(status.headers['cache-control'], 'no-store');
      for (const url of ['/api/projects', '/api/models', '/api/auth/me']) {
        assert.equal((await app.inject({ url, headers: { authorization: `Bearer ${token}` } })).statusCode, 401);
      }
      for (const invalid of [{ username: 'ab', password }, { username: 'u'.repeat(65), password },
        { username, password: 'p'.repeat(11) }, { username, password: 'p'.repeat(257) }]) {
        const response = await app.inject({ method: 'POST', url: '/api/auth/setup', remoteAddress: '127.0.0.10',
          payload: { setupToken: token, ...invalid } });
        assert.equal(response.statusCode, 400);
      }
      const invalidToken = await app.inject({ method: 'POST', url: '/api/auth/setup', remoteAddress: '127.0.0.11',
        payload: { setupToken: `${token}x`, username, password } });
      assert.equal(invalidToken.statusCode, 401);
      assert.deepEqual(invalidToken.json(), { error: 'unauthorized' });
      assert.equal((await login()).statusCode, 401);
    });

    await suite.test('concurrent setup creates one maintainer and only a hashed twelve-hour session', async () => {
      const peer = createApp(store, token, queue, false);
      try {
        const responses = await Promise.all([app, peer, app, peer].map((instance, index) => instance.inject({
          method: 'POST', url: '/api/auth/setup', payload: { setupToken: token, username: `${username}-${index}`, password },
        })));
        assert.equal(responses.filter(response => response.statusCode === 201).length, 1);
        assert.equal(responses.filter(response => response.statusCode === 409).length, 3);
        const winner = responses.find(response => response.statusCode === 201)!.json();
        authUserId = winner.user.id; username = winner.user.username;
        headers.authorization = `Bearer ${winner.token}`;
        assert.deepEqual((await peer.inject({ url: '/api/auth/me', headers })).json(), { user: winner.user });
        assert.notEqual(winner.token, token);
        assert.match(winner.token, /^[A-Za-z0-9_-]{43}$/);
        assert.ok(Date.parse(winner.expiresAt) > Date.now() + 11 * 60 * 60 * 1000);
        const [userCount] = await rows<{ total: number }>(pool, 'SELECT COUNT(*) AS total FROM auth_users');
        assert.equal(Number(userCount!.total), 1);
        const [user] = await rows<{ password_hash: string; password_salt: string }>(pool, 'SELECT password_hash, password_salt FROM auth_users WHERE id = ?', [authUserId]);
        assert.match(user!.password_hash, /^[a-f0-9]{128}$/);
        assert.match(user!.password_salt, /^[a-f0-9]{32}$/);
        assert.equal(JSON.stringify(user).includes(password), false);
        const sessions = await rows<{ token_hash: string; seconds: number }>(pool,
          'SELECT token_hash, TIMESTAMPDIFF(SECOND, created_at, expires_at) AS seconds FROM auth_sessions WHERE user_id = ?', [authUserId]);
        assert.equal(sessions.length, 1);
        assert.equal(sessions[0]!.token_hash, createHash('sha256').update(winner.token).digest('hex'));
        assert.equal(Number(sessions[0]!.seconds), 43200);
        const audit = await rows<{ data: unknown }>(pool, "SELECT data FROM configuration_audit WHERE kind = 'auth.setup' AND data->>'$.userId' = ?", [authUserId]);
        assert.deepEqual(audit.map(event => event.data), [{ userId: authUserId }]);
        assert.deepEqual((await app.inject({ url: '/api/auth/status' })).json(), { initialized: true });
        assert.equal((await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { setupToken: token, username, password } })).statusCode, 409);
      } finally { await peer.close(); }
    });

    await suite.test('login failures are uniform and logout revokes only the current session', async () => {
      for (const payload of [{ username, password: 'incorrect-password' }, { username, password: 'wrong' }, { username: 'unknown-maintainer', password }]) {
        const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload });
        assert.equal(response.statusCode, 401);
        assert.deepEqual(response.json(), { error: 'unauthorized' });
        assert.equal(response.headers['www-authenticate'], 'Bearer');
      }
      const response = await login();
      assert.equal(response.statusCode, 200);
      const session = response.json(), other = { authorization: `Bearer ${session.token}` };
      assert.equal(response.headers['set-cookie'], undefined);
      assert.deepEqual((await app.inject({ url: '/api/auth/me', headers: other })).json(), { user: { id: authUserId, username } });
      assert.equal((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: other })).statusCode, 204);
      assert.equal((await app.inject({ url: '/api/auth/me', headers: other })).statusCode, 401);
      assert.equal((await app.inject({ url: '/api/auth/me', headers })).statusCode, 200);
      assert.equal((await app.inject({ url: '/api/auth/me', headers: { cookie: `token=${session.token}` } })).statusCode, 401);
      assert.equal((await app.inject({ url: `/api/auth/me?token=${session.token}` })).statusCode, 401);
    });

    await suite.test('setup and login attempts are rate limited before password work', async () => {
      for (const [url, max] of [['/api/auth/setup', 5], ['/api/auth/login', 10]] as const) {
        const payload = { username, password: 'incorrect-password', ...(url.endsWith('setup') ? { setupToken: 'incorrect-code' } : {}) };
        for (let index = 0; index < max; index++) {
          assert.equal((await app.inject({ method: 'POST', url, remoteAddress: '127.0.0.50', payload })).statusCode, 401);
        }
        const blocked = await app.inject({ method: 'POST', url, remoteAddress: '127.0.0.50', payload });
        assert.equal(blocked.statusCode, 429);
        assert.equal(blocked.json().error, 'rate_limited');
        assert.ok(Number(blocked.headers['retry-after']) > 0);
      }
    });

    await suite.test('parallel submissions with one idempotency key create one run and one outbox', async () => {
      const key = randomUUID();
      const receipts = await Promise.all(Array.from({ length: 10 }, () => store.submit(projectId, 'operator', key, input)));
      assert.equal(new Set(receipts.map((r) => r.runId)).size, 1);
      assert.equal(receipts.filter((r) => !r.replayed).length, 1);
      const [count] = await rows<{ total: number }>(pool,
        'SELECT COUNT(*) AS total FROM outbox_events o JOIN work_items w ON w.id = o.work_item_id WHERE w.run_id = ?', [receipts[0]!.runId]);
      assert.equal(Number(count!.total), 1);
      await assert.rejects(store.submit(projectId, 'operator', key, { ...input, body: 'Changed requirement' }), /idempotency_key_conflict/);
    });

    await suite.test('competing consumers produce exactly one current attempt', async () => {
      const receipt = await submit();
      const message = await messageFor(receipt.runId);
      const claims = (await Promise.all(Array.from({ length: 8 }, () => store.claim(message, randomUUID())))).filter((claim) => claim !== null);
      assert.equal(claims.length, 1);
      assert.equal(await store.completeIntake(claims[0]!), true);
      assert.equal(await store.completeIntake(claims[0]!), false);
      assert.equal(await store.claim(message, randomUUID()), null);
      assert.equal((await store.run(projectId, receipt.runId)).status, 'waiting_model_capacity');
    });

    await suite.test('cancellation fences a live attempt and duplicate queue deliveries', async () => {
      const receipt = await submit();
      const message = await messageFor(receipt.runId);
      const claim = await store.claim(message, randomUUID());
      assert.equal(await store.cancel(projectId, receipt.runId), true);
      assert.equal(await store.cancel(projectId, receipt.runId), false);
      assert.equal(await store.completeIntake(claim!), false);
      assert.equal(await store.claim(message, randomUUID()), null);
      assert.equal((await store.run(projectId, receipt.runId)).status, 'cancelled');
    });

    await suite.test('completion/cancellation race leaves no active work after cancellation', async () => {
      const receipt = await submit();
      const claim = await store.claim(await messageFor(receipt.runId), randomUUID());
      await Promise.all([store.completeIntake(claim!), store.cancel(projectId, receipt.runId)]);
      const detail = await store.run(projectId, receipt.runId);
      assert.equal(detail.status, 'cancelled');
      assert.ok(detail.workItems.every((work) => ['cancelled', 'succeeded'].includes(work.status)));
    });

    await suite.test('expired lease rejects results, increments generation and eventually exhausts retries', async () => {
      const receipt = await submit();
      for (let attempt = 1; attempt <= 3; attempt++) {
        const message = await messageFor(receipt.runId);
        const claim = await store.claim(message, randomUUID());
        assert.ok(claim);
        await execute(pool, 'UPDATE work_items SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?', [message.workItemId]);
        assert.equal(await store.completeIntake(claim), false);
        await store.reconcile(projectId);
        assert.equal(await store.claim(message, randomUUID()), null);
        assert.equal((await store.run(projectId, receipt.runId)).status, attempt === 3 ? 'failed' : 'queued');
        await execute(pool, 'UPDATE work_items SET next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?', [message.workItemId]);
      }
    });

    await suite.test('MySQL rebuilds a missing queue delivery with a new dispatch identity', async () => {
      const receipt = await submit();
      const original = await messageFor(receipt.runId);
      await publish(queue, original);
      const job = await queue.getJob(`${original.workItemId}-${original.generation}-${original.dispatchSeq}`);
      assert.ok(job);
      await job.remove(); // Simulate loss of this delivery, without flushing shared Redis.
      await execute(pool, 'UPDATE outbox_events SET delivered_at = UTC_TIMESTAMP(6) WHERE work_item_id = ?', [original.workItemId]);
      await execute(pool, 'UPDATE work_items SET last_enqueued_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 61 SECOND) WHERE id = ?', [original.workItemId]);
      await store.reconcile(projectId);
      const rebuilt = await messageFor(receipt.runId);
      assert.equal(rebuilt.dispatchSeq, original.dispatchSeq + 1);
      assert.equal(rebuilt.generation, original.generation);
    });

    await suite.test('outbox redelivery cannot acknowledge another lease owner', async () => {
      const delivery = await store.claimOutbox(randomUUID());
      assert.ok(delivery);
      assert.equal(await store.acknowledgeOutbox({ ...delivery, owner: randomUUID() }), false);
      assert.equal(await store.acknowledgeOutbox(delivery), true);
      assert.equal(await store.acknowledgeOutbox(delivery), false);
    });

    await suite.test('API denies missing credentials, cross-project IDs and invalid payloads', async () => {
      const receipt = await submit();
      assert.equal((await app.inject({ url: '/api/projects' })).statusCode, 401);
      assert.equal((await app.inject({ url: '/api/projects', headers: { authorization: 'Bearer incorrect-password' } })).statusCode, 401);
      assert.equal((await app.inject({ url: `/api/projects/${projectId}/monitor` })).statusCode, 401);
      assert.equal((await app.inject({ url: `/api/projects/${otherProjectId}/runs/${receipt.runId}/delivery`, headers })).statusCode, 404);
      assert.equal((await app.inject({ url: `/api/projects/${randomUUID()}/monitor`, headers })).statusCode, 404);
      const monitor = await app.inject({ url: `/api/projects/${otherProjectId}/monitor`, headers });
      assert.equal(monitor.statusCode, 200);
      assert.deepEqual(monitor.json().counts, []);
      assert.deepEqual(monitor.json().active, []);
      assert.equal((await app.inject({ url: `/api/projects/${otherProjectId}/runs/${receipt.runId}`, headers })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: `/api/projects/${projectId}/submissions`, headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { ...input, allowedAction: 'release' } })).statusCode, 400);
      assert.equal((await app.inject({ url: `/api/projects/${projectId}/events?after=9999999999999999999`, headers })).statusCode, 400);
    });

    await suite.test('submission accepts the advertised Chinese character limit and reports actual oversized bodies', async () => {
      const response = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/submissions`,
        headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { title: '输入边界', body: '验'.repeat(16000) } });
      assert.equal(response.statusCode, 201);
      const [submission] = await rows<{ actor_id: string }>(pool, 'SELECT actor_id FROM submissions WHERE id = ?', [response.json().submissionId]);
      assert.equal(submission!.actor_id, authUserId);
      const oversized = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/submissions`,
        headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { title: '输入边界', body: 'x'.repeat(150000) } });
      assert.equal(oversized.statusCode, 413);
      assert.equal(oversized.json().error, 'request_body_too_large');
    });
    await suite.test('project events have committed order and can replay from a BIGINT string cursor', async () => {
      const events = await store.events(projectId, '0');
      assert.ok(events.length > 2);
      for (let index = 1; index < events.length; index++) assert.equal(BigInt(events[index]!.id), BigInt(events[index - 1]!.id) + 1n);
      const cursor = events[1]!.id;
      assert.ok((await store.events(projectId, cursor)).every((event) => BigInt(event.id) > BigInt(cursor)));
      assert.equal((await store.events(otherProjectId, '0')).length, 0);
    });

    await suite.test('authenticated SSE replays over HTTP from Last-Event-ID and closes on disconnect', async () => {
      const history = await store.events(projectId, '0');
      const cursor = history[0]!.id;
      address = await app.listen({ host: '127.0.0.1', port: 0 });
      const stop = new AbortController();
      const received: string[] = [];
      try {
        const response = await fetch(`${address}/api/projects/${projectId}/events`, {
          headers: { ...headers, 'Last-Event-ID': cursor },
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        const parse = eventParser((id) => received.push(id));
        try {
          while (!received.length) {
            const chunk = await reader.read();
            assert.equal(chunk.done, false);
            parse(decoder.decode(chunk.value, { stream: true }));
          }
          assert.equal(received[0], history[1]!.id);
          assert.ok(received.every((id) => BigInt(id) > BigInt(cursor)));
        } finally { await reader.cancel(); reader.releaseLock(); }
      } finally { stop.abort(); }
    });

    await suite.test('password rotation revokes all sessions including a racing old-password login', async () => {
      const invalid = await app.inject({ method: 'PUT', url: '/api/auth/password', headers,
        payload: { currentPassword: 'incorrect-password', password: randomUUID() } });
      assert.equal(invalid.statusCode, 400);
      assert.deepEqual(invalid.json(), { error: 'invalid_current_password' });
      assert.equal((await app.inject({ url: '/api/auth/me', headers })).statusCode, 200);
      const other = (await login()).json();
      const [before] = await rows<{ password_salt: string; password_hash: string }>(pool,
        'SELECT password_salt, password_hash FROM auth_users WHERE id = ?', [authUserId]);
      const oldPassword = password, next = randomUUID();
      const [racing, changed] = await Promise.all([
        login(),
        app.inject({ method: 'PUT', url: '/api/auth/password', headers, payload: { currentPassword: password, password: next } }),
      ]);
      assert.equal(changed.statusCode, 204);
      assert.ok([200, 401].includes(racing.statusCode));
      const revoked = [headers.authorization, `Bearer ${other.token}`];
      if (racing.statusCode === 200) revoked.push(`Bearer ${racing.json().token}`);
      for (const authorization of revoked) assert.equal((await app.inject({ url: '/api/auth/me', headers: { authorization } })).statusCode, 401);
      const [after] = await rows<{ password_salt: string; password_hash: string }>(pool,
        'SELECT password_salt, password_hash FROM auth_users WHERE id = ?', [authUserId]);
      assert.notEqual(after!.password_salt, before!.password_salt);
      assert.notEqual(after!.password_hash, before!.password_hash);
      assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.31',
        payload: { username, password: oldPassword } })).statusCode, 401);
      password = next;
      const session = await login(); assert.equal(session.statusCode, 200);
      headers.authorization = `Bearer ${session.json().token}`;
    });

    await suite.test('SSE terminates the same session after logout, expiry and password rotation', async () => {
      for (const reason of ['logout', 'expiry', 'password'] as const) {
        const session = await login('127.0.0.32'); assert.equal(session.statusCode, 200);
        const streamToken: string = session.json().token;
        const streamHeaders = { authorization: `Bearer ${streamToken}` };
        const response = await fetch(`${address}/api/projects/${projectId}/events?after=${await store.eventHead(projectId)}`, {
          headers: streamHeaders, signal: AbortSignal.timeout(5000),
        });
        assert.equal(response.status, 200);
        const reader = response.body!.getReader();
        try {
          assert.equal((await reader.read()).done, false);
          if (reason === 'logout') {
            assert.equal((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: streamHeaders })).statusCode, 204);
          } else if (reason === 'expiry') {
            await execute(pool, 'UPDATE auth_sessions SET expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE token_hash = ?',
              [createHash('sha256').update(streamToken).digest('hex')]);
          } else {
            const next = randomUUID();
            assert.equal((await app.inject({ method: 'PUT', url: '/api/auth/password', headers,
              payload: { currentPassword: password, password: next } })).statusCode, 204);
            password = next;
          }
          // Another valid session for this user must not rescue the original stream.
          const fresh = await login('127.0.0.33'); assert.equal(fresh.statusCode, 200);
          headers.authorization = `Bearer ${fresh.json().token}`;
          while (!(await reader.read()).done) { /* Drain until the server ends, not a client abort. */ }
          assert.equal((await app.inject({ url: '/api/auth/me', headers: streamHeaders })).statusCode, 401);
          assert.equal((await app.inject({ url: '/api/auth/me', headers })).statusCode, 200);
        } finally { await reader.cancel(); reader.releaseLock(); }
      }
      const audit = await rows<{ data: unknown }>(pool, "SELECT data FROM configuration_audit WHERE kind LIKE 'auth.%' AND data->>'$.userId' = ?", [authUserId]);
      assert.ok(audit.length > 1);
      assert.ok(audit.every(event => JSON.stringify(event.data) === JSON.stringify({ userId: authUserId })));
    });

    await suite.test('real BullMQ worker completes intake without fabricating a semantic decision', async () => {
      const receipt = await submit();
      const message = await messageFor(receipt.runId);
      const worker = createIntakeWorker(async (received) => {
        const claim = await store.claim(received, randomUUID());
        if (claim) await store.completeIntake(claim);
      }, 4);
      worker.on('error', () => undefined);
      try {
        await worker.waitUntilReady();
        await publish(queue, message);
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          if ((await store.run(projectId, receipt.runId)).status === 'waiting_model_capacity') break;
          await delay(50);
        }
        const detail = await store.run(projectId, receipt.runId);
        assert.equal(detail.status, 'waiting_model_capacity');
        assert.equal(detail.reason, 'decision_adapter_not_configured');
        assert.equal(detail.workItems.filter((work) => work.status === 'succeeded').length, 1);
      } finally { await worker.close(); }
    });
  } finally {
    await app.close();
    await queue.obliterate({ force: true }).catch(() => undefined); // Dedicated test prefix, no other queues.
    await queue.close();
    for (const table of ['audit_events', 'outbox_events', 'attempts', 'work_items', 'unit_runs', 'unit_sources', 'submissions', 'change_units']) {
      await execute(pool, `DELETE FROM ${table} WHERE project_id IN (?, ?)`, [projectId, otherProjectId]).catch(() => undefined);
    }
    await execute(pool, 'DELETE FROM projects WHERE id IN (?, ?)', [projectId, otherProjectId]).catch(() => undefined);
    if (authUserId) {
      await execute(pool, 'DELETE FROM auth_users WHERE id = ?', [authUserId]);
      await execute(pool, "DELETE FROM configuration_audit WHERE kind LIKE 'auth.%' AND data->>'$.userId' = ?", [authUserId]);
    }
    await authLock.query("SELECT RELEASE_LOCK('autoship_test_auth_fixture')"); authLock.release();
    await pool.end();
    await migrationPool.end();
  }
});
