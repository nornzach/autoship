import { createDatabase } from '../packages/store/src/db.js';
import { OnboardingStore, setupFailureReason } from '../packages/store/src/onboarding-store.js';
import { runHarnessProbe } from '../packages/delivery/src/harness-probe.js';

// Usage (supervisor environment only; this spends real model budget):
// node dist/scripts/probe-harness.js <agentId> <routeId>
// API and CLI share the same queue identity, ownership and compatibility helper.
// Verification uses the queued MySQL runtime image, never an env fallback or another project's profile.
const [agentId, routeId] = process.argv.slice(2);
if (!agentId || !routeId) throw new Error('agent_and_route_required');
const pool = createDatabase(), setup = new OnboardingStore(pool);
try {
  const checkId = await setup.queueHarness(routeId, agentId);
  const claimed = await setup.claim(checkId);
  if (!claimed) {
    console.log(JSON.stringify({ checkId, status: 'already_claimed' }));
  } else {
    const signal = AbortSignal.timeout(550000);
    try {
      if (claimed.request.kind !== 'harness') throw new Error('harness_check_required');
      const evidence = await runHarnessProbe(claimed.request, { pool, purpose: `setup:${checkId}` }, signal);
      await setup.finish(claimed, 'succeeded', null, evidence);
    } catch (error) {
      await setup.finish(claimed, 'failed', signal.aborted ? 'probe_interrupted' : setupFailureReason(error), null);
    }
    const check = await setup.get(checkId);
    console.log(JSON.stringify({ checkId, status: check?.status, reason: check?.reason, evidence: check?.evidence }));
    if (check?.status !== 'succeeded') process.exitCode = 1;
  }
} finally { await pool.end(); }
