import type { Pool, PoolConnection } from 'mysql2/promise';
import type { ClosedPullRequest, DeliveryData, ExecutionConfig, FollowupKind } from '../../contracts/src/delivery.js';
import type { RunStatus, Stage } from '../../contracts/src/index.js';
import { DomainError } from '../../core/src/invariants.js';
import { decisionDigest } from './decision-journal.js';
import { execute, rows, transaction } from './db.js';
import { appendEvent, lockProject } from './store.js';
import type { Claim } from './store.js';

interface ActionRow {
  grant_digest: string; branch: string; head_sha: string | null;
  pr_number: number | null; pr_url: string | null; status: string;
  authorization_revoked_at: Date | null;
}
interface FollowupRow { kind: FollowupKind; status: string; ref: string | null; }

export async function externalPullAuthority(connection: PoolConnection, projectId: string, config: ExecutionConfig, data: DeliveryData): Promise<boolean> {
  const [authority] = await rows<{ enabled: number; workflow_revision: number | string; allowed: string; delivery: string; profile: unknown }>(connection, `SELECT e.enabled,
    w.revision AS workflow_revision, w.value_json->>'$.externalPullRequests' AS allowed, w.value_json->>'$.delivery' AS delivery, p.profile
    FROM project_execution e JOIN repository_profiles p ON p.project_id = e.project_id
    JOIN system_configs w ON w.scope_type = 'project' AND w.scope_id = e.project_id AND w.config_key = 'workflow'
    WHERE e.project_id = ? AND e.mode = 'live' AND e.revision = ? AND e.repository = ? AND e.base_branch = ? FOR SHARE`,
  [projectId, config.revision, config.repository, config.baseBranch]);
  return !!authority?.enabled && authority.allowed === 'true' && authority.delivery === 'github'
    && Number(authority.workflow_revision) === data.configuration?.revisions.workflow.revision
    && !!data.profile && decisionDigest(authority.profile) === decisionDigest(data.profile);
}

// validClaim already holds project/run/work locks; this fences new writes, not reconciliation receipts.
export async function assertWriteScope(connection: PoolConnection, claim: Claim): Promise<void> {
  const [action] = await rows<Pick<ActionRow, 'authorization_revoked_at'>>(connection,
    'SELECT authorization_revoked_at FROM external_actions WHERE project_id = ? AND run_id = ? FOR UPDATE', [claim.projectId, claim.runId]);
  if (action?.authorization_revoked_at != null) throw new DomainError('external_authorization_revoked', 409);
  const [saved] = await rows<{ config: ExecutionConfig; data: DeliveryData }>(connection,
    'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ? FOR UPDATE', [claim.projectId, claim.runId]);
  const scope = saved?.data.scope;
  if (saved?.config.mode === 'live' && saved.data.configuration?.values.workflow?.delivery === 'internal') throw new DomainError('workflow_internal_delivery', 409);
  if (saved?.data.externalPull && !await externalPullAuthority(connection, claim.projectId, saved.config, saved.data)) throw new DomainError('pr_merge_authority_changed', 409);
  if (!Array.isArray(scope) || !scope.length || scope.some(resource => typeof resource !== 'string' || !resource.length)) {
    throw new DomainError('scope_not_owned', 409);
  }
  const held = await rows<{ resource: string }>(connection,
    'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ? ORDER BY resource FOR UPDATE', [claim.projectId, claim.runId]);
  const resources = new Set(held.map(row => row.resource));
  if (scope.some(resource => !resources.has(resource))) throw new DomainError('scope_not_owned', 409);
}

export async function revokeClosedPullRequest(pool: Pool, observation: ClosedPullRequest): Promise<boolean> {
  return transaction(pool, async connection => {
    const { projectId, runId } = observation;
    try { await lockProject(connection, projectId); } catch (error) {
      if (error instanceof DomainError && error.code === 'project_not_found') return false;
      throw error;
    }
    const [run] = await rows<{ status: RunStatus; stage: Stage }>(connection,
      'SELECT status, stage FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [projectId, runId]);
    if (!run) return false;
    const [saved] = await rows<{ config: ExecutionConfig; data: DeliveryData }>(connection,
      'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ? FOR UPDATE', [projectId, runId]);
    const [action] = await rows<ActionRow>(connection, `SELECT grant_digest, branch, head_sha, pr_number, pr_url, status,
      authorization_revoked_at FROM external_actions WHERE project_id = ? AND run_id = ? FOR UPDATE`, [projectId, runId]);
    if (!saved || !action || action.authorization_revoked_at !== null || action.status !== 'confirmed') return false;
    const { config, data } = saved;
    if (config.projectId !== projectId || config.repository !== observation.repository || config.baseBranch !== observation.baseBranch
      || !observation.grantDigest || action.grant_digest !== observation.grantDigest
      || !observation.branch || action.branch !== observation.branch
      || !observation.headSha || action.head_sha !== observation.headSha
      || !Number.isSafeInteger(observation.prNumber) || observation.prNumber < 1 || action.pr_number !== observation.prNumber
      || !observation.prUrl || action.pr_url !== observation.prUrl) return false;
    if ((data.profile && (data.profile.repository !== observation.repository || data.profile.baseBranch !== observation.baseBranch))
      || (data.grantDigest !== undefined && data.grantDigest !== observation.grantDigest)
      || (data.headSha !== undefined && data.headSha !== observation.headSha)
      || (data.prNumber !== undefined && data.prNumber !== observation.prNumber)
      || (data.prUrl !== undefined && data.prUrl !== observation.prUrl)) return false;

    const work = await rows<{ status: RunStatus }>(connection,
      'SELECT status FROM work_items WHERE project_id = ? AND run_id = ? ORDER BY id FOR UPDATE', [projectId, runId]);
    // Expiry alone cannot prove an external request stopped; normal reconciliation must fence the worker first.
    if (work.some(item => item.status === 'running')) return false;
    const followups = await rows<FollowupRow>(connection,
      'SELECT kind, status, ref FROM followup_actions WHERE project_id = ? AND run_id = ? ORDER BY id FOR UPDATE', [projectId, runId]);
    if (followups.some(item => item.status !== 'confirmed')) return false;
    const integration = data.integration;
    const merge = followups.find(item => item.kind === 'merge');
    if (observation.merged) {
      if (run.status !== 'succeeded' || integration?.merged !== true || !observation.mergeSha
        || integration.mergeSha !== observation.mergeSha || merge?.status !== 'confirmed' || merge.ref !== observation.mergeSha) return false;
      if (data.profile?.notify.issueComment) {
        // A status comment is only possible when the run is linked to a source
        // issue. Manual submissions have no issue to notify, so the pipeline skips
        // the comment and no receipt can exist; demanding one would strand the
        // merged run's scope and block every later delivery on the same paths.
        const [source] = await rows(connection, 'SELECT issue_number FROM github_sources WHERE project_id = ? AND run_id = ?', [projectId, runId]);
        if (source) {
          const comment = followups.find(item => item.kind === 'pr_comment_final') ?? followups.find(item => item.kind === 'pr_comment');
          if (integration.commented !== true || integration.commentPhase !== 'merged' || !integration.commentUrl
            || comment?.status !== 'confirmed' || comment.ref !== integration.commentUrl) return false;
        }
      }
    } else if (integration?.merged || integration?.mergeSha || integration?.commentPhase === 'merged'
      || (merge && (merge.ref !== null || merge.status === 'confirmed'))
      || followups.some(item => item.kind === 'pr_comment_final')) return false;

    const reason = observation.merged ? 'pr_merged' : 'pr_closed_without_merge';
    const revoked = await execute(connection, `UPDATE external_actions SET authorization_revoked_at = UTC_TIMESTAMP(6),
      updated_at = UTC_TIMESTAMP(6) WHERE project_id = ? AND run_id = ? AND authorization_revoked_at IS NULL`, [projectId, runId]);
    if (revoked.affectedRows !== 1) return false;
    await execute(connection, `UPDATE work_items SET status = 'cancelled', reason = ?, generation = generation + 1,
      lease_owner = NULL, lease_expires_at = NULL, active_attempt_id = NULL
      WHERE project_id = ? AND run_id = ? AND status IN ('queued', 'running', 'waiting_model_capacity')`, [reason, projectId, runId]);
    if (!observation.merged) await execute(connection, `UPDATE unit_runs SET status = 'cancelled', reason = ?, updated_at = UTC_TIMESTAMP(6)
      WHERE project_id = ? AND id = ? AND status IN ('queued', 'running', 'waiting_model_capacity')`, [reason, projectId, runId]);
    await appendEvent(connection, projectId, runId, 'delivery.authorization_revoked', { reason, stage: run.stage });
    await execute(connection, 'DELETE FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, runId]);
    return true;
  });
}
