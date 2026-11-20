import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type {
  Project, ProjectEvent, RunDetail, RunSummary, SubmissionInput, SubmissionReceipt,
  WorkItemView, WorkMessage, Stage, RunStatus,
} from '../../contracts/src/index.js';
import { canReplanRun, isModelCapacityWait } from '../../contracts/src/recovery.js';
import { configuredAgents } from '../../contracts/src/agents.js';
import { validateConfigurationValue } from './configuration-store.js';
import type { RepositoryProfile } from '../../contracts/src/profile.js';
import type { ConfigurationSnapshot, WorkflowConfiguration } from '../../contracts/src/configuration.js';
import type { ExecutionConfig } from '../../contracts/src/delivery.js';
import { DomainError, normalizeSubmission, retryAfterExpiry, submissionDigest } from '../../core/src/invariants.js';
import { execute, rows, transaction } from './db.js';

export type GitHubIssueSource = { issueNumber: number; digest: string; promoteFrom?: string;
  restart?: { runId: string; generation: number }; retryOnBase?: { runId: string; baseSha: string; unlimited?: true } };
const replannedIssueDispatch = 5;

export interface WorkRow {
  id: string;
  project_id: string;
  run_id: string;
  stage: Stage;
  status: WorkItemView['status'];
  generation: number;
  dispatch_seq: number;
  attempt_count: number;
  failure_count: number;
  reason: string | null;
  lease_owner: string | null;
  active_attempt_id: string | null;
  lease_valid: number | string;
}

export interface Claim {
  projectId: string;
  runId: string;
  workItemId: string;
  generation: number;
  attemptId: string;
  owner: string;
  stage: Stage;
}

export interface OutboxDelivery {
  id: string;
  owner: string;
  message: WorkMessage;
}

const runColumns = `r.id, r.project_id AS projectId, r.unit_id AS unitId, u.title,
  r.stage, r.status, r.reason,
  IF(r.status IN ('failed', 'cancelled', 'succeeded'), DATE_FORMAT(r.archived_at, '%Y-%m-%dT%H:%i:%s.%fZ'), NULL) AS archivedAt,
  DATE_FORMAT(r.created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt,
  DATE_FORMAT(r.updated_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS updatedAt`;

export async function lockProject(connection: PoolConnection, projectId: string) {
  const project = await rows(connection, 'SELECT id FROM projects WHERE id = ? FOR UPDATE', [projectId]);
  if (!project.length) throw new DomainError('project_not_found', 404);
}

export async function appendEvent(connection: PoolConnection, projectId: string, runId: string,
  kind: ProjectEvent['kind'], data: ProjectEvent['data']) {
  // All callers already hold the project row lock. This sequence commits in order.
  await execute(connection, 'UPDATE projects SET event_seq = event_seq + 1 WHERE id = ?', [projectId]);
  await execute(connection, `INSERT INTO audit_events (project_id, seq, run_id, kind, data)
    SELECT id, event_seq, ?, ?, ? FROM projects WHERE id = ?`, [runId, kind, JSON.stringify(data), projectId]);
}

export async function schedule(connection: PoolConnection, work: WorkRow) {
  const dispatchSeq = work.dispatch_seq + 1;
  await execute(connection, `UPDATE work_items SET dispatch_seq = ?, last_enqueued_at = UTC_TIMESTAMP(6)
    WHERE id = ?`, [dispatchSeq, work.id]);
  await execute(connection, `INSERT INTO outbox_events
    (id, project_id, work_item_id, generation, dispatch_seq, stage) VALUES (?, ?, ?, ?, ?, ?)`,
  [randomUUID(), work.project_id, work.id, work.generation, dispatchSeq, work.stage]);
}

export class Store {
  constructor(readonly pool: Pool) {}

  async health(): Promise<void> { await this.pool.query('SELECT 1'); }

  async runtimeState(queuePrefix: string): Promise<{ schema: boolean; scheduler: boolean }> {
    const migrations = await rows<{ name: string }>(this.pool, 'SELECT name FROM schema_migrations');
    const applied = new Set(migrations.map((migration) => migration.name));
    if (!['001_intake.sql', '002_service_heartbeats.sql', '003_remote_delivery.sql', '004_live_models.sql', '005_repository_profiles.sql', '006_failure_budget.sql', '007_delivery_authorization.sql', '008_decision_journal.sql', '009_accounts.sql', '010_credentials.sql', '011_onboarding.sql', '012_system_configs.sql', '013_run_interventions.sql', '014_sync_health.sql', '015_executors.sql', '016_github_operations.sql', '017_github_pr_review_actions.sql', '018_executor_job_steps.sql', '023_issue_delivery_dispatch.sql', '024_issue_resolution.sql'].every((name) => applied.has(name))) {
      return { schema: false, scheduler: false };
    }
    const active = await rows(this.pool, `SELECT instance_id FROM service_heartbeats
      WHERE service = 'scheduler' AND queue_prefix = ?
      AND last_seen_at > DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 15 SECOND) LIMIT 1`, [queuePrefix]);
    return { schema: true, scheduler: active.length > 0 };
  }

  async heartbeat(instanceId: string, queuePrefix: string): Promise<void> {
    await execute(this.pool, `INSERT INTO service_heartbeats (instance_id, service, queue_prefix, last_seen_at)
      VALUES (?, 'scheduler', ?, UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE last_seen_at = UTC_TIMESTAMP(6)`, [instanceId, queuePrefix]);
  }

  async removeHeartbeat(instanceId: string): Promise<void> {
    await execute(this.pool, 'DELETE FROM service_heartbeats WHERE instance_id = ?', [instanceId]);
  }

  async projects(): Promise<Project[]> {
    return rows(this.pool, 'SELECT id, name FROM projects ORDER BY created_at, id');
  }

  async ensureProject(id: string, name: string): Promise<void> {
    await execute(this.pool, 'INSERT INTO projects (id, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)', [id, name]);
  }

  async submit(projectId: string, actorId: string, key: string, input: SubmissionInput,
    source?: GitHubIssueSource | { pullNumber: number; repository: string; digest: string; headSha: string; baseSha: string; url: string },
    executionRevision?: number, replanFrom?: { runId: string; generation: number }): Promise<SubmissionReceipt> {
    const normalized = normalizeSubmission(input);
    const digest = submissionDigest(normalized);
    return transaction(this.pool, async (connection) => {
      await lockProject(connection, projectId);
      const promotion = source && 'issueNumber' in source && source.promoteFrom ? source : null;
      const restart = source && 'issueNumber' in source && source.restart ? { ...source.restart, issueNumber: source.issueNumber, digest: source.digest } : null;
      const retry = source && 'issueNumber' in source && source.retryOnBase ? { ...source.retryOnBase, issueNumber: source.issueNumber, digest: source.digest } : null;
      let execution: Pick<ExecutionConfig, 'enabled' | 'revision' | 'mode' | 'repository' | 'baseBranch'> | undefined;
      if (executionRevision !== undefined) {
        [execution] = await rows<NonNullable<typeof execution>>(connection,
          'SELECT enabled, revision, mode, repository, base_branch AS baseBranch FROM project_execution WHERE project_id = ? FOR SHARE', [projectId]);
        if (!execution?.enabled || execution.revision !== executionRevision) throw new DomainError('github_dispatch_changed', 409);
      }
      const existing = await rows<{ id: string; payload_digest: string }>(connection,
        'SELECT id, payload_digest FROM submissions WHERE project_id = ? AND actor_id = ? AND idempotency_key = ?',
        [projectId, actorId, key]);
      if (existing[0]) {
        if (existing[0].payload_digest !== digest) throw new DomainError('idempotency_key_conflict', 409);
        const [run] = await rows<{ unitId: string; runId: string }>(connection,
          `SELECT r.unit_id AS unitId, r.id AS runId FROM unit_sources s
           JOIN unit_runs r ON r.unit_id = s.unit_id AND r.project_id = s.project_id
           WHERE s.submission_id = ? AND s.project_id = ? ORDER BY r.created_at, r.id LIMIT 1`, [existing[0].id, projectId]);
        if (!run) throw new Error('submission_run_invariant');
        return { submissionId: existing[0].id, ...run, replayed: true };
      }
      let replanReason = 'repository_scope_changed';
      if (replanFrom) {
        if (!execution || (source && !('issueNumber' in source)) || promotion || restart || retry) throw new DomainError('run_replan_unavailable', 409);
        replanReason = await this.assertReplanSource(connection, projectId, replanFrom, execution, digest, source);
      }
      if (promotion) {
        const [policy] = await rows<{ value_json: WorkflowConfiguration | null }>(connection,
          "SELECT value_json FROM system_configs WHERE scope_type = 'project' AND scope_id = ? AND config_key = 'workflow' FOR SHARE", [projectId]);
        const [prior] = await rows<{ repository: string; baseBranch: string }>(connection,
          `SELECT d.config->>'$.repository' AS repository, d.config->>'$.baseBranch' AS baseBranch
          FROM github_sources s JOIN unit_runs r ON r.project_id = s.project_id AND r.id = s.run_id
          JOIN delivery_runs d ON d.project_id = s.project_id AND d.run_id = s.run_id
          WHERE s.project_id = ? AND s.issue_number = ? AND s.source_digest = ? AND s.run_id = ? AND s.dispatch_kind = 0
          AND r.status = 'succeeded' AND r.reason = 'internally_verified' AND r.stage = 'verification'
          AND d.config->>'$.mode' = 'live' AND d.data->>'$.configuration.values.workflow.delivery' = 'internal'
          AND NOT EXISTS (SELECT 1 FROM github_sources other JOIN unit_runs existing_run
            ON existing_run.project_id = other.project_id AND existing_run.id = other.run_id
            LEFT JOIN external_actions action ON action.project_id = other.project_id AND action.run_id = other.run_id
            WHERE other.project_id = s.project_id AND other.issue_number = s.issue_number
            AND (action.run_id IS NOT NULL OR existing_run.status IN ('running', 'queued')))
          AND NOT EXISTS (SELECT 1 FROM github_sources promoted WHERE promoted.project_id = s.project_id
            AND promoted.issue_number = s.issue_number AND promoted.source_digest = s.source_digest AND promoted.dispatch_kind = 1)`,
        [projectId, promotion.issueNumber, promotion.digest, promotion.promoteFrom!]);
        if (!execution || execution.mode !== 'live' || policy?.value_json?.delivery !== 'github' || prior?.repository !== execution.repository
          || prior.baseBranch !== execution.baseBranch) {
          throw new DomainError('github_dispatch_changed', 409);
        }
      }
      if (restart) {
        const [prior] = await rows(connection, `SELECT r.id FROM github_sources s
          JOIN unit_runs r ON r.project_id = s.project_id AND r.id = s.run_id
          JOIN work_items w ON w.project_id = s.project_id AND w.run_id = s.run_id AND w.stage = r.stage
          JOIN delivery_runs d ON d.project_id = s.project_id AND d.run_id = s.run_id
          JOIN external_actions a ON a.project_id = s.project_id AND a.run_id = s.run_id
          WHERE s.project_id = ? AND s.issue_number = ? AND s.source_digest = ? AND s.run_id = ? AND s.dispatch_kind < 2
            AND r.status = 'cancelled' AND r.reason = 'pr_closed_without_merge' AND r.stage = 'observing'
            AND w.status = 'cancelled' AND w.generation = ? AND w.active_attempt_id IS NULL AND w.lease_owner IS NULL AND w.lease_expires_at IS NULL
            AND d.config->>'$.mode' = 'live' AND d.config->>'$.repository' = ? AND d.config->>'$.baseBranch' = ?
            AND a.status = 'confirmed' AND a.authorization_revoked_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM scope_claims x WHERE x.project_id = s.project_id AND x.run_id = s.run_id)
            AND NOT EXISTS (SELECT 1 FROM followup_actions f WHERE f.project_id = s.project_id AND f.run_id = s.run_id
              AND (f.kind <> 'pr_comment' OR f.status <> 'confirmed'))
            AND NOT EXISTS (SELECT 1 FROM github_sources other JOIN unit_runs rr
              ON rr.project_id = other.project_id AND rr.id = other.run_id
              LEFT JOIN external_actions a2 ON a2.project_id = rr.project_id AND a2.run_id = rr.id
              WHERE other.project_id = s.project_id AND other.issue_number = s.issue_number AND other.run_id <> s.run_id
                AND (other.dispatch_kind = 2 OR rr.status IN ('queued', 'running', 'waiting_model_capacity')
                  OR (a2.run_id IS NOT NULL AND (a2.authorization_revoked_at IS NULL OR rr.reason <> 'pr_closed_without_merge'))))`,
        [projectId, restart.issueNumber, restart.digest, restart.runId, restart.generation, execution?.repository ?? '', execution?.baseBranch ?? '']);
        if (!prior || promotion || execution?.mode !== 'live') throw new DomainError('issue_restart_unavailable', 409);
      }
      if (retry) {
        if (promotion || restart || execution?.mode !== 'live' || !/^[a-f0-9]{40}$/.test(retry.baseSha)) throw new DomainError('github_dispatch_changed', 409);
        const [policy] = await rows<{ value_json: WorkflowConfiguration | null }>(connection,
          "SELECT value_json FROM system_configs WHERE scope_type = 'project' AND scope_id = ? AND config_key = 'workflow' FOR SHARE", [projectId]);
        const [prior] = await rows(connection, `SELECT r.id FROM github_sources s
          JOIN unit_runs r ON r.project_id = s.project_id AND r.id = s.run_id
          JOIN work_items w ON w.project_id = r.project_id AND w.run_id = r.id AND w.stage = r.stage
          JOIN delivery_runs d ON d.project_id = s.project_id AND d.run_id = s.run_id
          WHERE s.project_id = ? AND s.issue_number = ? AND s.source_digest = ? AND s.run_id = ? AND s.dispatch_kind = ?
            AND r.status = 'waiting_model_capacity' AND r.stage IN ('planning', 'coding', 'verification') AND r.reason = 'run_model_call_limit'
            AND w.status = r.status AND w.reason = r.reason AND w.active_attempt_id IS NULL AND w.lease_owner IS NULL AND w.lease_expires_at IS NULL
            AND d.config->>'$.mode' = 'live' AND d.config->>'$.repository' = ? AND d.config->>'$.baseBranch' = ?
            AND d.data->>'$.baseline.reproduced' = 'true'
            AND NOT EXISTS (SELECT 1 FROM scope_claims c WHERE c.project_id = s.project_id AND c.run_id = s.run_id)
            AND EXISTS (SELECT 1 FROM github_sources original JOIN unit_runs validated ON validated.project_id = original.project_id AND validated.id = original.run_id
              WHERE original.project_id = s.project_id AND original.issue_number = s.issue_number AND original.source_digest = s.source_digest
                AND original.dispatch_kind = 0 AND validated.status = 'succeeded' AND validated.reason = 'internally_verified')
            AND ((${retry.unlimited ? 'TRUE' : 'FALSE'} AND EXISTS (SELECT 1 FROM model_budgets b WHERE b.id = 'live-pilot' AND b.max_calls IS NULL AND b.limit_microusd IS NULL))
              OR (${retry.unlimited ? 'FALSE' : 'TRUE'} AND d.data->>'$.baseSha' <> ? AND EXISTS (SELECT 1 FROM followup_actions m JOIN delivery_runs changed ON changed.project_id = m.project_id AND changed.run_id = m.run_id
              JOIN external_actions a ON a.project_id = m.project_id AND a.run_id = m.run_id
              WHERE m.project_id = s.project_id AND m.kind = 'merge' AND m.status = 'confirmed' AND m.ref = ? AND a.status = 'confirmed'
                AND changed.config->>'$.repository' = d.config->>'$.repository' AND changed.config->>'$.baseBranch' = d.config->>'$.baseBranch'
                AND changed.data->>'$.integration.mergeSha' = m.ref AND changed.data->>'$.verification.passed' = 'true'
                AND JSON_OVERLAPS(JSON_EXTRACT(changed.data, '$.edits[*].path'), JSON_EXTRACT(d.data, '$.plannedPaths')))))
            AND NOT EXISTS (SELECT 1 FROM github_sources other JOIN unit_runs rr ON rr.project_id = other.project_id AND rr.id = other.run_id
              LEFT JOIN external_actions written ON written.project_id = rr.project_id AND written.run_id = rr.id
              WHERE other.project_id = s.project_id AND other.issue_number = s.issue_number
                AND (written.run_id IS NOT NULL OR other.dispatch_kind IN (2, 4)
                  OR (other.run_id <> s.run_id AND (rr.status IN ('queued', 'running') OR rr.status = 'waiting_model_capacity' AND rr.reason <> 'run_model_call_limit'))))`,
        [projectId, retry.issueNumber, retry.digest, retry.runId, retry.unlimited ? 3 : 1, execution.repository, execution.baseBranch, retry.baseSha, retry.baseSha]);
        if (!prior || policy?.value_json?.delivery !== 'github') throw new DomainError('github_dispatch_changed', 409);
      }
      const submissionId = randomUUID(), unitId = randomUUID(), runId = randomUUID(), workItemId = randomUUID();
      await execute(connection, `INSERT INTO submissions
        (id, project_id, actor_id, idempotency_key, payload_digest, title, body) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [submissionId, projectId, actorId, key, digest, normalized.title, normalized.body]);
      await execute(connection, 'INSERT INTO change_units (id, project_id, title) VALUES (?, ?, ?)', [unitId, projectId, normalized.title]);
      await execute(connection, 'INSERT INTO unit_sources (project_id, unit_id, submission_id) VALUES (?, ?, ?)', [projectId, unitId, submissionId]);
      await execute(connection, `INSERT INTO unit_runs (id, project_id, unit_id, stage, status)
        VALUES (?, ?, ?, 'intake', 'queued')`, [runId, projectId, unitId]);
      await execute(connection, `INSERT INTO work_items (id, project_id, run_id, stage, status)
        VALUES (?, ?, ?, 'intake', 'queued')`, [workItemId, projectId, runId]);
      const [work] = await rows<WorkRow>(connection, 'SELECT * FROM work_items WHERE id = ?', [workItemId]);
      await schedule(connection, work!);
      if (source && 'issueNumber' in source) {
        const dispatchKind = replanFrom ? replannedIssueDispatch : retry ? retry.unlimited ? 4 : 3 : restart ? 2 : promotion ? 1 : 0;
        await execute(connection, 'INSERT INTO github_sources(project_id, issue_number, run_id, source_digest, dispatch_kind) VALUES (?, ?, ?, ?, ?)',
          [projectId, source.issueNumber, runId, source.digest, dispatchKind]);
      } else if (source) {
        await execute(connection, `INSERT INTO github_pr_sources(project_id, repository, pull_number, source_digest, head_sha, base_sha, pr_url, run_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [projectId, source.repository, source.pullNumber, source.digest, source.headSha, source.baseSha, source.url, runId]);
      }
      await appendEvent(connection, projectId, runId, 'submission.accepted', {
        workItemId, ...(promotion ? { reason: 'github_delivery_enabled', previousRunId: promotion.promoteFrom! } : {}),
        ...(restart ? { reason: 'closed_issue_redispatched', previousRunId: restart.runId, actorId, generation: restart.generation } : {}),
        ...(retry ? { reason: retry.unlimited ? 'issue_restarted_with_current_budget' : 'issue_restarted_on_new_base', previousRunId: retry.runId } : {}),
        ...(replanFrom ? { reason: replanReason, previousRunId: replanFrom.runId, actorId } : {}),
      });
      if (replanFrom) await appendEvent(connection, projectId, replanFrom.runId, 'run.replanned', {
        reason: replanReason, nextRunId: runId, generation: replanFrom.generation, actorId,
      });
      if (restart) await appendEvent(connection, projectId, restart.runId, 'issue.redispatched', { nextRunId: runId, actorId, generation: restart.generation });
      if (retry) await appendEvent(connection, projectId, retry.runId, 'issue.redispatched', { nextRunId: runId, actorId,
        reason: retry.unlimited ? 'issue_restarted_with_current_budget' : 'issue_restarted_on_new_base' });
      return { submissionId, unitId, runId, replayed: false };
    });
  }

  async runs(projectId: string, archived = false): Promise<RunSummary[]> {
    return rows(this.pool, `SELECT ${runColumns} FROM unit_runs r JOIN change_units u ON u.id = r.unit_id
      WHERE r.project_id = ? AND (r.archived_at IS NOT NULL AND r.status IN ('failed', 'cancelled', 'succeeded')) = ?
      ORDER BY r.created_at DESC, r.id DESC LIMIT 100`, [projectId, archived ? 1 : 0]);
  }

  private async assertReplanSource(connection: PoolConnection, projectId: string, prior: { runId: string; generation: number },
    execution: Pick<ExecutionConfig, 'mode' | 'repository' | 'baseBranch'>, digest: string, source?: GitHubIssueSource): Promise<string> {
    const [run] = await rows<Pick<RunSummary, 'stage' | 'status' | 'reason'>>(connection,
      'SELECT stage, status, reason FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [projectId, prior.runId]);
    if (!run || !canReplanRun(run) || execution.mode !== 'live') throw new DomainError('run_replan_unavailable', 409);
    const capacityWait = isModelCapacityWait(run);
    const work = await rows<WorkRow & { lease_expires_at: Date | null }>(connection,
      'SELECT * FROM work_items WHERE project_id = ? AND run_id = ? ORDER BY id FOR UPDATE', [projectId, prior.runId]);
    const current = work.find(item => item.stage === run.stage);
    if (!current || current.status !== run.status || current.reason !== run.reason || current.generation !== prior.generation
      || current.generation >= 4294967295 || work.some(item => ['queued', 'running'].includes(item.status)
        || item.status === 'waiting_model_capacity' && !((capacityWait || run.reason === 'browser_acceptance_rejected') && item.id === current.id)
        || item.lease_owner || item.lease_expires_at || item.active_attempt_id)) throw new DomainError('run_replan_unavailable', 409);
    const [saved] = await rows<{ config: ExecutionConfig; data: { profile?: RepositoryProfile; configuration?: ConfigurationSnapshot } }>(connection,
      'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [projectId, prior.runId]);
    const [repository] = await rows<{ profile: RepositoryProfile }>(connection,
      'SELECT profile FROM repository_profiles WHERE project_id = ? FOR SHARE', [projectId]);
    if (saved?.config.mode !== 'live' || saved.config.repository !== execution.repository || saved.config.baseBranch !== execution.baseBranch
      || !saved.data.profile?.scope || !repository || repository.profile.repository !== execution.repository
      || repository.profile.baseBranch !== execution.baseBranch) throw new DomainError('run_replan_unavailable', 409);
    if (capacityWait) {
      const previous = saved.data.configuration?.values.runtime;
      const [runtime] = await rows<{ value_json: ConfigurationSnapshot['values']['runtime'] }>(connection,
        "SELECT value_json FROM system_configs WHERE scope_type = 'system' AND scope_id = 'global' AND config_key = 'runtime' FOR SHARE");
      if (!previous || !runtime) throw new DomainError('run_replan_unavailable', 409);
      validateConfigurationValue('runtime', runtime.value_json);
      const priorAgent = configuredAgents(previous).find(agent => agent.id === saved.config.agentId);
      const nextAgent = configuredAgents(runtime.value_json).find(agent => agent.id === saved.config.agentId);
      const cap = (limit: number | null | undefined, fallback: number) => limit === undefined ? fallback : limit === null ? Number.POSITIVE_INFINITY : limit;
      const increased = run.reason === 'run_model_call_limit'
        ? cap(runtime.value_json.maxRunModelCalls, 32) > cap(previous.maxRunModelCalls, 32)
        : !!priorAgent && !!nextAgent && cap(nextAgent.maxCalls, 0) > cap(priorAgent.maxCalls, 0);
      if (!increased) throw new DomainError('run_replan_capacity_unchanged', 409);
    } else if (run.reason !== 'browser_acceptance_rejected') {
      const scope = (profile: RepositoryProfile) => JSON.stringify([...profile.scope.editable].sort());
      if (scope(saved.data.profile) === scope(repository.profile)) throw new DomainError('run_replan_scope_unchanged', 409);
    }
    const [origin] = await rows<{ issueNumber: number; digest: string; dispatchKind: number }>(connection,
      'SELECT issue_number AS issueNumber, source_digest AS digest, dispatch_kind AS dispatchKind FROM github_sources WHERE project_id = ? AND run_id = ?', [projectId, prior.runId]);
    if (origin ? origin.issueNumber !== source?.issueNumber || origin.digest !== source.digest || origin.digest !== digest || origin.dispatchKind === replannedIssueDispatch : !!source) {
      throw new DomainError('run_replan_unavailable', 409);
    }
    const [blocked] = await rows(connection, `SELECT 1 WHERE
      EXISTS (SELECT 1 FROM external_actions WHERE project_id = ? AND run_id = ?)
      OR EXISTS (SELECT 1 FROM github_issue_resolution_actions WHERE project_id = ? AND run_id = ?)
      OR EXISTS (SELECT 1 FROM github_issue_plan_comments WHERE project_id = ? AND run_id = ?)
      OR EXISTS (SELECT 1 FROM github_pr_sources WHERE project_id = ? AND run_id = ?)
      OR EXISTS (SELECT 1 FROM audit_events WHERE project_id = ? AND run_id = ? AND kind = 'run.replanned')`,
    [projectId, prior.runId, projectId, prior.runId, projectId, prior.runId, projectId, prior.runId, projectId, prior.runId]);
    if (blocked) throw new DomainError('run_replan_unavailable', 409);
    if (origin) {
      const [other] = await rows(connection, `SELECT 1 FROM github_sources s JOIN unit_runs r ON r.project_id = s.project_id AND r.id = s.run_id
        LEFT JOIN external_actions a ON a.project_id = s.project_id AND a.run_id = s.run_id
        WHERE s.project_id = ? AND s.issue_number = ? AND s.run_id <> ?
          AND ((s.source_digest = ? AND s.dispatch_kind = ?) OR a.run_id IS NOT NULL OR r.status IN ('queued', 'running', 'waiting_model_capacity')) LIMIT 1`,
      [projectId, origin.issueNumber, prior.runId, origin.digest, replannedIssueDispatch]);
      if (other) throw new DomainError('run_replan_unavailable', 409);
    }
    await execute(connection, 'DELETE FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, prior.runId]);
    const browserRejected = run.reason === 'browser_acceptance_rejected';
    const reason = capacityWait ? 'model_capacity_changed' : browserRejected ? 'browser_acceptance_replanned' : 'repository_scope_changed';
    if (capacityWait || browserRejected) {
      await execute(connection, "UPDATE work_items SET status = 'cancelled', reason = ?, generation = generation + 1 WHERE id = ?", [reason, current.id]);
      await execute(connection, "UPDATE unit_runs SET status = 'cancelled', reason = ?, updated_at = UTC_TIMESTAMP(6) WHERE project_id = ? AND id = ?", [reason, projectId, prior.runId]);
      await appendEvent(connection, projectId, prior.runId, 'run.cancelled', { reason, generation: current.generation + 1 });
    }
    return reason;
  }

  async archiveRun(projectId: string, runId: string, generation: number, archived: boolean, actorId: string): Promise<void> {
    await transaction(this.pool, async connection => {
      await lockProject(connection, projectId);
      const [run] = await rows<{ stage: Stage; status: RunStatus; archived_at: Date | null }>(connection,
        'SELECT stage, status, archived_at FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [projectId, runId]);
      if (!run) throw new DomainError('run_not_found', 404);
      const [work] = await rows<WorkRow & { lease_expires_at: Date | null }>(connection,
        'SELECT * FROM work_items WHERE project_id = ? AND run_id = ? AND stage = ? FOR UPDATE', [projectId, runId, run.stage]);
      if (!['failed', 'cancelled', 'succeeded'].includes(run.status) || !work || work.status !== run.status || work.generation !== generation
        || work.lease_owner || work.lease_expires_at || work.active_attempt_id) throw new DomainError('run_archive_unavailable', 409);
      if (Boolean(run.archived_at) === archived) return;
      await execute(connection, 'UPDATE unit_runs SET archived_at = IF(?, UTC_TIMESTAMP(6), NULL) WHERE project_id = ? AND id = ?', [archived, projectId, runId]);
      await appendEvent(connection, projectId, runId, archived ? 'run.archived' : 'run.unarchived', { generation, actorId });
    });
  }

  async run(projectId: string, runId: string): Promise<RunDetail> {
    // A consistent read prevents the page combining pre-transition run data
    // with post-transition work items.
    const connection = await this.pool.getConnection();
    try {
      await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await connection.beginTransaction();
      const [run] = await rows<RunSummary & { body: string }>(connection,
        `SELECT ${runColumns}, s.body FROM unit_runs r JOIN change_units u ON u.id = r.unit_id
         JOIN unit_sources us ON us.unit_id = u.id JOIN submissions s ON s.id = us.submission_id
         WHERE r.project_id = ? AND r.id = ? ORDER BY s.created_at, s.id LIMIT 1`, [projectId, runId]);
      if (!run) throw new DomainError('run_not_found', 404);
      const workItems = await rows<WorkItemView>(connection, `SELECT id, stage, status, generation,
        attempt_count AS attemptCount, reason FROM work_items WHERE project_id = ? AND run_id = ? ORDER BY FIELD(stage, 'intake', 'pr_review', 'relations', 'planning', 'coding', 'verification', 'publishing', 'observing')`, [projectId, runId]);
      await connection.commit();
      return { ...run, workItems };
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally { connection.release(); }
  }

  async events(projectId: string, cursor: string): Promise<ProjectEvent[]> {
    return rows(this.pool, `SELECT CAST(seq AS CHAR) AS id, project_id AS projectId, run_id AS runId, kind, data,
      DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt
      FROM audit_events WHERE project_id = ? AND seq > ? ORDER BY seq LIMIT 100`, [projectId, cursor]);
  }

  async eventHead(projectId: string): Promise<string> {
    const [project] = await rows<{ seq: string }>(this.pool, 'SELECT CAST(event_seq AS CHAR) AS seq FROM projects WHERE id = ?', [projectId]);
    if (!project) throw new DomainError('project_not_found', 404);
    return project.seq;
  }

  async claim(message: WorkMessage, owner: string): Promise<Claim | null> {
    return transaction(this.pool, async (connection) => {
      await lockProject(connection, message.projectId);
      const [work] = await rows<WorkRow>(connection,
        `SELECT * FROM work_items WHERE id = ? AND project_id = ? AND generation = ?
         AND stage = ? AND status = 'queued' AND next_attempt_at <= UTC_TIMESTAMP(6)`,
      [message.workItemId, message.projectId, message.generation, message.stage]);
      if (!work) return null;
      const [run] = await rows<{ status: string }>(connection, 'SELECT status FROM unit_runs WHERE id = ? FOR UPDATE', [work.run_id]);
      if (run?.status !== 'queued') return null;
      await rows(connection, 'SELECT id FROM work_items WHERE id = ? FOR UPDATE', [work.id]);
      const attemptId = randomUUID();
      await execute(connection, `UPDATE work_items SET status = 'running', attempt_count = attempt_count + 1,
        lease_owner = ?, active_attempt_id = ?, lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 SECOND) WHERE id = ?`,
      [owner, attemptId, work.id]);
      await execute(connection, `INSERT INTO attempts (id, project_id, work_item_id, generation, owner, status)
        VALUES (?, ?, ?, ?, ?, 'running')`, [attemptId, message.projectId, work.id, work.generation, owner]);
      await execute(connection, "UPDATE unit_runs SET status = 'running', updated_at = UTC_TIMESTAMP(6) WHERE id = ?", [work.run_id]);
      await appendEvent(connection, message.projectId, work.run_id, work.stage === 'intake' ? 'intake.started' : 'stage.started', { workItemId: work.id, stage: work.stage });
      return { projectId: message.projectId, runId: work.run_id, workItemId: work.id, generation: work.generation, attemptId, owner, stage: work.stage };
    });
  }

  async completeIntake(claim: Claim): Promise<boolean> {
    return transaction(this.pool, async (connection) => {
      await lockProject(connection, claim.projectId);
      const [run] = await rows<{ status: string }>(connection, 'SELECT status FROM unit_runs WHERE id = ? AND project_id = ? FOR UPDATE', [claim.runId, claim.projectId]);
      if (run?.status !== 'running') return false;
      const [work] = await rows<WorkRow>(connection, `SELECT *, (lease_expires_at > UTC_TIMESTAMP(6)) AS lease_valid
        FROM work_items WHERE id = ? AND project_id = ? FOR UPDATE`, [claim.workItemId, claim.projectId]);
      if (!work || work.run_id !== claim.runId || work.stage !== 'intake' || work.status !== 'running'
        || work.generation !== claim.generation || work.lease_owner !== claim.owner
        || work.active_attempt_id !== claim.attemptId || Number(work.lease_valid) !== 1) return false;
      // Intake only validates persistent input. No semantic decision is fabricated.
      const sources = await rows<SubmissionInput>(connection, `SELECT s.title, s.body FROM submissions s
        JOIN unit_sources us ON us.submission_id = s.id JOIN unit_runs r ON r.unit_id = us.unit_id
        WHERE r.id = ? AND r.project_id = ?`, [claim.runId, claim.projectId]);
      if (!sources.length) throw new Error('intake_source_missing');
      for (const source of sources) normalizeSubmission(source);
      await execute(connection, `UPDATE work_items SET status = 'succeeded', lease_owner = NULL,
        lease_expires_at = NULL, active_attempt_id = NULL WHERE id = ?`, [work.id]);
      await execute(connection, "UPDATE attempts SET status = 'succeeded', ended_at = UTC_TIMESTAMP(6) WHERE id = ?", [claim.attemptId]);
      const [pullRequest] = await rows(connection, 'SELECT pull_number FROM github_pr_sources WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      const nextStage: Stage = pullRequest ? 'pr_review' : 'relations';
      const reason = pullRequest ? null : 'decision_adapter_not_configured';
      await execute(connection, `INSERT INTO work_items (id, project_id, run_id, stage, status, reason)
        VALUES (?, ?, ?, ?, ?, ?)`, [randomUUID(), claim.projectId, claim.runId, nextStage,
        pullRequest ? 'queued' : 'waiting_model_capacity', reason]);
      await execute(connection, `UPDATE unit_runs SET stage = ?, status = ?, reason = ?, updated_at = UTC_TIMESTAMP(6) WHERE id = ?`,
        [nextStage, pullRequest ? 'queued' : 'waiting_model_capacity', reason, claim.runId]);
      await appendEvent(connection, claim.projectId, claim.runId, 'intake.completed', { workItemId: work.id, ...(reason ? { reason } : {}), stage: nextStage });
      return true;
    });
  }

  async cancel(projectId: string, runId: string): Promise<boolean> {
    return transaction(this.pool, async (connection) => {
      await lockProject(connection, projectId);
      const [run] = await rows<{ status: string }>(connection, 'SELECT status FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [projectId, runId]);
      if (!run) throw new DomainError('run_not_found', 404);
      if (['failed', 'cancelled', 'succeeded'].includes(run.status)) return false;
      const actions = await rows(connection, 'SELECT run_id FROM external_actions WHERE run_id = ?', [runId]);
      const reviewActions = await rows(connection, `SELECT run_id FROM github_pr_review_actions
        WHERE project_id = ? AND run_id = ? AND status IN ('unknown', 'confirmed')`, [projectId, runId]);
      const resolutionActions = await rows(connection, 'SELECT run_id FROM github_issue_resolution_actions WHERE project_id = ? AND run_id = ?', [projectId, runId]);
      const planComments = await rows(connection, 'SELECT run_id FROM github_issue_plan_comments WHERE project_id = ? AND run_id = ?', [projectId, runId]);
      const declinedPullActions = await rows(connection, 'SELECT run_id FROM github_declined_pull_actions WHERE project_id = ? AND run_id = ?', [projectId, runId]);
      if (actions.length || reviewActions.length || resolutionActions.length || planComments.length || declinedPullActions.length) throw new DomainError('external_action_reconciliation_required', 409);
      const active = await rows<WorkRow>(connection, `SELECT * FROM work_items WHERE project_id = ? AND run_id = ?
        AND status IN ('queued', 'running', 'waiting_model_capacity') ORDER BY id FOR UPDATE`, [projectId, runId]);
      for (const work of active) {
        if (work.active_attempt_id) await execute(connection, "UPDATE attempts SET status = 'cancelled', ended_at = UTC_TIMESTAMP(6) WHERE id = ?", [work.active_attempt_id]);
        await execute(connection, `UPDATE work_items SET status = 'cancelled', generation = generation + 1,
          reason = 'operator_cancelled', lease_owner = NULL, lease_expires_at = NULL, active_attempt_id = NULL WHERE id = ?`, [work.id]);
      }
      await execute(connection, `UPDATE unit_runs SET status = 'cancelled', reason = 'operator_cancelled',
        updated_at = UTC_TIMESTAMP(6) WHERE id = ?`, [runId]);
      await appendEvent(connection, projectId, runId, 'run.cancelled', { reason: 'operator_cancelled' });
      return true;
    });
  }

  async claimOutbox(owner: string): Promise<OutboxDelivery | null> {
    return transaction(this.pool, async (connection) => {
      const [item] = await rows<{ id: string; project_id: string; work_item_id: string; generation: number; dispatch_seq: number; stage: Stage }>(connection,
        `SELECT * FROM outbox_events WHERE delivered_at IS NULL AND available_at <= UTC_TIMESTAMP(6)
         AND (lease_expires_at IS NULL OR lease_expires_at <= UTC_TIMESTAMP(6))
         ORDER BY available_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`);
      if (!item) return null;
      await execute(connection, `UPDATE outbox_events SET lease_owner = ?,
        lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 SECOND) WHERE id = ?`, [owner, item.id]);
      return { id: item.id, owner, message: { projectId: item.project_id, workItemId: item.work_item_id,
        generation: item.generation, dispatchSeq: item.dispatch_seq, stage: item.stage } };
    });
  }

  async acknowledgeOutbox(delivery: OutboxDelivery): Promise<boolean> {
    const result = await execute(this.pool, `UPDATE outbox_events SET delivered_at = UTC_TIMESTAMP(6),
      lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND lease_owner = ?
      AND lease_expires_at > UTC_TIMESTAMP(6) AND delivered_at IS NULL`, [delivery.id, delivery.owner]);
    return result.affectedRows === 1;
  }

  async deferOutbox(delivery: OutboxDelivery): Promise<void> {
    await execute(this.pool, `UPDATE outbox_events SET failures = failures + 1,
      available_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 10 SECOND), lease_owner = NULL, lease_expires_at = NULL
      WHERE id = ? AND lease_owner = ? AND delivered_at IS NULL`, [delivery.id, delivery.owner]);
  }

  async reconcile(projectId: string): Promise<void> {
    await transaction(this.pool, async (connection) => {
      await lockProject(connection, projectId);
      const expired = await rows<WorkRow>(connection, `SELECT * FROM work_items WHERE project_id = ?
        AND status = 'running' AND lease_expires_at <= UTC_TIMESTAMP(6) ORDER BY id LIMIT 100 FOR UPDATE`, [projectId]);
      for (const work of expired) {
        const status = retryAfterExpiry(work.failure_count + 1);
        await execute(connection, "UPDATE attempts SET status = 'abandoned', ended_at = UTC_TIMESTAMP(6) WHERE id = ?", [work.active_attempt_id]);
        await execute(connection, `UPDATE work_items SET status = ?, reason = 'lease_expired', generation = generation + 1, failure_count = failure_count + 1,
          lease_owner = NULL, lease_expires_at = NULL, active_attempt_id = NULL,
          next_attempt_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 SECOND) WHERE id = ?`, [status, work.id]);
        await execute(connection, "UPDATE unit_runs SET status = ?, reason = 'lease_expired', updated_at = UTC_TIMESTAMP(6) WHERE id = ?", [status, work.run_id]);
        await appendEvent(connection, projectId, work.run_id, 'lease.expired', { workItemId: work.id, reason: status === 'failed' ? 'retry_exhausted' : 'retry_scheduled' });
      }
      const ready = await rows<WorkRow>(connection, `SELECT w.* FROM work_items w WHERE w.project_id = ?
        AND w.status = 'queued' AND w.next_attempt_at <= UTC_TIMESTAMP(6)
        AND (w.last_enqueued_at IS NULL OR w.last_enqueued_at < DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 60 SECOND)
          OR NOT EXISTS (SELECT 1 FROM outbox_events o WHERE o.work_item_id = w.id AND o.generation = w.generation))
        AND NOT EXISTS (SELECT 1 FROM outbox_events o WHERE o.work_item_id = w.id AND o.generation = w.generation AND o.delivered_at IS NULL)
        ORDER BY w.id LIMIT 100 FOR UPDATE`, [projectId]);
      for (const work of ready) await schedule(connection, work);
    });
  }
}
