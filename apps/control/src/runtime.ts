import type { Queue } from 'bullmq';
import type { RuntimeHealth, WorkMessage } from '../../../packages/contracts/src/index.js';
import type { Store } from '../../../packages/store/src/store.js';

export async function runtimeHealth(store: Store, queue: Queue<WorkMessage>): Promise<RuntimeHealth> {
  const checks = { mysql: false, schema: false, redis: false, scheduler: false };
  // Bound probes even when a connection is still being established. Return a
  // snapshot: late responses must not mutate an already returned health report.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const probes = Promise.allSettled([
    (async () => {
      await store.health();
      checks.mysql = true;
      const state = await store.runtimeState(queue.opts.prefix ?? 'bull');
      checks.schema = state.schema;
      checks.scheduler = state.scheduler;
    })(),
    (async () => {
      const client = await queue.client;
      if (client.status === 'ready') {
        await queue.getJobCounts('waiting', 'active');
        checks.redis = true;
      }
    })(),
  ]);
  try {
    await Promise.race([probes, new Promise<void>((resolve) => { timer = setTimeout(resolve, 3000); })]);
  } finally { clearTimeout(timer); }
  return { status: Object.values(checks).every(Boolean) ? 'ready' : 'degraded', scope: 'intake', checks: { ...checks } };
}
