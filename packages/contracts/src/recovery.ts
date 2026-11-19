import { uuidSchema } from './index.js';
import type { RunSummary } from './index.js';

export type SemanticExceptionStage = 'planning' | 'verification';
export interface RestartClosedIssueInput { generation: number }
export const restartClosedIssueSchema = {
  type: 'object', additionalProperties: false, required: ['generation'],
  properties: { generation: { type: 'integer', minimum: 1, maximum: 4294967295 } },
} as const;

export interface ArchiveRunInput extends RestartClosedIssueInput { archived: boolean }
export const archiveRunSchema = {
  ...restartClosedIssueSchema, required: ['generation', 'archived'],
  properties: { ...restartClosedIssueSchema.properties, archived: { type: 'boolean' } },
} as const;

export function canReplanFailedRun(run: Pick<RunSummary, 'status' | 'stage' | 'reason'>): boolean {
  return run.status === 'failed' && run.stage === 'coding' && run.reason === 'all_model_routes_unavailable';
}
export interface SemanticExceptionInput {
  requestId: string;
  workItemId: string;
  generation: number;
  binding: string;
  reason: string;
}
export interface SemanticExceptionReceipt {
  id: string;
  projectId: string;
  runId: string;
  workItemId: string;
  generation: number;
  stage: SemanticExceptionStage;
  actorId: string;
  reason: string;
  binding: string;
  decision: Record<string, unknown>;
  createdAt: string;
}
export interface RecoveryView {
  exception: {
    available: boolean;
    reason: string | null;
    workItemId: string | null;
    generation: number | null;
    stage: SemanticExceptionStage | null;
    binding: string | null;
    subject: { plan: string; paths: string[]; base: string; artifact: string | null } | null;
  };
  history: SemanticExceptionReceipt[];
}

export const semanticExceptionInputSchema = {
  type: 'object', additionalProperties: false,
  required: ['requestId', 'workItemId', 'generation', 'binding', 'reason'],
  properties: {
    requestId: uuidSchema, workItemId: uuidSchema,
    generation: { type: 'integer', minimum: 1, maximum: 4294967295 },
    binding: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    reason: { type: 'string', minLength: 1, maxLength: 1000, pattern: '\\S' },
  },
} as const;
