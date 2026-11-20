export type RunStatus = 'queued' | 'running' | 'waiting_model_capacity' | 'failed' | 'cancelled' | 'succeeded';
export const stages = ['intake', 'pr_review', 'relations', 'planning', 'coding', 'verification', 'publishing', 'observing'] as const;
export type Stage = typeof stages[number];

export interface Project {
  id: string;
  name: string;
}

export interface SubmissionInput {
  title: string;
  body: string;
}

export interface SubmissionReceipt {
  submissionId: string;
  unitId: string;
  runId: string;
  replayed: boolean;
}

export interface RunSummary {
  id: string;
  projectId: string;
  unitId: string;
  title: string;
  stage: Stage;
  status: RunStatus;
  reason: string | null;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkItemView {
  id: string;
  stage: Stage;
  status: RunStatus | 'succeeded';
  generation: number;
  attemptCount: number;
  reason: string | null;
}

export interface RunDetail extends RunSummary {
  body: string;
  workItems: WorkItemView[];
}

export interface ProjectEvent {
  id: string;
  projectId: string;
  runId: string;
  kind: 'agent.activity' | 'submission.accepted' | 'issue.redispatched' | 'intake.started' | 'intake.completed' | 'lease.expired' | 'run.cancelled' | 'run.replanned' | 'run.archived' | 'run.unarchived' | 'stage.started' | 'stage.completed' | 'stage.failed' | 'stage.waiting' | 'stage.requeued' | 'stage.repair_scheduled' | 'stage.replan_scheduled' | 'stage.progress' | 'delivery.notified' | 'delivery.notification_skipped' | 'delivery.merged' | 'delivery.review_posted' | 'delivery.review_skipped' | 'delivery.checkpointed' | 'delivery.authorization_revoked' | 'decision.requested' | 'decision.completed' | 'decision.unknown' | 'decision.reused' | 'route.switched';
  data: { reason?: string; workItemId?: string; previousRunId?: string; nextRunId?: string; actorId?: string; stage?: Stage; routeId?: string; previousPlanVersion?: string; planVersion?: string; policyVersion?: string;
    status?: RunStatus; failureCount?: number; attemptId?: string; generation?: number; recovery?: 'capacity' | 'poll' | 'decision';
    decisionId?: string; modelCallId?: string; requestDigest?: string; responseDigest?: string | null; policy?: string; routeRevision?: number;
    configurationDigest?: string; revisions?: Record<string, { source: 'system' | 'project'; revision: number }>;
    repairCount?: number; replanCount?: number; targetStage?: Stage; followupKind?: string; mergeSha?: string; outcome?: string; attempt?: number; excerpt?: string; acceptanceDigest?: string; digest?: string;
    pullNumber?: number; reviewId?: string; upgradeId?: string; interventionId?: string;
    boundary?: import('./configuration.js').AuditBoundary; group?: number; node?: number; pass?: number; criterion?: string;
    name?: string; model?: string; risk?: number; riskMax?: number; allowed?: boolean; reused?: boolean; inputDigest?: string;
    execution?: Omit<import('./delivery.js').ExecutionEventView, 'id' | 'createdAt'> };
  createdAt: string;
}

export interface WorkMessage {
  projectId: string;
  workItemId: string;
  generation: number;
  dispatchSeq: number;
  stage: Stage;
}

export interface RuntimeHealth {
  status: 'ready' | 'degraded';
  scope: 'intake';
  checks: {
    mysql: boolean;
    schema: boolean;
    redis: boolean;
    scheduler: boolean;
  };
}

export const uuidSchema = { type: 'string', format: 'uuid' } as const;
export const submissionSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'body'],
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 160, pattern: '\\S' },
    body: { type: 'string', minLength: 1, maxLength: 16000, pattern: '\\S' },
  },
} as const;

