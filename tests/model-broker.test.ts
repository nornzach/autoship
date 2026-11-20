import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { chmod, lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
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

test('volume mode enforces socket permissions, per-attempt isolation and cleanup', { timeout: 5000 }, async () => {
  const root = await mkdtemp('/tmp/autoship-br-');
  const directory = await mkdtemp(`${tmpdir()}/autoship-broker-job-`);
  process.env.AUTOSHIP_BROKER_VOLUME = 'test-broker-volume';
  process.env.AUTOSHIP_BROKER_ROOT = root;
  try {
    const broker = await modelBroker(directory, route, { pool: {} as Pool, purpose: 'test' }, new AbortController().signal);
    const entries = await readdir(root);
    assert.equal(entries.length, 1);
    const sessionId = entries[0]!;
    assert.equal(broker.mount, `type=volume,src=test-broker-volume,dst=/broker,volume-subpath=${sessionId},readonly`);
    const socket = await lstat(path.join(root, sessionId, 'model.sock'));
    assert.equal(socket.mode & 0o777, 0o600);
    await broker.close();
    assert.deepEqual(await readdir(root), []);
  } finally {
    delete process.env.AUTOSHIP_BROKER_VOLUME; delete process.env.AUTOSHIP_BROKER_ROOT;
    await rm(root, { recursive: true, force: true }); await rm(directory, { recursive: true, force: true });
  }
});

test('broker storage configuration fails closed', { timeout: 5000 }, async () => {
  const directory = await mkdtemp(`${tmpdir()}/autoship-broker-invalid-`);
  const root = await mkdtemp(`${tmpdir()}/autoship-broker-unsafe-`);
  const context = { pool: {} as Pool, purpose: 'test' };
  try {
    process.env.AUTOSHIP_BROKER_VOLUME = 'test-broker-volume';
    await assert.rejects(modelBroker(directory, route, context, new AbortController().signal), /model_broker_storage_invalid/);
    process.env.AUTOSHIP_BROKER_ROOT = root;
    await chmod(root, 0o755);
    await assert.rejects(modelBroker(directory, route, context, new AbortController().signal), /model_broker_directory_unsafe/);
    assert.deepEqual(await readdir(root), []);
  } finally {
    delete process.env.AUTOSHIP_BROKER_VOLUME; delete process.env.AUTOSHIP_BROKER_ROOT;
    await rm(root, { recursive: true, force: true }); await rm(directory, { recursive: true, force: true });
  }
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
