import type { ExecutorView, ModelRoute } from './delivery.js';
import type { AgentDefinition } from './agents.js';
import { agentIdPattern } from './agents.js';
import { repositoryProfileSchema } from './profile.js';
import type { RepositoryProfile } from './profile.js';

export interface SetupCheck {
  id: string;
  kind: 'repository' | 'harness';
  projectId: string | null;
  routeId: string | null;
  agentId: string | null;
  executorId?: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  reason: string | null;
  evidence: Record<string, unknown> | null;
  createdAt: string;
}
export interface OnboardingOptions {
  verificationImage: string | null;
  agents: AgentDefinition[];
  supportedLanguage: 'go';
}
export interface OnboardingStatus extends OnboardingOptions {
  executor: { online: boolean; name: string };
  executors: ExecutorView[];
}
export interface RepositoryInspectionInput { credentialId: string; repository: string; branch?: string }
export type RepositoryToolchain = 'go' | 'node' | 'python' | 'rust' | 'jvm' | 'dotnet' | 'ruby' | 'php';
export type RepositoryInspectionBlocker = 'repository_toolchain_unknown' | 'repository_toolchain_unsupported'
  | 'repository_toolchain_mixed' | 'repository_go_workspace_unsupported' | 'verification_image_not_ready';
export interface RepositoryInspection {
  repository: string;
  baseBranch: string;
  visibility: 'private' | 'public';
  paths: { path: string; bytes: number; editable: boolean }[];
  baseSha: string;
  toolchains: { kind: RepositoryToolchain; manifests: string[] }[];
  setup: { status: 'available'; profile: RepositoryProfile } | { status: 'blocked'; reason: RepositoryInspectionBlocker };
  account: { login: string };
}
export interface ProjectCreationInput {
  name: string;
  profile: RepositoryProfile;
  githubCredentialId: string;
  decisionRoute: string;
  codingRoute: string;
  agentId: string;
  executorId: string;
}
export interface ProjectCreationReceipt { project: { id: string; name: string }; replayed: boolean }
export interface ProjectOnboarding {
  ready: boolean;
  checks: { name: string; status: 'ready' | 'missing' | 'running' | 'failed'; reason: string }[];
  latestCheck: SetupCheck | null;
}

// Persist references, never decrypted credentials, in frozen supervisor requests.
export interface RepositorySetupRequest {
  kind: 'repository'; projectId: string; githubCredentialId: string; executorId: string;
  profile: RepositoryProfile; profileDigest: string;
}
export interface HarnessSetupRequest {
  kind: 'harness'; route: ModelRoute; agentId: string; executorId: string; agentImage: string; verificationImage: string;
  agentDefinition?: AgentDefinition;
}
export type SetupCheckRequest = RepositorySetupRequest | HarnessSetupRequest;

export const pinnedImagePattern = /^sha256:[a-f0-9]{64}$/;
export const repositoryNamePattern = /^(?!.*\/\.{1,2}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/;
export const credentialIdSchema = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' } as const;
export const routeIdSchema = { type: 'string', pattern: '^[a-z0-9-]{1,64}$' } as const;
export const agentIdSchema = { type: 'string', pattern: agentIdPattern } as const;
export const repositoryInspectionSchema = {
  type: 'object', additionalProperties: false, required: ['credentialId', 'repository'],
  properties: {
    credentialId: credentialIdSchema,
    repository: { type: 'string', maxLength: 140, pattern: repositoryNamePattern.source },
    branch: { type: 'string', minLength: 1, maxLength: 128 },
  },
} as const;
export const projectCreationSchema = {
  type: 'object', additionalProperties: false,
  required: ['name', 'profile', 'githubCredentialId', 'decisionRoute', 'codingRoute', 'agentId', 'executorId'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 160, pattern: '\\S' },
    profile: repositoryProfileSchema, githubCredentialId: credentialIdSchema,
    decisionRoute: routeIdSchema, codingRoute: routeIdSchema, agentId: agentIdSchema,
    executorId: { type: 'string', pattern: '^(primary|[0-9a-f-]{36})$' },
  },
} as const;
export const projectCreationHeadersSchema = {
  type: 'object', required: ['idempotency-key'], properties: { 'idempotency-key': { type: 'string', format: 'uuid' } },
} as const;

