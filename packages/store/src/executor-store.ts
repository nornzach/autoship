import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { ExecutorView } from '../../contracts/src/delivery.js';
import { isArtifactRef } from '../../contracts/src/artifact.js';
import type { ArtifactRef } from '../../contracts/src/artifact.js';
import { artifactScope, readArtifact } from './artifact-store.js';
import { DomainError } from '../../core/src/invariants.js';
import { execute, rows, transaction } from './db.js';
import { validClaim } from './claim.js';
import type { Claim } from './store.js';

export const localExecutionEnabled = () => process.env.AUTOSHIP_LOCAL_EXECUTION !== 'false';

export interface ExecutorJob {
  id: string;
  kind: 'coding' | 'harness_probe' | 'repository_check';
  payload: Record<string, unknown>;
  owner: string;
  claim: Claim | null;
}
interface ExecutorRow extends Omit<ExecutorView, 'online' | 'capabilities'> {
  capabilities: Record<string, unknown> | string | null;
  online: number | string;
}
interface JobRow {
  id: string; executor_id: string; kind: ExecutorJob['kind']; project_id: string | null; run_id: string | null;
  work_item_id: string | null; attempt_id: string | null; generation: number | null; stage: Claim['stage'] | null;
  owner: string; payload: Record<string, unknown>; status: string; reason: string | null; result: Record<string, unknown> | null;
  leaseValid?: number | string;
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest();
const executorColumns = `e.id, e.name, e.status, e.workspace_root AS workspaceRoot, e.capabilities,
  DATE_FORMAT(e.last_seen_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS lastSeenAt,
  DATE_FORMAT(e.created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt`;
const rootPattern = /^[^\u0000-\u001f\u007f]{1,1024}$/;
const repositoryJobMaxBytes = 8 * 1024 * 1024;

function serializePayload(kind: ExecutorJob['kind'], payload: Record<string, unknown>): string {
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized) > (kind === 'harness_probe' ? 1_048_576 : repositoryJobMaxBytes)) {
    throw new DomainError('executor_payload_too_large', 413);
  }
  return serialized;
}

function comparablePayload(payload: Record<string, unknown>): Record<string, unknown> {
  // Re-staging identical bytes may allocate another artifact ID. Ignore only
  // those IDs, never another payload field (including additional ref fields).
  const comparable = { ...payload };
  for (const key of ['source', 'input']) {
    const ref = payload[key];
    if (isArtifactRef(ref)) comparable[key] = { ...ref, id: null };
  }
  return comparable;
}

function resultArtifact(result: Record<string, unknown>): ArtifactRef | undefined {
  if (!Object.hasOwn(result, 'resultArtifact')) return undefined;
  if (Object.keys(result).length !== 1 || !isArtifactRef(result.resultArtifact)) {
    throw new DomainError('executor_result_artifact_invalid', 400);
  }
  return result.resultArtifact;
}

function artifactProject(job: JobRow): string | null {
  const setupClaim = job.payload.claim as { projectId?: unknown } | undefined;
  const projectId = job.project_id ?? setupClaim?.projectId ?? null;
  if (projectId !== null && typeof projectId !== 'string') throw new DomainError('executor_payload_invalid', 409);
  return projectId;
}

function safeCapabilities(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DomainError('invalid_executor_capabilities', 400);
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > 8192) throw new DomainError('invalid_executor_capabilities', 400);
  return JSON.parse(json) as Record<string, unknown>;
}

function safeRoot(value: unknown): string {
  if (typeof value !== 'string' || !isAbsolute(value) || !rootPattern.test(value)) throw new DomainError('invalid_executor_workspace_root', 400);
  return value.replace(/\/+$/, '') || '/';
}

function toView(row: ExecutorRow): ExecutorView {
  const capabilities = typeof row.capabilities === 'string' ? JSON.parse(row.capabilities) as Record<string, unknown> : row.capabilities;
  return { ...row, online: Number(row.online) === 1, capabilities };
}

function jobClaim(row: Pick<JobRow, 'project_id' | 'run_id' | 'work_item_id' | 'attempt_id' | 'generation' | 'stage'>, owner: string): Claim | null {
  if (!row.project_id || !row.run_id || !row.work_item_id || !row.attempt_id || row.generation === null || !row.stage) return null;
  return { projectId: row.project_id, runId: row.run_id, workItemId: row.work_item_id, generation: row.generation,
    attemptId: row.attempt_id, owner, stage: row.stage };
}

export function verificationStepKey(stage: Claim['stage'], payload: Record<string, unknown>): string {
  const { step, suffix } = payload;
  if (stage === 'planning') {
    if (step === 'isolation' && suffix === undefined) return 'isolation';
    if (step === 'acceptance' && typeof suffix === 'string' && /^baseline(?:-r[23])?$/.test(suffix)) return `acceptance:${suffix}`;
  } else if (stage === 'verification') {
    if (step === 'isolation' && suffix === undefined) return 'isolation';
    if (step === 'acceptance' && typeof suffix === 'string' && /^browser-upgrade-base-[123]$/.test(suffix)) return `acceptance:${suffix}`;
    if (step === 'regression' && suffix === 'browser-upgrade-regression') return `regression:${suffix}`;
    if (step === 'policy' && suffix === 'policy') return 'policy:policy';
    if (step === 'acceptance' && typeof suffix === 'string' && /^verification-[0-3]$/.test(suffix)) return `acceptance:${suffix}`;
  }
  if ((stage === 'planning' || stage === 'verification') && step === 'regression' && suffix === 'regression') return 'regression:regression';
  if (stage === 'planning' || stage === 'verification' || stage === 'observing') {
    if (step === 'acceptance' && typeof suffix === 'string'
      && /^resolution-(?:history-[0-9]+-[12]|rewrite-[12]|parent-[0-9]+|main-[0-9]+|merged-[0-9]+|already-satisfied)$/.test(suffix)) return `acceptance:${suffix}`;
    if (step === 'regression' && (suffix === 'resolution-regression' || suffix === 'resolution-merge-regression')) return `regression:${suffix}`;
  }
  throw new DomainError('invalid_executor_job_step', 400);
}

export class ExecutorStore {
  constructor(readonly pool: Pool, readonly queuePrefix = process.env.QUEUE_PREFIX ?? 'autoship-dev') {}

  async list(): Promise<ExecutorView[]> {
    const records = await rows<ExecutorRow>(this.pool,
      `SELECT ${executorColumns}, CASE WHEN e.id = 'primary' THEN EXISTS(
        SELECT 1 FROM service_heartbeats h WHERE h.service = 'supervisor' AND h.queue_prefix = ?
          AND h.last_seen_at > DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 45 SECOND))
        ELSE e.last_seen_at > DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 20 SECOND) END AS online
       FROM executors e ORDER BY (e.id = 'primary') DESC, e.created_at, e.id`, [this.queuePrefix]);
    return records.map(record => {
      const view = toView(record);
      if (view.id === 'primary' && !localExecutionEnabled()) return { ...view, online: false };
      return view;
    });
  }

  async create(input: { name: string; workspaceRoot: string }): Promise<{ executor: ExecutorView; token: string }> {
    const name = input.name.trim(), workspaceRoot = safeRoot(input.workspaceRoot);
    if (!name || name.length > 160) throw new DomainError('invalid_executor_name', 400);
    const id = randomUUID(), token = randomBytes(32).toString('base64url');
    await transaction(this.pool, async connection => {
      await execute(connection, `INSERT INTO executors(id, name, token_hash, workspace_root, status)
        VALUES (?, ?, ?, ?, 'active')`, [id, name, createHash('sha256').update(token).digest('hex'), workspaceRoot]);
      await execute(connection, "INSERT INTO configuration_audit(kind, data) VALUES ('executor.created', ?)",
        [JSON.stringify({ executorId: id, workspaceRoot })]);
    });
    const [executor] = (await this.list()).filter(item => item.id === id);
    if (!executor) throw new Error('executor_create_failed');
    return { executor, token };
  }

  async revoke(id: string): Promise<void> {
    if (id === 'primary') throw new DomainError('primary_executor_immutable', 409);
    await transaction(this.pool, async connection => {
      const projects = await rows<{ project_id: string }>(connection,
        "SELECT project_id FROM project_execution WHERE executor_id = ? AND enabled = TRUE ORDER BY project_id", [id]);
      for (const project of projects) {
        await execute(connection, 'SELECT id FROM projects WHERE id = ? FOR UPDATE', [project.project_id]);
        const paused = await execute(connection, `UPDATE project_execution SET enabled = FALSE, revision = revision + 1
          WHERE project_id = ? AND executor_id = ? AND enabled = TRUE`, [project.project_id, id]);
        if (paused.affectedRows) await execute(connection, `INSERT INTO configuration_audit(project_id, kind, data)
          VALUES (?, 'execution.paused', ?)`, [project.project_id, JSON.stringify({ reason: 'executor_revoked', executorId: id })]);
      }
      const result = await execute(connection, "UPDATE executors SET status = 'revoked', token_hash = NULL WHERE id = ? AND status = 'active'", [id]);
      if (!result.affectedRows) throw new DomainError('executor_not_found', 404);
      await execute(connection, `UPDATE executor_jobs SET status = 'cancelled', reason = 'executor_revoked',
        finished_at = UTC_TIMESTAMP(6) WHERE executor_id = ? AND status = 'queued'`, [id]);
      await execute(connection, `UPDATE executor_jobs SET status = 'cancelled', reason = 'executor_revoked',
        finished_at = UTC_TIMESTAMP(6), lease_expires_at = NULL WHERE executor_id = ? AND status IN ('running', 'cancel_requested')`, [id]);
      await execute(connection, "INSERT INTO configuration_audit(kind, data) VALUES ('executor.revoked', ?)", [JSON.stringify({ executorId: id })]);
    });
  }

  async authenticate(id: string, token: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/.test(id) || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
    const [record] = await rows<{ token_hash: string }>(this.pool,
      "SELECT token_hash FROM executors WHERE id = ? AND status = 'active' AND token_hash IS NOT NULL", [id]);
    if (!record) return false;
    return timingSafeEqual(tokenHash(token), Buffer.from(record.token_hash, 'hex'));
  }

  async heartbeat(id: string, token: string, root: string, capabilities: unknown): Promise<void> {
    const workspaceRoot = safeRoot(root), safe = safeCapabilities(capabilities);
    await transaction(this.pool, async connection => {
      const [record] = await rows<{ token_hash: string }>(connection,
        "SELECT token_hash FROM executors WHERE id = ? AND status = 'active' AND token_hash IS NOT NULL FOR UPDATE", [id]);
      if (!record || !timingSafeEqual(tokenHash(token), Buffer.from(record.token_hash, 'hex'))) throw new DomainError('executor_unauthorized', 401);
      await execute(connection, `UPDATE executors SET workspace_root = ?, capabilities = ?, last_seen_at = UTC_TIMESTAMP(6)
        WHERE id = ? AND status = 'active'`, [workspaceRoot, JSON.stringify(safe), id]);
    });
  }

  async claimNext(id: string): Promise<ExecutorJob | null> {
    const heartbeat = await execute(this.pool, `UPDATE executors SET last_seen_at = UTC_TIMESTAMP(6)
      WHERE id = ? AND status = 'active'`, [id]);
    if (!heartbeat.affectedRows) throw new DomainError('executor_revoked', 401);
    const queued = await rows<Pick<JobRow, 'id' | 'kind' | 'project_id' | 'run_id' | 'work_item_id' | 'attempt_id' | 'generation' | 'stage'>>(this.pool, `SELECT j.id,j.kind,j.project_id,j.run_id,j.work_item_id,j.attempt_id,
      j.generation,w.stage FROM executor_jobs j
      LEFT JOIN work_items w ON w.id = j.work_item_id
      WHERE j.executor_id = ? AND j.status = 'queued' ORDER BY j.created_at,j.id LIMIT 8`, [id]);
    for (const row of queued) {
      const job = await transaction(this.pool, async connection => {
        const owner = randomUUID();
        const claim = jobClaim(row, '');
        let workflowClaim = claim;
        if (claim) {
          const [work] = await rows<{ lease_owner: string | null }>(connection, 'SELECT lease_owner FROM work_items WHERE id = ?', [claim.workItemId]);
          workflowClaim = jobClaim(row, work?.lease_owner ?? '');
        }
        const valid = row.attempt_id === null || (workflowClaim && await validClaim(connection, workflowClaim));
        const [executor] = await rows(connection, "SELECT id FROM executors WHERE id = ? AND status = 'active' FOR UPDATE", [id]);
        if (!executor) throw new DomainError('executor_revoked', 401);
        if (!valid) {
          await execute(connection, "UPDATE executor_jobs SET status = 'cancelled', reason = 'workflow_lease_lost', finished_at = UTC_TIMESTAMP(6) WHERE id = ? AND status = 'queued'", [row.id]);
          return null;
        }
        const updated = await execute(connection, `UPDATE executor_jobs SET status = 'running', owner = ?,
          lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 20 SECOND), started_at = UTC_TIMESTAMP(6)
          WHERE id = ? AND status = 'queued'`, [owner, row.id]);
        if (!updated.affectedRows) return null;
        const [input] = await rows<Pick<JobRow, 'payload'>>(connection, 'SELECT payload FROM executor_jobs WHERE id = ?', [row.id]);
        if (!input) throw new Error('executor_job_missing');
        return { id: row.id, kind: row.kind, payload: input.payload, owner, claim: workflowClaim };
      });
      if (job) return job;
    }
    return null;
  }

  private async ownedJob(connection: PoolConnection, id: string, executorId: string, owner: string, includeRouting = false): Promise<JobRow | null> {
    const payload = includeRouting ? "JSON_REMOVE(j.payload,'$.files','$.policyInput')" : 'JSON_OBJECT()';
    const [job] = await rows<JobRow>(connection, `SELECT j.id,j.executor_id,j.kind,j.project_id,j.run_id,j.work_item_id,j.attempt_id,
      j.generation,w.stage,j.owner,${payload} AS payload,j.status,j.reason,j.result,
      (j.lease_expires_at > UTC_TIMESTAMP(6)) AS leaseValid FROM executor_jobs j
      JOIN executors e ON e.id = j.executor_id AND e.status = 'active'
      LEFT JOIN work_items w ON w.id = j.work_item_id WHERE j.id = ? AND j.executor_id = ?`, [id, executorId]);
    if (!job || job.owner !== owner) return null;
    return job;
  }

  async renewJob(id: string, executorId: string, owner: string): Promise<{ active: boolean; claim: Claim | null }> {
    return transaction(this.pool, async connection => {
      const job = await this.ownedJob(connection, id, executorId, owner);
      if (!job || !['running', 'cancel_requested'].includes(job.status)) return { active: false, claim: null };
      if (job.status === 'cancel_requested') {
        await execute(connection, `UPDATE executor_jobs SET status = 'cancelled', finished_at = UTC_TIMESTAMP(6), lease_expires_at = NULL
          WHERE id = ? AND owner = ? AND status = 'cancel_requested'`, [id, owner]);
        return { active: false, claim: jobClaim(job, '') };
      }
      const claim = jobClaim(job, '');
      if (claim) {
        const [work] = await rows<{ lease_owner: string | null }>(connection, 'SELECT lease_owner FROM work_items WHERE id = ?', [claim.workItemId]);
        const workflowClaim = jobClaim(job, work?.lease_owner ?? '');
        if (!workflowClaim || !await validClaim(connection, workflowClaim)) {
          await execute(connection, `UPDATE executor_jobs SET status = 'cancel_requested', reason = 'workflow_lease_lost',
            cancel_requested_at = UTC_TIMESTAMP(6) WHERE id = ? AND status = 'running'`, [id]);
          return { active: false, claim: workflowClaim };
        }
      }
      const renewed = await execute(connection, `UPDATE executor_jobs SET lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 20 SECOND)
        WHERE id = ? AND executor_id = ? AND owner = ? AND status = 'running' AND lease_expires_at > UTC_TIMESTAMP(6)`, [id, executorId, owner]);
      if (!renewed.affectedRows) {
        await execute(connection, "UPDATE executor_jobs SET status = 'unknown', reason = 'executor_lease_expired', finished_at = UTC_TIMESTAMP(6) WHERE id = ? AND status = 'running'", [id]);
        return { active: false, claim: null };
      }
      return { active: true, claim };
    });
  }

  private async setupParentActive(connection: PoolConnection, job: JobRow): Promise<boolean> {
    // Repository setup jobs carry a synthetic Claim whose workItemId/owner bind
    // the real setup check, not a workflow work_item. Never trust an HTTP scope.
    if (job.payload.claim === undefined) return true;
    const claim = job.payload.claim as Partial<Claim> | null;
    if (job.kind !== 'repository_check' || !claim || typeof claim.projectId !== 'string'
      || typeof claim.workItemId !== 'string' || typeof claim.owner !== 'string') return false;
    const [parent] = await rows(connection, `SELECT id FROM setup_checks
      WHERE id = ? AND queue_prefix = ? AND project_id = ? AND owner = ? AND kind = 'repository'
        AND request->>'$.executorId' = ? AND status = 'running' AND expires_at > UTC_TIMESTAMP(6) FOR SHARE`,
    [claim.workItemId, this.queuePrefix, claim.projectId, claim.owner, job.executor_id]);
    return Boolean(parent);
  }

  async getOwned(id: string, executorId: string, owner: string): Promise<{ job: JobRow; claim: Claim | null } | null> {
    return transaction(this.pool, async connection => {
      const job = await this.ownedJob(connection, id, executorId, owner, true);
      if (!job || job.status !== 'running' || Number(job.leaseValid) !== 1) return null;
      const claim = jobClaim(job, '');
      if (!claim) return await this.setupParentActive(connection, job) ? { job, claim: null } : null;
      const [work] = await rows<{ lease_owner: string | null }>(connection, 'SELECT lease_owner FROM work_items WHERE id = ?', [claim.workItemId]);
      const workflowClaim = jobClaim(job, work?.lease_owner ?? '');
      if (!workflowClaim || !await validClaim(connection, workflowClaim)) return null;
      return { job, claim: workflowClaim };
    });
  }

  async complete(id: string, executorId: string, owner: string, result: Record<string, unknown>): Promise<boolean> {
    const json = JSON.stringify(result);
    if (Buffer.byteLength(json) > 1_048_576) throw new DomainError('executor_result_too_large', 413);
    const ref = resultArtifact(JSON.parse(json) as Record<string, unknown>);
    // Artifact metadata is immutable once ready. Read it before the transaction
    // so concurrent completions cannot exhaust the pool with nested checkouts.
    const scope = ref ? await artifactScope(this.pool, ref.id) : null;
    return transaction(this.pool, async connection => {
      const job = await this.ownedJob(connection, id, executorId, owner, ref !== undefined);
      if (!job || job.status !== 'running' || Number(job.leaseValid) !== 1) return false;
      if (ref && (!scope || scope.executorJobId !== id || scope.projectId !== artifactProject(job)
        || scope.ref.id !== ref.id || scope.ref.digest !== ref.digest || scope.ref.bytes !== ref.bytes
        || [job.payload.source, job.payload.input].some(input => isArtifactRef(input) && input.id === ref.id))) {
        throw new DomainError('executor_result_artifact_forbidden', 403);
      }
      const claim = jobClaim(job, '');
      if (ref && !claim && !await this.setupParentActive(connection, job)) return false;
      if (claim) {
        const [work] = await rows<{ lease_owner: string | null }>(connection, 'SELECT lease_owner FROM work_items WHERE id = ?', [claim.workItemId]);
        const workflowClaim = jobClaim(job, work?.lease_owner ?? '');
        if (!workflowClaim || !await validClaim(connection, workflowClaim)) {
          await execute(connection, "UPDATE executor_jobs SET status = 'cancelled', reason = 'workflow_lease_lost', finished_at = UTC_TIMESTAMP(6) WHERE id = ? AND status = 'running'", [id]);
          return false;
        }
      }
      const update = await execute(connection, `UPDATE executor_jobs SET status = 'completed', result = ?,
        finished_at = UTC_TIMESTAMP(6), lease_expires_at = NULL WHERE id = ? AND owner = ? AND status = 'running'
          AND lease_expires_at > UTC_TIMESTAMP(6)`, [json, id, owner]);
      return update.affectedRows === 1;
    });
  }

  async fail(id: string, executorId: string, owner: string, reason: string): Promise<boolean> {
    const safeReason = /^[a-z0-9_]{1,64}$/.test(reason) ? reason : 'executor_operation_failed';
    return transaction(this.pool, async connection => {
      const job = await this.ownedJob(connection, id, executorId, owner);
      if (!job || job.status !== 'running') return false;
      const claim = jobClaim(job, '');
      if (claim) {
        const [work] = await rows<{ lease_owner: string | null }>(connection, 'SELECT lease_owner FROM work_items WHERE id = ?', [claim.workItemId]);
        const workflowClaim = jobClaim(job, work?.lease_owner ?? '');
        if (!workflowClaim || !await validClaim(connection, workflowClaim)) {
          await execute(connection, "UPDATE executor_jobs SET status = 'cancelled', reason = 'workflow_lease_lost', finished_at = UTC_TIMESTAMP(6) WHERE id = ? AND status = 'running'", [id]);
          return false;
        }
      }
      const updated = await execute(connection, `UPDATE executor_jobs SET status = 'failed', reason = ?,
        finished_at = UTC_TIMESTAMP(6), lease_expires_at = NULL WHERE id = ? AND owner = ? AND status = 'running'
          AND lease_expires_at > UTC_TIMESTAMP(6)`, [safeReason, id, owner]);
      return updated.affectedRows === 1;
    });
  }

  async wait(id: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    while (!signal.aborted) {
      const [job] = await rows<{ status: string; reason: string | null; result: Record<string, unknown> | null; expired: number | string }>(this.pool,
        `SELECT status,reason,result,(status IN ('running','cancel_requested') AND lease_expires_at <= UTC_TIMESTAMP(6)) AS expired
          FROM executor_jobs WHERE id = ?`, [id]);
      if (!job) throw new Error('executor_job_missing');
      if (Number(job.expired)) {
        const expired = await execute(this.pool, "UPDATE executor_jobs SET status='unknown',reason='executor_lease_expired',finished_at=UTC_TIMESTAMP(6) WHERE id=? AND status IN ('running','cancel_requested') AND lease_expires_at<=UTC_TIMESTAMP(6)", [id]);
        if (expired.affectedRows) throw new Error('executor_lease_expired');
        continue;
      }
      if (job.status === 'completed' && job.result) {
        const ref = resultArtifact(job.result);
        if (!ref) return job.result;
        const chunks: Buffer[] = [];
        // Completed jobs no longer have an active executor lease. The trusted
        // waiter retains its workflow cancellation fence and verifies all bytes.
        for await (const chunk of readArtifact(this.pool, ref, { signal })) chunks.push(chunk);
        signal.throwIfAborted();
        let result: unknown;
        try { result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
        catch { throw new Error('executor_result_artifact_invalid'); }
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('executor_result_artifact_invalid');
        signal.throwIfAborted();
        return result as Record<string, unknown>;
      }
      if (job.status === 'failed') throw new Error(job.reason ?? 'executor_operation_failed');
      if (['cancelled', 'unknown'].includes(job.status)) throw new Error(job.reason ?? 'executor_outcome_unknown');
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
        const timer = setTimeout(finish, 400);
        signal.addEventListener('abort', finish, { once: true });
      });
    }
    await execute(this.pool, `UPDATE executor_jobs SET finished_at = IF(status = 'queued', UTC_TIMESTAMP(6), finished_at),
      status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE 'cancel_requested' END,
      reason = 'workflow_cancelled', cancel_requested_at = UTC_TIMESTAMP(6) WHERE id = ? AND status IN ('queued', 'running')`, [id]);
    signal.throwIfAborted();
    throw new Error('workflow_cancelled');
  }

  async enqueueCoding(claim: Claim, executorId: string, payload: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (claim.stage !== 'coding') throw new DomainError('invalid_executor_job_step', 400);
    return this.enqueueWorkflowJob(claim, executorId, 'coding', 'coding', payload, signal);
  }

  private async enqueueWorkflowJob(claim: Claim, executorId: string, kind: 'coding' | 'repository_check',
    stepKey: string, payload: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    const serialized = serializePayload(kind, payload);
    const id = await transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) throw new DomainError('lease_lost', 409);
      const [snapshot] = await rows<{ config: { executorId?: string } }>(connection,
        'SELECT config FROM delivery_runs WHERE project_id = ? AND run_id = ? FOR SHARE', [claim.projectId, claim.runId]);
      if (snapshot?.config.executorId !== executorId) throw new DomainError('executor_not_ready', 409);
      const [existing] = await rows<Pick<JobRow, 'id' | 'executor_id' | 'kind' | 'project_id' | 'run_id' | 'work_item_id' | 'generation' | 'payload'>>(connection,
        `SELECT id,executor_id,kind,project_id,run_id,work_item_id,generation,payload
         FROM executor_jobs WHERE attempt_id = ? AND step_key = ? FOR SHARE`, [claim.attemptId, stepKey]);
      if (existing) {
        if (existing.executor_id !== executorId || existing.project_id !== claim.projectId || existing.run_id !== claim.runId
          || existing.work_item_id !== claim.workItemId || existing.generation !== claim.generation || existing.kind !== kind
          || !isDeepStrictEqual(comparablePayload(existing.payload), comparablePayload(JSON.parse(serialized) as Record<string, unknown>))) {
          throw new DomainError('executor_job_input_changed', 409);
        }
        return existing.id;
      }
      const [executor] = await rows(connection, `SELECT id FROM executors WHERE id = ? AND status = 'active'
        AND last_seen_at > DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 20 SECOND) FOR SHARE`, [executorId]);
      if (!executor) throw new DomainError('executor_not_ready', 409);
      signal.throwIfAborted();
      const jobId = randomUUID();
      await execute(connection, `INSERT INTO executor_jobs(id,executor_id,kind,project_id,run_id,work_item_id,attempt_id,generation,step_key,payload)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, [jobId, executorId, kind, claim.projectId, claim.runId, claim.workItemId, claim.attemptId, claim.generation, stepKey, serialized]);
      return jobId;
    });
    return { ...(await this.wait(id, signal)), id };
  }

  async setupJob(executorId: string, kind: 'harness_probe' | 'repository_check', payload: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const serialized = serializePayload(kind, payload);
    const id = randomUUID();
    await execute(this.pool, `INSERT INTO executor_jobs(id,executor_id,kind,payload)
      SELECT ?,id,?,? FROM executors WHERE id = ? AND status = 'active'
        AND last_seen_at > DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 20 SECOND)`, [id, kind, serialized, executorId]);
    const [created] = await rows(this.pool, 'SELECT id FROM executor_jobs WHERE id = ?', [id]);
    if (!created) throw new DomainError('executor_not_ready', 409);
    return this.wait(id, signal);
  }

  async enqueueVerification(claim: Claim, executorId: string, payload: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    return this.enqueueWorkflowJob(claim, executorId, 'repository_check', verificationStepKey(claim.stage, payload), payload, signal);
  }
}
