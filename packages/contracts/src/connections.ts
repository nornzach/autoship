// model_key is the generic API key for any OpenAI/Anthropic/Responses-compatible coding endpoint;
// deepseek is kept for credentials created before routes became configurable.
export const credentialKinds = ['github', 'typesafe', 'deepseek', 'model_key'] as const;
export type CredentialKind = typeof credentialKinds[number];

export const modelBudgetLimits = {
  limitMicrousd: { type: 'integer', minimum: 50000, maximum: 4000000000 },
  maxCalls: { type: 'integer', minimum: 1, maximum: 1000000 },
} as const;

export interface ModelBudget {
  limitMicrousd: number | null;
  committedMicrousd: number;
  maxCalls: number | null;
  calls: number;
}

export function modelBudgetAvailable(budget: ModelBudget | null | undefined, reservation: number): boolean {
  return !!budget && (budget.maxCalls === null || budget.calls < budget.maxCalls)
    && (budget.limitMicrousd === null || budget.committedMicrousd + reservation <= budget.limitMicrousd);
}

export interface CredentialView {
  id: string;
  name: string;
  kind: CredentialKind;
  masked: string;
  status: 'not_checked' | 'ready' | 'unavailable';
  reason: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  verifiedAt: string | null;
}

// IDs and verification results are never accepted from the public create body.
export const credentialCreateSchema = {
  type: 'object', additionalProperties: false, required: ['name', 'kind', 'secret'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 160, pattern: '\\S' },
    kind: { type: 'string', enum: [...credentialKinds] },
    secret: { type: 'string', minLength: 1, maxLength: 8192, pattern: '\\S' },
  },
} as const;
