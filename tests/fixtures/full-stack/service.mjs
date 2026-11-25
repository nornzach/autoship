import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { analytics, broker, cache, db, topic } from './clients.mjs';

await db.query(await readFile(new URL('migration.sql', import.meta.url), 'utf8'));
await analytics.command({ query: 'CREATE TABLE orders (id UInt32, amount UInt32) ENGINE=MergeTree ORDER BY id' });
await cache.connect();
const admin = broker.admin();
await admin.connect();
await admin.createTopics({ topics: [{ topic, numPartitions: 1, replicationFactor: 1 }] });
await admin.disconnect();
const producer = broker.producer({ allowAutoTopicCreation: false });
await producer.connect();
const consumer = broker.consumer({ groupId: 'analytics', allowAutoTopicCreation: false });
await consumer.connect();
await consumer.subscribe({ topic, fromBeginning: true });
await consumer.run({ eachMessage: async ({ message }) => {
  await analytics.insert({ table: 'orders', values: [JSON.parse(message.value.toString())], format: 'JSONEachRow' });
} });

createServer(async (request, response) => {
  try {
    if (request.url === '/health') { response.end('ready'); return; }
    if (request.url === '/orders' && request.method === 'POST') {
      const { amount } = JSON.parse(await text(request));
      const [result] = await db.execute('INSERT INTO orders (amount) VALUES (?)', [amount]);
      const order = { id: result.insertId, amount };
      await cache.set(`orders:${order.id}`, JSON.stringify(order));
      await producer.send({ topic, acks: -1, messages: [{ key: String(order.id), value: JSON.stringify(order) }] });
      response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(order));
      return;
    }
    if (request.url === '/orders' && request.method === 'GET') {
      const [orders] = await db.query('SELECT id, amount FROM orders ORDER BY id');
      const order = orders[0];
      const label = `Order ${order.id}: ${order.amount}`;
      const react = renderToStaticMarkup(createElement('p', { 'data-view': 'react' }, label));
      const vue = await renderToString(createSSRApp({ render: () => h('p', { 'data-view': 'vue' }, label) }));
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(react + vue);
      return;
    }
    response.writeHead(404).end();
  } catch (error) {
    console.error(error);
    response.writeHead(500).end('fixture failed');
  }
}).listen(8001, '127.0.0.1');
