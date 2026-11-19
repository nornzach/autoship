import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelRoute } from '../../packages/contracts/src/delivery.js';
import { createDatabase, createMigrationDatabase, execute, rows } from '../../packages/store/src/db.js';
import { migrate } from '../../packages/store/src/migrate.js';
import { createCredential, readCredential } from '../../packages/store/src/credentials.js';
import { finishCall, reserveCall } from '../../packages/store/src/model-budget.js';
import { DeliveryStore } from '../../packages/store/src/delivery-store.js';

if (!/^autoship_test_[a-z0-9_]+$/.test(process.env.MYSQL_DATABASE ?? '') || !/^autoship-test-[a-z0-9-]+$/.test(process.env.QUEUE_PREFIX ?? '')) throw new Error('dedicated_test_environment_required');

test('configurable model routes: reentrant migration, constraints, generic keys and price-aware budget in real MySQL', async suite => {
  const directory = await mkdtemp(join(tmpdir(), 'autoship-flex-routes-'));
  const previous = process.env.AUTOSHIP_MASTER_KEY_FILE;
  const pool = createDatabase(), migrations = createMigrationDatabase();
  const legacyId = `flex-${randomUUID().slice(0, 8)}`, pricedId = `flex-${randomUUID().slice(0, 8)}`;
  const routeIds = [legacyId, pricedId];
  const credentialIds: string[] = [];
  process.env.AUTOSHIP_MASTER_KEY_FILE = join(directory, 'master_key');
  suite.after(async () => {
    if (previous === undefined) delete process.env.AUTOSHIP_MASTER_KEY_FILE; else process.env.AUTOSHIP_MASTER_KEY_FILE = previous;
    try {
      await execute(pool, "DELETE FROM model_calls WHERE route_id IN (?, ?)", routeIds);
      await execute(pool, 'DELETE FROM model_routes WHERE id IN (?, ?)', routeIds);
      for (const id of credentialIds) await execute(pool, 'DELETE FROM credentials WHERE id = ?', [id]);
    } finally { await Promise.all([pool.end(), migrations.end(), rm(directory, { recursive: true, force: true })]); }
  });
  await writeFile(process.env.AUTOSHIP_MASTER_KEY_FILE, Buffer.alloc(32, 0x41).toString('base64'), { mode: 0o600 });
  await migrate(migrations);

  await suite.test('migration 030 can be replayed and legacy rows keep the openai_chat default with no explicit price', async () => {
    await execute(pool, "INSERT INTO model_routes(id,name,role,provider,model,endpoint) VALUES (?,?,?,?,?,?)",
      [legacyId, 'legacy', 'coding', 'openai', 'deepseek-flash', 'https://api.deepseek.com']);
    const source = await readFile(new URL('../../migrations/030_flexible_model_routes.sql', import.meta.url), 'utf8');
    const connection = await migrations.getConnection();
    try { await connection.query(source); await connection.query(source); } finally { connection.release(); }
    const [legacy] = (await new DeliveryStore(pool).routes()).filter(route => route.id === legacyId);
    assert.equal(legacy?.protocol, 'openai_chat');
    assert.equal(legacy?.inputUsdPerMtok, null);
    assert.equal(legacy?.outputUsdPerMtok, null);
  });

  await suite.test('database rejects unknown protocols and half-specified or non-positive prices', async () => {
    const insert = (protocol: string, input: number | null, output: number | null) => execute(pool,
      'INSERT INTO model_routes(id,name,role,provider,model,endpoint,protocol,input_usd_per_mtok,output_usd_per_mtok) VALUES (?,?,?,?,?,?,?,?,?)',
      [pricedId, 'bad', 'coding', 'openai', 'm', 'https://llm.example.com', protocol, input, output]);
    await assert.rejects(insert('grpc', 1, 1), /protocol_chk|Check constraint/i);
    await assert.rejects(insert('anthropic_messages', 3, null), /price_chk|Check constraint/i);
    await assert.rejects(insert('anthropic_messages', 0, 1), /price_chk|Check constraint/i);
    await insert('anthropic_messages', 3, 15);
    const [stored] = (await new DeliveryStore(pool).routes()).filter(route => route.id === pricedId);
    assert.deepEqual([stored?.protocol, stored?.inputUsdPerMtok, stored?.outputUsdPerMtok], ['anthropic_messages', 3, 15]);
  });

  await suite.test('generic model_key credentials round-trip and are not readable as another kind', async () => {
    const credential = await createCredential(pool, { name: 'Synthetic model key', kind: 'model_key', secret: 'synthetic-secret-value' });
    credentialIds.push(credential.id);
    assert.equal(credential.kind, 'model_key');
    assert.equal(await readCredential(pool, credential.id, ['model_key', 'deepseek']), 'synthetic-secret-value');
    await assert.rejects(readCredential(pool, credential.id, 'typesafe'), /credential_kind_mismatch/);
  });

  await suite.test('a dearer route reserves more of the shared budget than the pilot price would', async () => {
    const base: ModelRoute = { id: pricedId, name: 'priced', role: 'coding', provider: 'openai', model: 'm', endpoint: 'https://llm.example.com',
      credentialRef: null, revision: 1, probeStatus: 'ready', probeReason: null, probeDigest: null, protocol: 'anthropic_messages' };
    const limits = { maxRequestBytes: 1048576, maxCalls: 12, maxOutputTokens: 4096 };
    await execute(pool, "DELETE FROM model_calls WHERE budget_id = 'live-pilot'");
    await execute(pool, "DELETE FROM model_budgets WHERE id = 'live-pilot'");
    // Enough for the pilot price (~$0.32) but not for $3/$15 per Mtok (~$3.2).
    await execute(pool, "INSERT INTO model_budgets(id, limit_microusd, max_calls) VALUES ('live-pilot', 1000000, 10)");
    const context = { pool, purpose: 'integration', limits };
    const cheap = await reserveCall(context, { ...base, inputUsdPerMtok: null, outputUsdPerMtok: null }, 'a'.repeat(64));
    await finishCall(context, cheap, { input: 1, output: 1, model: 'm', digest: 'c'.repeat(64), cost: 1 }, null);
    await assert.rejects(reserveCall(context, { ...base, inputUsdPerMtok: 3, outputUsdPerMtok: 15 }, 'b'.repeat(64)), /model_budget_exhausted/);
    await execute(pool, "UPDATE model_budgets SET limit_microusd = 5000000 WHERE id = 'live-pilot'");
    const dear = await reserveCall(context, { ...base, inputUsdPerMtok: 3, outputUsdPerMtok: 15 }, 'd'.repeat(64));
    const [hold] = await rows<{ charged_microusd: number }>(pool, 'SELECT charged_microusd FROM model_calls WHERE id = ?', [dear]);
    assert.equal(Number(hold?.charged_microusd), Math.ceil(1048576 * 3 + 4096 * 15));
  });
});
