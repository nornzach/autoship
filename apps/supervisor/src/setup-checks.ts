import { randomUUID } from 'node:crypto';
import type { Store, Claim } from '../../../packages/store/src/store.js';
import type { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import { rows } from '../../../packages/store/src/db.js';
import { OnboardingStore, onboardingDigest, onboardingOptions, setupFailureReason } from '../../../packages/store/src/onboarding-store.js';
import { runHarnessProbe, verificationSummary } from '../../../packages/delivery/src/harness-probe.js';
import { snapshotRepository } from '../../../packages/delivery/src/repository-onboarding.js';
import { withRepositoryArchive } from '../../../packages/delivery/src/repository-source.js';
import { verifyGeneralStep } from '../../../packages/delivery/src/sandbox.js';
import { ExecutorStore, localExecutionEnabled } from '../../../packages/store/src/executor-store.js';
import { agentLimits, builtinAgents } from '../../../packages/contracts/src/agents.js';
import { registeredAgentProbeMatches } from '../../../packages/store/src/execution-capabilities.js';
import { resolveConfiguration } from '../../../packages/store/src/configuration-store.js';
import { browserProbeSpec } from '../../../packages/contracts/src/browser.js';
import { assertBrowserReceipt, browserTests } from '../../../packages/delivery/src/browser-verification.js';

// Call in a dedicated single background slot, not inside the heartbeat loop.
// Claim/finalization are short MySQL transactions; all GitHub, model and Docker
// work is outside them. Expired checks are failed, never automatically retried.
export async function processSetupCheck(store: Store, delivery: DeliveryStore): Promise<void> {
  const setup = new OnboardingStore(store.pool), executors = new ExecutorStore(store.pool), claimed = await setup.claim();
  if (!claimed) return;
  const request = claimed.request, signal = AbortSignal.timeout(550000);
  try {
    if (request.executorId === 'primary' && !localExecutionEnabled()) throw new Error('executor_not_ready');
    let evidence: Record<string, unknown>;
    if (request.kind === 'harness') {
      const current = (await delivery.routes()).find(route => route.id === request.route.id), options = await onboardingOptions(store.pool);
      const runtime = (await resolveConfiguration(store.pool)).values.runtime;
      const definition = request.agentDefinition ?? builtinAgents.find(agent => agent.id === request.agentId);
      if (!definition || !current || onboardingDigest(current) !== onboardingDigest(request.route)
        || options.agents.find(agent => agent.id === request.agentId)?.image !== request.agentImage
        || !registeredAgentProbeMatches(runtime, request.agentId, { agentDefinition: request.agentDefinition })
        || options.verificationImage !== request.verificationImage) throw new Error('probe_configuration_changed');
      evidence = request.executorId === 'primary'
        ? await runHarnessProbe(request, { pool: store.pool, purpose: `setup:${claimed.id}` }, signal)
        : await executors.setupJob(request.executorId, 'harness_probe', {
          request, routeId: request.route.id, routeRevision: request.route.revision,
          limits: { maxRequestBytes: 1048576, maxOutputTokens: 4096, maxRunCalls: 32, ...agentLimits(definition) },
        }, signal);
    } else {
      const current = await delivery.profile(request.projectId);
      const [execution] = await rows<{ credentialId: string | null }>(store.pool,
        'SELECT github_credential_id AS credentialId FROM project_execution WHERE project_id = ?', [request.projectId]);
      if (!current || onboardingDigest(current) !== request.profileDigest || execution?.credentialId !== request.githubCredentialId) throw new Error('probe_configuration_changed');
      const snapshot = await snapshotRepository(store.pool, request.githubCredentialId, request.profile, signal, request.projectId);
      if (!snapshot.artifact) throw new Error('repository_artifact_missing');
      const claim: Claim = { projectId: request.projectId, runId: randomUUID(), workItemId: claimed.id,
        generation: 1, attemptId: randomUUID(), owner: claimed.owner, stage: 'verification' };
      const regression = request.executorId === 'primary'
        ? await withRepositoryArchive(store.pool, snapshot.artifact, signal, filename =>
          verifyGeneralStep(claim, snapshot.files, request.profile, signal, 'setup-regression', 'regression', undefined, undefined, filename))
        : await executors.setupJob(request.executorId, 'repository_check', { profile: request.profile, source: snapshot.artifact,
          claim, suffix: 'setup-regression', step: 'regression' }, signal) as unknown as Awaited<ReturnType<typeof verifyGeneralStep>>;
      let browserCheck;
      if (regression.passed && request.profile.verification.acceptance.kind === 'browser') {
        browserCheck = request.executorId === 'primary'
          ? await withRepositoryArchive(store.pool, snapshot.artifact, signal, filename =>
            verifyGeneralStep(claim, snapshot.files, request.profile, signal, 'setup-browser', 'browser_probe', undefined, undefined, filename))
          : await executors.setupJob(request.executorId, 'repository_check', { profile: request.profile, source: snapshot.artifact,
            claim, suffix: 'setup-browser', step: 'browser_probe' }, signal) as unknown as Awaited<ReturnType<typeof verifyGeneralStep>>;
        if (browserCheck.passed) {
          assertBrowserReceipt(browserCheck.browser, browserProbeSpec);
          if (browserTests(browserProbeSpec, browserCheck.browser).failed.length) throw new Error('browser_receipt_invalid');
        }
      }
      const passed = regression.passed && (request.profile.verification.acceptance.kind !== 'browser' || browserCheck?.passed === true);
      evidence = { profileDigest: request.profileDigest, verificationImage: request.profile.verification.image,
        baseSha: snapshot.baseSha, snapshot: snapshot.meta, artifact: snapshot.artifact, regression: verificationSummary(regression),
        ...(browserCheck ? { browser: browserCheck.browser, browserCheck: { ...verificationSummary(browserCheck), excerpt: browserCheck.excerpt } } : {}), modelCalls: 0, githubWrites: 0 };
      await setup.finish(claimed, passed ? 'succeeded' : 'failed', passed ? null : regression.passed ? 'browser_check_failed' : 'repository_regression_failed', evidence);
      return;
    }
    await setup.finish(claimed, 'succeeded', null, evidence);
  } catch (error) {
    await setup.finish(claimed, 'failed', signal.aborted ? 'probe_interrupted' : setupFailureReason(error), null);
  }
}
