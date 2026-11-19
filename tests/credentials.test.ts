import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'mysql2/promise';
import type { CredentialKind, CredentialView } from '../packages/contracts/src/connections.js';
import { createCredential, getCredential, listCredentials, readCredential } from '../packages/store/src/credentials.js';

// This driver stub exercises crypto and projection only, not MySQL semantics.
// Persistence, uniqueness and UPDATE behavior are tested against real MySQL.
function cryptoFixture() {
  let saved: (CredentialView & { ciphertext: Buffer; iv: Buffer; tag: Buffer }) | undefined;
  const pool = { async execute(sql: string, values: unknown[] = []) {
    if (sql.startsWith('INSERT INTO credentials ')) {
      saved = { id: values[0] as string, name: values[1] as string, kind: values[2] as CredentialKind,
        ciphertext: values[3] as Buffer, iv: values[4] as Buffer, tag: values[5] as Buffer, masked: values[6] as string,
        status: 'not_checked', reason: null, metadata: null, createdAt: '2026-01-01T00:00:00.000000Z', verifiedAt: null };
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('INSERT INTO configuration_audit')) return [{ affectedRows: 1 }, []];
    assert.match(sql, /^SELECT /);
    // Deliberately return extra columns to test the public projection too.
    return [saved ? [saved] : [], []];
  } } as unknown as Pool;
  Object.assign(pool, { getConnection: async () => ({ execute: pool.execute.bind(pool), query: async () => [],
    beginTransaction: async () => undefined, commit: async () => undefined, rollback: async () => undefined, release: () => undefined }) });
  return { pool, row() { assert.ok(saved); return saved; } };
}

test('credential encryption boundary uses only the configured temporary master-key file', async suite => {
  const directory = await mkdtemp(join(tmpdir(), 'autoship-credential-unit-'));
  const path = join(directory, 'master_key');
  const previous = process.env.AUTOSHIP_MASTER_KEY_FILE;
  // Deliberately public dummy bytes; never a production/provider key.
  const dummyKey = Buffer.alloc(32, 0x42).toString('base64');
  process.env.AUTOSHIP_MASTER_KEY_FILE = path;
  suite.after(async () => {
    if (previous === undefined) delete process.env.AUTOSHIP_MASTER_KEY_FILE;
    else process.env.AUTOSHIP_MASTER_KEY_FILE = previous;
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(path, `${dummyKey}\n`, { mode: 0o600 });

  await suite.test('normal creates ignore body IDs, return safe views and use fresh nonces', async () => {
    const secret = '  synthetic-unit-only-not-a-provider-key-1234';
    const input = { name: ' Unit credential ', kind: 'github' as const, secret, id: 'LEGACY_GITHUB_TOKEN' };
    const first = cryptoFixture(), second = cryptoFixture();
    const created = await createCredential(first.pool, input);
    const another = await createCredential(second.pool, input);
    assert.match(created.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(created.id, another.id);
    assert.equal(created.name, 'Unit credential');
    assert.equal(created.masked, '****1234');
    assert.equal(created.status, 'not_checked');
    assert.equal(created.verifiedAt, null);
    assert.equal(await readCredential(first.pool, created.id, 'github'), secret);
    assert.notDeepEqual(first.row().iv, second.row().iv);
    assert.notDeepEqual(first.row().ciphertext, Buffer.from(secret));
    assert.deepEqual(await listCredentials(first.pool), [created]);
    assert.deepEqual(await getCredential(first.pool, created.id), created);
    for (const forbidden of ['secret', 'ciphertext', 'iv', 'tag']) assert.equal(forbidden in created, false);
    assert.equal(JSON.stringify(created).includes(secret), false);
    assert.equal(JSON.stringify(created).includes(dummyKey), false);
  });

  await suite.test('trusted migration accepts legacy IDs and short values stay fully masked', async () => {
    const legacy: [string, CredentialKind][] = [
      ['TYPESAFE_API_KEY', 'typesafe'], ['CODE_MODEL_API_KEY', 'deepseek'], ['LEGACY_GITHUB_TOKEN', 'github'],
    ];
    for (const [id, kind] of legacy) {
      const fixture = cryptoFixture();
      const created = await createCredential(fixture.pool, { name: 'Synthetic migration', kind, secret: 'x' }, id);
      assert.equal(created.id, id);
      assert.equal(created.masked, '****');
      assert.equal(await readCredential(fixture.pool, id, kind), 'x');
    }
  });

  await suite.test('authentication rejects altered bytes, IDs, kinds and truncated tags', async () => {
    const fixture = cryptoFixture();
    const created = await createCredential(fixture.pool, { name: 'Tampering', kind: 'github', secret: 'synthetic-tamper-material-ABCD' });
    const row = fixture.row();
    await assert.rejects(readCredential(fixture.pool, created.id, 'deepseek'), { message: 'credential_kind_mismatch' });
    for (const field of ['ciphertext', 'iv', 'tag'] as const) {
      const original = row[field], changed = Buffer.from(original);
      changed[0] = changed[0]! ^ 1;
      row[field] = changed;
      try { await assert.rejects(readCredential(fixture.pool, row.id, row.kind), { message: 'credential_decryption_failed' }); }
      finally { row[field] = original; }
    }
    row.id = 'copied-credential-id';
    await assert.rejects(readCredential(fixture.pool, row.id, row.kind), { message: 'credential_decryption_failed' });
    row.id = created.id;
    row.kind = 'typesafe';
    await assert.rejects(readCredential(fixture.pool, row.id, row.kind), { message: 'credential_decryption_failed' });
    row.kind = 'github';
    row.tag = row.tag.subarray(0, 8);
    await assert.rejects(readCredential(fixture.pool, row.id, row.kind), { message: 'credential_decryption_failed' });
  });

  await suite.test('missing, malformed or replaced master keys never fall back to cached material', async () => {
    const fixture = cryptoFixture(), input = { name: 'Key boundary', kind: 'deepseek' as const, secret: 'synthetic-boundary-material-5678' };
    const created = await createCredential(fixture.pool, input);
    try {
      process.env.AUTOSHIP_MASTER_KEY_FILE = join(directory, 'missing');
      await assert.rejects(createCredential(fixture.pool, input), { message: 'credential_store_not_ready' });
      await assert.rejects(readCredential(fixture.pool, created.id, input.kind), { message: 'credential_store_not_ready' });
      assert.deepEqual(await listCredentials(fixture.pool), [created]);
      process.env.AUTOSHIP_MASTER_KEY_FILE = path;
      for (const invalid of ['', 'not-base64', Buffer.alloc(31).toString('base64'), Buffer.alloc(33).toString('base64'), `${dummyKey.slice(0, -2)}B=`]) {
        await writeFile(path, invalid);
        await assert.rejects(createCredential(fixture.pool, input), { message: 'credential_store_not_ready' });
        await assert.rejects(readCredential(fixture.pool, created.id, input.kind), { message: 'credential_store_not_ready' });
      }
      await writeFile(path, Buffer.alloc(32, 0x43).toString('base64'));
      await assert.rejects(readCredential(fixture.pool, created.id, input.kind), { message: 'credential_decryption_failed' });
      await writeFile(path, dummyKey);
      assert.equal(await readCredential(fixture.pool, created.id, input.kind), input.secret);
    } finally {
      process.env.AUTOSHIP_MASTER_KEY_FILE = path;
      await writeFile(path, dummyKey);
    }
  });

  await suite.test('database write errors cannot disclose SQL parameters or their cause', async () => {
    const pool = { async execute() {
      throw Object.assign(new Error('driver error with sensitive SQL'), { sql: 'sensitive parameter dump' });
    } } as unknown as Pool;
    await assert.rejects(createCredential(pool, { name: 'Failure', kind: 'github', secret: 'synthetic-error-material-9012' }), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'credential_store_unavailable');
      assert.equal('sql' in error, false);
      assert.equal('cause' in error, false);
      return true;
    });
  });
});
