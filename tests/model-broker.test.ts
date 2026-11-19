import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type { Pool } from 'mysql2/promise';
import type { ModelRoute } from '../packages/contracts/src/delivery.js';
import { modelBroker } from '../packages/delivery/src/model-broker.js';

const route: ModelRoute = { id: 'broker-test', name: 'test', role: 'coding', provider: 'openai', model: 'test', endpoint: 'https://example.invalid', credentialRef: null, revision: 1, probeStatus: 'ready', probeReason: null, probeDigest: null };

test('closing the broker aborts upstream work and waits for settlement', { timeout: 5000 }, async () => {
  const directory = await mkdtemp(`${tmpdir()}/autoship-close-`);
  const controller = new AbortController();
  let entered!: () => void, settle!: () => void, cancelled!: () => void, settled = false, upstreamSignal: AbortSignal | undefined;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const settlement = new Promise<void>(resolve => { settle = resolve; });
  const aborted = new Promise<void>(resolve => { cancelled = resolve; });
  const broker = await modelBroker(directory, route, { pool: {} as Pool, purpose: 'test' }, controller.signal, undefined,
    async (_route, _body, _context, signal) => {
      upstreamSignal = signal; entered();
      try { await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('request_aborted')), { once: true })); }
      finally { cancelled(); await settlement; settled = true; }
      throw new Error('unreachable');
    });
  try {
    const finished = new Promise<void>(resolve => {
      const req = request({ socketPath: `${directory}/broker/model.sock`, method: 'POST', path: '/v1/chat/completions' }, response => { response.resume(); response.on('end', resolve); });
      req.on('error', () => resolve()); req.end(JSON.stringify({ messages: [] }));
    });
    await started;
    let closed = false;
    const closing = broker.close().then(() => { closed = true; });
    await aborted;
    assert.equal(upstreamSignal?.aborted, true);
    assert.equal(closed, false);
    settle(); await closing;
    assert.equal(settled, true);
    await finished;
  } finally { settle(); controller.abort(); await broker.close(); await rm(directory, { recursive: true, force: true }); }
});

test('client disconnect cancels upstream work without closing the broker', { timeout: 5000 }, async () => {
  const directory = await mkdtemp(`${tmpdir()}/autoship-disconnect-`);
  let entered!: () => void, finished!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const settled = new Promise<void>(resolve => { finished = resolve; });
  const broker = await modelBroker(directory, route, { pool: {} as Pool, purpose: 'test' }, new AbortController().signal, undefined,
    async (_route, _body, _context, signal) => {
      entered();
      try { await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('request_aborted')), { once: true })); }
      finally { finished(); }
      throw new Error('unreachable');
    });
  try {
    const req = request({ socketPath: `${directory}/broker/model.sock`, method: 'POST', path: '/v1/responses' });
    req.on('error', () => undefined); req.end(JSON.stringify({ input: 'test' }));
    await started; req.destroy(); await settled;
    assert.equal(broker.count(), 1);
  } finally { await broker.close(); await rm(directory, { recursive: true, force: true }); }
});
