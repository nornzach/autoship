import { Queue, Worker } from 'bullmq';
import type { ConnectionOptions } from 'bullmq';
import type { WorkMessage } from '../../contracts/src/index.js';
import { parseWorkMessage } from '../../core/src/invariants.js';

function queueConfiguration(env: NodeJS.ProcessEnv = process.env) {
  const url = new URL(env.REDIS_URL ?? 'redis://127.0.0.1:16379');
  if (!['redis:', 'rediss:'].includes(url.protocol)) throw new Error('invalid_redis_protocol');
  const db = url.pathname.slice(1) || '0';
  if (!/^\d+$/.test(db) || Number(db) > 15) throw new Error('invalid_redis_database');
  const prefix = env.QUEUE_PREFIX ?? 'autoship-dev';
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(prefix)) throw new Error('invalid_queue_prefix');
  const connection: ConnectionOptions = {
    host: url.hostname, port: Number(url.port || 6379), db: Number(db),
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
    ...(env.REDIS_SOCKET ? { path: env.REDIS_SOCKET } : {}),
    connectTimeout: 5000,
  };
  return { connection, prefix };
}

export function createIntakeQueue(env: NodeJS.ProcessEnv = process.env) {
  const config = queueConfiguration(env);
  return new Queue<WorkMessage>('intake', { ...config,
    connection: { ...config.connection, maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 5000 },
  });
}

export async function publish(queue: Queue<WorkMessage>, message: WorkMessage): Promise<void> {
  await queue.add('intake', message, {
    // BullMQ IDs cannot contain colons. A new dispatch sequence allows recovery
    // after completed-job dedupe records or the whole Redis instance are lost.
    jobId: `${message.workItemId}-${message.generation}-${message.dispatchSeq}`,
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    removeOnComplete: { count: 1000, age: 86400 },
    removeOnFail: { count: 1000, age: 86400 },
  });
}

export function createIntakeWorker(handler: (message: WorkMessage) => Promise<void>, concurrency: number, env: NodeJS.ProcessEnv = process.env) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) throw new Error('invalid_intake_concurrency');
  const config = queueConfiguration(env);
  return new Worker<WorkMessage>('intake', async (job) => {
    const message = parseWorkMessage(job.data);
    if (message.stage !== 'intake') throw new Error('wrong_intake_queue_stage');
    return handler(message);
  }, {
    ...config, connection: { ...config.connection, maxRetriesPerRequest: null }, concurrency,
  });
}

export function createDeliveryQueue(env: NodeJS.ProcessEnv = process.env) {
  const config = queueConfiguration(env);
  return new Queue<WorkMessage>('delivery', { ...config,
    connection: { ...config.connection, maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 5000 },
  });
}

export function createDeliveryWorker(handler: (message: WorkMessage) => Promise<void>, concurrency: number, env: NodeJS.ProcessEnv = process.env) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('invalid_delivery_concurrency');
  const config = queueConfiguration(env);
  return new Worker<WorkMessage>('delivery', async (job) => handler(parseWorkMessage(job.data)), {
    ...config, connection: { ...config.connection, maxRetriesPerRequest: null }, concurrency,
  });
}
