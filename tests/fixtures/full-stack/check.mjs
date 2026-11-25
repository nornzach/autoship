import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { analytics, cache, db } from './clients.mjs';

const target = 'http://127.0.0.1:8000';
const queryAnalytics = async () => (await analytics.query({ query: 'SELECT id, amount FROM orders ORDER BY id', format: 'JSONEachRow' })).json();
try {
  await cache.connect();
  const [empty] = await db.query('SELECT id FROM orders');
  assert.deepEqual(empty, []);
  assert.equal(await cache.get('orders:1'), null);
  assert.deepEqual(await queryAnalytics(), []);

  const response = await fetch(`${target}/orders`, { method: 'POST', body: JSON.stringify({ amount: 42 }), signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 201, await response.clone().text());
  const order = await response.json();
  assert.deepEqual(order, { id: 1, amount: 42 });
  const [rows] = await db.query('SELECT id, amount FROM orders');
  assert.deepEqual(rows, [order]);
  assert.deepEqual(JSON.parse(await cache.get(`orders:${order.id}`)), order);

  const deadline = Date.now() + 15000;
  let aggregate = await queryAnalytics();
  while (!aggregate.length && Date.now() < deadline) {
    await delay(250);
    aggregate = await queryAnalytics();
  }
  assert.deepEqual(aggregate, [order]);

  const page = await fetch(`${target}/orders`, { signal: AbortSignal.timeout(5000) });
  assert.equal(page.status, 200);
  const html = await page.text();
  for (const view of ['react', 'vue']) assert.ok(html.includes(`<p data-view="${view}">Order 1: 42</p>`), html);
  console.log('Verified Go HTTP → Node → MySQL/InnoDB + Redis + Redpanda consumer → ClickHouse/MergeTree; Vue and React rendered the persisted order');
} finally {
  if (cache.isOpen) await cache.quit();
  await Promise.all([db.end(), analytics.close()]);
}
