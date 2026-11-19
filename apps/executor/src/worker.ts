import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Claim } from '../../../packages/store/src/store.js';
import type { ModelRoute } from '../../../packages/contracts/src/delivery.js';
import type { HarnessSetupRequest } from '../../../packages/contracts/src/onboarding.js';
import type { RepositoryProfile } from '../../../packages/contracts/src/profile.js';
import type { ExecutorJob } from '../../../packages/store/src/executor-store.js';
import type { AgentModelContext } from '../../../packages/delivery/src/model-broker.js';
import type { ModelResponse } from '../../../packages/delivery/src/live-models.js';
import { isolationProbe, reapSandboxes, runPi, runRepositoryAgent, verifyGeneralStep } from '../../../packages/delivery/src/sandbox.js';
import { runHarnessProbe } from '../../../packages/delivery/src/harness-probe.js';

const executorId = process.env.AUTOSHIP_EXECUTOR_ID ?? '';
const token = process.env.AUTOSHIP_EXECUTOR_TOKEN ?? '';
const apiBase = (process.env.AUTOSHIP_EXECUTOR_API_URL ?? '').replace(/\/+$/, '');
const workspaceRoot = path.resolve(process.env.WORKSPACE_ROOT ?? path.join(process.env.HOME ?? '/tmp', '.autoship', 'workspaces'));
const sourceRoot = path.resolve(process.env.SOURCE_ROOT ?? process.cwd());
if (!/^[0-9a-f-]{36}$/.test(executorId) || !/^[A-Za-z0-9_-]{43}$/.test(token) || !/^https?:\/\//.test(apiBase)) {
  throw new Error('executor_environment_invalid');
}
process.env.WORKSPACE_ROOT = workspaceRoot;
process.env.SOURCE_ROOT = sourceRoot;

interface CodingPayload {
  routeId: string; routeRevision: number; model: string; agentId: 'pi' | 'codex' | 'claude-code'; image: string;
  files: Record<string, string>; issue: { title: string; body: string }; plan: string; limits?: AgentModelContext['limits'];
  profile?: RepositoryProfile; contract?: string; fixture?: 'sum' | 'greet'; repairContext?: { reason: string; stage: string; excerpt: string; digest: string }[];
  plannedPaths?: string[];
  prompt?: string;
}
type VerificationPayload = { step: 'isolation'; image: string } | {
  profile: RepositoryProfile;
  files: Record<string, string>;
  claim?: Claim;
  suffix: string;
  step: 'policy' | 'acceptance' | 'regression';
  policyInput?: { module: string; allowedImports: string[]; edits: { path: string; before: string; after: string }[] };
};

function route(payload: CodingPayload): ModelRoute {
  return { id: payload.routeId, name: payload.routeId, role: 'coding', provider: 'openai', model: payload.model,
    endpoint: '', credentialRef: null, revision: payload.routeRevision, probeStatus: 'ready', probeReason: null, probeDigest: null };
}

async function api<T>(pathName: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${apiBase}/api/executor/v1${pathName}`, {
    method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${token}`, 'X-Autoship-Executor-Id': executorId,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: signal ?? AbortSignal.timeout(70000),
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) as T & { error?: string } : undefined;
  if (!response.ok) throw new Error(data && 'error' in data && typeof data.error === 'string' ? data.error : 'executor_api_failed');
  return data as T;
}

function workflowClaim(job: ExecutorJob): Claim {
  if (!job.claim || !job.claim.owner) throw new Error('executor_workflow_claim_missing');
  return job.claim;
}

async function runCoding(job: ExecutorJob, signal: AbortSignal): Promise<Record<string, unknown>> {
  const payload = job.payload as unknown as CodingPayload;
  if (!payload || !/^[a-z0-9-]{1,64}$/.test(payload.routeId) || !Number.isSafeInteger(payload.routeRevision)
    || !['pi', 'codex', 'claude-code'].includes(payload.agentId) || !/^sha256:[a-f0-9]{64}$/.test(payload.image)
    || (!payload.profile && payload.agentId !== 'pi')
    || !payload.files || typeof payload.files !== 'object' || Array.isArray(payload.files)) throw new Error('executor_payload_invalid');
  const claim = workflowClaim(job);
  const modelContext: AgentModelContext = {
    purpose: claim.stage,
    ...(payload.limits ? { limits: payload.limits } : {}),
    ...(payload.prompt ? { prompt: payload.prompt } : {}),
    proxy: {
      request: async (routeId, routeRevision, request, requestSignal) => api<ModelResponse>(`/jobs/${job.id}/model`, {
        owner: job.owner, routeId, routeRevision, request,
      }, requestSignal),
      recordExecution: async (event, sessionId, routeId) => {
        const result = await api<{ accepted: boolean }>(`/jobs/${job.id}/events`, { owner: job.owner, routeId, sessionId, event }, signal);
        return result.accepted;
      },
    },
  };
  const modelRoute = route(payload);
  const result = payload.profile
    ? await runRepositoryAgent(claim, payload.files, payload.profile, payload.issue, payload.plan, payload.contract ?? '',
      payload.repairContext, modelRoute, modelContext, signal, payload.image, payload.agentId, payload.plannedPaths)
    : await runPi(claim, payload.files, payload.fixture!, payload.issue, payload.plan, modelRoute, modelContext, signal, payload.image);
  return { edits: result.edits, evidence: { ...result.evidence, executorId, workspaceRoot } };
}

async function runJob(job: ExecutorJob, signal: AbortSignal): Promise<Record<string, unknown>> {
  if (job.kind === 'coding') return runCoding(job, signal);
  if (job.kind === 'harness_probe') {
    const request = job.payload.request as HarnessSetupRequest | undefined;
    if (!request || request.executorId !== executorId) throw new Error('executor_payload_invalid');
    const modelContext: AgentModelContext = {
      purpose: `setup:${job.id}`,
      ...(job.payload.limits && typeof job.payload.limits === 'object'
        ? { limits: job.payload.limits as NonNullable<AgentModelContext['limits']> } : {}),
      proxy: {
        request: async (routeId, routeRevision, body, requestSignal) => api<ModelResponse>(`/jobs/${job.id}/model`, {
          owner: job.owner, routeId, routeRevision, request: body,
        }, requestSignal),
        recordExecution: async (event, sessionId, routeId) => {
          const result = await api<{ accepted: boolean }>(`/jobs/${job.id}/events`, { owner: job.owner, routeId, sessionId, event }, signal);
          return result.accepted;
        },
      },
    };
    return runHarnessProbe(request, modelContext, signal);
  }
  if (job.kind === 'repository_check') {
    const payload = job.payload as unknown as VerificationPayload;
    if (payload.step === 'isolation') {
      workflowClaim(job);
      return isolationProbe(payload.image, signal);
    }
    const profile = payload.profile, files = payload.files;
    if (!profile || !files || !payload.suffix || !['policy', 'acceptance', 'regression'].includes(payload.step)) throw new Error('executor_payload_invalid');
    const claim = job.claim ?? payload.claim ?? { projectId: randomUUID(), runId: randomUUID(), workItemId: randomUUID(), generation: 1,
      attemptId: randomUUID(), owner: job.owner, stage: 'verification' as const };
    const result = await verifyGeneralStep(claim, files, profile, signal, payload.suffix, payload.step, payload.policyInput);
    return result as unknown as Record<string, unknown>;
  }
  throw new Error('executor_job_kind_unsupported');
}

async function heartbeat(): Promise<void> {
  await api('/heartbeat', { workspaceRoot, capabilities: { node: process.versions.node, platform: process.platform,
    concurrency: 1, agents: ['pi', 'codex', 'claude-code'], isolation: 'docker-network-none' } }, AbortSignal.timeout(10000));
}

async function execute(job: ExecutorJob, shutdownSignal: AbortSignal): Promise<void> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  shutdownSignal.addEventListener('abort', stop, { once: true });
  let renewing = false;
  const timer = setInterval(() => {
    if (renewing) return;
    renewing = true;
    void api<{ active: boolean }>(`/jobs/${job.id}/heartbeat`, { owner: job.owner }, AbortSignal.timeout(10000))
      .then(result => { if (!result.active) controller.abort(); })
      .catch(() => controller.abort())
      .finally(() => { renewing = false; });
  }, 5000);
  try {
    const result = await runJob(job, controller.signal);
    if (!controller.signal.aborted) await api(`/jobs/${job.id}/result`, { owner: job.owner, result });
  } catch (error) {
    const reason = error instanceof Error && /^[a-z0-9_]{1,64}$/.test(error.message) ? error.message : 'executor_operation_failed';
    if (!controller.signal.aborted) await api(`/jobs/${job.id}/failure`, { owner: job.owner, reason }).catch(() => undefined);
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    const location = error instanceof Error ? error.stack?.split('\n').slice(1).map(line => line.match(/\/?(?:apps|packages)\/[\w/.-]+:\d+:\d+/)?.[0]).find(Boolean) : undefined;
    process.stderr.write(`${JSON.stringify({ event: 'executor_job_failed', jobId: job.id, kind: job.kind, reason,
      ...(typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? { code } : {}), location })}\n`);
  } finally {
    clearInterval(timer);
    shutdownSignal.removeEventListener('abort', stop);
  }
}

async function claim(): Promise<ExecutorJob | null> {
  const { job } = await api<{ job: ExecutorJob | null }>('/jobs/claim');
  return job;
}

async function main(): Promise<void> {
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
  let cleaning = false;
  const cleanup = () => {
    if (cleaning) return;
    cleaning = true;
    void reapSandboxes().catch(() => process.stderr.write('executor_cleanup_failed\n')).finally(() => { cleaning = false; });
  };
  cleanup();
  const cleanupTimer = setInterval(cleanup, 300000);
  let reporting: Promise<void> | undefined;
  const report = () => reporting ??= heartbeat().catch(() => process.stderr.write('executor_heartbeat_failed\n'))
    .then(() => { reporting = undefined; });
  await report();
  const heartbeatTimer = setInterval(report, 5000);
  while (!stop.signal.aborted) {
    try {
      const job = await claim();
      if (job) await execute(job, stop.signal);
      else await delay(1000, undefined, { signal: stop.signal }).catch(() => undefined);
    } catch (error) {
      const reason = error instanceof Error && /^[a-z0-9_]{1,64}$/.test(error.message) ? error.message : 'executor_connection_failed';
      process.stderr.write(`executor_loop_failed ${reason}\n`);
      await delay(3000, undefined, { signal: stop.signal }).catch(() => undefined);
    }
  }
  clearInterval(cleanupTimer);
  clearInterval(heartbeatTimer);
  await reporting;
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
}

void main().catch(() => { process.stderr.write('executor_stopped\n'); process.exitCode = 1; });
