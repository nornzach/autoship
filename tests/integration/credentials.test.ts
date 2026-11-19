import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CredentialKind, CredentialView } from '../../packages/contracts/src/connections.js';
import { createDatabase, createMigrationDatabase, execute, rows } from '../../packages/store/src/db.js';
import { migrate } from '../../packages/store/src/migrate.js';
import { createCredential, getCredential, listCredentials, readCredential, recordCredentialCheck } from '../../packages/store/src/credentials.js';

if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '') || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')) throw new Error('dedicated_test_environment_required');

interface EncryptedRow { ciphertext: Buffer; iv: Buffer; tag: Buffer }

function assertSafe(view: CredentialView, secret: string) {
  assert.deepEqual(Object.keys(view).sort(), ['id', 'name', 'kind', 'masked', 'status', 'reason', 'metadata', 'createdAt', 'verifiedAt'].sort());
  assert.equal(JSON.stringify(view).includes(secret), false);
}

test('credentials persist immutable encrypted values and safe check metadata in real MySQL', async suite => {
  const directory = await mkdtemp(join(tmpdir(), 'autoship-credential-mysql-'));
  const previous = process.env.AUTOSHIP_MASTER_KEY_FILE;
  const path = join(directory, 'master_key');
  const pool = createDatabase(), migrations = createMigrationDatabase();
  const ids = new Set<string>();
  process.env.AUTOSHIP_MASTER_KEY_FILE = path;
  suite.after(async () => {
    if (previous === undefined) delete process.env.AUTOSHIP_MASTER_KEY_FILE;
    else process.env.AUTOSHIP_MASTER_KEY_FILE = previous;
    try {
      // Only remove records created by this test; do not erase another suite's data.
      for (const id of ids) await execute(pool, 'DELETE FROM credentials WHERE id = ?', [id]);
    } finally { await Promise.all([pool.end(), migrations.end(), rm(directory, { recursive: true, force: true })]); }
  });
  // Public, deterministic test bytes, unrelated to any existing deployment key.
  await writeFile(path, Buffer.alloc(32, 0x37).toString('base64'), { mode: 0o600 });
  await migrate(migrations);

  async function create(kind: CredentialKind, secret: string, id?: string) {
    if (id) ids.add(id);
    const result = await createCredential(pool, { name: 'Synthetic integration credential', kind, secret }, id);
    ids.add(result.id);
    return result;
  }
  async function encrypted(id: string): Promise<EncryptedRow> {
    const [row] = await rows<EncryptedRow>(pool, 'SELECT ciphertext, iv, tag FROM credentials WHERE id = ?', [id]);
    assert.ok(row);
    return row;
  }

  await suite.test('migration DDL is reentrant and adds a nullable Git credential selector', async () => {
    const source = await readFile(new URL('../../migrations/010_credentials.sql', import.meta.url), 'utf8');
    const connection = await migrations.getConnection();
    try { await connection.query(source); await connection.query(source); }
    finally { connection.release(); }
    const [column] = await rows<{ nullable: string; size: number | string }>(pool, `SELECT IS_NULLABLE AS nullable, CHARACTER_MAXIMUM_LENGTH AS size
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'project_execution' AND COLUMN_NAME = 'github_credential_id'`);
    assert.equal(column?.nullable, 'YES');
    assert.equal(Number(column?.size), 64);
  });

  await suite.test('create/get/list expose only views and all kinds round-trip without plaintext storage', async () => {
    const created: { view: CredentialView; secret: string }[] = [];
    for (const kind of ['github', 'typesafe', 'deepseek'] as const) {
      const secret = `synthetic-integration-only-${kind}-1234`;
      const view = await create(kind, secret);
      created.push({ view, secret });
      assert.match(view.id, /^[0-9a-f-]{36}$/);
      assert.equal(view.kind, kind);
      assert.equal(view.masked, '****1234');
      assert.equal(view.status, 'not_checked');
      assert.equal(view.reason, null);
      assert.equal(view.metadata, null);
      assert.equal(view.verifiedAt, null);
      assert.ok(Number.isFinite(Date.parse(view.createdAt)));
      assertSafe(view, secret);
      assert.deepEqual(await getCredential(pool, view.id), view);
      assert.equal(await readCredential(pool, view.id, kind), secret);
      const stored = await encrypted(view.id);
      assert.ok(Buffer.isBuffer(stored.ciphertext));
      assert.notDeepEqual(stored.ciphertext, Buffer.from(secret));
      assert.equal(stored.iv.length, 12);
      assert.equal(stored.tag.length, 16);
    }
    const listed = await listCredentials(pool);
    for (const { view, secret } of created) {
      const item = listed.find(candidate => candidate.id === view.id);
      assert.ok(item);
      assertSafe(item, secret);
      assert.deepEqual(item, view);
    }
  });

  await suite.test('only verification metadata changes; replacing a secret creates a separate immutable id', async () => {
    const oldSecret = 'synthetic-rotation-old-value-ABCD', newSecret = 'synthetic-rotation-new-value-EFGH';
    const old = await create('github', oldSecret, `LEGACY_TEST_${randomUUID()}`);
    const before = await encrypted(old.id);
    await recordCredentialCheck(pool, old.id, { status: 'ready', reason: null, metadata: { login: 'synthetic-account', probe: 'fixture-only' } });
    const checked = await getCredential(pool, old.id);
    assert.ok(checked?.verifiedAt);
    assert.ok(Number.isFinite(Date.parse(checked.verifiedAt)));
    assert.equal(checked.status, 'ready');
    assert.deepEqual(checked.metadata, { login: 'synthetic-account', probe: 'fixture-only' });
    assert.equal(checked.createdAt, old.createdAt);
    assert.deepEqual(await encrypted(old.id), before);
    const replacement = await create('github', newSecret);
    assert.notEqual(replacement.id, old.id);
    await assert.rejects(createCredential(pool, { name: old.name, kind: 'github', secret: newSecret }, old.id), { message: 'credential_id_exists' });
    assert.equal(await readCredential(pool, old.id, 'github'), oldSecret);
    assert.equal(await readCredential(pool, replacement.id, 'github'), newSecret);
    assert.deepEqual(await encrypted(old.id), before);
    await recordCredentialCheck(pool, old.id, { status: 'unavailable', reason: 'synthetic_probe_rejected', metadata: null });
    const unavailable = await getCredential(pool, old.id);
    assert.equal(unavailable?.reason, 'synthetic_probe_rejected');
    assert.equal(unavailable?.status, 'unavailable');
    assert.equal(unavailable?.metadata, null);
    assert.ok(unavailable?.verifiedAt);
    await recordCredentialCheck(pool, old.id, { status: 'not_checked', reason: null, metadata: null });
    assert.equal((await getCredential(pool, old.id))?.verifiedAt, null);
    assert.equal(await readCredential(pool, old.id, 'github'), oldSecret);
    assert.deepEqual(await encrypted(old.id), before);
  });

  await suite.test('concurrent trusted creates cannot replace the first committed value', async () => {
    const id = `MIGRATION_TEST_${randomUUID()}`;
    ids.add(id);
    const secrets = ['synthetic-concurrent-first-value-1234', 'synthetic-concurrent-second-value-5678'];
    const results = await Promise.allSettled(secrets.map(secret => create('typesafe', secret, id)));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const winner = results.findIndex(result => result.status === 'fulfilled');
    const rejected = results.find(result => result.status === 'rejected');
    assert.ok(rejected?.status === 'rejected');
    assert.equal((rejected.reason as Error).message, 'credential_id_exists');
    assert.equal(await readCredential(pool, id, 'typesafe'), secrets[winner]);
  });

  await suite.test('kind mismatches, corrupt ciphertext and transplanted envelopes are rejected', async () => {
    const source = await create('github', 'synthetic-integrity-source-value-5678');
    const original = await encrypted(source.id);
    await assert.rejects(readCredential(pool, source.id, 'typesafe'), { message: 'credential_kind_mismatch' });
    // Intentional SQL corruption bypasses the insert-only store to test GCM.
    for (const field of ['ciphertext', 'iv', 'tag'] as const) {
      const changed = Buffer.from(original[field]);
      changed[0] = changed[0]! ^ 1;
      await execute(pool, `UPDATE credentials SET ${field} = ? WHERE id = ?`, [changed, source.id]);
      try { await assert.rejects(readCredential(pool, source.id, 'github'), { message: 'credential_decryption_failed' }); }
      finally { await execute(pool, `UPDATE credentials SET ${field} = ? WHERE id = ?`, [original[field], source.id]); }
    }
    const target = await create('github', 'synthetic-integrity-target-value-9012');
    await execute(pool, 'UPDATE credentials SET ciphertext = ?, iv = ?, tag = ? WHERE id = ?', [original.ciphertext, original.iv, original.tag, target.id]);
    await assert.rejects(readCredential(pool, target.id, 'github'), { message: 'credential_decryption_failed' });
    await execute(pool, "UPDATE credentials SET kind = 'deepseek' WHERE id = ?", [source.id]);
    try { await assert.rejects(readCredential(pool, source.id, 'deepseek'), { message: 'credential_decryption_failed' }); }
    finally { await execute(pool, "UPDATE credentials SET kind = 'github' WHERE id = ?", [source.id]); }
  });

  await suite.test('unknown IDs cannot be read or verified and do not fall back to environment secrets', async () => {
    const id = `CREDENTIAL_TEST_${randomUUID().replaceAll('-', '')}`;
    process.env[id] = 'synthetic-environment-fallback-value';
    try {
      assert.equal(await getCredential(pool, id), null);
      await assert.rejects(readCredential(pool, id, 'github'), { message: 'credential_not_found' });
      await assert.rejects(recordCredentialCheck(pool, id, { status: 'ready', reason: null, metadata: {} }), { message: 'credential_not_found' });
    } finally { delete process.env[id]; }
  });
});
