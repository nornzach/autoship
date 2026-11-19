import type { FastifyInstance } from 'fastify';
import { uuidSchema } from '../../../packages/contracts/src/index.js';
import { agentIdSchema, projectCreationHeadersSchema, projectCreationSchema, repositoryInspectionSchema, routeIdSchema } from '../../../packages/contracts/src/onboarding.js';
import type { ProjectCreationInput, ProjectOnboarding, RepositoryInspectionInput, SetupCheck } from '../../../packages/contracts/src/onboarding.js';
import { withRepositoryScope } from '../../../packages/contracts/src/profile.js';
import { DomainError } from '../../../packages/core/src/invariants.js';
import type { Store } from '../../../packages/store/src/store.js';
import { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import { OnboardingStore, onboardingDigest, onboardingOptions } from '../../../packages/store/src/onboarding-store.js';
import { executionCapabilities } from '../../../packages/store/src/execution-capabilities.js';
import { getCredential } from '../../../packages/store/src/credentials.js';
import { rows } from '../../../packages/store/src/db.js';
import { reservationMicrousd } from '../../../packages/store/src/model-budget.js';
import { inspectRepository, validateRepositoryForOnboarding } from '../../../packages/delivery/src/repository-onboarding.js';
import { ExecutorStore } from '../../../packages/store/src/executor-store.js';

function pendingStatus(check: SetupCheck | null): 'missing' | 'running' | 'failed' {
  return check?.status === 'queued' || check?.status === 'running' ? 'running' : check?.status === 'failed' ? 'failed' : 'missing';
}

// Registered under the control app's existing operator authentication hook.
// No sandbox imports, Docker socket, GitHub write calls or paid model requests.
export function onboardingApi(app: FastifyInstance, store: Store): void {
  const setup = new OnboardingStore(store.pool), delivery = new DeliveryStore(store.pool), executors = new ExecutorStore(store.pool);
  const projectParams = { type: 'object', additionalProperties: false, required: ['projectId'], properties: { projectId: uuidSchema } } as const;
  app.get('/api/onboarding', async () => {
    const options = await onboardingOptions(store.pool);
    const active = await rows(store.pool, `SELECT instance_id FROM service_heartbeats WHERE service = 'supervisor'
      AND queue_prefix = ? AND last_seen_at > DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 45 SECOND) LIMIT 1`, [process.env.QUEUE_PREFIX ?? 'autoship-dev']);
    const executorList = await executors.list();
    return { ...options, executors: executorList,
      executor: { online: active.length > 0, name: process.env.EXECUTOR_NAME ?? 'AutoShip 执行服务器' } };
  });
  app.post<{ Body: RepositoryInspectionInput }>('/api/repositories/inspect', { schema: { body: repositoryInspectionSchema } },
    async request => inspectRepository(store.pool, request.body));
  app.post<{ Body: ProjectCreationInput; Headers: { 'idempotency-key': string } }>('/api/projects', {
    bodyLimit: 131072, schema: { body: projectCreationSchema, headers: projectCreationHeadersSchema },
  }, async (request, reply) => {
    const key = request.headers['idempotency-key'], input = { ...request.body, profile: withRepositoryScope(request.body.profile) };
    // A committed retry must work even if GitHub is temporarily unavailable.
    const replay = await setup.replayProject(key, input);
    if (replay) return replay;
    const credential = await getCredential(store.pool, input.githubCredentialId);
    if (!credential || credential.kind !== 'github') throw new DomainError('github_credential_required', 409);
    // Network reads finish before the atomic database transaction begins.
    await validateRepositoryForOnboarding(store.pool, input.githubCredentialId, input.profile);
    const receipt = await setup.createProject(key, input);
    return reply.code(receipt.replayed ? 200 : 201).send(receipt);
  });

  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/onboarding', { schema: { params: projectParams } }, async (request): Promise<ProjectOnboarding> => {
    const projectId = request.params.projectId;
    await store.eventHead(projectId);
    const [config, profile, options] = await Promise.all([delivery.config(projectId), delivery.profile(projectId), onboardingOptions(store.pool)]);
    const capability = await executionCapabilities(store.pool, config);
    const credential = config?.githubCredentialId ? await getCredential(store.pool, config.githubCredentialId) : null;
    const latestCheck = profile ? await setup.latestRepository(projectId, onboardingDigest(profile), config?.githubCredentialId, config?.executorId) : null;
    const image = options.agents.find(agent => agent.id === config?.agentId)?.image;
    const routes = await delivery.routes(), coding = routes.find(route => route.id === config?.codingRoute);
    const latestHarness = config && coding && image && options.verificationImage
      ? await setup.latestHarness(coding.id, coding.revision, config.agentId, config.executorId, image, options.verificationImage) : null;
    let harnessReady = capability.agents.some(agent => agent.id === config?.agentId && agent.status === 'ready');
    // Old probes without the current verifier binding cannot make onboarding
    // ready. Both primary and optional fallback routes need their own receipt.
    if (harnessReady && config && image && options.verificationImage) {
      for (const id of [config.codingRoute, ...(config.fallbackRoute ? [config.fallbackRoute] : [])]) {
        const route = routes.find(item => item.id === id);
        const [probe] = route ? await rows(store.pool, `SELECT agent_id FROM harness_probes
          WHERE executor_id = ? AND agent_id = ? AND image = ? AND route_id = ? AND route_revision = ? AND evidence->>'$.verificationImage' = ?`,
        [config.executorId, config.agentId, image, id, route.revision, options.verificationImage]) : [];
        if (!probe) harnessReady = false;
      }
    } else harnessReady = false;
    const verificationReady = Boolean(profile && options.verificationImage && profile.verification.image === options.verificationImage);
    const repositoryReady = latestCheck?.status === 'succeeded' && latestCheck.evidence?.profileDigest === onboardingDigest(profile)
      && latestCheck.evidence?.verificationImage === options.verificationImage;
    const [budget] = await rows<{ limit_microusd: number | null; committed_microusd: number; calls: number; max_calls: number | null }>(store.pool,
      "SELECT limit_microusd,committed_microusd,calls,max_calls FROM model_budgets WHERE id='live-pilot'");
    const budgetReady = Boolean(budget && (budget.max_calls === null || budget.calls < budget.max_calls)
      && (budget.limit_microusd === null || budget.limit_microusd - budget.committed_microusd >= reservationMicrousd(profile?.agent, coding)));
    const executorList = await executors.list();
    const executor = executorList.find(item => item.id === (config?.executorId ?? 'primary'));
    const githubReady = credential?.kind === 'github' && (credential.status === 'ready' || repositoryReady);
    const githubReason = credential?.kind !== 'github' ? 'github_credential_required' : credential.status === 'ready'
      ? 'github_identity_verified' : repositoryReady ? 'github_repository_access_verified' : 'github_check_required';
    const checks: ProjectOnboarding['checks'] = [
      { name: 'executor', status: executor?.status === 'active' && executor.online ? 'ready' : 'missing',
        reason: executor?.status === 'active' && executor.online ? 'executor_online' : 'executor_offline' },
      { name: 'budget', status: budgetReady ? 'ready' : 'missing', reason: budgetReady ? 'model_budget_available' : 'model_budget_exhausted' },
      { name: 'routes', status: capability.routesReady ? 'ready' : 'missing', reason: capability.routesReady ? 'routes_probed' : 'route_probe_required' },
      { name: 'harness', status: harnessReady ? 'ready' : pendingStatus(latestHarness), reason: harnessReady ? 'harness_probed' : latestHarness?.reason ?? 'harness_probe_required_paid' },
      { name: 'github', status: githubReady ? 'ready' : 'missing', reason: githubReason },
      { name: 'verification_image', status: verificationReady ? 'ready' : 'missing', reason: verificationReady ? 'verification_image_pinned' : 'verification_image_not_ready' },
      { name: 'repository', status: repositoryReady ? 'ready' : pendingStatus(latestCheck), reason: repositoryReady ? 'repository_regression_passed' : latestCheck?.reason ?? 'repository_check_required' },
    ];
    return { ready: checks.every(check => check.status === 'ready'), checks, latestCheck };
  });
  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/check', { schema: { params: projectParams } },
    async request => ({ checkId: await setup.queueRepository(request.params.projectId) }));
  app.post<{ Params: { routeId: string; agentId: string }; Querystring: { executorId?: string } }>('/api/models/:routeId/agents/:agentId/probe', {
    schema: { params: { type: 'object', additionalProperties: false, required: ['routeId', 'agentId'], properties: { routeId: routeIdSchema, agentId: agentIdSchema } } },
  }, async request => ({ checkId: await setup.queueHarness(request.params.routeId, request.params.agentId, request.query.executorId ?? 'primary') }));
  app.get<{ Params: { id: string } }>('/api/setup-checks/:id', {
    schema: { params: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: uuidSchema } } },
  }, async request => {
    const check = await setup.get(request.params.id);
    if (!check) throw new DomainError('setup_check_not_found', 404);
    return { check };
  });
  app.get('/api/setup-checks', async () => ({ checks: await setup.list() }));
}
