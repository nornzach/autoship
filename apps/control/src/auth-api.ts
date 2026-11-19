import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import type { AuthCredentials, AuthPasswordInput, AuthSetupInput, AuthUser } from '../../../packages/contracts/src/auth.js';
import { authLoginSchema, authMeSchema, authPasswordSchema, authSessionSchema, authSetupSchema, authStatusSchema } from '../../../packages/contracts/src/auth.js';
import { DomainError, matchesBearer } from '../../../packages/core/src/invariants.js';
import type { AuthStore } from '../../../packages/store/src/auth-store.js';

declare module 'fastify' {
  interface FastifyRequest { auth: { token: string; user: AuthUser } | null }
}

export function authApi(app: FastifyInstance, auth: AuthStore, setupToken: string): void {
  app.decorateRequest('auth', null);
  app.addHook('onRequest', async (request, reply) => {
    const route = request.routeOptions.url;
    if (route?.startsWith('/api/auth/')) reply.header('Cache-Control', 'no-store');
    if (route?.startsWith('/api/executor/v1/')) return;
    const publicRoute = (request.method === 'GET' && (route === '/api/auth/status' || route === '/healthz'))
      || (request.method === 'POST' && (route === '/api/auth/setup' || route === '/api/auth/login'));
    if (publicRoute) return;
    const header = request.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
    const user = await auth.authenticate(token);
    if (!user) throw new DomainError('unauthorized', 401);
    request.auth = { token, user };
  });

  app.register(async routes => {
    // Per-IP, per-process limits; no forwarded-IP trust or dependency on Redis.
    // Register before routes so onRoute rate-limit configuration is installed.
    await routes.register(rateLimit, { global: false, timeWindow: 60_000,
      errorResponseBuilder: () => new DomainError('rate_limited', 429) });
    routes.get('/api/auth/status', { schema: { response: { 200: authStatusSchema } } },
      async () => ({ initialized: await auth.initialized() }));
    routes.post<{ Body: AuthSetupInput }>('/api/auth/setup', {
      config: { rateLimit: { max: 5 } },
      schema: { body: authSetupSchema, response: { 201: authSessionSchema } },
    }, async (request, reply) => {
      if (!matchesBearer(`Bearer ${request.body.setupToken}`, setupToken)) throw new DomainError('unauthorized', 401);
      const session = await auth.bootstrap(request.body);
      return reply.code(201).send(session);
    });
    routes.post<{ Body: AuthCredentials }>('/api/auth/login', {
      config: { rateLimit: { max: 10 } },
      schema: { body: authLoginSchema, response: { 200: authSessionSchema } },
    }, async request => auth.login(request.body));
    routes.get('/api/auth/me', { schema: { response: { 200: authMeSchema } } },
      async request => ({ user: request.auth!.user }));
    routes.post('/api/auth/logout', async (request, reply) => {
      await auth.revoke(request.auth!.token);
      return reply.code(204).send();
    });
    routes.put<{ Body: AuthPasswordInput }>('/api/auth/password', {
      config: { rateLimit: { max: 5 } }, schema: { body: authPasswordSchema },
    }, async (request, reply) => {
      await auth.changePassword(request.auth!.token, request.body.currentPassword, request.body.password);
      return reply.code(204).send();
    });
  });
}
