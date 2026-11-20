import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { DomainError, retryAfterExpiry } from '../../core/src/invariants.js';
import { recoverableWaits, recoveryKind } from '../../core/src/recovery.js';
import { executionCapabilities } from './execution-capabilities.js';
import { assertProjectOnboarding, onboardingDigest } from './onboarding-store.js';
import { reservationMicrousd } from './model-budget.js';
import { validClaim } from './claim.js';
import { resolveConfiguration } from './configuration-store.js';
import { decisionDigest } from './decision-journal.js';
import { rejectionOutcome, rejectionStage } from './plan-rejection-store.js';
import { assertWriteScope, externalPullAuthority, revokeClosedPullRequest } from './delivery-authorization.js';
import { executionEvent } from '../../core/src/telemetry.js';
import { planVersion, generalPlanVersion, planCounterexamplePolicy, supersededPlanVersions, codingVersion } from '../../core/src/pilot-policy.js';
import { digest } from '../../delivery/src/models.js';
import { archiveTextFiles } from '../../delivery/src/repository-archive.js';
import { isArtifactRef, type ArtifactRef } from '../../contracts/src/artifact.js';
import { artifactScope, readArtifact } from './artifact-store.js';
import type { Stage } from '../../contracts/src/index.js';
import type { ClosedPullRequest, DecisionModelResponse, DeliveryData, DeliveryView, ExecutionConfig, ExecutionSelection, FollowupKind, ModelRoute, ReleaseFollowup } from '../../contracts/src/delivery.js';
import { validateProfile, verificationPolicy } from '../../contracts/src/profile.js';
import { browserVerificationValid } from '../../delivery/src/browser-verification.js';
import type { RepositoryProfile } from '../../contracts/src/profile.js';
import { execute, rows, transaction } from './db.js';
import { appendEvent, lockProject, schedule } from './store.js';
import type { Claim, WorkRow } from './store.js';

const routeColumns = `id, name, role, provider, model, endpoint, credential_ref AS credentialRef,
  revision, probe_status AS probeStatus, probe_reason AS probeReason, probe_digest AS probeDigest,
  protocol, CAST(input_usd_per_mtok AS DOUBLE) AS inputUsdPerMtok, CAST(output_usd_per_mtok AS DOUBLE) AS outputUsdPerMtok`;
const configColumns = `project_id AS projectId, revision, enabled, mode, repository, base_branch AS baseBranch,
  decision_route AS decisionRoute, coding_route AS codingRoute, fallback_route AS fallbackRoute, agent_id AS agentId,
  executor_id AS executorId, github_credential_id AS githubCredentialId`;
type Snapshot = { files: Record<string, string>; blobShas: Record<string, string>; artifact?: ArtifactRef };

async function scopeOwners(connection: PoolConnection, projectId: string, scope: readonly string[]) {
  if (!scope.length) return [];
  const repositories = new Set<string>();
  const resources = new Set(scope);
  for (const resource of scope) {
    const separator = resource.indexOf(':');
    if (separator < 0) continue;
    const repository = resource.slice(0, separator);
    if (!repository.includes('/')) continue;
    const wildcard = `${repository}:**`;
    resources.add(wildcard);
    if (resource === wildcard) repositories.add(repository);
  }
  const repositoryMatch = repositories.size ? ` OR SUBSTRING_INDEX(resource, ':', 1) IN (${[...repositories].map(() => '?').join(',')})` : '';
  return rows<{ resource: string; run_id: string }>(connection, `SELECT resource, run_id FROM scope_claims
    WHERE project_id = ? AND (resource IN (${[...resources].map(() => '?').join(',')})${repositoryMatch})`, [projectId, ...resources, ...repositories]);
}

async function persistSnapshot(connection: PoolConnection, claim: Claim, data: DeliveryData, snapshot: Snapshot): Promise<void> {
  if (!isDeepStrictEqual(data.repositoryArtifact, snapshot.artifact)) throw new DomainError('artifact_ref_mismatch', 409);
  if (snapshot.artifact !== undefined) {
    const ref = snapshot.artifact;
    if (!isArtifactRef(ref)) throw new DomainError('artifact_ref_invalid', 409);
    // Use the claim's connection: never stream an archive or acquire another
    // pool connection while holding the project lock. Ready is not manufactured here.
    const [artifact] = await rows<{ id: string; project_id: string | null; state: string; digest: string | null; byte_size: string | number }>(connection,
      'SELECT id, project_id, state, digest, byte_size FROM source_artifacts WHERE id = ? FOR SHARE', [ref.id]);
    if (!artifact || artifact.state !== 'ready' || artifact.project_id !== claim.projectId
      || !isDeepStrictEqual(ref, { id: artifact.id, digest: artifact.digest, bytes: Number(artifact.byte_size) })) {
      throw new DomainError('artifact_unavailable', 409);
    }
  }
  // Snapshot references/legacy rows commit with the claim-validated data and
  // journal. Full repositories must never be copied into the legacy text table.
  await execute(connection, 'DELETE FROM snapshot_files WHERE run_id = ?', [claim.runId]);
  if (snapshot.artifact !== undefined) return;
  for (const [path, content] of Object.entries(snapshot.files)) {
    await execute(connection, 'INSERT INTO snapshot_files(project_id, run_id, path, content, bytes, blob_sha) VALUES (?, ?, ?, ?, ?, ?)',
      [claim.projectId, claim.runId, path, content, Buffer.byteLength(content), snapshot.blobShas[path] ?? '']);
  }
}

export class DeliveryStore {
  constructor(readonly pool: Pool) {}
  routes(): Promise<ModelRoute[]> { return rows(this.pool, `SELECT ${routeColumns} FROM model_routes ORDER BY role, id`); }
  async config(projectId: string): Promise<ExecutionConfig | null> {
    const [config] = await rows<ExecutionConfig>(this.pool, `SELECT ${configColumns} FROM project_execution WHERE project_id = ?`, [projectId]);
    if (!config) return null;
    if (config.githubCredentialId == null) delete config.githubCredentialId;
    return { ...config, enabled: Boolean(Number(config.enabled)) };
  }
  async profile(projectId: string): Promise<RepositoryProfile | null> {
    const [row] = await rows<{ profile: RepositoryProfile }>(this.pool, 'SELECT profile FROM repository_profiles WHERE project_id = ?', [projectId]);
    return row?.profile ?? null;
  }
  async saveProfile(projectId: string, profile: RepositoryProfile, revision: number | null): Promise<RepositoryProfile> {
    validateProfile(profile);
    return transaction(this.pool, async connection => {
      await lockProject(connection, projectId);
      const [existing] = await rows<{ revision: number; profile: RepositoryProfile }>(connection, 'SELECT revision, profile FROM repository_profiles WHERE project_id = ? FOR UPDATE', [projectId]);
      if (existing && existing.revision !== revision) throw new DomainError('configuration_changed_reload', 409);
      if (!existing && revision !== null) throw new DomainError('configuration_changed_reload', 409);
      const [execution] = await rows<Pick<ExecutionConfig, 'repository' | 'mode' | 'revision'>>(connection,
        'SELECT repository, mode, revision FROM project_execution WHERE project_id = ? FOR UPDATE', [projectId]);
      if (execution && execution.repository !== profile.repository) throw new DomainError('profile_repository_mismatch', 409);
      const [held] = await rows(connection, `SELECT s.run_id FROM scope_claims s JOIN unit_runs r ON r.id = s.run_id
        LEFT JOIN external_actions a ON a.run_id = s.run_id WHERE s.project_id = ?
        AND (r.status NOT IN ('failed', 'cancelled') OR a.run_id IS NOT NULL) LIMIT 1`, [projectId]);
      if (held && JSON.stringify(existing?.profile.scope.editable.slice().sort()) !== JSON.stringify(profile.scope.editable.slice().sort())) {
        throw new DomainError('scope_change_requires_reconciliation', 409);
      }
      await execute(connection, `INSERT INTO repository_profiles(project_id, revision, profile) VALUES (?, 1, ?)
        ON DUPLICATE KEY UPDATE revision = revision + 1, profile = VALUES(profile), updated_at = UTC_TIMESTAMP(6)`,
      [projectId, JSON.stringify(profile)]);
      await execute(connection, `INSERT INTO configuration_audit(project_id, kind, data) VALUES (?, 'profile.updated', ?)`,
        [projectId, JSON.stringify({ repository: profile.repository, adapter: profile.adapter, language: profile.language, merge: profile.integration.merge })]);
      if (execution?.mode === 'live' && (!existing || onboardingDigest(existing.profile) !== onboardingDigest(profile))) {
        // Fence not-yet-frozen relations starts, without rewriting historical runs or grants.
        await execute(connection, 'UPDATE project_execution SET enabled = FALSE, revision = revision + 1 WHERE project_id = ?', [projectId]);
        await execute(connection, "INSERT INTO configuration_audit(project_id, kind, data) VALUES (?, 'execution.paused', ?)",
          [projectId, JSON.stringify({ reason: 'profile_changed', revision: execution.revision + 1 })]);
      }
      return profile;
    });
  }
  async snapshotFiles(runId: string, signal?: AbortSignal): Promise<Record<string, string>> {
    signal?.throwIfAborted();
    const [run] = await rows<{ project_id: string; data: DeliveryData }>(this.pool, 'SELECT project_id, data FROM delivery_runs WHERE run_id = ?', [runId]);
    signal?.throwIfAborted();
    if (run?.data.repositoryArtifact !== undefined) {
      const ref = run.data.repositoryArtifact;
      if (!isArtifactRef(ref)) throw new DomainError('artifact_ref_invalid', 409);
      const scope = await artifactScope(this.pool, ref.id);
      signal?.throwIfAborted();
      if (scope?.projectId !== run.project_id || !isDeepStrictEqual(scope.ref, ref)) throw new DomainError('artifact_unavailable', 409);
      // archiveTextFiles exhausts readArtifact, including its final size/hash check.
      // This is only the model text view; the full repository stays in the artifact.
      const files = await archiveTextFiles(readArtifact(this.pool, ref, signal ? { signal } : {}));
      signal?.throwIfAborted();
      return files;
    }
    const files = await rows<{ path: string; content: string }>(this.pool, 'SELECT path, content FROM snapshot_files WHERE run_id = ?', [runId]);
    signal?.throwIfAborted();
    return Object.fromEntries(files.map(file => [file.path, file.content]));
  }
  async select(projectId: string, selection: ExecutionSelection): Promise<ExecutionConfig> {
    return transaction(this.pool, async connection => {
      await lockProject(connection, projectId);
      const [config] = await rows<ExecutionConfig>(connection, `SELECT ${configColumns} FROM project_execution WHERE project_id = ? FOR UPDATE`, [projectId]);
      if (!config) throw new DomainError('execution_not_configured', 409);
      if (config.revision !== selection.revision) throw new DomainError('configuration_changed_reload', 409);
      if (config.githubCredentialId == null) delete config.githubCredentialId;
      if (selection.githubCredentialId !== undefined) {
        const [credential] = await rows(connection, "SELECT id FROM credentials WHERE id = ? AND kind = 'github' FOR SHARE", [selection.githubCredentialId]);
        if (!credential) throw new DomainError('github_credential_required', 409);
      }
      // Omitted legacy bindings stay omitted; changing a binding never enables execution.
      const githubCredentialId = selection.githubCredentialId ?? config.githubCredentialId;
      const credentialChanged = githubCredentialId !== config.githubCredentialId;
      const executorChanged = selection.executorId !== config.executorId;
      const [executor] = await rows(connection, "SELECT id FROM executors WHERE id = ? AND status = 'active' FOR SHARE", [selection.executorId]);
      if (!executor) throw new DomainError('executor_not_ready', 409);
      const next: ExecutionConfig = { ...config, ...selection, enabled: credentialChanged || executorChanged ? false : selection.enabled, revision: config.revision + 1 };
      if (githubCredentialId === undefined) delete next.githubCredentialId; else next.githubCredentialId = githubCredentialId;
      const onlyPauseOrCredential = !next.enabled && next.agentId === config.agentId && next.executorId === config.executorId && next.decisionRoute === config.decisionRoute
        && next.codingRoute === config.codingRoute && next.fallbackRoute === config.fallbackRoute;
      if (!onlyPauseOrCredential) {
        const capability = await executionCapabilities(connection, next);
        if (!capability.routesReady) throw new DomainError('route_not_ready_for_profile', 409);
        if (capability.agents.find(agent => agent.id === next.agentId)?.status !== 'ready') throw new DomainError('agent_not_probed', 409);
      }
      if (next.enabled) await assertProjectOnboarding(connection, next);
      await execute(connection, `UPDATE project_execution SET revision = revision + 1, enabled = ?, decision_route = ?,
        coding_route = ?, fallback_route = ?, agent_id = ?, executor_id = ?, github_credential_id = ? WHERE project_id = ?`,
      [next.enabled, next.decisionRoute, next.codingRoute, next.fallbackRoute, next.agentId, next.executorId, githubCredentialId ?? null, projectId]);
      await execute(connection, `INSERT INTO configuration_audit(project_id, kind, data) VALUES (?, 'execution.selected', ?)`,
        [projectId, JSON.stringify({ ...selection, enabled: next.enabled, executorId: next.executorId })]);
      if (credentialChanged) await execute(connection, "INSERT INTO configuration_audit(project_id, kind, data) VALUES (?, 'execution.paused', ?)",
        [projectId, JSON.stringify({ reason: 'github_credential_changed', revision: next.revision, githubCredentialId })]);
      return next;
    });
  }
  async probeResult(route: ModelRoute, ready: boolean, reason: string, digest: string | null): Promise<boolean> {
    const result = await execute(this.pool, `UPDATE model_routes SET probe_status = ?, probe_reason = ?, probe_digest = ?,
      probed_at = UTC_TIMESTAMP(6) WHERE id = ? AND revision = ?`, [ready ? 'ready' : 'unavailable', reason, digest, route.id, route.revision]);
    return result.affectedRows === 1;
  }
  async view(projectId: string, runId: string): Promise<DeliveryView> {
    const [run] = await rows<{ config: ExecutionConfig; data: DeliveryData }>(this.pool,
      'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [projectId, runId]);
    const evidence = await rows<DeliveryView['evidence'][number]>(this.pool, `SELECT stage, generation, evidence,
      DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt FROM stage_evidence
      WHERE project_id = ? AND run_id = ? ORDER BY created_at, id`, [projectId, runId]);
    const [action] = await rows<NonNullable<DeliveryView['action']>>(this.pool,
      'SELECT status, pr_url AS prUrl, head_sha AS headSha FROM external_actions WHERE project_id = ? AND run_id = ?', [projectId, runId]);
    const followups = await rows<NonNullable<DeliveryView['followups']>[number]>(this.pool,
      `SELECT kind, status, ref, DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt FROM followup_actions WHERE project_id = ? AND run_id = ? ORDER BY created_at, id`, [projectId, runId]);
    return { config: run?.config ?? null, data: run?.data ?? null, evidence, action: action ?? null, followups };
  }
  async awaken(projectId: string): Promise<void> {
    await transaction(this.pool, async connection => {
      await lockProject(connection, projectId);
      const [config] = await rows<{ enabled: number }>(connection, 'SELECT enabled FROM project_execution WHERE project_id = ?', [projectId]);
      if (!config?.enabled) return;
      const pendingReceipts = await rows<WorkRow & { config: ExecutionConfig; data: DeliveryData }>(connection, `SELECT w.*, d.config, d.data
        FROM work_items w JOIN unit_runs r ON r.project_id = w.project_id AND r.id = w.run_id
        JOIN delivery_runs d ON d.project_id = w.project_id AND d.run_id = w.run_id
        WHERE w.project_id = ? AND w.stage = 'observing' AND w.status = 'succeeded' AND r.stage = w.stage AND r.status = w.status
          AND r.reason IN ('merged', 'released') AND d.data->>'$.externalPull.number' IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM followup_actions f WHERE f.project_id = w.project_id AND f.run_id = w.run_id AND f.kind = 'pr_receipt')
          AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.project_id = w.project_id AND e.run_id = w.run_id
            AND e.kind = 'stage.requeued' AND e.data->>'$.reason' = 'pr_delivery_receipt_scheduled')
        ORDER BY w.id LIMIT 20 FOR UPDATE`, [projectId]);
      for (const work of pendingReceipts) {
        if (!await externalPullAuthority(connection, projectId, work.config, work.data)) continue;
        await execute(connection, "UPDATE work_items SET status = 'queued', reason = NULL, generation = generation + 1, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?", [work.id]);
        await execute(connection, "UPDATE unit_runs SET status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6) WHERE id = ?", [work.run_id]);
        await appendEvent(connection, projectId, work.run_id, 'stage.requeued', { stage: work.stage, reason: 'pr_delivery_receipt_scheduled', generation: work.generation + 1 });
        await schedule(connection, { ...work, generation: work.generation + 1 });
      }
      const exhausted = await rows<{ id: string; stage: Stage }>(connection, `SELECT r.id, r.stage FROM unit_runs r
        JOIN work_items w ON w.project_id = r.project_id AND w.run_id = r.id AND w.stage = r.stage
        WHERE r.project_id = ? AND r.status = 'waiting_model_capacity' AND r.reason = 'run_model_call_limit'
        AND r.stage IN ('planning', 'coding', 'verification') AND w.status = r.status AND w.reason = r.reason
        AND w.active_attempt_id IS NULL AND w.lease_owner IS NULL AND w.lease_expires_at IS NULL
        AND EXISTS (SELECT 1 FROM scope_claims s WHERE s.project_id = r.project_id AND s.run_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = r.project_id AND a.run_id = r.id)
        ORDER BY r.id LIMIT 20`, [projectId]);
      for (const run of exhausted) {
        await execute(connection, 'DELETE FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, run.id]);
        await appendEvent(connection, projectId, run.id, 'stage.progress', { stage: run.stage, outcome: 'exhausted_scope_released', reason: 'run_model_call_limit' });
      }
      const unknown = await rows<{ id: string; stage: Stage; generation: number; decisionId: string }>(connection, `SELECT r.id, r.stage, w.generation, d.id AS decisionId FROM unit_runs r
        JOIN work_items w ON w.project_id = r.project_id AND w.run_id = r.id AND w.stage = r.stage
        JOIN stage_evidence e ON e.project_id = w.project_id AND e.run_id = w.run_id AND e.stage = w.stage AND e.generation = w.generation - 1
        JOIN decision_journal d ON d.project_id = e.project_id AND d.id = e.evidence->>'$.decisionId'
        WHERE r.project_id = ? AND r.status = 'waiting_model_capacity' AND r.reason = 'decision_outcome_unknown'
          AND d.status = 'unknown' AND w.status = r.status AND w.reason = r.reason
          AND w.active_attempt_id IS NULL AND w.lease_owner IS NULL AND w.lease_expires_at IS NULL
          AND EXISTS (SELECT 1 FROM scope_claims s WHERE s.project_id = r.project_id AND s.run_id = r.id)
          AND ((r.stage IN ('planning', 'verification')
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = r.project_id AND a.run_id = r.id))
          OR (r.stage = 'observing' AND EXISTS (SELECT 1 FROM audit_events x
            WHERE x.project_id = r.project_id AND x.run_id = r.id AND x.kind = 'stage.progress'
              AND x.data->>'$.outcome' = 'workflow_audit_interrupted' AND x.data->>'$.boundary' = 'before_release'
              AND x.data->>'$.decisionId' = d.id AND CAST(x.data->>'$.generation' AS UNSIGNED) = w.generation - 1)
            AND EXISTS (SELECT 1 FROM delivery_runs saved JOIN external_actions a ON a.project_id = saved.project_id AND a.run_id = saved.run_id
              JOIN followup_actions m ON m.project_id = a.project_id AND m.run_id = a.run_id AND m.kind = 'merge'
              WHERE saved.project_id = r.project_id AND saved.run_id = r.id AND a.status = 'confirmed' AND a.authorization_revoked_at IS NULL
                AND saved.data->>'$.integration.merged' = 'true' AND m.status = 'confirmed' AND m.ref = saved.data->>'$.integration.mergeSha'
                AND (saved.data->>'$.profile.notify.issueComment' = 'false'
                  OR NOT EXISTS (SELECT 1 FROM github_sources src WHERE src.project_id = r.project_id AND src.run_id = r.id)
                  OR EXISTS (SELECT 1 FROM followup_actions f WHERE f.project_id = r.project_id AND f.run_id = r.id
                    AND f.kind = 'pr_comment_final' AND f.status = 'confirmed' AND f.ref IS NOT NULL)))
            AND NOT EXISTS (SELECT 1 FROM followup_actions f WHERE f.project_id = r.project_id AND f.run_id = r.id
              AND (f.status <> 'confirmed' OR f.kind IN ('release_tag', 'release')))))
        ORDER BY r.id LIMIT 20`, [projectId]);
      for (const { id, stage, generation, decisionId } of unknown) {
        await execute(connection, 'DELETE FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, id]);
        await appendEvent(connection, projectId, id, 'stage.progress', { stage, generation, decisionId, outcome: 'unknown_decision_scope_released' });
      }
      const staleAcceptance = await rows<{ run_id: string; id: string; generation: number }>(connection, `SELECT w.run_id, w.id, w.generation FROM work_items w
        JOIN unit_runs r ON r.project_id = w.project_id AND r.id = w.run_id AND r.stage = w.stage AND r.status = w.status AND r.reason = w.reason
        JOIN delivery_runs d ON d.project_id = w.project_id AND d.run_id = w.run_id
        WHERE w.project_id = ? AND w.stage = 'verification' AND w.status = 'waiting_model_capacity' AND w.reason = 'acceptance_failed'
          AND w.active_attempt_id IS NULL AND w.lease_owner IS NULL AND w.lease_expires_at IS NULL
          AND d.data->>'$.requirementDecision.policy' = 'issue_compatibility_v7'
          AND d.data->>'$.requirementRecheck.refinedAcceptance.baseSha' = d.data->>'$.baseSha'
          AND d.data->>'$.requirementRecheck.refinedAcceptance.test.digest' <> d.data->>'$.acceptance.digest'
          AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = w.project_id AND a.run_id = w.run_id)
          AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.project_id = w.project_id AND e.run_id = w.run_id
            AND e.kind = 'stage.replan_scheduled' AND e.data->>'$.reason' = 'refined_acceptance_restored')
        ORDER BY w.id LIMIT 20`, [projectId]);
      for (const item of staleAcceptance) {
        const [run] = await rows<{ stage: Stage; status: string; reason: string }>(connection,
          'SELECT stage, status, reason FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [projectId, item.run_id]);
        const [verification] = await rows<WorkRow>(connection, 'SELECT * FROM work_items WHERE project_id = ? AND id = ? FOR UPDATE', [projectId, item.id]);
        if (run?.stage !== 'verification' || run.status !== 'waiting_model_capacity' || run.reason !== 'acceptance_failed'
          || verification?.generation !== item.generation || verification.active_attempt_id) continue;
        const [saved] = await rows<{ data: DeliveryData }>(connection, 'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
        const [planning] = await rows<WorkRow>(connection, "SELECT * FROM work_items WHERE project_id = ? AND run_id = ? AND stage = 'planning' AND status = 'succeeded' FOR UPDATE", [projectId, item.run_id]);
        const held = await rows<{ resource: string }>(connection, 'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
        if (!planning || !saved?.data.scope?.length || saved.data.scope.some(resource => !held.some(scope => scope.resource === resource))) continue;
        const nextData = { ...saved.data };
        delete nextData.planDecision; delete nextData.acceptance; delete nextData.reviewDecision;
        delete nextData.edits; delete nextData.artifactDigest; delete nextData.verification; delete nextData.pendingWorkflowAudit;
        delete nextData.workflowAudits; delete nextData.repairContext;
        await execute(connection, 'UPDATE delivery_runs SET data = ? WHERE project_id = ? AND run_id = ?', [JSON.stringify(nextData), projectId, item.run_id]);
        await execute(connection, "UPDATE work_items SET status = 'queued', reason = NULL, generation = generation + 1, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?", [planning.id]);
        await execute(connection, "UPDATE unit_runs SET stage = 'planning', status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6) WHERE id = ?", [item.run_id]);
        await appendEvent(connection, projectId, item.run_id, 'stage.replan_scheduled', { stage: 'verification', targetStage: 'planning', reason: 'refined_acceptance_restored' });
        await schedule(connection, { ...planning, generation: planning.generation + 1 });
      }
      const supersededPlanSql = supersededPlanVersions.filter((version): version is string => version !== null).map(version => `'${version}'`).join(', ');
      const work = await rows<WorkRow>(connection, `SELECT * FROM work_items WHERE project_id = ?
        AND next_attempt_at <= UTC_TIMESTAMP(6)
        AND ((status = 'waiting_model_capacity' AND reason IN (${recoverableWaits.map(() => '?').join(', ')}))
          OR (status = 'waiting_model_capacity' AND stage = 'planning' AND reason = 'live_plan_gate_denied' AND attempt_count < 3
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.run_id = work_items.run_id)
            AND EXISTS (SELECT 1 FROM stage_evidence e WHERE e.run_id = work_items.run_id AND e.stage = 'planning'
              AND e.generation = work_items.generation - 1
              AND (e.evidence->>'$.planVersion' IS NULL OR e.evidence->>'$.planVersion' IN (${supersededPlanSql})
                OR (e.evidence->>'$.planVersion' IN ('general_plan_v3', 'general_plan_v4') AND EXISTS (SELECT 1 FROM delivery_runs saved
                  WHERE saved.project_id = work_items.project_id AND saved.run_id = work_items.run_id
                    AND saved.data->>'$.baseline.reproduced' = 'true' AND JSON_LENGTH(saved.data->'$.acceptance.tests') > 0)
                  AND (e.evidence->>'$.planVersion' <> 'general_plan_v4' OR (
                    NOT EXISTS (SELECT 1 FROM audit_events upgrade_event WHERE upgrade_event.project_id = e.project_id AND upgrade_event.run_id = e.run_id
                      AND upgrade_event.kind = 'stage.requeued' AND upgrade_event.data->>'$.planVersion' = ?)
                    AND EXISTS (SELECT 1 FROM scope_claims s WHERE s.project_id = e.project_id AND s.run_id = e.run_id)))))))
          OR (status = 'waiting_model_capacity' AND stage = 'planning' AND reason = 'live_plan_gate_denied' AND attempt_count < 3
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.run_id = work_items.run_id)
            AND EXISTS (SELECT 1 FROM stage_evidence e WHERE e.run_id = work_items.run_id AND e.stage = 'planning'
              AND e.generation = work_items.generation - 1 AND e.evidence->>'$.planVersion' = 'general_plan_v5')
            AND EXISTS (SELECT 1 FROM unit_runs run JOIN change_units u ON u.project_id = run.project_id AND u.id = run.unit_id
              JOIN github_sources s ON s.project_id = run.project_id AND s.run_id = run.id
              WHERE run.project_id = work_items.project_id AND run.id = work_items.run_id
                AND REGEXP_LIKE(u.title, '(^|[^[:alnum:]_])(GET|POST|PUT|PATCH|DELETE)[[:space:]]+/', 'i')))
          OR (status = 'waiting_model_capacity' AND stage = 'planning' AND reason = 'live_plan_gate_denied' AND attempt_count <= 3
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.run_id = work_items.run_id)
            AND EXISTS (SELECT 1 FROM stage_evidence e WHERE e.project_id = work_items.project_id AND e.run_id = work_items.run_id
              AND e.stage = 'planning' AND e.generation = work_items.generation - 1
              AND (e.evidence->>'$.planVersion' = 'general_plan_v5' AND e.evidence->>'$.policy' = 'general_configured_plan_v3'
                OR e.evidence->>'$.counterexampleEligible' = 'true'))
            AND EXISTS (SELECT 1 FROM delivery_runs d
              WHERE d.project_id = work_items.project_id AND d.run_id = work_items.run_id AND d.config->>'$.mode' = 'live'
              AND d.data->>'$.baseline.reproduced' = 'true' AND JSON_LENGTH(d.data, '$.acceptance.tests') > 0
              AND d.data->'$.planCorrection' IS NULL)
            AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.project_id = work_items.project_id AND e.run_id = work_items.run_id
              AND e.kind = 'stage.requeued' AND e.data->>'$.reason' = 'plan_counterexample_scheduled'))
          OR (stage = 'planning' AND attempt_count <= 7
            AND ((status = 'waiting_model_capacity' AND reason = 'issue_compatibility_uncertain')
              OR (status = 'failed' AND reason = 'requirement_analysis_invalid'))
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.run_id = work_items.run_id)
            AND NOT EXISTS (SELECT 1 FROM audit_events x WHERE x.run_id = work_items.run_id AND x.kind = 'stage.requeued'
              AND x.data->>'$.reason' = 'issue_compatibility_evidence_upgraded' AND x.data->>'$.policyVersion' = 'independent_draft_v1')
            AND EXISTS (SELECT 1 FROM delivery_runs d WHERE d.run_id = work_items.run_id AND d.project_id = work_items.project_id
              AND d.data->>'$.requirementDecision.policy' IN ('issue_compatibility_v1', 'issue_compatibility_v2', 'issue_compatibility_v3', 'issue_compatibility_v4', 'issue_compatibility_v5')
              AND d.data->>'$.requirementDecision.projection' IS NULL))
          OR (stage = 'planning' AND status = 'failed' AND reason = 'requirement_analysis_invalid' AND attempt_count = 1
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
            AND EXISTS (SELECT 1 FROM github_sources s WHERE s.project_id = work_items.project_id AND s.run_id = work_items.run_id AND s.dispatch_kind = 3)
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.run_id = work_items.run_id)
            AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.run_id = work_items.run_id AND e.kind = 'stage.requeued'
              AND e.data->>'$.reason' = 'requirement_citation_repair'))
          OR (stage = 'planning' AND status = 'waiting_model_capacity' AND reason = 'issue_compatibility_uncertain' AND attempt_count < 3
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = work_items.project_id AND a.run_id = work_items.run_id)
            AND EXISTS (SELECT 1 FROM delivery_runs d WHERE d.project_id = work_items.project_id AND d.run_id = work_items.run_id
              AND d.data->>'$.requirementDecision.policy' = 'issue_compatibility_v6'
              AND d.data->'$.requirementRecheck.refine' IS NULL))
          OR (stage = 'planning' AND status = 'failed' AND reason = 'plan_author_invalid' AND attempt_count <= 5
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
            AND EXISTS (SELECT 1 FROM audit_events e WHERE e.project_id = work_items.project_id AND e.run_id = work_items.run_id
              AND e.kind = 'stage.replan_scheduled' AND e.data->>'$.reason' = 'refined_acceptance_restored')
            AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.project_id = work_items.project_id AND e.run_id = work_items.run_id
              AND e.kind = 'stage.requeued' AND e.data->>'$.reason' = 'refined_acceptance_plan_reused' AND e.data->>'$.policyVersion' = 'archived_profile_plan_v1_v2')
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = work_items.project_id AND a.run_id = work_items.run_id))
          OR (stage = 'verification' AND status = 'waiting_model_capacity' AND reason IN ('live_review_gate_denied', 'issue_resolution_not_verified') AND attempt_count <= 5
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
            AND EXISTS (SELECT 1 FROM stage_evidence e WHERE e.project_id = work_items.project_id AND e.run_id = work_items.run_id
              AND e.stage = 'verification' AND e.generation = work_items.generation - IF(work_items.reason = 'issue_resolution_not_verified', 2, 1)
              AND e.evidence->>'$.policy' = 'issue_compatible_change_v2')
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = work_items.project_id AND a.run_id = work_items.run_id)
            AND NOT EXISTS (SELECT 1 FROM github_issue_resolution_actions a WHERE a.project_id = work_items.project_id AND a.run_id = work_items.run_id)
            AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.project_id = work_items.project_id AND e.run_id = work_items.run_id
              AND e.kind = 'stage.requeued' AND e.data->>'$.reason' = 'review_endpoint_evidence_added'))
          OR (stage = 'planning' AND status = 'waiting_model_capacity' AND reason = 'live_plan_gate_denied' AND attempt_count <= 8
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.run_id = work_items.run_id)
            AND EXISTS (SELECT 1 FROM stage_evidence e WHERE e.run_id = work_items.run_id AND e.stage = 'planning'
              AND e.generation = work_items.generation - 1 AND e.evidence->>'$.policy' = 'issue_compatible_plan_v1')
            AND NOT EXISTS (SELECT 1 FROM audit_events x WHERE x.run_id = work_items.run_id AND x.kind = 'stage.requeued'
              AND x.data->>'$.policyVersion' = 'issue_compatible_plan_v2'))
          OR (stage = 'planning' AND status = 'waiting_model_capacity' AND reason = 'live_plan_gate_denied' AND attempt_count <= 10
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.run_id = work_items.run_id)
            AND EXISTS (SELECT 1 FROM stage_evidence e WHERE e.run_id = work_items.run_id AND e.stage = 'planning'
              AND e.generation = work_items.generation - 1 AND e.evidence->>'$.policy' = 'issue_compatible_plan_v2')
            AND EXISTS (SELECT 1 FROM delivery_runs d WHERE d.run_id = work_items.run_id AND d.project_id = work_items.project_id
              AND d.data->>'$.requirementDecision.outcome' = 'compatible_subset')
            AND NOT EXISTS (SELECT 1 FROM audit_events x WHERE x.run_id = work_items.run_id AND x.kind = 'stage.requeued'
              AND x.data->>'$.policyVersion' = 'issue_compatible_plan_v3'))
          OR (status = 'waiting_model_capacity' AND stage = 'observing' AND reason = 'workflow_audit_denied' AND attempt_count < 3
            AND EXISTS (SELECT 1 FROM stage_evidence e WHERE e.run_id = work_items.run_id AND e.stage = 'observing'
              AND e.generation = work_items.generation - 1 AND e.evidence->>'$.boundary' = 'before_release'
              AND e.evidence->>'$.releaseEvidenceVersion' IS NULL)
            AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.run_id = work_items.run_id AND e.kind = 'stage.requeued'
              AND e.data->>'$.reason' = 'release_audit_evidence_upgraded'))
          OR (status = 'failed' AND stage = 'observing' AND reason = 'grant_changed' AND attempt_count < 3
            AND EXISTS (SELECT 1 FROM audit_events e WHERE e.run_id = work_items.run_id AND e.kind = 'stage.requeued'
              AND e.data->>'$.reason' = 'release_audit_evidence_upgraded'
              AND CAST(e.data->>'$.generation' AS UNSIGNED) = work_items.generation - 1)
            AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.run_id = work_items.run_id AND e.kind = 'stage.requeued'
              AND e.data->>'$.reason' = 'release_grant_encoding_fixed'))
          OR (status = 'failed' AND stage = 'observing' AND reason = 'pr_review_source_missing' AND attempt_count < 3
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = work_items.project_id AND a.run_id = work_items.run_id AND a.status = 'unknown')
            AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.project_id = work_items.project_id AND e.run_id = work_items.run_id
              AND e.kind = 'stage.requeued' AND e.data->>'$.reason' = 'observation_review_input_fixed'))
          OR (status IN ('failed', 'waiting_model_capacity') AND stage = 'observing' AND reason IN ('lease_lost', 'pr_review_source_changed') AND attempt_count < 6
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
            AND EXISTS (SELECT 1 FROM audit_events e WHERE e.project_id = work_items.project_id AND e.run_id = work_items.run_id
              AND e.kind = 'stage.requeued' AND e.data->>'$.reason' = 'observation_review_input_fixed')
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = work_items.project_id AND a.run_id = work_items.run_id AND a.status = 'unknown')
            AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.project_id = work_items.project_id AND e.run_id = work_items.run_id
              AND e.kind = 'stage.requeued' AND e.data->>'$.reason' = 'observation_review_stage_fixed'))
          OR (status = 'failed' AND stage = 'planning' AND reason = 'invalid_executor_job_step' AND attempt_count < 6
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
            AND EXISTS (SELECT 1 FROM delivery_runs d WHERE d.project_id = work_items.project_id AND d.run_id = work_items.run_id
              AND d.data->>'$.issueResolution.historical' = 'true' AND d.data->>'$.browserReview.allowed' = 'true'
              AND d.data->>'$.profile.verification.acceptance.kind' = 'browser')
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = work_items.project_id AND a.run_id = work_items.run_id AND a.status = 'unknown')
            AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.project_id = work_items.project_id AND e.run_id = work_items.run_id
              AND e.kind = 'stage.requeued' AND e.data->>'$.reason' = 'resolution_step_key_fixed'))
          OR (status = 'waiting_model_capacity' AND stage = 'publishing' AND reason = 'browser_verification_missing' AND attempt_count < 6
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL
            AND EXISTS (SELECT 1 FROM delivery_runs d WHERE d.project_id = work_items.project_id AND d.run_id = work_items.run_id
              AND d.data->>'$.profile.verification.acceptance.kind' = 'browser' AND JSON_LENGTH(d.data, '$.verification.browserReceipts') > 0)
            AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.project_id = work_items.project_id AND e.run_id = work_items.run_id
              AND e.kind = 'stage.requeued' AND e.data->>'$.reason' = 'browser_receipt_order_fixed'))
          OR (status = 'failed' AND stage = 'coding' AND reason = 'source_policy_denied' AND attempt_count < 3
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.run_id = work_items.run_id)
            AND NOT EXISTS (SELECT 1 FROM stage_evidence e WHERE e.run_id = work_items.run_id AND e.stage = 'coding'))
          OR (status = 'failed' AND stage = 'relations' AND reason = 'scope_changed'
            AND EXISTS (SELECT 1 FROM delivery_runs d WHERE d.project_id = work_items.project_id AND d.run_id = work_items.run_id
              AND d.config->>'$.mode' = 'live' AND d.data->>'$.configuration.values.workflow.delivery' = 'internal'
              AND JSON_TYPE(d.data->'$.scope') = 'ARRAY' AND d.data->>'$.scope[0]' NOT LIKE 'internal:%')
            AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.run_id = work_items.run_id)
            AND NOT EXISTS (SELECT 1 FROM scope_claims s WHERE s.run_id = work_items.run_id)
            AND NOT EXISTS (SELECT 1 FROM audit_events e WHERE e.run_id = work_items.run_id AND e.kind = 'stage.requeued'
              AND e.data->>'$.reason' = 'internal_scope_retry')))
        ORDER BY next_attempt_at, id LIMIT 20`, [projectId, ...recoverableWaits, generalPlanVersion]);
      for (const item of work) {
        // Project serialization keeps the candidate set stable; take the run
        // lock before the work lock, matching cancellation/completion order.
        const [run] = await rows<{ status: string; stage: Stage }>(connection,
          'SELECT status, stage FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [projectId, item.run_id]);
        await rows(connection, 'SELECT id FROM work_items WHERE id = ? FOR UPDATE', [item.id]);
        if (run?.status !== item.status || run.stage !== item.stage) continue;
        await execute(connection, 'UPDATE work_items SET next_attempt_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 20 SECOND) WHERE id = ?', [item.id]);
        const recovery = recoveryKind(item.stage, item.reason ?? '');
        if (recoverableWaits.includes(item.reason ?? '')) {
          if (!recovery) continue;
          if (recovery === 'decision') {
            const [receipt] = await rows<{ id: string; status: string; policy: string }>(connection, `SELECT d.id, d.status, d.policy FROM decision_journal d JOIN stage_evidence e
              ON e.project_id = d.project_id AND e.evidence->>'$.decisionId' = d.id
              WHERE e.project_id = ? AND e.run_id = ? AND e.stage = ? AND e.generation = ?`,
            [projectId, item.run_id, item.stage, item.generation - 1]);
            if (!receipt) continue;
            const recheck = receipt.status === 'unknown' && item.stage === 'planning' && receipt.policy === 'issue_compatibility_v5';
            if (receipt.status !== 'completed' && !recheck) continue;
            if (['planning', 'verification', 'observing'].includes(item.stage)) {
              const [saved] = await rows<{ data: DeliveryData }>(connection,
                'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
              const [prior] = recheck && saved?.data.requirementAnalysis && !saved.data.requirementDecision && !saved.data.requirementRecheck
                ? await rows<{ run_id: string }>(connection, `SELECT earlier.run_id FROM github_sources current_source
                    JOIN github_sources earlier ON earlier.project_id = current_source.project_id AND earlier.issue_number = current_source.issue_number
                      AND earlier.source_digest = current_source.source_digest AND earlier.dispatch_kind = 0
                    JOIN unit_runs verified ON verified.project_id = earlier.project_id AND verified.id = earlier.run_id
                    JOIN delivery_runs historical ON historical.project_id = earlier.project_id AND historical.run_id = earlier.run_id
                    JOIN delivery_runs current_run ON current_run.project_id = current_source.project_id AND current_run.run_id = current_source.run_id
                    WHERE current_source.project_id = ? AND current_source.run_id = ? AND earlier.run_id <> current_source.run_id
                      AND verified.status = 'succeeded' AND verified.reason = 'internally_verified'
                      AND historical.config->>'$.mode' = 'live' AND current_run.config->>'$.mode' = 'live'
                      AND historical.config->>'$.repository' = current_run.config->>'$.repository'
                      AND historical.config->>'$.baseBranch' = current_run.config->>'$.baseBranch'
                      AND historical.data->>'$.verification.passed' = 'true'
                      AND JSON_LENGTH(historical.data, '$.acceptance.tests') > 0
                      AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = current_source.project_id AND a.run_id = current_source.run_id)`,
                  [projectId, item.run_id]) : [];
              if (recheck && !prior) continue;
              const scope = saved?.data.issueResolution?.evidence ? [] : saved?.data.scope;
              if (!scope || (!scope.length && !saved?.data.issueResolution?.evidence)) continue;
              const owners = await scopeOwners(connection, projectId, scope);
              if (owners.some(owner => owner.run_id !== item.run_id)) continue;
              const missing = scope.filter(resource => !owners.some(owner => owner.resource === resource));
              if (missing.length) {
                const [released] = await rows(connection, `SELECT 1 FROM audit_events WHERE project_id = ? AND run_id = ?
                  AND kind = 'stage.progress' AND data->>'$.outcome' = 'unknown_decision_scope_released'
                  AND data->>'$.stage' = ? AND CAST(data->>'$.generation' AS UNSIGNED) = ? AND data->>'$.decisionId' = ?
                  AND IF(? = 'observing', EXISTS (SELECT 1 FROM external_actions WHERE project_id = ? AND run_id = ?
                    AND status = 'confirmed' AND authorization_revoked_at IS NULL),
                    NOT EXISTS (SELECT 1 FROM external_actions WHERE project_id = ? AND run_id = ?)) LIMIT 1`,
                [projectId, item.run_id, item.stage, item.generation, receipt.id, item.stage, projectId, item.run_id, projectId, item.run_id]);
                if (!released || item.active_attempt_id !== null || item.lease_owner !== null) continue;
                for (const resource of missing.sort()) await execute(connection,
                  'INSERT INTO scope_claims(project_id, resource, run_id) VALUES (?, ?, ?)', [projectId, resource, item.run_id]);
              }
              if (prior) {
                const requirementRecheck = { priorRunId: prior.run_id, decisionId: receipt.id };
                await execute(connection, 'UPDATE delivery_runs SET data = JSON_SET(data, \'$.requirementRecheck\', CAST(? AS JSON)) WHERE project_id = ? AND run_id = ?',
                  [JSON.stringify(requirementRecheck), projectId, item.run_id]);
                await appendEvent(connection, projectId, item.run_id, 'stage.requeued', { stage: item.stage,
                  reason: 'requirement_baseline_recheck', generation: item.generation, ...requirementRecheck });
              }
            }
          }
          if (recovery === 'capacity') {
            const [saved] = await rows<{ data: DeliveryData }>(connection, 'SELECT data FROM delivery_runs WHERE run_id = ?', [item.run_id]);
            const [current] = saved ? [] : await rows<{ profile: RepositoryProfile }>(connection, 'SELECT profile FROM repository_profiles WHERE project_id = ?', [projectId]);
            const profile = saved?.data.profile ?? current?.profile;
            // A dearer coding route reserves more; checking with the default price would requeue into another denial.
            const [priced] = await rows<{ provider: ModelRoute['provider']; inputUsdPerMtok: number | null; outputUsdPerMtok: number | null }>(connection,
              `SELECT r.provider, CAST(r.input_usd_per_mtok AS DOUBLE) AS inputUsdPerMtok, CAST(r.output_usd_per_mtok AS DOUBLE) AS outputUsdPerMtok
                FROM project_execution e JOIN model_routes r ON r.id = e.coding_route WHERE e.project_id = ?`, [projectId]);
            const reservation = reservationMicrousd(profile?.adapter === 'general' ? profile.agent : undefined, priced);
            const [capacity] = await rows(connection, `SELECT id FROM model_budgets WHERE id = 'live-pilot'
              AND (max_calls IS NULL OR calls < max_calls)
              AND (limit_microusd IS NULL OR committed_microusd + ? <= limit_microusd)`, [reservation]);
            if (!capacity) continue;
          }
          await appendEvent(connection, projectId, item.run_id, 'stage.requeued', { stage: item.stage, reason: item.reason!, recovery });
        }
        if (item.reason === 'source_policy_denied') {
          // Legacy importer did not record rejection details or tell pi its
          // syntax contract. Migrate only that known failure, with scopes still
          // owned by this run. Never steal/recreate scopes released to another run.
          const [saved] = await rows<{ config: ExecutionConfig; data: DeliveryData }>(connection,
            'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
          const held = await rows<{ resource: string }>(connection,
            'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
          if (saved?.config.mode !== 'live' || !saved.data.scope?.length || saved.data.scope.some(scope => !held.some(row => row.resource === scope))) continue;
          // Persist the migration marker before queueing, including if the next
          // worker crashes before recording its result.
          await execute(connection, `INSERT INTO stage_evidence(id, project_id, run_id, stage, generation, evidence)
            VALUES (?, ?, ?, 'coding', ?, ?)`, [randomUUID(), projectId, item.run_id, item.generation - 1,
            JSON.stringify({ mode: 'live', outcome: 'requeued', reason: 'legacy_source_policy_denied', detailsUnavailable: true, codingVersion })]);
          await appendEvent(connection, projectId, item.run_id, 'stage.requeued', { stage: item.stage, reason: 'coding_policy_updated', policyVersion: codingVersion });
        }
        if (item.reason === 'scope_changed') await appendEvent(connection, projectId, item.run_id, 'stage.requeued', {
          stage: item.stage, reason: 'internal_scope_retry',
        });
        if (item.reason === 'pr_review_source_missing') await appendEvent(connection, projectId, item.run_id, 'stage.requeued', {
          stage: item.stage, reason: 'observation_review_input_fixed', generation: item.generation,
        });
        if ((item.reason === 'lease_lost' || item.reason === 'pr_review_source_changed') && item.stage === 'observing') await appendEvent(connection, projectId, item.run_id, 'stage.requeued', {
          stage: item.stage, reason: 'observation_review_stage_fixed', generation: item.generation,
        });
        if (item.reason === 'invalid_executor_job_step' && item.stage === 'planning') await appendEvent(connection, projectId, item.run_id, 'stage.requeued', {
          stage: item.stage, reason: 'resolution_step_key_fixed', generation: item.generation,
        });
        if (item.reason === 'browser_verification_missing' && item.stage === 'publishing') await appendEvent(connection, projectId, item.run_id, 'stage.requeued', {
          stage: item.stage, reason: 'browser_receipt_order_fixed', generation: item.generation,
        });
        if (item.reason === 'plan_author_invalid') {
          const [saved] = await rows<{ data: DeliveryData }>(connection, 'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
          const held = await rows<{ resource: string }>(connection, 'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
          if (!saved?.data.scope?.length || saved.data.scope.some(resource => !held.some(owner => owner.resource === resource))) continue;
          await appendEvent(connection, projectId, item.run_id, 'stage.requeued', { stage: item.stage, reason: 'refined_acceptance_plan_reused',
            generation: item.generation, policyVersion: 'archived_profile_plan_v1_v2' });
        }
        if (item.reason === 'live_review_gate_denied' || item.reason === 'issue_resolution_not_verified') {
          const [saved] = await rows<{ data: DeliveryData }>(connection, 'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
          const data = saved?.data;
          if (data?.mode !== 'live' || data.requirementDecision?.outcome !== 'compatible_subset' || !data.scope?.length
            || !data.verification?.passed || data.verification.digest !== data.artifactDigest || !data.edits?.length) continue;
          const held = await rows<{ resource: string }>(connection, 'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
          if (data.scope.some(resource => !held.some(owner => owner.resource === resource))) continue;
          if (item.reason === 'issue_resolution_not_verified') {
            const previous = data.issueResolution;
            if (!previous || previous.historical || previous.verified || previous.evidence) continue;
            await execute(connection, "UPDATE delivery_runs SET data = JSON_REMOVE(data, '$.issueResolution') WHERE project_id = ? AND run_id = ?", [projectId, item.run_id]);
          } else if (data.issueResolution) continue;
          await appendEvent(connection, projectId, item.run_id, 'stage.requeued', { stage: item.stage, reason: 'review_endpoint_evidence_added',
            generation: item.generation, policyVersion: 'issue_compatible_change_v3' });
        }
        if (item.reason === 'issue_compatibility_uncertain' || item.reason === 'requirement_analysis_invalid') {
          const [saved] = await rows<{ data: DeliveryData }>(connection,
            'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
          const scope = saved?.data.scope;
          if (item.reason === 'issue_compatibility_uncertain' && saved?.data.requirementDecision?.policy === 'issue_compatibility_v6') {
            const recheck = saved.data.requirementRecheck;
            const decisionId = saved.data.requirementDecision.decisionId;
            if (!recheck || recheck.refine || !scope?.length || !decisionId) continue;
            const owners = await scopeOwners(connection, projectId, scope);
            if (owners.some(owner => owner.run_id !== item.run_id)) continue;
            for (const resource of scope.filter(resource => !owners.some(owner => owner.resource === resource)).sort()) {
              await execute(connection, 'INSERT INTO scope_claims(project_id, resource, run_id) VALUES (?, ?, ?)', [projectId, resource, item.run_id]);
            }
            await execute(connection, "UPDATE delivery_runs SET data = JSON_SET(data, '$.requirementRecheck.refine', CAST('true' AS JSON)) WHERE project_id = ? AND run_id = ?", [projectId, item.run_id]);
            await appendEvent(connection, projectId, item.run_id, 'stage.requeued', { stage: item.stage, reason: 'requirement_evidence_refinement',
              generation: item.generation, decisionId });
          } else if (item.reason === 'requirement_analysis_invalid' && item.attempt_count === 1 && scope?.length && !saved?.data.requirementDecision) {
            const held = await rows<{ resource: string }>(connection, 'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
            if (scope.some(resource => !held.some(owner => owner.resource === resource))) continue;
            await appendEvent(connection, projectId, item.run_id, 'stage.requeued', {
              stage: item.stage, reason: 'requirement_citation_repair', generation: item.generation,
            });
          } else {
            if (!saved?.data.requirementDecision || saved.data.requirementDecision.projection || !scope?.length) continue;
            const owners = await scopeOwners(connection, projectId, scope);
            if (owners.some(owner => owner.run_id !== item.run_id)) continue;
            for (const resource of scope.filter(resource => !owners.some(owner => owner.resource === resource)).sort()) {
              await execute(connection, 'INSERT INTO scope_claims(project_id, resource, run_id) VALUES (?, ?, ?)', [projectId, resource, item.run_id]);
            }
            await appendEvent(connection, projectId, item.run_id, 'stage.requeued', {
              stage: item.stage, reason: 'issue_compatibility_evidence_upgraded',
              ...(saved.data.requirementDecision.decisionId ? { decisionId: saved.data.requirementDecision.decisionId } : {}),
              policyVersion: 'independent_draft_v1', generation: item.generation,
            });
          }
        }
        if (item.reason === 'live_plan_gate_denied') {
          const [previous] = await rows<{ evidence: { planVersion?: string; outcome?: string; policy?: string; counterexampleEligible?: boolean } }>(connection,
            "SELECT evidence FROM stage_evidence WHERE project_id = ? AND run_id = ? AND stage = 'planning' AND generation = ?",
            [projectId, item.run_id, item.generation - 1]);
          const compatiblePlanUpgrade = previous?.evidence.policy === 'issue_compatible_plan_v1' ? 'issue_compatible_plan_v2'
            : previous?.evidence.policy === 'issue_compatible_plan_v2' ? 'issue_compatible_plan_v3' : null;
          const counterexample = previous?.evidence.counterexampleEligible === true
            || previous?.evidence.planVersion === 'general_plan_v5' && previous.evidence.policy === 'general_configured_plan_v3';
          if (previous?.evidence.outcome !== 'wait'
            || (!counterexample && !compatiblePlanUpgrade && !supersededPlanVersions.includes(previous.evidence.planVersion ?? null)
              && !['general_plan_v3', 'general_plan_v4', 'general_plan_v5'].includes(previous.evidence.planVersion ?? ''))) continue;
          if (counterexample || compatiblePlanUpgrade || ['general_plan_v4', 'general_plan_v5'].includes(previous.evidence.planVersion ?? '')) {
            const [source] = await rows<{ title: string; data: DeliveryData }>(connection, `SELECT u.title, d.data FROM unit_runs r
              JOIN change_units u ON u.project_id = r.project_id AND u.id = r.unit_id
              JOIN delivery_runs d ON d.project_id = r.project_id AND d.run_id = r.id
              WHERE r.project_id = ? AND r.id = ?`, [projectId, item.run_id]);
            if (!source?.data.plan || compatiblePlanUpgrade && (!source.data.requirementDecision || !source.data.baseline?.reproduced)) continue;
            if (previous.evidence.planVersion === 'general_plan_v4' && !/\b(?:GET|POST|PUT|PATCH|DELETE)\s+\//i.test(source.title)
              && !/`[a-zA-Z_][a-zA-Z0-9_]*`/.test(source.data.plan)) continue;
            const owned = await rows<{ resource: string }>(connection,
              'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
            if (!source.data.scope?.length || source.data.scope.some(resource => !owned.some(scope => scope.resource === resource))) continue;
          }
          await appendEvent(connection, projectId, item.run_id, 'stage.requeued', {
            stage: item.stage, generation: item.generation, reason: counterexample ? 'plan_counterexample_scheduled' : 'plan_policy_updated',
            previousPlanVersion: previous.evidence.planVersion ?? 'legacy',
            planVersion: previous.evidence.planVersion?.startsWith('general') ? generalPlanVersion : planVersion,
            ...(compatiblePlanUpgrade ? { policyVersion: compatiblePlanUpgrade } : {}),
          });
        }
        if (item.reason === 'workflow_audit_denied' || item.reason === 'grant_changed') {
          const [saved] = await rows<{ config: ExecutionConfig; data: DeliveryData }>(connection,
            'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
          const policy = saved?.data.configuration;
          if (saved?.config.mode !== 'live' || policy?.revisions.workflow.source !== 'project'
            || !policy.values.workflow.release || policy.values.workflow.delivery !== 'github' || saved.data.workflowReleaseBinding
            || !saved.data.integration?.mergeSha || saved.data.release) continue;
          const held = await rows<{ resource: string }>(connection,
            'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, item.run_id]);
          if (!saved.data.scope?.length || saved.data.scope.some(scope => !held.some(row => row.resource === scope))) continue;
          const [authorized] = await rows(connection, `SELECT a.run_id FROM external_actions a JOIN followup_actions m
            ON m.project_id = a.project_id AND m.run_id = a.run_id AND m.kind = 'merge' AND m.status = 'confirmed' AND m.ref = ?
            WHERE a.project_id = ? AND a.run_id = ? AND a.status = 'confirmed' AND a.authorization_revoked_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM followup_actions f WHERE f.run_id = a.run_id AND f.kind IN ('release_tag', 'release'))`,
          [saved.data.integration.mergeSha, projectId, item.run_id]);
          if (!authorized) continue;
          await appendEvent(connection, projectId, item.run_id, 'stage.requeued', {
            stage: item.stage, reason: item.reason === 'grant_changed' ? 'release_grant_encoding_fixed' : 'release_audit_evidence_upgraded',
            policyVersion: 'release_evidence_v2', generation: item.generation,
          });
        }
        await execute(connection, "UPDATE work_items SET status = 'queued', reason = NULL, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?", [item.id]);
        await execute(connection, "UPDATE unit_runs SET status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6) WHERE id = ?", [item.run_id]);
        await schedule(connection, item);
      }
      const exhaustedPlans = await rows<WorkRow & { denial_generation: number; denial: Record<string, unknown>; data: DeliveryData }>(connection, `SELECT w.*,
          denial.generation AS denial_generation, denial.evidence AS denial, d.data
        FROM work_items w JOIN unit_runs r ON r.project_id = w.project_id AND r.id = w.run_id
          AND r.stage = w.stage AND r.status = w.status AND r.reason = w.reason
        JOIN delivery_runs d ON d.project_id = w.project_id AND d.run_id = w.run_id
        JOIN stage_evidence latest ON latest.project_id = w.project_id AND latest.run_id = w.run_id
          AND latest.stage = w.stage AND latest.generation = w.generation - 1
        JOIN stage_evidence denial ON denial.project_id = w.project_id AND denial.run_id = w.run_id AND denial.stage = w.stage
          AND denial.generation = IF(w.reason = 'live_plan_gate_denied', latest.generation, latest.evidence->>'$.rejectionGeneration')
        JOIN decision_journal j ON j.project_id = w.project_id AND j.id = denial.evidence->>'$.decisionId' AND j.status = 'completed'
        WHERE w.project_id = ? AND w.stage = 'planning' AND w.status = 'waiting_model_capacity' AND w.next_attempt_at <= UTC_TIMESTAMP(6)
          AND w.reason IN ('live_plan_gate_denied', 'live_plan_counterexample_unverified')
          AND w.active_attempt_id IS NULL AND w.lease_owner IS NULL AND w.lease_expires_at IS NULL
          AND d.config->>'$.mode' = 'live' AND d.data->>'$.configuration.values.workflow.delivery' IN ('internal', 'github')
          AND d.data->'$.planRejection' IS NULL
          AND denial.evidence->>'$.reason' = 'live_plan_gate_denied' AND denial.evidence->>'$.disposition' = 'rejected'
          AND (latest.evidence->>'$.policy' = ? OR (latest.evidence->>'$.resolveAfterPlanRecovery' = 'true'
            AND (w.reason = 'live_plan_counterexample_unverified' OR w.attempt_count > 3
              OR COALESCE(latest.evidence->>'$.counterexampleEligible', 'false') <> 'true')))
          AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = w.project_id AND a.run_id = w.run_id)
          AND NOT EXISTS (SELECT 1 FROM github_issue_resolution_actions a WHERE a.project_id = w.project_id AND a.run_id = w.run_id)
        ORDER BY w.next_attempt_at, w.id LIMIT 20`, [projectId, planCounterexamplePolicy]);
      for (const item of exhaustedPlans) {
        const [run] = await rows<{ status: string; stage: Stage; reason: string }>(connection,
          'SELECT status, stage, reason FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [projectId, item.run_id]);
        if (run?.status !== item.status || run.stage !== item.stage || run.reason !== item.reason) continue;
        const answers = item.denial.answers as DecisionModelResponse['answers'];
        const thresholds = item.denial.thresholds as { matches?: unknown; dangerous?: unknown } | undefined;
        const matches = answers?.matches?.noul, dangerous = answers?.dangerous?.noul;
        const matchesMin = thresholds?.matches, dangerousMax = thresholds?.dangerous;
        if (typeof matches !== 'number' || typeof dangerous !== 'number' || typeof matchesMin !== 'number' || typeof dangerousMax !== 'number'
          || typeof item.denial.decisionId !== 'string') continue;
        const blockedBy: ('matches' | 'dangerous')[] = [];
        if (matches < matchesMin) blockedBy.push('matches');
        if (dangerous > dangerousMax) blockedBy.push('dangerous');
        if (!blockedBy.length) continue;
        const updated = await execute(connection, `UPDATE work_items SET status = 'queued', reason = NULL, next_attempt_at = UTC_TIMESTAMP(6)
          WHERE project_id = ? AND id = ? AND stage = 'planning' AND status = ? AND reason = ? AND generation = ?
            AND active_attempt_id IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL`,
        [projectId, item.id, item.status, item.reason, item.generation]);
        if (updated.affectedRows !== 1) continue;
        const rejection = { generation: item.denial_generation, decisionId: item.denial.decisionId, blockedBy,
          matches, matchesMin, dangerous, dangerousMax, reproduced: item.data.baseline?.reproduced === true };
        await execute(connection, "UPDATE delivery_runs SET data = JSON_SET(data, '$.planRejection', CAST(? AS JSON)) WHERE project_id = ? AND run_id = ?",
          [JSON.stringify(rejection), projectId, item.run_id]);
        await execute(connection, "UPDATE unit_runs SET status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6) WHERE project_id = ? AND id = ?",
          [projectId, item.run_id]);
        await appendEvent(connection, projectId, item.run_id, 'stage.requeued', { stage: item.stage, workItemId: item.id,
          reason: 'plan_rejection_finalizing', decisionId: rejection.decisionId, generation: item.generation });
        await schedule(connection, item);
      }
    });
  }
  async renew(claim: Claim): Promise<boolean> {
    return transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) return false;
      await execute(connection, 'UPDATE work_items SET lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 SECOND) WHERE id = ?', [claim.workItemId]);
      return true;
    });
  }
  async freeze(claim: Claim, config: ExecutionConfig, data: DeliveryData): Promise<boolean> {
    return transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) return false;
      const [current] = await rows<{ revision: number; enabled: number }>(connection,
        'SELECT revision,enabled FROM project_execution WHERE project_id = ? FOR SHARE', [claim.projectId]);
      if (!current?.enabled || current.revision !== config.revision) throw new DomainError('configuration_changed_reload', 409);
      await rows(connection, "SELECT revision FROM system_configs WHERE scope_type = 'system' OR (scope_type = 'project' AND scope_id = ?) ORDER BY scope_type,scope_id,config_key FOR SHARE", [claim.projectId]);
      const effective = await resolveConfiguration(connection, claim.projectId);
      if (!data.configuration || effective.digest !== data.configuration.digest) throw new DomainError('configuration_changed_reload', 409);
      const [profile] = await rows<{ profile: RepositoryProfile }>(connection,
        'SELECT profile FROM repository_profiles WHERE project_id = ? FOR SHARE', [claim.projectId]);
      if (profile && onboardingDigest(profile.profile) !== onboardingDigest(data.profile)) throw new DomainError('configuration_changed_reload', 409);
      const routes = await rows<ModelRoute>(connection, `SELECT ${routeColumns} FROM model_routes ORDER BY id FOR SHARE`);
      if (data.routes?.some(route => !routes.some(current => current.id === route.id && onboardingDigest(current) === onboardingDigest(route)))) {
        throw new DomainError('configuration_changed_reload', 409);
      }
      await execute(connection, 'INSERT INTO delivery_runs(project_id,run_id,config,data) VALUES (?,?,?,?)',
        [claim.projectId, claim.runId, JSON.stringify(config), JSON.stringify(data)]);
      await appendEvent(connection, claim.projectId, claim.runId, 'stage.progress',
        { stage: claim.stage, outcome: 'configuration_frozen', configurationDigest: effective.digest, revisions: effective.revisions });
      return true;
    });
  }
  async start(claim: Claim, config: ExecutionConfig, scope: string[], data: DeliveryData): Promise<boolean> {
    return transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) return false;
      const [current] = await rows<{ revision: number; enabled: number }>(connection, 'SELECT revision, enabled FROM project_execution WHERE project_id = ?', [claim.projectId]);
      const [saved] = await rows<{ data: DeliveryData }>(connection, 'SELECT data FROM delivery_runs WHERE run_id = ?', [claim.runId]);
      if (!current?.enabled || (!saved && current.revision !== config.revision)) return false;
      const scopeChanged = saved?.data.scope && JSON.stringify(saved.data.scope.slice().sort()) !== JSON.stringify(scope.slice().sort());
      if (scopeChanged) {
        if (claim.stage !== 'relations' || saved.data.configuration?.values.workflow?.delivery !== 'internal'
          || scope.length !== 1 || scope[0] !== `internal:${claim.runId}`) throw new DomainError('scope_changed', 409);
        const [state] = await rows<{ held: number | string; written: number | string }>(connection, `SELECT
          EXISTS(SELECT 1 FROM scope_claims WHERE project_id = ? AND run_id = ?) AS held,
          EXISTS(SELECT 1 FROM external_actions WHERE project_id = ? AND run_id = ?) AS written`,
        [claim.projectId, claim.runId, claim.projectId, claim.runId]);
        if (!state || Number(state.held) !== 0 || Number(state.written) !== 0) throw new DomainError('scope_changed', 409);
        await appendEvent(connection, claim.projectId, claim.runId, 'stage.progress', { stage: claim.stage, outcome: 'internal_scope_assigned' });
      }
      if (saved && (!saved.data.scope || scopeChanged)) await execute(connection, 'UPDATE delivery_runs SET data = ? WHERE project_id = ? AND run_id = ?',
        [JSON.stringify({ ...data, scope }), claim.projectId, claim.runId]);
      // Persist the assessed relationship while waiting for a scope, so queue
      // retries do not repeatedly spend tokens on the same immutable inputs.
      await execute(connection, `INSERT INTO delivery_runs(project_id, run_id, config, data) VALUES (?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE run_id = run_id`, [claim.projectId, claim.runId, JSON.stringify(config), JSON.stringify({ ...data, scope })]);
      // Same-project short transaction serializes acquisition; failed/cancelled
      // runs release their scopes, open PRs retain them until observed closed.
      await execute(connection, `DELETE s FROM scope_claims s JOIN unit_runs r ON r.id = s.run_id
        LEFT JOIN external_actions a ON a.run_id = r.id WHERE s.project_id = ?
        AND r.status IN ('failed', 'cancelled') AND a.run_id IS NULL`, [claim.projectId]);
      const owners = await scopeOwners(connection, claim.projectId, scope);
      if (owners.some(owner => owner.run_id !== claim.runId)) return false;
      for (const resource of [...scope].sort()) await execute(connection,
        'INSERT IGNORE INTO scope_claims(project_id, resource, run_id) VALUES (?, ?, ?)', [claim.projectId, resource, claim.runId]);
      await execute(connection, `UPDATE change_units u JOIN unit_runs r ON r.unit_id = u.id
        SET u.relation_status = 'assessed' WHERE r.id = ?`, [claim.runId]);
      return true;
    });
  }
  async advance(claim: Claim, next: Stage | null, data: DeliveryData, evidence: Record<string, unknown>,
    snapshot?: Snapshot): Promise<boolean> {
    return transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) return false;
      if (evidence.notification && data.planRejection) {
        const rejection = data.planRejection;
        const [saved] = await rows<{ data: DeliveryData }>(connection, 'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
        const [comment] = await rows<{ ref: string | null }>(connection, 'SELECT ref FROM github_issue_plan_comments WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
        const [closureReceipt] = await rows<{ ref: string | null }>(connection, 'SELECT ref FROM github_issue_plan_closures WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
        if (!rejection.notification || !saved?.data.planRejection || next || claim.stage !== rejectionStage(rejection)
          || evidence.outcome !== rejectionOutcome(rejection)) throw new Error('issue_plan_rejection_missing');
        const { notification, commentUrl, closure, issueUrl, ...binding } = rejection;
        if (decisionDigest(binding) !== decisionDigest(saved.data.planRejection)
          || (notification === 'posted' ? !commentUrl || comment?.ref !== commentUrl || !closure : Boolean(comment || commentUrl || closure))
          || (closure === 'not_planned' ? !issueUrl || closureReceipt?.ref !== issueUrl : Boolean(issueUrl || closureReceipt))) throw new Error('issue_plan_comment_receipt_changed');
      } else if (evidence.outcome === 'issue_plan_declined' || evidence.outcome === 'issue_unverified_declined') throw new Error('issue_plan_rejection_missing');
      if (evidence.outcome === 'issue_resolved_on_main') {
        const resolution = data.issueResolution;
        if (next || claim.stage !== (resolution?.afterDelivery ? 'observing' : resolution?.historical ? 'planning' : 'verification')
          || !resolution?.verified || !resolution.commentUrl || !resolution.issueUrl) throw new Error('issue_resolution_receipt_missing');
        const receipts = await rows<{ kind: string; ref: string }>(connection, `SELECT kind, ref FROM github_issue_resolution_actions
          WHERE project_id = ? AND run_id = ? AND issue_number = ? AND source_digest = ? AND ref IS NOT NULL`,
        [claim.projectId, claim.runId, resolution.issueNumber, resolution.sourceDigest]);
        if (!receipts.some(receipt => receipt.kind === 'comment' && receipt.ref === resolution.commentUrl)
          || !receipts.some(receipt => receipt.kind === 'close' && receipt.ref === resolution.issueUrl)) throw new Error('issue_resolution_receipt_missing');
      }
      if (evidence.outcome === 'issue_already_satisfied_on_main') {
        const resolution = data.issueResolution;
        if (next || claim.stage !== 'planning' || !resolution?.historical || !resolution.satisfied
          || !resolution.commentUrl || !resolution.issueUrl) throw new Error('issue_resolution_receipt_missing');
        const receipts = await rows<{ kind: string; ref: string }>(connection, `SELECT kind, ref FROM github_issue_resolution_actions
          WHERE project_id = ? AND run_id = ? AND issue_number = ? AND source_digest = ? AND ref IS NOT NULL`,
          [claim.projectId, claim.runId, resolution.issueNumber, resolution.sourceDigest]);
        if (!receipts.some(receipt => receipt.kind === 'comment' && receipt.ref === resolution.commentUrl)
          || !receipts.some(receipt => receipt.kind === 'close' && receipt.ref === resolution.issueUrl)) throw new Error('issue_resolution_receipt_missing');
      }
      const isPullClosure = evidence.outcome === 'pr_declined_closed' || evidence.outcome === 'pr_reviewed_draft_closed';
      if (evidence.closeout || isPullClosure) {
        const closeout = data.declinedPullCloseout;
        const [saved] = await rows<{ data: DeliveryData }>(connection, 'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
        if (next || claim.stage !== 'pr_review' || !closeout?.status || !saved?.data.declinedPullCloseout) throw new Error('pr_decline_receipt_changed');
        const { status, commentUrl, closeUrl, ...binding } = closeout;
        const receipts = await rows<{ kind: string; ref: string | null }>(connection, `SELECT kind, ref FROM github_declined_pull_actions
          WHERE project_id = ? AND run_id = ? AND pull_number = ? AND source_digest = ?`, [claim.projectId, claim.runId, closeout.pullNumber, closeout.sourceDigest]);
        const reviewedDraft = closeout.disposition === 'reviewed_draft';
        const expected = reviewedDraft ? status === 'closed' ? 'pr_reviewed_draft_closed' : 'pr_reviewed'
          : status === 'closed' ? 'pr_declined_closed' : 'pr_intake_denied';
        if (decisionDigest(binding) !== decisionDigest(saved.data.declinedPullCloseout)
          || receipts.find(item => item.kind === 'comment')?.ref !== commentUrl
          || receipts.find(item => item.kind === 'close')?.ref !== closeUrl
          || evidence.outcome !== expected || (status === 'closed' ? !commentUrl || !closeUrl : Boolean(closeUrl))) {
          throw new Error('pr_decline_receipt_changed');
        }
      }
      if (snapshot) await persistSnapshot(connection, claim, data, snapshot);
      await execute(connection, 'UPDATE delivery_runs SET data = ? WHERE project_id = ? AND run_id = ?', [JSON.stringify(data), claim.projectId, claim.runId]);
      await execute(connection, `INSERT INTO stage_evidence(id, project_id, run_id, stage, generation, evidence)
        VALUES (?, ?, ?, ?, ?, ?)`, [randomUUID(), claim.projectId, claim.runId, claim.stage, claim.generation, JSON.stringify(evidence)]);
      await execute(connection, `UPDATE work_items SET status = 'succeeded', reason = NULL,
        lease_owner = NULL, lease_expires_at = NULL, active_attempt_id = NULL WHERE id = ?`, [claim.workItemId]);
      await execute(connection, "UPDATE attempts SET status = 'succeeded', ended_at = UTC_TIMESTAMP(6) WHERE id = ?", [claim.attemptId]);
      if (next) {
        // work_items is UNIQUE(run_id, stage). A repair re-enters an earlier
        // stage, so reactivate that row at a fresh generation instead of
        // inserting a duplicate; prior attempts and evidence stay intact.
        const [existing] = await rows<WorkRow>(connection, 'SELECT * FROM work_items WHERE run_id = ? AND stage = ?', [claim.runId, next]);
        if (existing) {
          await execute(connection, `UPDATE work_items SET status = 'queued', reason = NULL, generation = generation + 1,
            lease_owner = NULL, lease_expires_at = NULL, active_attempt_id = NULL, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?`, [existing.id]);
          const [work] = await rows<WorkRow>(connection, 'SELECT * FROM work_items WHERE id = ?', [existing.id]);
          await schedule(connection, work!);
        } else {
          const id = randomUUID();
          await execute(connection, "INSERT INTO work_items(id, project_id, run_id, stage, status) VALUES (?, ?, ?, ?, 'queued')", [id, claim.projectId, claim.runId, next]);
          const [work] = await rows<WorkRow>(connection, 'SELECT * FROM work_items WHERE id = ?', [id]);
          await schedule(connection, work!);
        }
      }
      const terminal = evidence.outcome === 'internally_verified' || evidence.outcome === 'issue_resolved_on_main' || evidence.outcome === 'issue_already_satisfied_on_main' || evidence.outcome === 'issue_plan_declined'
        || claim.stage === 'relations' && evidence.outcome === 'issue_intake_denied'
        || evidence.outcome === 'issue_contract_preserved' || evidence.outcome === 'issue_unverified_declined'
        || claim.stage === 'pr_review' && (isPullClosure || evidence.outcome === 'pr_intake_denied') ? String(evidence.outcome) : null;
      if (!next && terminal !== null) {
        await execute(connection, 'DELETE FROM scope_claims WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      }
      const outcome = terminal ?? (claim.stage === 'pr_review' ? 'pr_reviewed'
        : data.release ? 'released' : data.integration?.merged ? 'merged' : data.mode === 'live' ? (evidence.outcome === 'pr_created_without_ci' ? 'pr_created_without_ci' : 'live_pr_verified') : 'mock_pr_verified');
      await execute(connection, 'UPDATE unit_runs SET stage = ?, status = ?, reason = ?, updated_at = UTC_TIMESTAMP(6) WHERE id = ?',
        [next ?? claim.stage, next ? 'queued' : 'succeeded', next ? null : outcome, claim.runId]);
      await appendEvent(connection, claim.projectId, claim.runId, 'stage.completed', { workItemId: claim.workItemId, stage: claim.stage,
        ...(data.planRejection?.notification ? { reason: outcome, ...('decisionId' in data.planRejection ? { decisionId: data.planRejection.decisionId } : {}),
          disposition: data.planRejection.kind ?? 'plan', closure: data.planRejection.closure ?? null } : {}) });
      return true;
    });
  }
  // Bounded self-repair: a failed verification or source-policy denial returns
  // the run to coding with the failure evidence, reusing the original scope.
  // Never resamples an unchanged gate input; never steals a released scope.
  async repair(claim: Claim, reason: string, evidence: Record<string, unknown>, maxRepairs = 2): Promise<boolean> {
    return transaction(this.pool, async connection => {
      const work = await validClaim(connection, claim);
      if (!work) return false;
      const [saved] = await rows<{ data: DeliveryData }>(connection, 'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      const data = saved?.data ?? {};
      const repairCount = data.repairCount ?? 0;
      if (repairCount >= maxRepairs) return false;
      const held = await rows<{ resource: string }>(connection, 'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      if (!data.scope?.length || data.scope.some(scope => !held.some(row => row.resource === scope))) return false;
      const [coding] = await rows<WorkRow>(connection, "SELECT * FROM work_items WHERE run_id = ? AND stage = 'coding'", [claim.runId]);
      if (!coding) return false;
      const [priorEvidence] = await rows(connection, 'SELECT id FROM stage_evidence WHERE run_id = ? AND stage = ? AND generation = ?',
        [claim.runId, claim.stage, claim.generation]);
      if (!priorEvidence) await execute(connection, `INSERT INTO stage_evidence(id, project_id, run_id, stage, generation, evidence)
        VALUES (?, ?, ?, ?, ?, ?)`, [randomUUID(), claim.projectId, claim.runId, claim.stage, claim.generation, JSON.stringify({ ...evidence, outcome: 'repair_scheduled', reason })]);
      await execute(connection, "UPDATE attempts SET status = 'abandoned', ended_at = UTC_TIMESTAMP(6) WHERE id = ?", [claim.attemptId]);
      const nextData: DeliveryData = { ...data, repairCount: repairCount + 1,
        repairContext: [...(data.repairContext ?? []), { reason, stage: claim.stage, excerpt: String(evidence.excerpt ?? '').slice(0, 2000), digest: String(evidence.digest ?? '') }] };
      await execute(connection, 'UPDATE delivery_runs SET data = ? WHERE project_id = ? AND run_id = ?', [JSON.stringify(nextData), claim.projectId, claim.runId]);
      // Reactivate coding at a fresh generation. If the current stage IS coding
      // (policy denial), this same row transitions running -> queued.
      await execute(connection, `UPDATE work_items SET status = 'queued', reason = NULL, generation = generation + 1,
        lease_owner = NULL, lease_expires_at = NULL, active_attempt_id = NULL, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?`, [coding.id]);
      const [reactivated] = await rows<WorkRow>(connection, 'SELECT * FROM work_items WHERE id = ?', [coding.id]);
      await schedule(connection, reactivated!);
      if (coding.id !== claim.workItemId) await execute(connection, `UPDATE work_items SET status = 'failed', reason = ?, generation = generation + 1,
        lease_owner = NULL, lease_expires_at = NULL, active_attempt_id = NULL, next_attempt_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 20 SECOND) WHERE id = ?`,
        [reason, claim.workItemId]);
      await execute(connection, "UPDATE unit_runs SET stage = 'coding', status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6) WHERE id = ?", [claim.runId]);
      await appendEvent(connection, claim.projectId, claim.runId, 'stage.repair_scheduled', { reason, stage: claim.stage, targetStage: 'coding', repairCount: repairCount + 1 });
      return true;
    });
  }
  // Bounded mainline replan: when the base branch advances before any external
  // write, the frozen snapshot/acceptance/plan are stale. Re-enter planning at a
  // fresh generation to re-snapshot and re-verify against the new base. Keeps the
  // intake decision, scope and frozen configuration; never resamples an unchanged
  // gate (the base changed), never steals a released scope, and never resets a run
  // that already has an external action journal (a live PR needs operator reconciliation).
  async replan(claim: Claim, reason: string, evidence: Record<string, unknown>, maxReplans = 1): Promise<boolean> {
    return transaction(this.pool, async connection => {
      const work = await validClaim(connection, claim);
      if (!work) return false;
      const [saved] = await rows<{ data: DeliveryData }>(connection, 'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      const data = saved?.data ?? {};
      const replanCount = data.replanCount ?? 0;
      if (replanCount >= maxReplans) return false;
      const [action] = await rows(connection, 'SELECT run_id FROM external_actions WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      if (action) return false;
      const held = await rows<{ resource: string }>(connection, 'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      if (!data.scope?.length || data.scope.some(scope => !held.some(row => row.resource === scope))) return false;
      const [planning] = await rows<WorkRow>(connection, "SELECT * FROM work_items WHERE run_id = ? AND stage = 'planning'", [claim.runId]);
      if (!planning) return false;
      const [priorEvidence] = await rows(connection, 'SELECT id FROM stage_evidence WHERE run_id = ? AND stage = ? AND generation = ?',
        [claim.runId, claim.stage, claim.generation]);
      if (!priorEvidence) await execute(connection, `INSERT INTO stage_evidence(id, project_id, run_id, stage, generation, evidence)
        VALUES (?, ?, ?, ?, ?, ?)`, [randomUUID(), claim.projectId, claim.runId, claim.stage, claim.generation, JSON.stringify({ ...evidence, outcome: 'replan_scheduled', reason })]);
      await execute(connection, "UPDATE attempts SET status = 'abandoned', ended_at = UTC_TIMESTAMP(6) WHERE id = ?", [claim.attemptId]);
      // Drop every base-dependent artifact; planning recomputes them from a fresh
      // snapshot. The intake decision, scope and frozen configuration are retained.
      const nextData: DeliveryData = { ...data, replanCount: replanCount + 1 };
      delete nextData.baseSha; delete nextData.baseTree; delete nextData.snapshotMeta;
      delete nextData.repositoryArtifact; delete nextData.repositoryFileModes;
      delete nextData.plan; delete nextData.plannedPaths; delete nextData.planAuthor; delete nextData.planDecision;
      delete nextData.planCorrection;
      delete nextData.requirementDecision; delete nextData.requirementAnalysis; delete nextData.effectiveIssue;
      delete nextData.acceptance; delete nextData.baseline; delete nextData.isolation;
      delete nextData.edits; delete nextData.artifactDigest; delete nextData.harness;
      delete nextData.verification; delete nextData.reviewDecision; delete nextData.actualRoute; delete nextData.routeHistory;
      delete nextData.workflowAudits; delete nextData.workflowMergeBinding; delete nextData.pendingWorkflowAudit;
      delete nextData.repairCount; delete nextData.repairContext; delete nextData.prTitle;
      delete nextData.grantDigest; delete nextData.headSha; delete nextData.prNumber; delete nextData.prUrl;
      delete nextData.checks; delete nextData.integration;
      await execute(connection, 'UPDATE delivery_runs SET data = ? WHERE project_id = ? AND run_id = ?', [JSON.stringify(nextData), claim.projectId, claim.runId]);
      await execute(connection, 'DELETE FROM snapshot_files WHERE run_id = ?', [claim.runId]);
      await execute(connection, `UPDATE work_items SET status = 'queued', reason = NULL, generation = generation + 1,
        lease_owner = NULL, lease_expires_at = NULL, active_attempt_id = NULL, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?`, [planning.id]);
      const [reactivated] = await rows<WorkRow>(connection, 'SELECT * FROM work_items WHERE id = ?', [planning.id]);
      await schedule(connection, reactivated!);
      if (planning.id !== claim.workItemId) await execute(connection, `UPDATE work_items SET status = 'failed', reason = ?, generation = generation + 1,
        lease_owner = NULL, lease_expires_at = NULL, active_attempt_id = NULL, next_attempt_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 20 SECOND) WHERE id = ?`,
        [reason, claim.workItemId]);
      await execute(connection, "UPDATE unit_runs SET stage = 'planning', status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6) WHERE id = ?", [claim.runId]);
      await appendEvent(connection, claim.projectId, claim.runId, 'stage.replan_scheduled', { reason, stage: claim.stage, targetStage: 'planning', replanCount: replanCount + 1 });
      return true;
    });
  }
  async followupAction(claim: Claim, kind: Exclude<FollowupKind, ReleaseFollowup | 'pr_receipt'>, grantDigest: string, ref?: string): Promise<void> {
    await transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) throw new DomainError('lease_lost', 409);
      if (claim.stage !== 'observing') throw new DomainError('external_action_stage_denied', 409);
      await assertWriteScope(connection, claim);
      const [published] = await rows(connection, "SELECT run_id FROM external_actions WHERE project_id = ? AND run_id = ? AND status = 'confirmed'", [claim.projectId, claim.runId]);
      if (!published) throw new DomainError('pr_journal_missing', 409);
      const [existing] = await rows<{ grant_digest: string; ref: string | null }>(connection,
        'SELECT grant_digest, ref FROM followup_actions WHERE run_id = ? AND kind = ?', [claim.runId, kind]);
      if (existing && (existing.grant_digest !== grantDigest || (existing.ref && ref && existing.ref !== ref))) throw new Error('grant_changed');
      const [saved] = await rows<{ data: DeliveryData }>(connection, 'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      await execute(connection, `INSERT INTO followup_actions(id, project_id, run_id, kind, grant_digest, status, ref)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE ref = COALESCE(ref, VALUES(ref)),
        status = IF(status = 'confirmed', status, 'unknown'), updated_at = UTC_TIMESTAMP(6)`,
      [randomUUID(), claim.projectId, claim.runId, kind, grantDigest, saved?.data.externalPull && kind === 'merge' ? 'unknown' : 'prepared', ref ?? null]);
    });
  }
  async beginExternalPullReceipt(claim: Claim, grant: string): Promise<boolean> {
    return transaction(this.pool, async connection => {
      if (claim.stage !== 'observing' || !await validClaim(connection, claim)) throw new Error('lease_lost');
      const [saved] = await rows<{ config: ExecutionConfig; data: DeliveryData }>(connection,
        'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      if (!saved?.data.externalPull || !saved.data.integration?.merged || !saved.data.integration.mergeSha
        || !await externalPullAuthority(connection, claim.projectId, saved.config, saved.data)) throw new Error('pr_merge_authority_changed');
      const followups = await rows<{ kind: FollowupKind; status: string; ref: string | null; grant_digest: string }>(connection,
        'SELECT kind, status, ref, grant_digest FROM followup_actions WHERE project_id = ? AND run_id = ? FOR UPDATE', [claim.projectId, claim.runId]);
      const merged = followups.find(action => action.kind === 'merge');
      const prior = followups.find(action => action.kind === 'pr_receipt');
      if (merged?.status !== 'confirmed' || merged.ref !== saved.data.integration.mergeSha) throw new Error('pr_merge_evidence_missing');
      if (saved.data.configuration?.values.workflow?.release) {
        const release = followups.find(action => action.kind === 'release');
        if (!saved.data.release || release?.status !== 'confirmed' || release.ref !== saved.data.release.url) throw new Error('release_receipt_changed');
      }
      if (prior) {
        if (prior.grant_digest !== grant) throw new Error('grant_changed');
        return false;
      }
      await execute(connection, `INSERT INTO followup_actions(id, project_id, run_id, kind, grant_digest, status)
        VALUES (?, ?, ?, 'pr_receipt', ?, 'unknown')`, [randomUUID(), claim.projectId, claim.runId, grant]);
      await appendEvent(connection, claim.projectId, claim.runId, 'stage.progress', { stage: claim.stage, outcome: 'pr_delivery_receipt_started', generation: claim.generation });
      return true;
    });
  }
  async beginReleaseFollowup(claim: Claim, kind: ReleaseFollowup, grantDigest: string, mergeSha: string): Promise<boolean> {
    return transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) throw new DomainError('lease_lost', 409);
      if (claim.stage !== 'observing') throw new DomainError('external_action_stage_denied', 409);
      await assertWriteScope(connection, claim);
      const [saved] = await rows<{ config: ExecutionConfig; data: DeliveryData }>(connection,
        'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      const [published] = await rows(connection, "SELECT run_id FROM external_actions WHERE project_id = ? AND run_id = ? AND status = 'confirmed'", [claim.projectId, claim.runId]);
      const [merged] = await rows(connection, "SELECT run_id FROM followup_actions WHERE project_id = ? AND run_id = ? AND kind = 'merge' AND status = 'confirmed' AND ref = ?",
        [claim.projectId, claim.runId, mergeSha]);
      if (!saved || !published || !merged || saved.config.mode !== 'live' || saved.data.profile?.adapter !== 'general'
        || saved.data.profile.integration.merge !== 'auto' || !saved.data.profile.ci || saved.data.integration?.mergeSha !== mergeSha
        || saved.data.configuration?.revisions.workflow.source !== 'project' || saved.data.configuration.values.workflow.delivery !== 'github'
        || !saved.data.configuration.values.workflow.release || !saved.data.workflowReleaseBinding) throw new DomainError('release_not_authorized', 409);
      if (kind === 'release') {
        const [tag] = await rows(connection, "SELECT run_id FROM followup_actions WHERE project_id = ? AND run_id = ? AND kind = 'release_tag' AND status = 'confirmed' AND ref = ?",
          [claim.projectId, claim.runId, mergeSha]);
        if (!tag) throw new DomainError('release_not_authorized', 409);
      }
      const [existing] = await rows<{ grant_digest: string }>(connection,
        'SELECT grant_digest FROM followup_actions WHERE project_id = ? AND run_id = ? AND kind = ?', [claim.projectId, claim.runId, kind]);
      if (existing) {
        if (existing.grant_digest !== grantDigest) throw new DomainError('grant_changed', 409);
        return false;
      }
      await execute(connection, `INSERT INTO followup_actions(id, project_id, run_id, kind, grant_digest, status)
        VALUES (?, ?, ?, ?, ?, 'unknown')`, [randomUUID(), claim.projectId, claim.runId, kind, grantDigest]);
      await appendEvent(connection, claim.projectId, claim.runId, 'stage.progress', { stage: claim.stage, outcome: 'release_write_started', followupKind: kind, mergeSha,
        attemptId: claim.attemptId, generation: claim.generation });
      return true;
    });
  }
  async confirmFollowup(claim: Claim, kind: FollowupKind, ref: string): Promise<void> {
    await transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) throw new DomainError('lease_lost', 409);
      const [existing] = await rows<{ ref: string | null }>(connection, 'SELECT ref FROM followup_actions WHERE project_id = ? AND run_id = ? AND kind = ?', [claim.projectId, claim.runId, kind]);
      if (!existing) throw new DomainError('followup_journal_missing', 409);
      if (existing.ref && existing.ref !== ref) throw new DomainError('followup_receipt_changed', 409);
      await execute(connection, "UPDATE followup_actions SET status = 'confirmed', ref = ?, updated_at = UTC_TIMESTAMP(6) WHERE run_id = ? AND kind = ?",
        [ref, claim.runId, kind]);
    });
  }
  revokeClosedPullRequest(observation: ClosedPullRequest): Promise<boolean> {
    return revokeClosedPullRequest(this.pool, observation);
  }
  async checkpoint(claim: Claim, data: DeliveryData, snapshot?: Snapshot): Promise<boolean> {
    return transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) return false;
      if (snapshot) await persistSnapshot(connection, claim, data, snapshot);
      await execute(connection, 'UPDATE delivery_runs SET data = ? WHERE project_id = ? AND run_id = ?', [JSON.stringify(data), claim.projectId, claim.runId]);
      await appendEvent(connection, claim.projectId, claim.runId, 'delivery.checkpointed', { stage: claim.stage, attemptId: claim.attemptId, generation: claim.generation });
      return true;
    });
  }
  async confirmedPullRequestReview(claim: Pick<Claim, 'projectId' | 'runId'>): Promise<{
    pullNumber: number; url: string; result: NonNullable<DeliveryData['prReview']>;
  } | null> {
    const [saved] = await rows<{ pullNumber: number; url: string; result: NonNullable<DeliveryData['prReview']> }>(this.pool,
      `SELECT s.pull_number AS pullNumber, s.pr_url AS url, r.review_json AS result
        FROM github_pr_reviews r JOIN github_pr_sources s
          ON s.project_id = r.project_id AND s.pull_number = r.pull_number AND s.source_digest = r.source_digest AND s.run_id = r.run_id
        WHERE r.project_id = ? AND r.run_id = ? AND r.status = 'confirmed'`, [claim.projectId, claim.runId]);
    return saved ?? null;
  }
  async finalizeDeniedPull(projectId: string, runId: string, sourceDigest: string) {
    await transaction(this.pool, async connection => {
      await lockProject(connection, projectId);
      const [run] = await rows<{ status: string; stage: Stage; reason: string }>(connection,
        'SELECT status, stage, reason FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [projectId, runId]);
      if (run?.stage !== 'pr_review' || run.status !== 'waiting_model_capacity' || run.reason !== 'pr_intake_denied') return;
      const [work] = await rows<WorkRow & { lease_expires_at: Date | null }>(connection,
        "SELECT * FROM work_items WHERE project_id = ? AND run_id = ? AND stage = 'pr_review' FOR UPDATE", [projectId, runId]);
      if (work?.status !== run.status || work.reason !== run.reason || work.lease_owner || work.active_attempt_id || work.lease_expires_at) return;
      const [receipt] = await rows<{ decisionId: string }>(connection, `SELECT j.id AS decisionId FROM stage_evidence e
        JOIN decision_journal j ON j.project_id = e.project_id AND j.id = e.evidence->>'$.decision.decisionId'
        JOIN github_pr_sources source ON source.project_id = e.project_id AND source.run_id = e.run_id
        WHERE e.project_id = ? AND e.run_id = ? AND e.stage = 'pr_review' AND e.generation = ?
        AND e.evidence->>'$.reason' = 'pr_intake_denied' AND j.policy = 'pr_intake_v1' AND j.status = 'completed' AND source.source_digest = ?
        AND NOT EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = e.project_id AND a.run_id = e.run_id)`,
      [projectId, runId, work.generation - 1, sourceDigest]);
      if (!receipt) return;
      await execute(connection, "UPDATE work_items SET status = 'succeeded', reason = NULL WHERE id = ?", [work.id]);
      await execute(connection, "UPDATE unit_runs SET status = 'succeeded', updated_at = UTC_TIMESTAMP(6) WHERE project_id = ? AND id = ?", [projectId, runId]);
      await appendEvent(connection, projectId, runId, 'stage.completed', { workItemId: work.id, stage: work.stage, reason: run.reason, decisionId: receipt.decisionId });
    });
  }
  async queueExternalPull(config: ExecutionConfig, runId: string): Promise<void> {
    await transaction(this.pool, async connection => {
      await lockProject(connection, config.projectId);
      const [run] = await rows<{ status: string; stage: Stage; reason: string }>(connection,
        'SELECT status, stage, reason FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [config.projectId, runId]);
      if (run?.stage !== 'pr_review' || run.status !== 'succeeded' || run.reason !== 'pr_reviewed') return;
      const [work] = await rows<WorkRow>(connection, "SELECT * FROM work_items WHERE project_id = ? AND run_id = ? AND stage = 'pr_review' FOR UPDATE", [config.projectId, runId]);
      const [saved] = await rows<{ data: DeliveryData; config: ExecutionConfig }>(connection, 'SELECT data, config FROM delivery_runs WHERE project_id = ? AND run_id = ?', [config.projectId, runId]);
      if (!work || work.status !== 'succeeded' || !saved?.data.prReview || saved.data.prReview.findings.length || saved.data.originalReviewProfile
        || !saved.data.configuration || saved.config.mode !== 'live' || saved.config.repository !== config.repository
        || saved.config.baseBranch !== config.baseBranch || saved.config.githubCredentialId !== config.githubCredentialId) return;
      if (saved.data.originalReviewConfiguration && saved.data.profile?.integration.merge === 'auto' && saved.data.profile.ci) return;
      const policy = await resolveConfiguration(connection, config.projectId);
      if (policy.revisions.workflow.source !== 'project' || policy.values.workflow.delivery !== 'github' || !policy.values.workflow.externalPullRequests) return;
      const [live] = await rows<{ enabled: number; revision: number }>(connection, 'SELECT enabled, revision FROM project_execution WHERE project_id = ? FOR SHARE', [config.projectId]);
      if (!live?.enabled || live.revision !== config.revision || config.executorId !== saved.config.executorId) return;
      const [contract] = await rows<{ profile: RepositoryProfile }>(connection, 'SELECT profile FROM repository_profiles WHERE project_id = ? FOR SHARE', [config.projectId]);
      const profile = contract?.profile;
      if (profile?.adapter !== 'general' || profile.repository !== config.repository || profile.baseBranch !== config.baseBranch
        || profile.integration.merge !== 'auto' || profile.integration.method !== 'squash' || !profile.ci?.jobs.length || saved.data.externalPull) return;
      const originalReviewConfiguration = saved.data.originalReviewConfiguration ?? saved.data.configuration;
      const data = { ...saved.data, originalReviewConfiguration, originalReviewProfile: saved.data.profile ?? profile,
        profile, profileDigest: digest(profile),
        configuration: policy, routes: await rows<ModelRoute>(connection, `SELECT ${routeColumns} FROM model_routes WHERE probe_status = 'ready'`) };
      await execute(connection, 'UPDATE delivery_runs SET data = ?, config = ? WHERE project_id = ? AND run_id = ?',
        [JSON.stringify(data), JSON.stringify(config), config.projectId, runId]);
      await execute(connection, "UPDATE work_items SET status = 'queued', reason = NULL, generation = generation + 1, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?", [work.id]);
      await execute(connection, "UPDATE unit_runs SET status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6) WHERE id = ?", [runId]);
      await appendEvent(connection, config.projectId, runId, 'stage.requeued', { stage: 'pr_review', reason: 'external_pr_delivery_enabled', generation: work.generation + 1 });
      await schedule(connection, { ...work, generation: work.generation + 1 });
    });
  }
  async registerExternalPull(claim: Claim, data: DeliveryData): Promise<void> {
    await transaction(this.pool, async connection => {
      if (claim.stage !== 'pr_review' || !await validClaim(connection, claim)) throw new Error('lease_lost');
      const pull = data.externalPull;
      if (!pull || !data.grantDigest || !data.verification?.passed || !data.verification.baselineFailed || !data.acceptance?.tests?.length
        || data.profile?.integration.merge !== 'auto' || data.profile.integration.method !== 'squash' || !data.profile.ci
        || data.prReview?.findings.length !== 0 || data.decision?.allowed !== true) throw new Error('pr_merge_evidence_missing');
      if (!browserVerificationValid(data)) throw new Error('pr_merge_evidence_missing');
      if (data.reviewDecision?.allowed !== true && (data.verification.policy !== verificationPolicy(data.profile)
        || data.verification.digest !== data.artifactDigest || data.verification.image !== data.profile.verification.image
        || data.verification.runs < (data.configuration?.values.workflow.acceptanceRuns ?? 2)
        || !data.verification.policyDigest || !data.verification.regressionDigest
        || data.verification.outputDigests?.length !== data.verification.runs || data.verification.testReceipts?.length !== data.verification.runs)) {
        throw new Error('pr_merge_evidence_missing');
      }
      const [source] = await rows<{ source_digest: string }>(connection, `SELECT source_digest FROM github_pr_sources
        WHERE project_id = ? AND run_id = ? AND pull_number = ? AND head_sha = ? AND base_sha = ? AND pr_url = ?`,
      [claim.projectId, claim.runId, pull.number, pull.headSha, pull.reviewBaseSha ?? pull.baseSha, pull.url]);
      if (source?.source_digest !== pull.sourceDigest) throw new Error('pr_review_revision_changed');
      const [review] = await rows<{ review_json: NonNullable<DeliveryData['prReview']> }>(connection,
        "SELECT review_json FROM github_pr_reviews WHERE project_id = ? AND run_id = ? AND source_digest = ? AND status = 'confirmed'", [claim.projectId, claim.runId, pull.sourceDigest]);
      const { githubReviewUrl: _githubReviewUrl, ...savedReview } = data.prReview;
      if (!review || decisionDigest(review.review_json) !== decisionDigest(savedReview)) throw new Error('pr_merge_evidence_missing');
      const [existing] = await rows<{ grant_digest: string }>(connection, 'SELECT grant_digest FROM external_actions WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      if (existing && existing.grant_digest !== data.grantDigest) throw new Error('grant_changed');
      await execute(connection, 'UPDATE delivery_runs SET data = ? WHERE project_id = ? AND run_id = ?', [JSON.stringify(data), claim.projectId, claim.runId]);
      await assertWriteScope(connection, claim);
      if (existing) return;
      const [other] = await rows(connection, 'SELECT run_id FROM external_actions WHERE project_id = ? AND pr_number = ? AND authorization_revoked_at IS NULL', [claim.projectId, pull.number]);
      if (other) throw new Error('pr_merge_authorization_exists');
      await execute(connection, `INSERT INTO external_actions (run_id, project_id, grant_digest, branch, head_sha, status, pr_number, pr_url)
        VALUES (?, ?, ?, ?, ?, 'confirmed', ?, ?)`, [claim.runId, claim.projectId, data.grantDigest, pull.headRef, pull.headSha, pull.number, pull.url]);
      await appendEvent(connection, claim.projectId, claim.runId, 'stage.progress', { stage: claim.stage, outcome: 'external_pr_verified', generation: claim.generation, pullNumber: pull.number });
    });
  }
  async registerPullSource(claim: Claim, source: { repository: string; pullNumber: number; sourceDigest: string; headSha: string; baseSha: string; prUrl: string }): Promise<void> {
    await transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) throw new Error('lease_lost');
      const [existing] = await rows<{ run_id: string; source_digest: string }>(connection,
        'SELECT run_id, source_digest FROM github_pr_sources WHERE project_id = ? AND pull_number = ? FOR UPDATE', [claim.projectId, source.pullNumber]);
      if (existing) {
        if (existing.run_id !== claim.runId || existing.source_digest !== source.sourceDigest) throw new Error('pr_review_source_changed');
        return;
      }
      await execute(connection, `INSERT INTO github_pr_sources(project_id, repository, pull_number, source_digest, head_sha, base_sha, pr_url, run_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [claim.projectId, source.repository, source.pullNumber, source.sourceDigest, source.headSha, source.baseSha, source.prUrl, claim.runId]);
    });
  }
  async beginPullRequestReview(claim: Claim, input: { pullNumber: number; sourceDigest: string; headSha: string; baseSha: string;
    grantDigest: string; bodyDigest: string; routeId: string; routeRevision: number }): Promise<
      { status: 'started' } | { status: 'unknown' } | { status: 'confirmed'; result: NonNullable<DeliveryData['prReview']> }> {
    return transaction(this.pool, async connection => {
      if (!['pr_review', 'observing'].includes(claim.stage) || !await validClaim(connection, claim)) throw new DomainError('lease_lost', 409);
      const [source] = await rows<{ run_id: string; head_sha: string; base_sha: string }>(connection,
        `SELECT run_id, head_sha, base_sha FROM github_pr_sources
          WHERE project_id = ? AND pull_number = ? AND source_digest = ? FOR UPDATE`,
        [claim.projectId, input.pullNumber, input.sourceDigest]);
      if (!source && claim.stage === 'observing') {
        // Runs published before ledger registration reconcile the frozen publish
        // receipt against the live-verified digest instead of stranding.
        const [saved] = await rows<{ config: ExecutionConfig; data: DeliveryData }>(connection,
          'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ? FOR UPDATE', [claim.projectId, claim.runId]);
        const published = saved?.data;
        if (!saved || published?.prNumber !== input.pullNumber || published?.headSha !== input.headSha
          || published?.baseSha !== input.baseSha || !published?.prUrl || published?.externalPull || published?.integration?.merged) {
          throw new DomainError('pr_review_source_changed', 409);
        }
        await execute(connection, `INSERT INTO github_pr_sources(project_id, repository, pull_number, source_digest, head_sha, base_sha, pr_url, run_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [claim.projectId, saved.config.repository, input.pullNumber, input.sourceDigest,
          input.headSha, input.baseSha, published.prUrl, claim.runId]);
      } else if (!source || source.run_id !== claim.runId || source.head_sha !== input.headSha || source.base_sha !== input.baseSha) {
        throw new DomainError('pr_review_source_changed', 409);
      }
      const [existing] = await rows<{ run_id: string; head_sha: string; grant_digest: string; body_digest: string;
        route_id: string; route_revision: number; status: string; review_json: NonNullable<DeliveryData['prReview']> | null }>(connection,
      `SELECT run_id, head_sha, grant_digest, body_digest, route_id, route_revision, status, review_json
        FROM github_pr_reviews WHERE project_id = ? AND pull_number = ? AND source_digest = ? FOR UPDATE`,
      [claim.projectId, input.pullNumber, input.sourceDigest]);
      if (existing) {
        if (existing.run_id !== claim.runId || existing.head_sha !== input.headSha || existing.grant_digest !== input.grantDigest
          || existing.body_digest !== input.bodyDigest || existing.route_id !== input.routeId || existing.route_revision !== input.routeRevision) {
          throw new DomainError('pr_review_binding_changed', 409);
        }
        if (existing.status === 'confirmed' && existing.review_json) return { status: 'confirmed', result: existing.review_json };
        return existing.status === 'unknown' ? { status: 'unknown' } : { status: 'started' };
      }
      await execute(connection, `INSERT INTO github_pr_reviews
        (project_id, pull_number, source_digest, run_id, head_sha, grant_digest, body_digest, route_id, route_revision, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared')`,
      [claim.projectId, input.pullNumber, input.sourceDigest, claim.runId, input.headSha, input.grantDigest,
        input.bodyDigest, input.routeId, input.routeRevision]);
      return { status: 'started' };
    });
  }
  async markPullRequestReviewUnknown(claim: Claim, input: { pullNumber: number; sourceDigest: string; grantDigest: string; bodyDigest: string }): Promise<void> {
    await transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) throw new DomainError('lease_lost', 409);
      const result = await execute(connection, `UPDATE github_pr_reviews SET status = 'unknown', updated_at = UTC_TIMESTAMP(6)
        WHERE project_id = ? AND pull_number = ? AND source_digest = ? AND run_id = ? AND grant_digest = ?
          AND body_digest = ? AND status = 'prepared'`,
      [claim.projectId, input.pullNumber, input.sourceDigest, claim.runId, input.grantDigest, input.bodyDigest]);
      if (result.affectedRows !== 1) throw new DomainError('pr_review_binding_changed', 409);
    });
  }
  async completePullRequestReview(claim: Claim, input: { pullNumber: number; sourceDigest: string; grantDigest: string;
    bodyDigest: string; result: NonNullable<DeliveryData['prReview']> }): Promise<boolean> {
    return transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) return false;
      const update = await execute(connection, `UPDATE github_pr_reviews SET status = 'confirmed', review_json = ?, updated_at = UTC_TIMESTAMP(6)
        WHERE project_id = ? AND pull_number = ? AND source_digest = ? AND run_id = ? AND grant_digest = ? AND body_digest = ?
          AND status = 'unknown'`, [JSON.stringify(input.result), claim.projectId, input.pullNumber, input.sourceDigest,
        claim.runId, input.grantDigest, input.bodyDigest]);
      if (update.affectedRows === 1) return true;
      const [existing] = await rows<{ status: string; review_json: NonNullable<DeliveryData['prReview']> | null }>(connection,
        `SELECT status, review_json FROM github_pr_reviews WHERE project_id = ? AND pull_number = ? AND source_digest = ?
          AND run_id = ? AND grant_digest = ? AND body_digest = ? FOR UPDATE`,
        [claim.projectId, input.pullNumber, input.sourceDigest, claim.runId, input.grantDigest, input.bodyDigest]);
      return existing?.status === 'confirmed' && isDeepStrictEqual(existing.review_json, input.result);
    });
  }
  async beginPullRequestReviewAction(claim: Claim, input: { pullNumber: number; sourceDigest: string; headSha: string; baseSha: string;
    grantDigest: string; bodyDigest: string }): Promise<{ status: 'started' } | { status: 'unknown'; actorId: string } | { status: 'confirmed'; reviewId: string; reviewUrl: string }> {
    return transaction(this.pool, async connection => {
      if (!['pr_review', 'observing'].includes(claim.stage) || !await validClaim(connection, claim)) throw new DomainError('lease_lost', 409);
      const [source] = await rows<{ run_id: string; head_sha: string; base_sha: string }>(connection,
        `SELECT run_id, head_sha, base_sha FROM github_pr_sources
          WHERE project_id = ? AND pull_number = ? AND source_digest = ? FOR UPDATE`,
        [claim.projectId, input.pullNumber, input.sourceDigest]);
      const [review] = await rows<{ run_id: string; status: string }>(connection,
        `SELECT run_id, status FROM github_pr_reviews
          WHERE project_id = ? AND pull_number = ? AND source_digest = ? FOR UPDATE`,
        [claim.projectId, input.pullNumber, input.sourceDigest]);
      if (!source || source.run_id !== claim.runId || source.head_sha !== input.headSha || source.base_sha !== input.baseSha
        || review?.run_id !== claim.runId || review.status !== 'confirmed') throw new DomainError('pr_review_receipt_required', 409);
      const [existing] = await rows<{ run_id: string; head_sha: string; base_sha: string; grant_digest: string; body_digest: string;
        status: string; actor_id: string | null; review_id: string | null; review_url: string | null }>(connection,
      `SELECT run_id, head_sha, base_sha, grant_digest, body_digest, status, actor_id, review_id, review_url
        FROM github_pr_review_actions WHERE project_id = ? AND pull_number = ? AND source_digest = ? FOR UPDATE`,
      [claim.projectId, input.pullNumber, input.sourceDigest]);
      if (existing) {
        if (existing.run_id !== claim.runId || existing.head_sha !== input.headSha || existing.base_sha !== input.baseSha
          || existing.grant_digest !== input.grantDigest || existing.body_digest !== input.bodyDigest) {
          throw new DomainError('pr_review_action_binding_changed', 409);
        }
        if (existing.status === 'confirmed' && existing.review_id && existing.review_url) {
          return { status: 'confirmed', reviewId: existing.review_id, reviewUrl: existing.review_url };
        }
        if (existing.status === 'unknown' && existing.actor_id) return { status: 'unknown', actorId: existing.actor_id };
        if (existing.status !== 'prepared') throw new DomainError('pr_review_action_binding_changed', 409);
        return { status: 'started' };
      }
      await execute(connection, `INSERT INTO github_pr_review_actions
        (project_id, pull_number, source_digest, run_id, head_sha, base_sha, grant_digest, body_digest, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'prepared')`,
      [claim.projectId, input.pullNumber, input.sourceDigest, claim.runId, input.headSha, input.baseSha,
        input.grantDigest, input.bodyDigest]);
      return { status: 'started' };
    });
  }
  async markPullRequestReviewActionUnknown(claim: Claim, input: { pullNumber: number; sourceDigest: string; grantDigest: string; bodyDigest: string;
    actorId: string }): Promise<void> {
    await transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) throw new DomainError('lease_lost', 409);
      const result = await execute(connection, `UPDATE github_pr_review_actions SET status = 'unknown', actor_id = ?, updated_at = UTC_TIMESTAMP(6)
        WHERE project_id = ? AND pull_number = ? AND source_digest = ? AND run_id = ? AND grant_digest = ?
          AND body_digest = ? AND status = 'prepared'`,
      [input.actorId, claim.projectId, input.pullNumber, input.sourceDigest, claim.runId, input.grantDigest, input.bodyDigest]);
      if (result.affectedRows !== 1) throw new DomainError('pr_review_action_binding_changed', 409);
      await appendEvent(connection, claim.projectId, claim.runId, 'stage.progress',
        { stage: claim.stage, outcome: 'pr_review_write_started', pullNumber: input.pullNumber, generation: claim.generation });
    });
  }
  async confirmPullRequestReviewAction(claim: Claim, input: { pullNumber: number; sourceDigest: string; grantDigest: string;
    bodyDigest: string; reviewId: string; reviewUrl: string }): Promise<boolean> {
    return transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) return false;
      const update = await execute(connection, `UPDATE github_pr_review_actions SET status = 'confirmed', review_id = ?, review_url = ?,
        updated_at = UTC_TIMESTAMP(6) WHERE project_id = ? AND pull_number = ? AND source_digest = ? AND run_id = ?
          AND grant_digest = ? AND body_digest = ? AND status = 'unknown'`,
      [input.reviewId, input.reviewUrl, claim.projectId, input.pullNumber, input.sourceDigest, claim.runId, input.grantDigest, input.bodyDigest]);
      if (update.affectedRows === 1) {
        await appendEvent(connection, claim.projectId, claim.runId, 'stage.progress',
          { stage: claim.stage, outcome: 'pr_review_write_confirmed', pullNumber: input.pullNumber, reviewId: input.reviewId, generation: claim.generation });
        return true;
      }
      const [existing] = await rows<{ status: string; review_id: string | null; review_url: string | null }>(connection,
        `SELECT status, review_id, review_url FROM github_pr_review_actions WHERE project_id = ? AND pull_number = ?
          AND source_digest = ? AND run_id = ? AND grant_digest = ? AND body_digest = ? FOR UPDATE`,
      [claim.projectId, input.pullNumber, input.sourceDigest, claim.runId, input.grantDigest, input.bodyDigest]);
      return existing?.status === 'confirmed' && existing.review_id === input.reviewId && existing.review_url === input.reviewUrl;
    });
  }
  async recordExecution(claim: Claim, input: unknown, sessionId: string, routeId: string, allowedPath?: (path: string) => boolean): Promise<boolean> {
    const event = executionEvent(input, allowedPath);
    return transaction(this.pool, async connection => {
      if (claim.stage !== 'coding' || !await validClaim(connection, claim)) return false;
      const execution = { ...event, attemptId: claim.attemptId, sessionId, routeId, generation: claim.generation, stage: claim.stage, source: 'harness' as const };
      const previous = await rows<{ data: { execution: typeof execution } }>(connection,
        `SELECT data FROM audit_events WHERE project_id = ? AND run_id = ? AND kind = 'agent.activity'
          AND data->>'$.execution.attemptId' = ? AND data->>'$.execution.sessionId' = ? ORDER BY seq`, [claim.projectId, claim.runId, claim.attemptId, sessionId]);
      const duplicate = previous.find(item => item.data.execution.sequence === event.sequence);
      if (duplicate) {
        const stored = duplicate.data.execution;
        if (JSON.stringify(executionEvent(stored)) !== JSON.stringify(event)) throw new Error('execution_event_conflict');
        return true;
      }
      if (event.sequence !== previous.length + 1 || (event.sequence === 1) !== (event.kind === 'session.started')
        || previous.at(-1)?.data.execution.kind === 'session.finished') throw new Error('execution_event_order');
      await appendEvent(connection, claim.projectId, claim.runId, 'agent.activity', { stage: claim.stage, execution });
      return true;
    });
  }
  async recordEvidence(claim: Claim, evidence: Record<string, unknown>): Promise<void> {
    await transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) return;
      await execute(connection, `INSERT INTO stage_evidence(id, project_id, run_id, stage, generation, evidence)
        VALUES (?, ?, ?, ?, ?, ?)`, [randomUUID(), claim.projectId, claim.runId, claim.stage, claim.generation, JSON.stringify(evidence)]);
    });
  }
  async recordEvent(claim: Claim, kind: 'delivery.notified' | 'delivery.notification_skipped' | 'delivery.merged' | 'delivery.review_posted' | 'delivery.review_skipped' | 'stage.progress', data: Record<string, unknown>): Promise<void> {
    await transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) return;
      await appendEvent(connection, claim.projectId, claim.runId, kind, { ...data, stage: claim.stage, attemptId: claim.attemptId, generation: claim.generation });
    });
  }
  async stop(claim: Claim, reason: string, retry = false, wait = false, evidence?: Record<string, unknown>): Promise<void> {
    await transaction(this.pool, async connection => {
      const work = await validClaim(connection, claim);
      if (!work) return;
      const failureCount = work.failure_count + (wait ? 0 : 1);
      const status = wait ? 'waiting_model_capacity' : retry ? retryAfterExpiry(failureCount) : 'failed';
      if (evidence) await execute(connection, `INSERT INTO stage_evidence(id, project_id, run_id, stage, generation, evidence)
        VALUES (?, ?, ?, ?, ?, ?)`, [randomUUID(), claim.projectId, claim.runId, claim.stage, claim.generation,
        JSON.stringify({ ...evidence, reason, outcome: wait ? 'wait' : 'failed' })]);
      await execute(connection, `UPDATE work_items SET status = ?, reason = ?, generation = generation + 1, failure_count = ?,
        lease_owner = NULL, lease_expires_at = NULL, active_attempt_id = NULL,
        next_attempt_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 20 SECOND) WHERE id = ?`, [status, reason, failureCount, claim.workItemId]);
      await execute(connection, "UPDATE attempts SET status = 'abandoned', ended_at = UTC_TIMESTAMP(6) WHERE id = ?", [claim.attemptId]);
      await execute(connection, 'UPDATE unit_runs SET status = ?, reason = ?, updated_at = UTC_TIMESTAMP(6) WHERE id = ?', [status, reason, claim.runId]);
      if (reason === 'issue_compatibility_uncertain' || reason === 'workflow_audit_denied' && claim.stage !== 'observing') {
        await execute(connection, 'DELETE FROM scope_claims WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      }
      if (claim.stage === 'pr_review') {
        await execute(connection, `DELETE FROM scope_claims WHERE project_id = ? AND run_id = ?
          AND NOT EXISTS (SELECT 1 FROM external_actions WHERE project_id = ? AND run_id = ?)`,
        [claim.projectId, claim.runId, claim.projectId, claim.runId]);
      }
      await appendEvent(connection, claim.projectId, claim.runId, wait ? 'stage.waiting' : 'stage.failed',
        { reason, stage: claim.stage, status, failureCount, attemptId: claim.attemptId, generation: claim.generation });
    });
  }
  async action(claim: Claim, digest: string, branch: string, headSha?: string): Promise<void> {
    await transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) throw new DomainError('lease_lost', 409);
      if (claim.stage !== 'publishing') throw new DomainError('external_action_stage_denied', 409);
      await assertWriteScope(connection, claim);
      const [existing] = await rows<{ grant_digest: string; branch: string; head_sha: string | null }>(connection,
        'SELECT grant_digest, branch, head_sha FROM external_actions WHERE run_id = ?', [claim.runId]);
      if (existing && (existing.grant_digest !== digest || existing.branch !== branch || (existing.head_sha && headSha && existing.head_sha !== headSha))) throw new Error('grant_changed');
      await execute(connection, `INSERT INTO external_actions(run_id, project_id, grant_digest, branch, status, head_sha)
        VALUES (?, ?, ?, ?, 'prepared', ?) ON DUPLICATE KEY UPDATE head_sha = COALESCE(head_sha, VALUES(head_sha)),
        status = IF(status = 'confirmed', status, 'unknown'), updated_at = UTC_TIMESTAMP(6)`,
      [claim.runId, claim.projectId, digest, branch, headSha ?? null]);
    });
  }
  async confirmAction(claim: Claim, prNumber: number, prUrl: string): Promise<void> {
    await transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) throw new DomainError('lease_lost', 409);
      const [existing] = await rows<{ head_sha: string | null; pr_number: number | null; pr_url: string | null }>(connection,
        'SELECT head_sha, pr_number, pr_url FROM external_actions WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      if (!existing?.head_sha) throw new DomainError('pr_journal_missing', 409);
      if ((existing.pr_number && existing.pr_number !== prNumber) || (existing.pr_url && existing.pr_url !== prUrl)) throw new DomainError('pr_identity_changed', 409);
      await execute(connection, `UPDATE external_actions SET status = 'confirmed', pr_number = ?, pr_url = ?,
        updated_at = UTC_TIMESTAMP(6) WHERE run_id = ?`, [prNumber, prUrl, claim.runId]);
    });
  }
}
