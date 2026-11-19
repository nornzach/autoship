import { executionApi } from './execution-api.js';
import { connectionsApi } from './connections-api.js';
import { onboardingApi } from './onboarding-api.js';
import { executorApi } from './executor-api.js';
import { configurationApi } from './configuration-api.js';
import { recoveryApi } from './recovery-api.js';
import Fastify from 'fastify';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { submissionSchema, uuidSchema } from '../../../packages/contracts/src/index.js';
import type { SubmissionInput } from '../../../packages/contracts/src/index.js';
import { DomainError, parseCursor } from '../../../packages/core/src/invariants.js';
import type { Store } from '../../../packages/store/src/store.js';
import { AuthStore } from '../../../packages/store/src/auth-store.js';
import { authApi } from './auth-api.js';
import type { Queue } from 'bullmq';
import type { WorkMessage } from '../../../packages/contracts/src/index.js';
import { runtimeHealth } from './runtime.js';

const projectParams = {
  type: 'object', required: ['projectId'], additionalProperties: false,
  properties: { projectId: uuidSchema },
} as const;
const runParams = {
  type: 'object', required: ['projectId', 'runId'], additionalProperties: false,
  properties: { projectId: uuidSchema, runId: uuidSchema },
} as const;

export function createApp(store: Store, token: string, queue: Queue<WorkMessage>, logging = true) {
  if (token.length < 6) throw new Error('API_TOKEN_must_have_at_least_6_characters');
  const app = Fastify({
    logger: logging ? { redact: ['req.headers.authorization', 'req.auth', 'req.body.password', 'req.body.currentPassword', 'req.body.setupToken', 'req.body.secret', 'res.body.token'] } : false,
    bodyLimit: 1_100_000,
    requestTimeout: 30000,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  let streams = 0;
  const shutdown = new AbortController();
  app.addHook('preClose', async () => { shutdown.abort(); });
  const auth = new AuthStore(store.pool);
  authApi(app, auth, token);
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof DomainError) {
      if (error.statusCode === 401) reply.header('WWW-Authenticate', 'Bearer');
      return reply.code(error.statusCode).send({ error: error.code });
    }
    if (error instanceof Error && 'validation' in error && error.validation) return reply.code(400).send({ error: 'invalid_request' });
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
      && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: error.statusCode === 413 ? 'request_body_too_large' : 'invalid_request' });
    }
    // Do not log DB errors, raw request bodies or connection strings.
    app.log.error({ requestId: request.id }, 'request_failed');
    return reply.code(503).send({ error: 'service_unavailable' });
  });

  executionApi(app, store);
  connectionsApi(app, store);
  onboardingApi(app, store);
  executorApi(app, store);
  configurationApi(app, store);
  recoveryApi(app, store);
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/api/runtime', async () => runtimeHealth(store, queue));
  app.get('/api/ready', async (_request, reply) => {
    const health = await runtimeHealth(store, queue);
    return reply.code(health.status === 'ready' ? 200 : 503).send(health);
  });
  app.get('/api/projects', async () => ({ projects: await store.projects() }));

  app.post<{ Params: { projectId: string }; Body: SubmissionInput; Headers: { 'idempotency-key': string } }>(
    '/api/projects/:projectId/submissions', {
      bodyLimit: 131072,
      schema: {
        params: projectParams, body: submissionSchema,
        headers: { type: 'object', required: ['idempotency-key'], properties: {
          'idempotency-key': { type: 'string', minLength: 16, maxLength: 64, pattern: '^[a-zA-Z0-9_-]+$' },
        } },
      },
    }, async (request, reply) => {
      // Single maintainer identity; this is not customer/project permission isolation.
      const receipt = await store.submit(request.params.projectId, request.auth!.user.id, request.headers['idempotency-key'], request.body);
      return reply.code(receipt.replayed ? 200 : 201).send(receipt);
    });

  app.get<{ Params: { projectId: string }; Querystring: { archived?: '1' } }>('/api/projects/:projectId/runs', { schema: {
    params: projectParams, querystring: { type: 'object', additionalProperties: false, properties: { archived: { const: '1' } } },
  } },
    async (request) => {
      await store.eventHead(request.params.projectId);
      return { runs: await store.runs(request.params.projectId, request.query.archived === '1') };
    });

  app.get<{ Params: { projectId: string; runId: string } }>('/api/projects/:projectId/runs/:runId', { schema: { params: runParams } },
    async (request) => store.run(request.params.projectId, request.params.runId));

  app.post<{ Params: { projectId: string; runId: string } }>('/api/projects/:projectId/runs/:runId/cancel', { schema: { params: runParams } },
    async (request) => ({ changed: await store.cancel(request.params.projectId, request.params.runId) }));

  app.get<{ Params: { projectId: string }; Querystring: { after?: string } }>('/api/projects/:projectId/events', {
    schema: { params: projectParams, querystring: { type: 'object', additionalProperties: false, properties: {
      after: { type: 'string', pattern: '^(0|[1-9][0-9]{0,18})$' },
    } } },
  }, async (request, reply) => {
    const header = request.headers['last-event-id'];
    if (Array.isArray(header)) throw new DomainError('invalid_event_cursor', 400);
    let cursor = parseCursor(header ?? request.query.after);
    const projectId = request.params.projectId;
    const head = await store.eventHead(projectId);
    if (BigInt(cursor) > BigInt(head)) throw new DomainError('event_cursor_ahead', 409);
    if (streams >= 16) throw new DomainError('stream_limit_reached', 429);
    streams++;
    const disconnected = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, disconnected.signal]);
    const disconnect = () => disconnected.abort();
    reply.raw.on('close', disconnect);
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    const write = async (chunk: string) => {
      if (!reply.raw.write(chunk)) await once(reply.raw, 'drain', { signal });
    };
    try {
      await write(': connected\n\n');
      // Revalidate this exact session on every replay/poll iteration. A new login
      // must not keep a revoked or expired stream alive on behalf of the same user.
      const session = request.auth!;
      while (!signal.aborted) {
        const currentUser = await auth.authenticate(session.token);
        if (currentUser?.id !== session.user.id) break;
        const events = await store.events(projectId, cursor);
        for (const event of events) {
          await write(`id: ${event.id}\nevent: update\ndata: ${JSON.stringify(event)}\n\n`);
          cursor = event.id;
        }
        if (events.length < 100) {
          await write(': heartbeat\n\n');
          await delay(1500, undefined, { signal });
        }
      }
    } catch {
      if (!signal.aborted) app.log.warn({ projectId }, 'event_stream_interrupted');
    } finally {
      streams--;
      reply.raw.off('close', disconnect);
      reply.raw.end();
    }
  });
  return app;
}
