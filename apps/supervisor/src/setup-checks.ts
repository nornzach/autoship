import { randomUUID } from 'node:crypto';
import type { Store, Claim } from '../../../packages/store/src/store.js';
import type { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import { rows } from '../../../packages/store/src/db.js';
import { OnboardingStore, onboardingDigest, onboardingOptions, setupFailureReason } from '../../../packages/store/src/onboarding-store.js';
import { runHarnessProbe, verificationSummary } from '../../../packages/delivery/src/harness-probe.js';
import { snapshotRepository } from '../../../packages/delivery/src/repository-onboarding.js';
import { verifyGeneralStep } from '../../../packages/delivery/src/sandbox.js';
import { ExecutorStore } from '../../../packages/store/src/executor-store.js';

// Call in a dedicated single background slot, not inside the heartbeat loop.
// Claim/finalization are short MySQL transactions; all GitHub, model and Docker
// work is outside them. Expired checks are failed, never automatically retried.
export async function processSetupCheck(store: Store, delivery: DeliveryStore): Promise<void> {
  const setup = new OnboardingStore(store.pool), executors = new ExecutorStore(store.pool), claimed = await setup.claim();
  if (!claimed) return;
  const request = claimed.request, signal = AbortSignal.timeout(550000);
  try {
    let evidence: Record<string, unknown>;
    if (request.kind === 'harness') {
      const current = (await delivery.routes()).find(route => route.id === request.route.id), options = await onboardingOptions(store.pool);
      if (!current || onboardingDigest(current) !== onboardingDigest(request.route)
        || options.agents.find(agent => agent.id === request.agentId)?.image !== request.agentImage
        || options.verificationImage !== request.verificationImage) throw new Error('probe_configuration_changed');
      evidence = request.executorId === 'primary'
        ? await runHarnessProbe(request, { pool: store.pool, purpose: `setup:${claimed.id}` }, signal)
        : await executors.setupJob(request.executorId, 'harness_probe', {
          request, routeId: request.route.id, routeRevision: request.route.revision,
          limits: { maxRequestBytes: 1048576, maxCalls: 12, maxOutputTokens: 4096, maxRunCalls: 32,
            allowedTools: request.agentId === 'codex' ? ['exec_command', 'write_stdin', 'apply_patch', 'view_image', 'shell']
              : request.agentId === 'claude-code' ? ['Read', 'Edit', 'Write'] : ['read', 'edit', 'write'],
            maxTools: request.agentId === 'codex' ? 8 : 3 },
        }, signal);
    } else {
      const current = await delivery.profile(request.projectId);
      const [execution] = await rows<{ credentialId: string | null }>(store.pool,
        'SELECT github_credential_id AS credentialId FROM project_execution WHERE project_id = ?', [request.projectId]);
      if (!current || onboardingDigest(current) !== request.profileDigest || execution?.credentialId !== request.githubCredentialId) throw new Error('probe_configuration_changed');
      const snapshot = await snapshotRepository(store.pool, request.githubCredentialId, request.profile, signal);
      const claim: Claim = { projectId: request.projectId, runId: randomUUID(), workItemId: claimed.id,
        generation: 1, attemptId: randomUUID(), owner: claimed.owner, stage: 'verification' };
      const regression = request.executorId === 'primary'
        ? await verifyGeneralStep(claim, snapshot.files, request.profile, signal, 'setup-regression', 'regression')
        : await executors.setupJob(request.executorId, 'repository_check', { profile: request.profile, files: snapshot.files,
          claim, suffix: 'setup-regression', step: 'regression' }, signal) as unknown as Awaited<ReturnType<typeof verifyGeneralStep>>;
      evidence = { profileDigest: request.profileDigest, verificationImage: request.profile.verification.image,
        baseSha: snapshot.baseSha, snapshot: snapshot.meta, regression: verificationSummary(regression), modelCalls: 0, githubWrites: 0 };
      await setup.finish(claimed, regression.passed ? 'succeeded' : 'failed', regression.passed ? null : 'repository_regression_failed', evidence);
      return;
    }
    await setup.finish(claimed, 'succeeded', null, evidence);
  } catch (error) {
    await setup.finish(claimed, 'failed', signal.aborted ? 'probe_interrupted' : setupFailureReason(error), null);
  }
}
