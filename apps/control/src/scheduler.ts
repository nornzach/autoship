import { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabase } from '../../../packages/store/src/db.js';
import { Store } from '../../../packages/store/src/store.js';
import { resolveConfiguration } from '../../../packages/store/src/configuration-store.js';
import { createIntakeQueue, createIntakeWorker, createDeliveryQueue, publish } from '../../../packages/queue/src/queue.js';

const pool = createDatabase();
const store = new Store(pool);
const deliveries = new DeliveryStore(pool);
let runtime = (await resolveConfiguration(pool)).values.runtime;
const queue = createIntakeQueue();
const deliveryQueue = createDeliveryQueue();
deliveryQueue.on('error', () => console.error('delivery_queue_unavailable'));
const instanceId = randomUUID();
const stop = new AbortController();
const worker = createIntakeWorker(async (message) => {
  const claim = await store.claim(message, randomUUID());
  if (claim) await store.completeIntake(claim);
}, runtime.intakeConcurrency);
// Only this trusted intake handler runs in the controller. It executes no user
// code and calls no model. Coding/verification will use isolated supervisors.
queue.on('error', () => console.error('queue_unavailable'));
worker.on('error', () => console.error('intake_worker_unavailable'));
worker.on('failed', (job) => console.error('intake_delivery_failed', job?.id));
const shutdown = () => {
  stop.abort();
  // A broken DB/Redis handshake must not prevent process termination. Any
  // outstanding durable lease will be recovered by the next scheduler.
  setTimeout(() => process.exit(1), 10000).unref();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

try {
  while (!stop.signal.aborted) {
    try {
      runtime = (await resolveConfiguration(pool)).values.runtime;
      // BullMQ changes future admissions; lowering this never aborts active work.
      worker.concurrency = runtime.intakeConcurrency;
      // This heartbeat reflects a working consumer connection and a complete
      // control tick, not just a process that happened to start.
      if ((await worker.client).status !== 'ready' || !worker.isRunning() || worker.isPaused()) throw new Error('worker_not_ready');
      for (const project of await store.projects()) {
        await store.reconcile(project.id);
        await deliveries.awaken(project.id);
      }
      let dispatchHealthy = true;
      for (let count = 0; count < 20 && !stop.signal.aborted; count++) {
        const delivery = await store.claimOutbox(randomUUID());
        if (!delivery) break;
        try {
          await publish(delivery.message.stage === 'intake' ? queue : deliveryQueue, delivery.message);
          await store.acknowledgeOutbox(delivery);
        } catch {
          await store.deferOutbox(delivery);
          console.error('outbox_delivery_deferred');
          dispatchHealthy = false;
          break;
        }
      }
      if (dispatchHealthy) await store.heartbeat(instanceId, queue.opts.prefix ?? 'bull');
    } catch { console.error('scheduler_tick_failed'); }
    await delay(1000, undefined, { signal: stop.signal }).catch(() => undefined);
  }
} finally {
  await store.removeHeartbeat(instanceId).catch(() => undefined);
  await worker.close();
  await queue.close();
  await deliveryQueue.close();
  await pool.end();
}
