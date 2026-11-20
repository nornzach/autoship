import type { Stage, ProjectEvent, RunStatus } from './index.js';
import { agentIdPattern, builtinAgents } from './agents.js';
import type { RepositoryProfile } from './profile.js';
import type { BrowserAcceptanceReview, BrowserReceipt } from './browser.js';
import type { AuditBoundary, ConfigurationSnapshot } from './configuration.js';
import type { ArtifactRef } from './artifact.js';

// Upstream wire format of a coding route. Agents always talk to the per-attempt
// broker in their own dialect; the control plane converts to this one.
export const modelProtocols = ['openai_chat', 'anthropic_messages', 'openai_responses'] as const;
export type ModelProtocol = typeof modelProtocols[number];
export interface ModelRoute {
  id: string; name: string; role: 'decision' | 'coding'; provider: 'mock' | 'openai' | 'typesafe';
  model: string; endpoint: string; credentialRef: string | null; revision: number;
  probeStatus: string; probeReason: string | null; probeDigest: string | null;
  // Absent on rows predating configurable routes: openai_chat and the built-in pilot price.
  protocol?: ModelProtocol; inputUsdPerMtok?: number | null; outputUsdPerMtok?: number | null;
}
export interface DecisionModelResponse {
  model: string;
  usage: { input_tokens?: number; output_tokens?: number; prompt_tokens?: number; completion_tokens?: number };
  answers?: Record<string, { type: string; noul?: number; choice?: string; confidence?: number; probabilities?: Record<string, number> }>;
}
export interface ExecutionConfig {
  projectId: string; revision: number; enabled: boolean; mode: 'mock' | 'live'; repository: string;
  baseBranch: string; decisionRoute: string; codingRoute: string; fallbackRoute: string | null; agentId: string; executorId: string;
  githubCredentialId?: string;
}
export type ExecutionSelection = Pick<ExecutionConfig, 'revision' | 'enabled' | 'decisionRoute' | 'codingRoute' | 'fallbackRoute' | 'agentId' | 'executorId' | 'githubCredentialId'>;
export interface ExecutorView {
  id: string; name: string; status: 'active' | 'revoked'; online: boolean; workspaceRoot: string | null;
  capabilities: Record<string, unknown> | null; lastSeenAt: string | null; createdAt: string;
}
export interface AgentPreset { id: string; name: string; status: 'ready' | 'unavailable'; reason: string; boundary: string; }
export const agentPresets: AgentPreset[] = [
  { id: 'patch-agent', name: 'Patch Agent', status: 'ready', reason: '受限文件改动 · Docker 隔离执行', boundary: '阶段边界切换' },
  { id: 'patch-agent-strict', name: 'Patch Agent · Strict', status: 'ready', reason: '同一隔离执行器 · 两次独立验证', boundary: '阶段边界切换' },
  ...builtinAgents.map(({ id, name }) => ({ id, name, status: 'unavailable' as const,
    reason: '等待镜像、模型与执行主机组合探针', boundary: '真实 CLI · 受限模型代理 · 独立验证' })),
];
export type ReleaseFollowup = 'release_tag' | 'release';
export type FollowupKind = 'pr_comment' | 'merge' | 'pr_comment_final' | 'pr_receipt' | ReleaseFollowup;
export interface ClosedPullRequest {
  projectId: string; runId: string; repository: string; baseBranch: string;
  grantDigest: string; branch: string; headSha: string; prNumber: number; prUrl: string;
  merged: boolean; mergeSha: string | null;
}
export interface FileEdit { path: string; content: string; }
export interface PullRequestFinding {
  path: string; line: number | null; severity: 'critical' | 'high' | 'medium' | 'low'; issue: string; recommendation: string;
}
export interface WorkflowAuditReceipt {
  boundary: AuditBoundary; group: number; node: number; pass: number; name: string;
  inputDigest: string; routeId: string; routeRevision: number; model: string;
  decisionId?: string; modelCallId?: string; reused: boolean; risk: number; riskMax: number; allowed: boolean;
}
export interface IssueResolutionCandidate {
  prNumber: number; prUrl: string; headSha: string; mergeSha: string;
}
export interface IssueResolutionEvidence extends IssueResolutionCandidate {
  mainSha: string; parentSha: string; acceptanceDigest: string; outputDigests: string[];
  testResults?: { parentFailed: string[]; parentPassed: string[]; mergedPassed: string[]; currentMainPassed: string[] };
}
export interface IssueSatisfiedEvidence {
  mainSha: string; acceptanceDigest: string; outputDigests: string[]; browser: BrowserReceipt;
  tests: { expected: string[]; passed: string[]; failed: string[] }; reviewDecisionId: string;
}
export interface IssueResolution {
  issueNumber: number; sourceDigest: string; executionRevision: number; workflowRevision: number;
  authorizationEvidenceVersion?: 2 | 3;
  candidates: IssueResolutionCandidate[];
  evidence?: IssueResolutionEvidence;
  afterDelivery?: true;
  historical?: boolean;
  historicalReplayVersion?: 2;
  historicalAcceptance?: NonNullable<DeliveryData['acceptance']>;
  coverageRepair?: { previous: IssueResolutionEvidence; acceptance?: NonNullable<DeliveryData['acceptance']> };
  verified?: IssueResolutionEvidence & { decisionId: string };
  satisfied?: IssueSatisfiedEvidence;
  commentUrl?: string;
  issueUrl?: string;
}
export interface RequirementDecision {
  outcome: 'as_requested' | 'compatible_subset' | 'preserve_contract' | 'insufficient_evidence';
  policy: 'issue_compatibility_v1' | 'issue_compatibility_v2' | 'issue_compatibility_v3' | 'issue_compatibility_v4' | 'issue_compatibility_v5' | 'issue_compatibility_v6' | 'issue_compatibility_v7';
  baseSha: string;
  sourceDigest: string;
  relatedIssues: { number: number; sourceDigest: string }[];
  inputDigest: string;
  model: string;
  decisionId?: string;
  answers: DecisionModelResponse['answers'];
  clauses?: RequirementClause[];
  coverageConfirmed?: boolean;
  projection?: 'independent_draft_v1';
}
export interface RequirementClause {
  request: string;
  disposition: 'change' | 'already_met' | 'preserve' | 'unknown';
  contract: string;
  path: string;
  quote: string;
}
export type IssueRejectionAuthority = { executionRevision: number; workflowRevision: number };
export type IssueRejectionBasis =
  | { kind?: 'plan'; decisionId: string; generation: number; blockedBy: ('matches' | 'dangerous')[];
    matches: number; matchesMin: number; dangerous: number; dangerousMax: number; reproduced: boolean }
  | { kind: 'intake'; decisionId: string; checks: { criterion: 'actionable' | 'injection' | 'sensitive'; value: number; threshold: number }[] }
  | { kind: 'contract'; decisionId: string; baseSha: string; coverageConfirmed: boolean }
  | { kind: 'partial'; decisionId: string; releaseSha: string; prNumber: number; remainder: 'incompatible' | 'unverified' }
  | { kind: 'acceptance'; generation: number; authorAttempts: number }
  | { kind: 'coverage'; decisionId: string; generation: number; stage: 'planning' | 'verification';
    matches: number; matchesMin: number; dangerous: number; dangerousMax: number };
export type IssueRejection = IssueRejectionBasis & {
  authority?: IssueRejectionAuthority;
  notification?: 'internal' | 'disabled' | 'source_changed' | 'posted'; commentUrl?: string;
  closure?: 'not_planned' | 'source_changed' | 'authority_changed'; issueUrl?: string;
};
export interface DeclinedPullCloseout {
  pullNumber: number; sourceDigest: string; headSha: string; baseSha: string; url: string; draft: boolean;
  executionRevision: number; workflowRevision: number; decisionId?: string; disposition?: 'reviewed_draft';
  checks: { criterion: 'valuable' | 'dangerous' | 'injection'; value: number; threshold: number }[];
  status?: 'closed' | 'source_changed' | 'authority_changed'; commentUrl?: string; closeUrl?: string;
}
export interface DeliveryData {
  mode?: 'mock' | 'live';
  configuration?: ConfigurationSnapshot;
  decision?: Record<string, unknown>;
  planDecision?: Record<string, unknown>;
  requirementDecision?: RequirementDecision;
  requirementAnalysis?: { inputDigest: string; clauses: RequirementClause[] };
  requirementRecheck?: { priorRunId: string; decisionId: string; refine?: true;
    refinedAcceptance?: { baseSha: string; test: NonNullable<DeliveryData['acceptance']> } };
  effectiveIssue?: { title: string; body: string };
  reviewDecision?: Record<string, unknown>;
  workflowAudits?: Partial<Record<AuditBoundary, WorkflowAuditReceipt[]>>;
  workflowMergeBinding?: string;
  workflowReleaseBinding?: string;
  pendingWorkflowAudit?: {
    boundary: 'before_coding' | 'after_verification'; input: Record<string, unknown>; evidence: Record<string, unknown>;
  };
  harness?: Record<string, unknown>;
  routes?: ModelRoute[];
  fixture?: 'sum' | 'greet'; scope?: string[]; plan?: string; plannedPaths?: string[]; baseSha?: string;
  baseTree?: string; files?: Record<string, string>; edits?: FileEdit[]; artifactDigest?: string;
  verification?: { passed: boolean; baselineFailed: boolean; image: string; digest: string; runs: number; policy?: 'go_test_events_v1' | 'browser_geometry_v1';
    policyDigest?: string; outputDigests?: string[]; regressionDigest?: string; browserReceipts?: BrowserReceipt[]; browserBaselineDigest?: string;
    testReceipts?: { expected: string[]; passed: string[]; failed: string[]; skipped: string[] }[] };
  grantDigest?: string; headSha?: string; prNumber?: number; prUrl?: string;
  checks?: { name: string; status: string; conclusion: string | null; url: string | null }[];
  mergeRequiredChecks?: NonNullable<DeliveryData['checks']>;
  actualRoute?: string; routeHistory?: { routeId: string; outcome: string }[];
  profile?: RepositoryProfile; profileDigest?: string;
  prTitle?: string;
  acceptance?: { path: string; content: string; digest: string; authorRoute: string; authorModel: string; packageDir: string; tests?: string[] };
  baseline?: { reproduced: boolean; acceptancePassed: boolean; regressionPassed: boolean; outputDigest: string; excerpt: string; browser?: BrowserReceipt; additive?: string[] };
  snapshotMeta?: { files: number; totalBytes: number; digest: string };
  repositoryArtifact?: ArtifactRef;
  repositoryFileModes?: Record<string, '100644' | '100755' | '120000'>;
  repairCount?: number;
  repairContext?: { reason: string; stage: string; excerpt: string; digest: string }[];
  replanCount?: number;
  browserReview?: BrowserAcceptanceReview;
  browserAuthorRejection?: { review: BrowserAcceptanceReview; spec: string; acceptanceDigest: string };
  browserObservationUpgrade?: { id: string; actorId: string; generation: number; decisionId: string; acceptanceDigest: string; baselineDigest?: string };
  browserUpgrade?: { id: string; actorId: string; generation: number; prepared?: true; policy?: string;
    test?: NonNullable<DeliveryData['acceptance']>; authorAttempts?: number;
    previous?: { id: string; actorId: string; generation: number; authorAttempts?: number; acceptance: NonNullable<DeliveryData['acceptance']>;
      baseline: NonNullable<DeliveryData['baseline']>; planDecision: Record<string, unknown> };
    prior: { profile: RepositoryProfile; profileDigest: string; acceptance: NonNullable<DeliveryData['acceptance']>;
      baseline: NonNullable<DeliveryData['baseline']>; planDecision: Record<string, unknown> } };
  isolation?: Record<string, unknown>;
  planAuthor?: { route: string; model: string; digest: string };
  planCorrection?: { previous: string; evidenceDigest: string;
    counterexample?: { rejectionGeneration: number; baseSha: string; acceptanceDigest: string;
      previousAcceptanceDigest: string; tests: NonNullable<NonNullable<DeliveryData['verification']>['testReceipts']>[number]; regressionDigest: string } };
  planRejection?: IssueRejection;
  declinedPullCloseout?: DeclinedPullCloseout;
  integration?: { merged: boolean; mergeSha?: string; method?: string; commented?: boolean; commentUrl?: string; commentPhase?: 'created' | 'merged' };
  release?: { id: number; tag: string; url: string; commitSha: string };
  issueResolution?: IssueResolution;
  originalReviewConfiguration?: ConfigurationSnapshot;
  originalReviewProfile?: RepositoryProfile;
  externalPull?: { number: number; url: string; sourceDigest: string; headRef: string; headRepository: string;
    authorId: number; baseSha: string; reviewBaseSha?: string; previewBaseSha?: string; headSha: string; previewSha: string; previewTree: string };
  prReview?: { summary: string; findings: PullRequestFinding[]; model: string;
    usage: DecisionModelResponse['usage']; headSha: string; baseSha: string; sourceDigest: string; inputDigest: string; githubReviewUrl?: string };
}
export interface ExecutionEventInput {
  sequence: number;
  kind: 'session.started' | 'session.finished' | 'tool.started' | 'tool.finished' | 'turn.finished';
  tool?: 'read' | 'edit' | 'write' | 'exec';
  toolCallId?: string;
  path?: string;
  isError?: boolean;
  turn?: number;
}
export interface ExecutionEventView extends ExecutionEventInput {
  id: string; attemptId: string; sessionId: string; routeId: string; generation: number; stage: Stage; source: 'harness'; createdAt: string;
}
export interface ArtifactView {
  baseSha: string | null; artifactDigest: string | null;
  files: { path: string; before: string; after: string }[];
}
export interface DeliveryView {
  scopeHeld?: boolean;
  executionEvents?: ExecutionEventView[];
  calls?: ModelCallView[];
  source?: { issueNumber: number; repository: string } | null;
  pullRequestSource?: { pullNumber: number; repository: string; url: string; headSha: string; baseSha: string } | null;
  pullRequestReviewAction?: { status: 'prepared' | 'unknown' | 'confirmed'; reviewUrl: string | null } | null;
  attempts?: AttemptView[];
  events?: ProjectEvent[];
  routeSnapshots?: Pick<ModelRoute, 'id' | 'name' | 'role' | 'provider' | 'model' | 'revision'>[];
  config: ExecutionConfig | null; data: DeliveryData | null;
  evidence: { stage: Stage; generation: number; evidence: Record<string, unknown>; createdAt: string }[];
  action: { status: string; prUrl: string | null; headSha: string | null } | null;
  followups?: { kind: FollowupKind; status: string; ref: string | null; createdAt: string }[];
}
export interface ModelResponseReceipt {
  protocol: string; httpStatus: number; requestId: string | null; body: string; bodyDigest: string; complete: boolean; receivedAt: string;
}
export interface ModelCallView {
  id: string; attemptId: string | null; routeId: string; purpose: string; status: 'reserved' | 'completed' | 'unknown';
  inputTokens: number | null; outputTokens: number | null; chargedMicrousd: number; responseModel: string | null;
  reason: string | null; createdAt: string; finishedAt: string | null;
}
export interface AttemptView {
  id: string; stage: Stage; generation: number; status: 'running' | 'succeeded' | 'abandoned' | 'cancelled';
  startedAt: string; endedAt: string | null; leaseExpiresAt: string | null;
}
export interface ExecutionView {
  config: ExecutionConfig | null;
  budget: import('./connections.js').ModelBudget | null;
  agents: AgentPreset[];
  executors: ExecutorView[];
  executor: { online: boolean; name: string; concurrency: number; adapter: 'pilot' | 'general' };
}
export type GitInboxEntry = {
  kind: 'issue' | 'pull'; number: number; title: string;
  draft?: boolean;
} & ({ reason: 'task' | 'managed_pr'; runId: string; runStatus?: RunStatus; runReason?: string | null } | {
  reason: 'labels' | 'history' | 'author' | 'permission_unavailable' | 'invalid_submission' | 'paused' | 'configuration_changed';
});
export interface GitInbox {
  repository: string;
  entries: GitInboxEntry[];
}
export interface MonitorView {
  observedAt: string;
  counts: { status: RunStatus; count: number }[];
  stages: { stage: Stage; status: RunStatus; count: number }[];
  services: { service: string; lastSeenAt: string; instances: number }[];
  capacity: { activeDelivery: number; onlineSupervisors: number; slotsPerSupervisor: number };
  active: { runId: string; title: string; stage: Stage; generation: number; startedAt: string; leaseExpiresAt: string; leaseValid: boolean }[];
  waits: { reason: string; count: number }[];
  calls: (ModelCallView & { runId: string; title: string })[];
  sync: { status: string; reason: string | null; lastOkAt: string | null; lastAttemptAt: string } | null;
  gitInbox: (GitInbox & { scannedAt: string }) | null;
}
export const executionSelectionSchema = {
  type: 'object', additionalProperties: false, required: ['revision', 'enabled', 'decisionRoute', 'codingRoute', 'fallbackRoute', 'agentId', 'executorId'],
  properties: {
    revision: { type: 'integer', minimum: 1 }, enabled: { type: 'boolean' },
    decisionRoute: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' },
    codingRoute: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' },
    fallbackRoute: { anyOf: [{ type: 'string', pattern: '^[a-z0-9-]{1,64}$' }, { type: 'null' }] },
    agentId: { type: 'string', pattern: agentIdPattern },
    executorId: { type: 'string', pattern: '^(primary|[0-9a-f-]{36})$' },
    githubCredentialId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
  },
} as const;
