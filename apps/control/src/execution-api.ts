import type { FastifyInstance } from 'fastify';
import { assertRouteCredential, routeValidationCode } from './connections-api.js';
import { getCredential, recordCredentialCheck } from '../../../packages/store/src/credentials.js';
import type { Store } from '../../../packages/store/src/store.js';
import { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import { rows, execute, transaction } from '../../../packages/store/src/db.js';
import { executionSelectionSchema, modelProtocols, type ExecutionSelection, type ModelProtocol } from '../../../packages/contracts/src/delivery.js';
import { executionCapabilities } from '../../../packages/store/src/execution-capabilities.js';
import { resolveConfiguration } from '../../../packages/store/src/configuration-store.js';
import { repositoryProfileSchema, withRepositoryScope } from '../../../packages/contracts/src/profile.js';
import type { RepositoryProfile } from '../../../packages/contracts/src/profile.js';
import { uuidSchema } from '../../../packages/contracts/src/index.js';
import { DomainError } from '../../../packages/core/src/invariants.js';
import { probeRoute, validateEndpoint } from '../../../packages/delivery/src/models.js';
import { probeLive, validateLiveRoute } from '../../../packages/delivery/src/live-models.js';
import { projectMonitor, taskObservability, taskArtifact } from '../../../packages/store/src/observability.js';
import { ExecutorStore } from '../../../packages/store/src/executor-store.js';
import { readModelResponse } from '../../../packages/store/src/model-budget.js';

export function executionApi(app: FastifyInstance, store: Store) {
  const delivery = new DeliveryStore(store.pool);
  const executors = new ExecutorStore(store.pool);
  const projectParams = { type: 'object', additionalProperties: false, required: ['projectId'], properties: { projectId: uuidSchema } };
  app.get('/api/models', async () => ({ routes: await delivery.routes() }));
  app.get('/api/capabilities', async () => {
    const active = (await executors.list()).some(executor => executor.status === 'active' && executor.online);
    const [general] = await rows(store.pool, "SELECT project_id FROM repository_profiles WHERE profile->>'$.adapter' = 'general' LIMIT 1");
    return { intake: 'implemented', decisions: general ? 'jev_profile_gates' : 'jev_pilot_contracts', harness: 'harness_requires_compatibility_probe',
      sandbox: active ? 'remote_online' : 'remote_offline', github: general ? 'profile_driven_pr' : 'private_acceptance_pr_only', release: 'not_implemented' };
  });
  app.post<{ Params: { routeId: string } }>('/api/models/:routeId/probe', {
    schema: { params: { type: 'object', required: ['routeId'], properties: { routeId: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' } } } },
  }, async request => {
    const route = (await delivery.routes()).find(item => item.id === request.params.routeId);
    if (!route) throw new DomainError('route_not_found', 404);
    const { allowedModelOrigins } = (await resolveConfiguration(store.pool)).values.runtime;
    try { validateEndpoint(route, allowedModelOrigins); } catch { throw new DomainError('endpoint_not_allowlisted', 400); }
    const result = route.provider === 'mock' ? await probeRoute(route) : await probeLive(route, { pool: store.pool, purpose: 'route_probe' })
      .catch((error: unknown) => ({ ready: false, reason: error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : 'probe_failed', digest: null }));
    if (!await delivery.probeResult(route, result.ready, result.reason, result.digest)) throw new DomainError('configuration_changed_reload', 409);
    if (route.credentialRef && await getCredential(store.pool, route.credentialRef)) await recordCredentialCheck(store.pool, route.credentialRef,
      { status: result.ready ? 'ready' : 'unavailable', reason: result.reason, metadata: { routeId: route.id, routeRevision: route.revision, model: route.model } });
    return result;
  });
  app.put<{ Params: { routeId: string }; Body: { revision: number; name: string; model: string; endpoint: string; credentialRef: string | null;
    protocol?: ModelProtocol; inputUsdPerMtok?: number | null; outputUsdPerMtok?: number | null } }>('/api/models/:routeId', {
    schema: {
      params: { type: 'object', required: ['routeId'], properties: { routeId: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' } } },
      body: { type: 'object', additionalProperties: false, required: ['revision', 'name', 'model', 'endpoint', 'credentialRef'], properties: {
        revision: { type: 'integer', minimum: 1 }, name: { type: 'string', minLength: 1, maxLength: 160 },
        model: { type: 'string', minLength: 1, maxLength: 160 }, endpoint: { type: 'string', minLength: 1, maxLength: 512 },
        credentialRef: { anyOf: [{ type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' }, { type: 'null' }] },
        protocol: { enum: [...modelProtocols] },
        inputUsdPerMtok: { anyOf: [{ type: 'number', exclusiveMinimum: 0, maximum: 100000 }, { type: 'null' }] },
        outputUsdPerMtok: { anyOf: [{ type: 'number', exclusiveMinimum: 0, maximum: 100000 }, { type: 'null' }] },
      } },
    },
  }, async request => {
    const route = (await delivery.routes()).find(item => item.id === request.params.routeId);
    if (!route) throw new DomainError('route_not_found', 404);
    const { allowedModelOrigins } = (await resolveConfiguration(store.pool)).values.runtime;
    try { validateEndpoint({ ...route, endpoint: request.body.endpoint }, allowedModelOrigins); } catch { throw new DomainError('endpoint_not_allowlisted', 400); }
    // Omitted protocol/price keep the stored values, so older clients cannot silently reset them.
    const { protocol = route.protocol ?? 'openai_chat', inputUsdPerMtok = route.inputUsdPerMtok ?? null, outputUsdPerMtok = route.outputUsdPerMtok ?? null, ...fields } = request.body;
    const next = { ...route, ...fields, protocol, inputUsdPerMtok, outputUsdPerMtok };
    if (route.provider !== 'mock') try { validateLiveRoute(next, allowedModelOrigins); } catch (error) { throw new DomainError(routeValidationCode(error), 400); }
    await assertRouteCredential(store, next);
    await transaction(store.pool, async connection => {
      const result = await execute(connection, `UPDATE model_routes SET name = ?, model = ?, endpoint = ?, credential_ref = ?,
        protocol = ?, input_usd_per_mtok = ?, output_usd_per_mtok = ?,
        revision = revision + 1, probe_status = 'not_probed', probe_reason = 'configuration_changed', probe_digest = NULL, probed_at = NULL
        WHERE id = ? AND revision = ?`, [fields.name, fields.model, fields.endpoint, fields.credentialRef, protocol, inputUsdPerMtok, outputUsdPerMtok, route.id, fields.revision]);
      if (result.affectedRows !== 1) throw new DomainError('configuration_changed_reload', 409);
      await execute(connection, `INSERT INTO configuration_audit(kind, data) VALUES ('route.updated', ?)`, [JSON.stringify({ routeId: route.id, ...fields, protocol, inputUsdPerMtok, outputUsdPerMtok })]);
    });
    return { changed: true };
  });
  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/execution', { schema: { params: projectParams } }, async request => {
    await store.eventHead(request.params.projectId);
    const config = await delivery.config(request.params.projectId);
    const profile = await delivery.profile(request.params.projectId);
    const [budget] = await rows(store.pool, "SELECT limit_microusd AS limitMicrousd, CAST(committed_microusd AS DOUBLE) AS committedMicrousd, CAST(calls AS DOUBLE) AS calls, max_calls AS maxCalls FROM model_budgets WHERE id = 'live-pilot'");
    const { agents } = await executionCapabilities(store.pool, config);
    const runtime = (await resolveConfiguration(store.pool)).values.runtime;
    const executorList = await executors.list();
    const selectedExecutor = executorList.find(item => item.id === config?.executorId);
    return { config, agents, executors: executorList, budget: budget ?? null, executor: { online: selectedExecutor?.online ?? false,
      name: selectedExecutor?.name ?? process.env.EXECUTOR_NAME ?? 'AutoShip 执行器',
      concurrency: Number(selectedExecutor?.capabilities?.concurrency ?? runtime.deliveryConcurrency),
      mode: config?.mode ?? 'mock', liveModels: profile?.adapter === 'general' ? 'profile_gates' : 'pilot_contracts_only',
      adapter: profile?.adapter ?? 'pilot' } };
  });
  app.put<{ Params: { projectId: string }; Body: ExecutionSelection }>('/api/projects/:projectId/execution',
    { schema: { params: projectParams, body: executionSelectionSchema } }, async request => delivery.select(request.params.projectId, request.body));
  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/profile', { schema: { params: projectParams } }, async request => {
    await store.eventHead(request.params.projectId);
    const [row] = await rows<{ revision: number }>(store.pool, 'SELECT revision FROM repository_profiles WHERE project_id = ?', [request.params.projectId]);
    return { profile: await delivery.profile(request.params.projectId), revision: row?.revision ?? null };
  });
  app.put<{ Params: { projectId: string }; Body: { revision: number | null; profile: RepositoryProfile } }>('/api/projects/:projectId/profile', {
    schema: { params: projectParams, body: { type: 'object', additionalProperties: false, required: ['revision', 'profile'],
      properties: { revision: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] }, profile: repositoryProfileSchema } } },
  }, async request => {
    await store.eventHead(request.params.projectId);
    const profile = await delivery.saveProfile(request.params.projectId, withRepositoryScope(request.body.profile), request.body.revision);
    const [row] = await rows<{ revision: number }>(store.pool, 'SELECT revision FROM repository_profiles WHERE project_id = ?', [request.params.projectId]);
    return { profile, revision: row!.revision };
  });
  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/monitor', { schema: { params: projectParams } }, async request => {
    await store.eventHead(request.params.projectId);
    return projectMonitor(store.pool, request.params.projectId, process.env.QUEUE_PREFIX ?? 'autoship-dev');
  });
  app.get<{ Params: { projectId: string; runId: string } }>('/api/projects/:projectId/runs/:runId/artifact', {
    schema: { params: { ...projectParams, required: ['projectId', 'runId'], properties: { projectId: uuidSchema, runId: uuidSchema } } },
  }, async (request, reply) => {
    await store.run(request.params.projectId, request.params.runId);
    reply.header('Cache-Control', 'no-store');
    return taskArtifact(store.pool, request.params.projectId, request.params.runId);
  });
  app.get<{ Params: { projectId: string; runId: string; callId: string } }>('/api/projects/:projectId/runs/:runId/model-calls/:callId/receipt', {
    schema: { params: { ...projectParams, required: ['projectId', 'runId', 'callId'],
      properties: { projectId: uuidSchema, runId: uuidSchema, callId: uuidSchema } } },
  }, async (request, reply) => {
    const { projectId, runId, callId } = request.params;
    await store.run(projectId, runId);
    const [call] = await rows(store.pool, 'SELECT id FROM model_calls WHERE id = ? AND project_id = ? AND run_id = ?', [callId, projectId, runId]);
    if (!call) throw new DomainError('model_call_not_found', 404);
    reply.header('Cache-Control', 'no-store');
    return { receipt: await readModelResponse(store.pool, callId) };
  });
  app.get<{ Params: { projectId: string; runId: string } }>('/api/projects/:projectId/runs/:runId/delivery', {
    schema: { params: { ...projectParams, required: ['projectId', 'runId'], properties: { projectId: uuidSchema, runId: uuidSchema } } },
  }, async request => {
    await store.run(request.params.projectId, request.params.runId);
    const view = await delivery.view(request.params.projectId, request.params.runId);
    return taskObservability(store.pool, request.params.projectId, request.params.runId, view);
  });
}
