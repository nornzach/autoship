import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { artifactRefSchema, isArtifactRef } from '../../../packages/contracts/src/artifact.js';
import type { ArtifactRef } from '../../../packages/contracts/src/artifact.js';
import { readArtifact, writeArtifact } from '../../../packages/store/src/artifact-store.js';
import { DomainError } from '../../../packages/core/src/invariants.js';
import { chat } from '../../../packages/delivery/src/live-models.js';
import { DeliveryStore } from '../../../packages/store/src/delivery-store.js';
import { ExecutorStore } from '../../../packages/store/src/executor-store.js';
import type { Store } from '../../../packages/store/src/store.js';
import type { ModelLimits } from '../../../packages/store/src/model-budget.js';
import { isEditablePath } from '../../../packages/contracts/src/profile.js';
import type { RepositoryProfile } from '../../../packages/contracts/src/profile.js';

const idSchema = { type: 'string', pattern: '^[0-9a-f-]{36}$' } as const;
const ownerSchema = { type: 'string', format: 'uuid' } as const;
const executorIdSchema = { type: 'string', pattern: '^[0-9a-f-]{36}$' } as const;
const profileLimitsSchema = { type: 'object', additionalProperties: true, maxProperties: 16 } as const;

function authenticatedExecutor(request: FastifyRequest): string {
  const executorId = request.headers['x-autoship-executor-id'];
  if (typeof executorId !== 'string' || !/^[0-9a-f-]{36}$/.test(executorId)) throw new DomainError('executor_unauthorized', 401);
  return executorId;
}

export function executorApi(app: FastifyInstance, store: Store): void {
  const executors = new ExecutorStore(store.pool), delivery = new DeliveryStore(store.pool);
  const machineAuth = async (request: FastifyRequest) => {
    const id = authenticatedExecutor(request), authorization = request.headers.authorization;
    const token = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!await executors.authenticate(id, token)) throw new DomainError('executor_unauthorized', 401);
    (request as FastifyRequest & { executorId: string }).executorId = id;
  };

  app.get('/api/executors', async () => ({ executors: await executors.list() }));
  app.post<{ Body: { name: string; workspaceRoot: string } }>('/api/executors', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['name', 'workspaceRoot'], properties: {
      name: { type: 'string', minLength: 1, maxLength: 160 }, workspaceRoot: { type: 'string', minLength: 1, maxLength: 1024 },
    } } },
  }, async (request, reply) => reply.code(201).header('Cache-Control', 'no-store').send(await executors.create(request.body)));
  app.delete<{ Params: { id: string } }>('/api/executors/:id', {
    schema: { params: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: executorIdSchema } } },
  }, async request => { await executors.revoke(request.params.id); return { revoked: true }; });

  app.post<{ Body: { workspaceRoot: string; capabilities: Record<string, unknown> } }>('/api/executor/v1/heartbeat', {
    onRequest: machineAuth,
    schema: { body: { type: 'object', additionalProperties: false, required: ['workspaceRoot', 'capabilities'], properties: {
      workspaceRoot: { type: 'string', minLength: 1, maxLength: 1024 }, capabilities: profileLimitsSchema,
    } } },
  }, async request => {
    await executors.heartbeat((request as FastifyRequest & { executorId: string }).executorId,
      request.headers.authorization!.slice(7), request.body.workspaceRoot, request.body.capabilities);
    return { accepted: true };
  });

  app.post('/api/executor/v1/jobs/claim', { onRequest: machineAuth }, async request => {
    const job = await executors.claimNext((request as FastifyRequest & { executorId: string }).executorId);
    return { job };
  });

  app.post<{ Params: { jobId: string }; Body: { owner: string } }>('/api/executor/v1/jobs/:jobId/heartbeat', {
    onRequest: machineAuth,
    schema: { params: { type: 'object', additionalProperties: false, required: ['jobId'], properties: { jobId: idSchema } },
      body: { type: 'object', additionalProperties: false, required: ['owner'], properties: { owner: ownerSchema } } },
  }, async request => {
    const result = await executors.renewJob(request.params.jobId, (request as FastifyRequest & { executorId: string }).executorId, request.body.owner);
    return { active: result.active };
  });

  app.post<{ Params: { jobId: string }; Body: { owner: string; artifact: ArtifactRef } }>(
    '/api/executor/v1/jobs/:jobId/artifacts/read', {
      onRequest: async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        await machineAuth(request);
      },
      schema: { params: { type: 'object', additionalProperties: false, required: ['jobId'], properties: { jobId: idSchema } },
        body: { type: 'object', additionalProperties: false, required: ['owner', 'artifact'], properties: {
          owner: ownerSchema, artifact: artifactRefSchema,
        } } },
    }, async (request, reply) => {
      const executorId = (request as FastifyRequest & { executorId: string }).executorId;
      const { owner, artifact } = request.body;
      const controller = new AbortController();
      const abort = () => controller.abort();
      const cleanup = () => { request.raw.off('aborted', abort); reply.raw.off('close', abort); };
      request.raw.once('aborted', abort);
      reply.raw.once('close', abort);
      if (request.raw.aborted || reply.raw.destroyed) abort();
      const assertActive = async () => {
        controller.signal.throwIfAborted();
        const owned = await executors.getOwned(request.params.jobId, executorId, owner);
        if (!owned) throw new DomainError('executor_job_lease_lost', 409);
        const refs = [owned.job.payload.source, owned.job.payload.input];
        if (!refs.some(ref => isArtifactRef(ref) && isDeepStrictEqual(ref, artifact))) {
          throw new DomainError('executor_artifact_forbidden', 403);
        }
        controller.signal.throwIfAborted();
      };
      try {
        await assertActive();
        const chunks = async function* () {
          try { yield* readArtifact(store.pool, artifact, { signal: controller.signal, assertActive }); }
          finally { cleanup(); }
        };
        // Byte-mode buffering keeps backpressure bounded; readArtifact rechecks the
        // exact job/source-or-input binding before every chunk, including its final digest.
        const stream = Readable.from(chunks(), { objectMode: false, highWaterMark: 1, signal: controller.signal });
        stream.once('close', cleanup);
        return reply.type('application/octet-stream').send(stream);
      } catch (error) {
        cleanup();
        throw error;
      }
    });

  // This parser is encapsulated: JSON/model/result routes keep their existing
  // parsers and limits. No parseAs means Fastify hands us the unbuffered stream.
  void app.register(async uploads => {
    uploads.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
    uploads.post<{ Params: { jobId: string }; Headers: { 'x-autoship-job-owner': string }; Body: Readable }>(
      '/api/executor/v1/jobs/:jobId/artifacts', {
        onRequest: async (request, reply) => {
          reply.header('Cache-Control', 'no-store');
          await machineAuth(request);
          if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream') {
            throw new DomainError('executor_artifact_content_type_invalid', 415);
          }
        },
        schema: { params: { type: 'object', additionalProperties: false, required: ['jobId'], properties: { jobId: idSchema } },
          headers: { type: 'object', required: ['x-autoship-job-owner'], properties: { 'x-autoship-job-owner': ownerSchema } } },
      }, async (request, reply) => {
        const executorId = (request as FastifyRequest & { executorId: string }).executorId;
        const owner = request.headers['x-autoship-job-owner'];
        const controller = new AbortController();
        const abort = () => { controller.abort(); request.body.destroy(); };
        request.raw.once('aborted', abort);
        reply.raw.once('close', abort);
        if (request.raw.aborted || reply.raw.destroyed) abort();
        const assertActive = async () => {
          controller.signal.throwIfAborted();
          const owned = await executors.getOwned(request.params.jobId, executorId, owner);
          if (!owned) throw new DomainError('executor_job_lease_lost', 409);
          controller.signal.throwIfAborted();
          return owned;
        };
        try {
          const owned = await assertActive();
          const setupClaim = owned.job.payload.claim as { projectId?: unknown } | undefined;
          const projectId = owned.claim?.projectId ?? setupClaim?.projectId ?? null;
          if (projectId !== null && typeof projectId !== 'string') throw new DomainError('executor_payload_invalid', 409);
          // Do not destroy the HTTP socket if storage fails mid-upload: the caller
          // must receive an explicit error rather than an apparent empty success.
          const artifact = await writeArtifact(store.pool, request.body.iterator({ destroyOnReturn: false }), {
            projectId, executorJobId: owned.job.id, signal: controller.signal,
            assertActive: async () => { await assertActive(); },
          });
          return reply.code(201).send(artifact);
        } catch (error) {
          reply.header('Connection', 'close');
          throw error;
        } finally {
          request.raw.off('aborted', abort); reply.raw.off('close', abort);
        }
      });
  });

  app.post<{ Params: { jobId: string }; Body: { owner: string; routeId: string; routeRevision: number; request: Record<string, unknown> } }>(
    '/api/executor/v1/jobs/:jobId/model', {
      onRequest: machineAuth,
      bodyLimit: 1_100_000,
      schema: { params: { type: 'object', additionalProperties: false, required: ['jobId'], properties: { jobId: idSchema } },
        body: { type: 'object', additionalProperties: false, required: ['owner', 'routeId', 'routeRevision', 'request'], properties: {
          owner: ownerSchema, routeId: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' }, routeRevision: { type: 'integer', minimum: 1 },
          request: { type: 'object', additionalProperties: true, maxProperties: 16 },
        } } },
    }, async (request, reply) => {
      const executorId = (request as FastifyRequest & { executorId: string }).executorId;
      const owned = await executors.getOwned(request.params.jobId, executorId, request.body.owner);
      if (!owned || !owned.claim && owned.job.kind === 'coding') throw new DomainError('executor_job_lease_lost', 409);
      const payload = owned.job.payload;
      if (payload.routeId !== request.body.routeId || Number(payload.routeRevision) !== request.body.routeRevision) throw new DomainError('executor_route_mismatch', 409);
      const route = (await delivery.routes()).find(item => item.id === request.body.routeId);
      if (!route || route.revision !== request.body.routeRevision || route.role !== 'coding' || route.provider !== 'openai' || route.probeStatus !== 'ready') {
        throw new DomainError('route_not_ready', 409);
      }
      const limits = payload.limits && typeof payload.limits === 'object' ? payload.limits as ModelLimits : undefined;
      const view = owned.claim ? await delivery.view(owned.claim.projectId, owned.claim.runId) : null;
      const context = { pool: store.pool, purpose: owned.claim?.stage ?? `setup:${request.params.jobId}`,
        ...(owned.claim ? { claim: owned.claim } : {}), ...(limits ? { limits } : {}),
        ...(view?.data?.configuration ? { configuration: view.data.configuration } : {}) };
      const controller = new AbortController();
      const abort = () => controller.abort();
      request.raw.once('aborted', abort);
      reply.raw.once('close', abort);
      try {
        const result = await chat(route, request.body.request, context, controller.signal);
        return reply.header('Cache-Control', 'no-store').send(result);
      } catch (error) {
        const reason = error instanceof Error && /^[a-z0-9_]{1,64}$/.test(error.message) ? error.message : 'model_call_failed';
        return reply.code(503).send({ error: reason });
      } finally {
        request.raw.off('aborted', abort); reply.raw.off('close', abort);
      }
    });

  app.post<{ Params: { jobId: string }; Body: { owner: string; routeId: string; sessionId: string; event: unknown } }>(
    '/api/executor/v1/jobs/:jobId/events', {
      onRequest: machineAuth,
      schema: { params: { type: 'object', additionalProperties: false, required: ['jobId'], properties: { jobId: idSchema } },
        body: { type: 'object', additionalProperties: false, required: ['owner', 'routeId', 'sessionId', 'event'], properties: {
          owner: ownerSchema, routeId: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' }, sessionId: ownerSchema,
          event: { type: 'object', additionalProperties: true, maxProperties: 12 },
        } } },
    }, async request => {
      const executorId = (request as FastifyRequest & { executorId: string }).executorId;
      const owned = await executors.getOwned(request.params.jobId, executorId, request.body.owner);
      if (!owned) throw new DomainError('executor_job_lease_lost', 409);
      if (owned.job.payload.routeId !== request.body.routeId) throw new DomainError('executor_route_mismatch', 409);
      if (!owned.claim) return { accepted: true };
      const profile = owned.job.payload.profile as RepositoryProfile | undefined;
      const allowedPath = profile ? (file: string) => isEditablePath(file, profile) : undefined;
      const accepted = await delivery.recordExecution(owned.claim, request.body.event, request.body.sessionId, request.body.routeId, allowedPath);
      if (!accepted) throw new DomainError('executor_job_lease_lost', 409);
      return { accepted: true };
    });

  app.post<{ Params: { jobId: string }; Body: { owner: string; result: Record<string, unknown> } }>('/api/executor/v1/jobs/:jobId/result', {
    onRequest: machineAuth, bodyLimit: 1_100_000,
    schema: { params: { type: 'object', additionalProperties: false, required: ['jobId'], properties: { jobId: idSchema } },
      body: { type: 'object', additionalProperties: false, required: ['owner', 'result'], properties: {
        owner: ownerSchema, result: { type: 'object', additionalProperties: true, maxProperties: 16 },
      } } },
  }, async request => ({ accepted: await executors.complete(request.params.jobId,
    (request as FastifyRequest & { executorId: string }).executorId, request.body.owner, request.body.result) }));

  app.post<{ Params: { jobId: string }; Body: { owner: string; reason: string } }>('/api/executor/v1/jobs/:jobId/failure', {
    onRequest: machineAuth,
    schema: { params: { type: 'object', additionalProperties: false, required: ['jobId'], properties: { jobId: idSchema } },
      body: { type: 'object', additionalProperties: false, required: ['owner', 'reason'], properties: {
        owner: ownerSchema, reason: { type: 'string', maxLength: 128 },
      } } },
  }, async request => ({ accepted: await executors.fail(request.params.jobId,
    (request as FastifyRequest & { executorId: string }).executorId, request.body.owner, request.body.reason) }));
}
