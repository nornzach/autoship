import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabase, execute } from '../../../packages/store/src/db.js';
import { Store } from '../../../packages/store/src/store.js';
import { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import { resolveConfiguration } from '../../../packages/store/src/configuration-store.js';
import { createDeliveryWorker } from '../../../packages/queue/src/queue.js';
import { syncIssues } from './issue-sync.js';
import { isWaitReason } from '../../../packages/core/src/recovery.js';
import { ModelUnavailable } from '../../../packages/delivery/src/models.js';
import { DecisionUnavailable, PlanBlocked } from '../../../packages/delivery/src/live-models.js';
import { reapSandboxes } from '../../../packages/delivery/src/sandbox.js';
import { GitHubAdapter } from '../../../packages/delivery/src/github.js';
import { createPipeline } from './pipeline.js';
import { processSetupCheck } from './setup-checks.js';
import type { ExecutionConfig } from '../../../packages/contracts/src/delivery.js';

const pool = createDatabase(), store = new Store(pool), delivery = new DeliveryStore(pool);
const github = (config: ExecutionConfig) => GitHubAdapter.create(pool, config);
let runtime = (await resolveConfiguration(pool)).values.runtime;
const stop = new AbortController(), instanceId = randomUUID();
const active = new Set<AbortController>();
const processClaim = createPipeline({ store, delivery, github });
const worker = createDeliveryWorker(async message => {
  if (message.stage === 'intake') throw new Error('wrong_execution_queue');
  const claim = await store.claim(message, randomUUID());
  if (!claim) return;
  const controller = new AbortController(); active.add(controller);
  let signal = AbortSignal.any([controller.signal, stop.signal]);
  let renewing = false;
  const timer = setInterval(() => {
    if (renewing) return; renewing = true;
    void delivery.renew(claim).then(valid => { if (!valid) controller.abort(); })
      .catch(() => controller.abort()).finally(() => { renewing = false; });
  }, 3000);
  try {
    const view = await delivery.view(claim.projectId, claim.runId);
    const timeoutSeconds = view.data?.configuration?.values.runtime.stageTimeoutSeconds
      ?? (await resolveConfiguration(pool, claim.projectId)).values.runtime.stageTimeoutSeconds;
    signal = AbortSignal.any([signal, AbortSignal.timeout(timeoutSeconds * 1000)]);
    await processClaim(claim, signal);
  }
  catch (error) {
    const cause = error instanceof Error ? error.cause as { code?: unknown; output?: string } | undefined : undefined;
    const reason = error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : 'external_operation_failed';
    console.error(JSON.stringify({ runId: claim.runId, stage: claim.stage, reason,
      detail: error instanceof Error ? error.message : String(error), exitCode: cause?.code,
      output: typeof cause?.output === 'string' ? cause.output.slice(-800) : undefined,
      stack: error instanceof Error ? error.stack?.split('\n').slice(0, 6).join(' | ') : undefined }));
    if (!signal.aborted) await delivery.stop(claim, reason, error instanceof ModelUnavailable || reason === 'external_operation_failed', isWaitReason(reason),
      error instanceof DecisionUnavailable ? { decisionId: error.decisionId }
        : error instanceof PlanBlocked ? { excerpt: error.detail } : undefined);
  } finally { clearInterval(timer); active.delete(controller); }
}, runtime.deliveryConcurrency);
worker.on('error', () => console.error('delivery_worker_unavailable'));
worker.on('failed', job => console.error('delivery_job_failed', job?.id));

const shutdown = () => { stop.abort(); for (const controller of active) controller.abort(); setTimeout(() => process.exit(1), 12000).unref(); };
process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
let lastIssueSync = -Infinity, lastSandboxReap = -Infinity;
let checking: Promise<void> | null = null;
try {
  while (!stop.signal.aborted) {
    try {
      runtime = (await resolveConfiguration(pool)).values.runtime;
      // Changing admission capacity does not cancel any in-flight attempt.
      worker.concurrency = runtime.deliveryConcurrency;
      if ((await worker.client).status !== 'ready' || !worker.isRunning()) throw new Error('worker_not_ready');
      await execute(pool, `INSERT INTO service_heartbeats(instance_id, service, queue_prefix, last_seen_at)
        VALUES (?, 'supervisor', ?, UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE last_seen_at = UTC_TIMESTAMP(6)`, [instanceId, process.env.QUEUE_PREFIX ?? 'autoship-dev']);
      if (!checking) checking = processSetupCheck(store, delivery).catch(() => console.error('setup_check_worker_failed')).finally(() => { checking = null; });
      // Preserve sandbox cleanup cadence independently of configurable Git intake.
      // Both operations remain serial in this existing maintenance loop.
      if (performance.now() - lastSandboxReap >= 15000) {
        lastSandboxReap = performance.now();
        await reapSandboxes();
      }
      if (performance.now() - lastIssueSync >= runtime.issueSyncSeconds * 1000) {
        lastIssueSync = performance.now();
        await syncIssues(store, delivery, github);
      }
    } catch (error) { console.error('supervisor_maintenance_failed', error instanceof Error ? error.message : String(error)); }
    await delay(3000, undefined, { signal: stop.signal }).catch(() => undefined);
  }
} finally {
  await store.removeHeartbeat(instanceId).catch(() => undefined);
  await worker.close(); await checking; await pool.end();
}
