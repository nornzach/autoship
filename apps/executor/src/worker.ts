import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { isArtifactRef } from '../../../packages/contracts/src/artifact.js';
import type { ArtifactRef } from '../../../packages/contracts/src/artifact.js';
import { archiveTextFiles } from '../../../packages/delivery/src/repository-archive.js';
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
import { agentIdPattern } from '../../../packages/contracts/src/agents.js';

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
  routeId: string; routeRevision: number; model: string; agentId: string; image: string;
  source?: ArtifactRef; files?: Record<string, string>; issue: { title: string; body: string }; plan: string; limits?: AgentModelContext['limits'];
  profile?: RepositoryProfile; contract?: string; fixture?: 'sum' | 'greet'; repairContext?: { reason: string; stage: string; excerpt: string; digest: string }[];
  plannedPaths?: string[];
  prompt?: string;
}
type PolicyInput = { module: string; allowedImports: string[]; edits: { path: string; before: string; after: string }[] };
type VerificationPayload = { step: 'isolation'; image: string } | {
  profile: RepositoryProfile;
  source?: ArtifactRef;
  input?: ArtifactRef;
  files?: Record<string, string>;
  claim?: Claim;
  suffix: string;
  step: 'policy' | 'acceptance' | 'regression' | 'browser_probe';
  browserBaseline?: import('../../../packages/contracts/src/browser.js').BrowserReceipt;
  policyInput?: PolicyInput;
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
  return apiResponse<T>(response);
}

async function apiResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  const data = text ? JSON.parse(text) as T & { error?: string } : undefined;
  if (!response.ok) throw new Error(data && typeof data.error === 'string' && /^[a-z0-9_]{1,64}$/.test(data.error) ? data.error : 'executor_api_failed');
  return data as T;
}

async function downloadSource(job: ExecutorJob, ref: ArtifactRef, destination: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const response = await fetch(`${apiBase}/api/executor/v1/jobs/${job.id}/artifacts/read`, {
    method: 'POST', redirect: 'error', signal,
    headers: { Authorization: `Bearer ${token}`, 'X-Autoship-Executor-Id': executorId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner: job.owner, artifact: ref }),
  });
  if (!response.ok) { await apiResponse(response); throw new Error('executor_artifact_download_failed'); }
  if (!response.body) throw new Error('executor_artifact_body_missing');
  const reader = response.body.getReader(), hash = createHash('sha256');
  let bytes = 0;
  const chunks = async function* () {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      if (chunk.value.byteLength > ref.bytes - bytes) throw new Error('artifact_size_mismatch');
      bytes += chunk.value.byteLength;
      hash.update(chunk.value);
      yield chunk.value;
    }
    if (bytes !== ref.bytes) throw new Error('artifact_size_mismatch');
    if (hash.digest('hex') !== ref.digest) throw new Error('artifact_digest_mismatch');
  };
  const output = createWriteStream(destination, { flags: 'wx', mode: 0o600 });
  const cancelRead = () => { void reader.cancel().catch(() => undefined); };
  // A disk error must also release a pending network read, not wait for another
  // source chunk before pipeline can unwind and the private directory is removed.
  output.once('error', cancelRead);
  try {
    await pipeline(chunks(), output, { signal });
  } finally {
    output.off('error', cancelRead);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function uploadResult(job: ExecutorJob, json: string, signal: AbortSignal): Promise<ArtifactRef> {
  signal.throwIfAborted();
  const response = await fetch(`${apiBase}/api/executor/v1/jobs/${job.id}/artifacts`, {
    method: 'POST', redirect: 'error', signal,
    headers: { Authorization: `Bearer ${token}`, 'X-Autoship-Executor-Id': executorId,
      'X-Autoship-Job-Owner': job.owner, 'Content-Type': 'application/octet-stream' },
    body: json,
  });
  const ref = await apiResponse<unknown>(response);
  if (!isArtifactRef(ref) || ref.bytes !== Buffer.byteLength(json) || ref.digest !== createHash('sha256').update(json).digest('hex')) {
    throw new Error('executor_result_artifact_invalid');
  }
  signal.throwIfAborted();
  return ref;
}

async function jobFiles(payload: { source?: ArtifactRef; files?: Record<string, string> }, sourceArchive: string | undefined,
  signal: AbortSignal): Promise<Record<string, string>> {
  signal.throwIfAborted();
  if (payload.source !== undefined) {
    if (!isArtifactRef(payload.source) || !sourceArchive) throw new Error('executor_payload_invalid');
    const archive = createReadStream(sourceArchive, { signal });
    try {
      const files = await archiveTextFiles(archive);
      signal.throwIfAborted();
      return files;
    } finally { archive.destroy(); }
  }
  if (!payload.files || typeof payload.files !== 'object' || Array.isArray(payload.files)
    || Object.values(payload.files).some(content => typeof content !== 'string')) throw new Error('executor_payload_invalid');
  return payload.files;
}

function hasExactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function parsePolicyInput(bytes: Uint8Array): PolicyInput {
  let input: unknown;
  try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new Error('executor_input_artifact_invalid'); }
  if (!hasExactKeys(input, ['policyInput'])) throw new Error('executor_input_artifact_invalid');
  const policyInput = input.policyInput;
  if (!hasExactKeys(policyInput, ['module', 'allowedImports', 'edits'])
    || typeof policyInput.module !== 'string' || !Array.isArray(policyInput.allowedImports)
    || policyInput.allowedImports.some(item => typeof item !== 'string') || !Array.isArray(policyInput.edits)
    || policyInput.edits.some(edit => !hasExactKeys(edit, ['path', 'before', 'after'])
      || typeof edit.path !== 'string' || typeof edit.before !== 'string' || typeof edit.after !== 'string')) {
    throw new Error('executor_input_artifact_invalid');
  }
  return policyInput as PolicyInput;
}

function workflowClaim(job: ExecutorJob): Claim {
  if (!job.claim || !job.claim.owner) throw new Error('executor_workflow_claim_missing');
  return job.claim;
}

async function runCoding(job: ExecutorJob, signal: AbortSignal, sourceArchive?: string): Promise<Record<string, unknown>> {
  const payload = job.payload as unknown as CodingPayload;
  if (!payload || !/^[a-z0-9-]{1,64}$/.test(payload.routeId) || !Number.isSafeInteger(payload.routeRevision)
    || !new RegExp(agentIdPattern).test(payload.agentId) || !/^sha256:[a-f0-9]{64}$/.test(payload.image)
    || (!payload.profile && (payload.agentId !== 'pi' || payload.source !== undefined))) throw new Error('executor_payload_invalid');
  const claim = workflowClaim(job);
  const files = await jobFiles(payload, sourceArchive, signal);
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
    ? await runRepositoryAgent(claim, files, payload.profile, payload.issue, payload.plan, payload.contract ?? '',
      payload.repairContext, modelRoute, modelContext, signal, payload.image, payload.agentId, payload.plannedPaths, sourceArchive)
    : await runPi(claim, files, payload.fixture!, payload.issue, payload.plan, modelRoute, modelContext, signal, payload.image);
  return { edits: result.edits, evidence: { ...result.evidence, executorId, workspaceRoot } };
}

async function runJob(job: ExecutorJob, signal: AbortSignal, sourceArchive?: string, policyInput?: PolicyInput): Promise<Record<string, unknown>> {
  if (job.kind === 'coding') return runCoding(job, signal, sourceArchive);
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
    const profile = payload.profile;
    if (!profile || !payload.suffix || !['policy', 'acceptance', 'regression', 'browser_probe'].includes(payload.step)) throw new Error('executor_payload_invalid');
    const files = await jobFiles(payload, sourceArchive, signal);
    const claim = job.claim ?? payload.claim ?? { projectId: randomUUID(), runId: randomUUID(), workItemId: randomUUID(), generation: 1,
      attemptId: randomUUID(), owner: job.owner, stage: 'verification' as const };
    const result = await verifyGeneralStep(claim, files, profile, signal, payload.suffix, payload.step,
      policyInput ?? payload.policyInput, payload.browserBaseline, sourceArchive);
    return result as unknown as Record<string, unknown>;
  }
  throw new Error('executor_job_kind_unsupported');
}

async function heartbeat(): Promise<void> {
  await api('/heartbeat', { workspaceRoot, capabilities: { node: process.versions.node, platform: process.platform,
    concurrency: 1, agentProtocol: 'autoship-v1', isolation: 'docker-network-none' } }, AbortSignal.timeout(10000));
}

async function execute(job: ExecutorJob, shutdownSignal: AbortSignal): Promise<void> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  shutdownSignal.addEventListener('abort', stop, { once: true });
  if (shutdownSignal.aborted) stop();
  let jobDirectory: string | undefined;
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
    controller.signal.throwIfAborted();
    let sourceArchive: string | undefined;
    let policyInput: PolicyInput | undefined;
    const hasSource = Object.hasOwn(job.payload, 'source'), hasInput = Object.hasOwn(job.payload, 'input');
    if (hasSource || hasInput) {
      const { source, input } = job.payload;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(job.id)
        || hasSource && !isArtifactRef(source)
        || hasInput && (!isArtifactRef(input) || job.kind !== 'repository_check' || job.payload.step === 'isolation')) {
        throw new Error('executor_payload_invalid');
      }
      const directory = path.join(workspaceRoot, job.id);
      // Exclusive directory creation prevents a replay from using or deleting a
      // previous attempt's files. Only the directory created here is cleaned up.
      await mkdir(directory, { mode: 0o700 });
      jobDirectory = directory;
      if (hasSource && isArtifactRef(source)) {
        sourceArchive = path.join(directory, 'source.tar');
        await downloadSource(job, source, sourceArchive, controller.signal);
      }
      if (hasInput && isArtifactRef(input)) {
        const inputFile = path.join(directory, 'input.json');
        await downloadSource(job, input, inputFile, controller.signal);
        // Both downloads must finish byte/digest verification before parsing.
        // Only policyInput is consumed; artifact content never overlays routing.
        policyInput = parsePolicyInput(await readFile(inputFile, { signal: controller.signal }));
      }
    }
    controller.signal.throwIfAborted();
    const result = await runJob(job, controller.signal, sourceArchive, policyInput);
    controller.signal.throwIfAborted();
    const json = JSON.stringify(result);
    const completion = job.kind === 'coding' || Buffer.byteLength(json) > 1_048_576
      ? { resultArtifact: await uploadResult(job, json, controller.signal) } : result;
    controller.signal.throwIfAborted();
    const receipt = await api<{ accepted: boolean }>(`/jobs/${job.id}/result`, { owner: job.owner, result: completion }, controller.signal);
    if (!receipt.accepted) throw new Error('executor_job_lease_lost');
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
    if (jobDirectory) await rm(jobDirectory, { recursive: true, force: true });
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
