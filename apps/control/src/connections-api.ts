import { Octokit } from '@octokit/rest';
import type { FastifyInstance } from 'fastify';
import type { Store } from '../../../packages/store/src/store.js';
import { createCredential, getCredential, listCredentials, readCredential, recordCredentialCheck } from '../../../packages/store/src/credentials.js';
import { credentialCreateSchema, modelBudgetLimits, type ModelBudget } from '../../../packages/contracts/src/connections.js';
import type { CredentialKind } from '../../../packages/contracts/src/connections.js';
import type { ModelRoute } from '../../../packages/contracts/src/delivery.js';
import { routeCredentialKinds, validateLiveRoute } from '../../../packages/delivery/src/live-models.js';
import { modelProtocols } from '../../../packages/contracts/src/delivery.js';
import { DomainError } from '../../../packages/core/src/invariants.js';
import { execute, rows, transaction } from '../../../packages/store/src/db.js';
import { resolveConfiguration } from '../../../packages/store/src/configuration-store.js';

const credentialIdSchema = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' } as const;
const budgetColumns = 'limit_microusd AS limitMicrousd, CAST(committed_microusd AS DOUBLE) AS committedMicrousd, max_calls AS maxCalls, CAST(calls AS DOUBLE) AS calls';

export async function assertRouteCredential(store: Store, route: Pick<ModelRoute, 'provider' | 'credentialRef'>): Promise<void> {
  if (route.provider === 'mock') return;
  const credential = route.credentialRef ? await getCredential(store.pool, route.credentialRef) : null;
  if (!credential) throw new DomainError('credential_not_found', 404);
  if (!(routeCredentialKinds(route) as readonly CredentialKind[]).includes(credential.kind)) throw new DomainError('credential_kind_mismatch', 400);
}

// Specific, actionable reasons are safe to expose; anything else stays generic.
export const routeValidationCode = (error: unknown) => error instanceof Error
  && ['model_protocol_not_supported', 'model_price_required', 'credential_not_configured', 'endpoint_not_allowlisted'].includes(error.message) ? error.message : 'live_route_not_supported';

export function connectionsApi(app: FastifyInstance, store: Store): void {
  app.get('/api/connections', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { credentials: await listCredentials(store.pool) };
  });
  app.post<{ Body: { name: string; kind: CredentialKind; secret: string } }>('/api/connections', {
    schema: { body: credentialCreateSchema },
  }, async (request, reply) => {
    const credential = await createCredential(store.pool, { ...request.body, secret: request.body.secret.trim() });
    return reply.code(201).header('Cache-Control', 'no-store').send({ credential });
  });
  app.get<{ Querystring: { credentialId: string } }>('/api/repositories', {
    schema: { querystring: { type: 'object', additionalProperties: false, required: ['credentialId'], properties: { credentialId: credentialIdSchema } } },
  }, async (request, reply) => {
    const credential = await getCredential(store.pool, request.query.credentialId);
    if (!credential || credential.kind !== 'github') throw new DomainError('github_credential_required', 409);
    const secret = await readCredential(store.pool, credential.id, 'github');
    const client = new Octokit({ auth: secret, baseUrl: 'https://api.github.com', request: { timeout: 20000 },
      log: { debug() {}, info() {}, warn() {}, error() {} } });
    const repositories: { fullName: string; owner: string; name: string; private: boolean; defaultBranch: string;
      description: string | null; updatedAt: string | null }[] = [];
    try {
      for (let page = 1; ; page++) {
        const { data } = await client.repos.listForAuthenticatedUser({ affiliation: 'owner,collaborator,organization_member',
          sort: 'updated', direction: 'desc', per_page: 100, page });
        for (const repository of data) if (!repository.archived && !repository.disabled) repositories.push({
          fullName: repository.full_name, owner: repository.owner.login, name: repository.name, private: repository.private,
          defaultBranch: repository.default_branch, description: repository.description, updatedAt: repository.updated_at,
        });
        if (data.length < 100) break;
      }
    } catch (error) {
      const status = (error as { status?: number }).status;
      throw new DomainError(status === 401 ? 'github_credential_invalid' : status === 403 ? 'github_permission_denied' : 'github_connection_failed', 409);
    }
    const linked = await rows<{ repository: string; projectId: string; projectName: string }>(store.pool,
      `SELECT execution.repository, project.id AS projectId, project.name AS projectName
        FROM project_execution execution JOIN projects project ON project.id = execution.project_id`);
    const projectsByRepository = new Map(linked.map(project => [project.repository.toLowerCase(), {
      id: project.projectId, name: project.projectName,
    }]));
    return reply.header('Cache-Control', 'no-store').send({ repositories: repositories.map(repository => {
      const linkedProject = projectsByRepository.get(repository.fullName.toLowerCase()) ?? null;
      return { ...repository, linked: linkedProject !== null, linkedProject };
    }) });
  });
  app.post<{ Params: { credentialId: string } }>('/api/connections/:credentialId/check', {
    schema: { params: { type: 'object', required: ['credentialId'], properties: { credentialId: credentialIdSchema } } },
  }, async (request, reply) => {
    const credential = await getCredential(store.pool, request.params.credentialId);
    if (!credential) throw new DomainError('credential_not_found', 404);
    if (credential.kind !== 'github') throw new DomainError('model_probe_requires_route', 409);
    const secret = await readCredential(store.pool, credential.id, 'github');
    const client = new Octokit({ auth: secret, request: { timeout: 20000 }, log: { debug() {}, info() {}, warn() {}, error() {} } });
    try {
      const { data } = await client.users.getAuthenticated();
      await recordCredentialCheck(store.pool, credential.id, { status: 'ready', reason: 'github_identity_verified', metadata: { login: data.login, id: data.id } });
    } catch (error) {
      const status = (error as { status?: number }).status;
      await recordCredentialCheck(store.pool, credential.id, { status: 'unavailable', metadata: null,
        reason: status === 401 ? 'github_credential_invalid' : status === 403 ? 'github_permission_denied' : 'github_connection_failed' });
    }
    return reply.header('Cache-Control', 'no-store').send({ credential: await getCredential(store.pool, credential.id) });
  });
  app.post<{ Body: Pick<ModelRoute, 'id' | 'name' | 'role' | 'provider' | 'model' | 'endpoint' | 'credentialRef' | 'protocol' | 'inputUsdPerMtok' | 'outputUsdPerMtok'> }>('/api/models', {
    schema: { body: { type: 'object', additionalProperties: false,
      required: ['id', 'name', 'role', 'provider', 'model', 'endpoint', 'credentialRef'], properties: {
        id: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' }, name: { type: 'string', minLength: 1, maxLength: 160 },
        role: { enum: ['decision', 'coding'] }, provider: { enum: ['typesafe', 'openai'] },
        model: { type: 'string', minLength: 1, maxLength: 160 }, endpoint: { type: 'string', minLength: 1, maxLength: 512 },
        credentialRef: credentialIdSchema,
        protocol: { enum: [...modelProtocols] },
        inputUsdPerMtok: { anyOf: [{ type: 'number', exclusiveMinimum: 0, maximum: 100000 }, { type: 'null' }] },
        outputUsdPerMtok: { anyOf: [{ type: 'number', exclusiveMinimum: 0, maximum: 100000 }, { type: 'null' }] },
      } } },
  }, async (request, reply) => {
    const { protocol = 'openai_chat', inputUsdPerMtok = null, outputUsdPerMtok = null, ...input } = request.body;
    const route: ModelRoute = { ...input, protocol, inputUsdPerMtok, outputUsdPerMtok, revision: 1, probeStatus: 'not_probed', probeReason: null, probeDigest: null };
    const { allowedModelOrigins } = (await resolveConfiguration(store.pool)).values.runtime;
    try { validateLiveRoute(route, allowedModelOrigins); } catch (error) { throw new DomainError(routeValidationCode(error), 400); }
    await assertRouteCredential(store, route);
    try {
      await transaction(store.pool, async connection => {
        await execute(connection, 'INSERT INTO model_routes(id,name,role,provider,model,endpoint,protocol,input_usd_per_mtok,output_usd_per_mtok,credential_ref) VALUES (?,?,?,?,?,?,?,?,?,?)',
          [route.id, route.name, route.role, route.provider, route.model, route.endpoint, protocol, inputUsdPerMtok, outputUsdPerMtok, route.credentialRef]);
        await execute(connection, "INSERT INTO configuration_audit(kind,data) VALUES ('route.created',?)", [JSON.stringify({ routeId: route.id, credentialId: route.credentialRef, protocol, inputUsdPerMtok, outputUsdPerMtok })]);
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw new DomainError('route_id_exists', 409);
      throw error;
    }
    return reply.code(201).send({ route });
  });
  app.get('/api/model-budget', async () => {
    const [budget] = await rows(store.pool, `SELECT ${budgetColumns} FROM model_budgets WHERE id = 'live-pilot'`);
    return { budget: budget ?? null };
  });
  app.put<{ Body: Pick<ModelBudget, 'limitMicrousd' | 'maxCalls'> }>('/api/model-budget', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['limitMicrousd', 'maxCalls'], properties: {
      limitMicrousd: { ...modelBudgetLimits.limitMicrousd, type: ['integer', 'null'] },
      maxCalls: { ...modelBudgetLimits.maxCalls, type: ['integer', 'null'] },
    } } },
  }, async request => {
    const { limitMicrousd, maxCalls } = request.body;
    await transaction(store.pool, async connection => {
      await execute(connection, "INSERT IGNORE INTO model_budgets(id,limit_microusd,max_calls) VALUES ('live-pilot',?,?)", [limitMicrousd, maxCalls]);
      const [budget] = await rows<{ committedMicrousd: number; calls: number }>(connection,
        `SELECT ${budgetColumns} FROM model_budgets WHERE id = 'live-pilot' FOR UPDATE`);
      if ((limitMicrousd !== null && Number(budget!.committedMicrousd) > limitMicrousd)
        || (maxCalls !== null && Number(budget!.calls) > maxCalls)) throw new DomainError('budget_below_usage', 409);
      await execute(connection, "UPDATE model_budgets SET limit_microusd=?,max_calls=? WHERE id='live-pilot'", [limitMicrousd, maxCalls]);
      await execute(connection, "INSERT INTO configuration_audit(kind,data) VALUES ('budget.updated',?)", [JSON.stringify({ limitMicrousd, maxCalls })]);
    });
    const [budget] = await rows(store.pool, `SELECT ${budgetColumns} FROM model_budgets WHERE id = 'live-pilot'`);
    return { budget };
  });
}
