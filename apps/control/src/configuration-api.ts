import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { uuidSchema } from '../../../packages/contracts/src/index.js';
import { configurationKeys } from '../../../packages/contracts/src/configuration.js';
import type { ConfigurationChange, ConfigurationKey } from '../../../packages/contracts/src/configuration.js';
import { ConfigurationStore } from '../../../packages/store/src/configuration-store.js';
import type { ConfigurationInheritance, ConfigurationRestore } from '../../../packages/store/src/configuration-store.js';
import type { Store } from '../../../packages/store/src/store.js';

type ScopeParams = { projectId?: string };
type KeyParams = ScopeParams & { key: ConfigurationKey };
const revisionSchema = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const mutationProperties = {
  revision: revisionSchema, globalRevision: { ...revisionSchema, minimum: 1 },
  reason: { type: 'string', minLength: 1, maxLength: 1000, pattern: '\\S' },
} as const;
const inheritSchema = { type: 'object', additionalProperties: false,
  required: ['revision', 'globalRevision', 'reason'], properties: mutationProperties } as const;
const saveSchema = { type: 'object', additionalProperties: false,
  required: ['revision', 'globalRevision', 'reason', 'value'], properties: { ...mutationProperties, value: {} } } as const;
const restoreSchema = { type: 'object', additionalProperties: false,
  required: ['revision', 'globalRevision', 'reason', 'historyId'], properties: { ...mutationProperties,
    historyId: { type: 'string', pattern: '^[1-9][0-9]{0,19}$' } } } as const;
const options = {
  // A gate group can contain seven independent 12k prompts. The control app's
  // smaller default body limit must not reject otherwise valid whole groups.
  bodyLimit: 524288,
  onRequest: async (_request: FastifyRequest, reply: FastifyReply) => { reply.header('Cache-Control', 'no-store'); },
};

// Uses the app's existing single-maintainer authentication. Project scoping
// isolates settings/history, not customer identities or execution permissions.
export function configurationApi(app: FastifyInstance, store: Store): void {
  const configuration = new ConfigurationStore(store.pool);
  for (const project of [false, true]) {
    const base = project ? '/api/projects/:projectId/settings' : '/api/settings';
    const properties = project ? { projectId: uuidSchema } : {};
    const required = project ? ['projectId'] : [];
    const scopeParams = { type: 'object', additionalProperties: false, required, properties };
    const keyParams = { type: 'object', additionalProperties: false, required: [...required, 'key'],
      properties: { ...properties, key: { type: 'string', enum: configurationKeys } } };
    app.get<{ Params: ScopeParams }>(base, { ...options, schema: { params: scopeParams } },
      async request => configuration.view(request.params.projectId));
    app.put<{ Params: KeyParams; Body: ConfigurationChange }>(`${base}/:key`, { ...options, schema: { params: keyParams, body: saveSchema } },
      async request => configuration.save(request.params.key, request.body, request.auth!.user.id, request.params.projectId));
    app.get<{ Params: KeyParams }>(`${base}/:key/history`, { ...options, schema: { params: keyParams } },
      async request => ({ history: await configuration.history(request.params.key, request.params.projectId) }));
    app.post<{ Params: KeyParams; Body: ConfigurationRestore }>(`${base}/:key/restore`, { ...options, schema: { params: keyParams, body: restoreSchema } },
      async request => configuration.restore(request.params.key, request.body, request.auth!.user.id, request.params.projectId));
    if (project) app.post<{ Params: { projectId: string; key: ConfigurationKey }; Body: ConfigurationInheritance }>(`${base}/:key/inherit`, {
      ...options, schema: { params: keyParams, body: inheritSchema },
    }, async request => configuration.inherit(request.params.key, request.body, request.auth!.user.id, request.params.projectId));
  }
}
