import type { Pool, PoolConnection } from 'mysql2/promise';
import type { WorkflowConfiguration } from '../../contracts/src/configuration.js';
import type { DeclinedPullCloseout, DecisionModelResponse, DeliveryData, ExecutionConfig } from '../../contracts/src/delivery.js';
import { validClaim } from './claim.js';
import { execute, rows, transaction } from './db.js';
import { decisionDigest } from './decision-journal.js';
import { appendEvent, lockProject, schedule } from './store.js';
import type { Claim, WorkRow } from './store.js';

type Kind = 'comment' | 'close';
type Action = { kind: Kind; actor_id: number | string; ref: string | null };
type Source = Pick<DeclinedPullCloseout, 'pullNumber' | 'sourceDigest' | 'headSha' | 'baseSha' | 'url' | 'draft'>;
type Saved = { data: DeliveryData; config: ExecutionConfig };

async function authorized(connection: PoolConnection, config: ExecutionConfig, closeout: DeclinedPullCloseout) {
  const [execution] = await rows<{ permitted: number }>(connection, `SELECT enabled AND mode = 'live' AND revision = ? AND repository = ?
    AND base_branch = ? AND github_credential_id <=> ? AS permitted FROM project_execution WHERE project_id = ? FOR SHARE`,
  [closeout.executionRevision, config.repository, config.baseBranch, config.githubCredentialId ?? null, config.projectId]);
  const [workflow] = await rows<{ revision: number; value_json: WorkflowConfiguration }>(connection, `SELECT revision, value_json FROM system_configs
    WHERE scope_type = 'project' AND scope_id = ? AND config_key = 'workflow' FOR SHARE`, [config.projectId]);
  const [managed] = await rows(connection, 'SELECT run_id FROM external_actions WHERE project_id = ? AND pr_number = ? AND authorization_revoked_at IS NULL',
    [config.projectId, closeout.pullNumber]);
  return Number(execution?.permitted) === 1 && Number(workflow?.revision) === closeout.workflowRevision && workflow?.value_json.delivery === 'github'
    && (closeout.disposition === 'reviewed_draft' ? workflow.value_json.closeReviewedDrafts : workflow.value_json.closeDeclinedPullRequests) === true && !managed;
}

export async function enqueueDeclinedPull(pool: Pool, config: ExecutionConfig, runId: string, source: Source, workflowRevision: number) {
  return transaction(pool, async connection => {
    await lockProject(connection, config.projectId);
    const [run] = await rows<{ status: string; stage: string; reason: string }>(connection,
      'SELECT status, stage, reason FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [config.projectId, runId]);
    if (run?.status !== 'succeeded' || run.stage !== 'pr_review') return false;
    const reviewedDraft = run.reason === 'pr_reviewed' && source.draft;
    if (!reviewedDraft && run.reason !== 'pr_intake_denied') return false;
    const [work] = await rows<WorkRow & { lease_expires_at: Date | null }>(connection, `SELECT * FROM work_items
      WHERE project_id = ? AND run_id = ? AND stage = 'pr_review' FOR UPDATE`, [config.projectId, runId]);
    if (work?.status !== 'succeeded' || work.lease_owner || work.lease_expires_at || work.active_attempt_id) return false;
    const [saved] = await rows<Saved>(connection, 'SELECT data, config FROM delivery_runs WHERE project_id = ? AND run_id = ?', [config.projectId, runId]);
    if (!saved || saved.data.declinedPullCloseout || saved.config.mode !== 'live' || saved.config.repository !== config.repository
      || saved.config.baseBranch !== config.baseBranch || saved.config.githubCredentialId !== config.githubCredentialId) return false;
    const [sourceRow] = await rows(connection, `SELECT run_id FROM github_pr_sources WHERE project_id = ? AND run_id = ? AND repository = ?
      AND pull_number = ? AND source_digest = ? AND head_sha = ? AND base_sha = ? AND pr_url = ?`,
    [config.projectId, runId, config.repository, source.pullNumber, source.sourceDigest, source.headSha, source.baseSha, source.url]);
    if (!sourceRow) return false;
    let closeout: DeclinedPullCloseout = { ...source, executionRevision: config.revision, workflowRevision, checks: [] };
    if (reviewedDraft) {
      const review = saved.data.prReview;
      if (!review || review.sourceDigest !== source.sourceDigest || review.headSha !== source.headSha || review.baseSha !== source.baseSha) return false;
      const [completed] = await rows(connection, `SELECT run_id FROM github_pr_reviews WHERE project_id = ? AND run_id = ?
        AND pull_number = ? AND source_digest = ? AND status = 'confirmed'`, [config.projectId, runId, source.pullNumber, source.sourceDigest]);
      if (!completed) return false;
      closeout = { ...closeout, disposition: 'reviewed_draft' };
    } else {
      const [receipt] = await rows<{ id: string; response: DecisionModelResponse; evidence: { decision?: { thresholds?: Record<string, number> } } }>(connection, `SELECT
      j.id, j.response, e.evidence FROM stage_evidence e
      JOIN decision_journal j ON j.project_id = e.project_id AND j.id = e.evidence->>'$.decision.decisionId'
      WHERE e.project_id = ? AND e.run_id = ? AND e.stage = 'pr_review' AND e.generation IN (?, ?)
        AND (e.evidence->>'$.outcome' = 'pr_intake_denied' OR e.evidence->>'$.reason' = 'pr_intake_denied')
        AND (j.policy = 'pr_intake_v1' OR (j.policy = 'pr_intake_text_v2' AND e.evidence->>'$.sourceDigest' = ?))
        AND j.status = 'completed' ORDER BY e.generation DESC LIMIT 1`,
      [config.projectId, runId, work.generation, work.generation - 1, source.sourceDigest]);
      if (!receipt) return false;
      const checks = (['valuable', 'dangerous', 'injection'] as const).flatMap(criterion => {
        const value = receipt.response.answers?.[criterion]?.noul, threshold = receipt.evidence.decision?.thresholds?.[criterion];
        if (typeof value !== 'number' || typeof threshold !== 'number') return [];
        return (criterion === 'valuable' ? value < threshold : value > threshold) ? [{ criterion, value, threshold }] : [];
      });
      if (!checks.length) return false;
      closeout = { ...closeout, decisionId: receipt.id, checks };
    }
    if (!await authorized(connection, config, closeout)) return false;
    const generation = work.generation + 1;
    await execute(connection, "UPDATE delivery_runs SET data = JSON_SET(data, '$.declinedPullCloseout', CAST(? AS JSON)) WHERE project_id = ? AND run_id = ?",
      [JSON.stringify(closeout), config.projectId, runId]);
    await execute(connection, "UPDATE work_items SET status = 'queued', reason = NULL, generation = ?, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?", [generation, work.id]);
    await execute(connection, "UPDATE unit_runs SET status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6) WHERE project_id = ? AND id = ?", [config.projectId, runId]);
    await appendEvent(connection, config.projectId, runId, 'stage.requeued', { stage: 'pr_review', reason: reviewedDraft ? 'pr_draft_closeout_scheduled' : 'pr_decline_closeout_scheduled', generation,
      ...(closeout.decisionId ? { decisionId: closeout.decisionId } : {}) });
    await schedule(connection, { ...work, generation });
    return true;
  });
}

export function declinedPullActions(pool: Pool, claim: Claim) {
  return rows<Action>(pool, 'SELECT kind, actor_id, ref FROM github_declined_pull_actions WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
}

export async function beginDeclinedPullAction(pool: Pool, claim: Claim, config: ExecutionConfig, closeout: DeclinedPullCloseout, kind: Kind, actorId: number, body: string) {
  return transaction(pool, async connection => {
    if (claim.stage !== 'pr_review' || !await validClaim(connection, claim)) throw new Error('lease_lost');
    const [saved] = await rows<Saved>(connection, 'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
    if (!saved?.data.declinedPullCloseout || decisionDigest(saved.config) !== decisionDigest(config)
      || decisionDigest(saved.data.declinedPullCloseout) !== decisionDigest(closeout)
      || !await authorized(connection, config, closeout)) return 'disabled';
    const params = [claim.projectId, closeout.pullNumber, closeout.sourceDigest];
    const actions = await rows<Action & { run_id: string }>(connection, `SELECT kind, run_id, actor_id, ref FROM github_declined_pull_actions
      WHERE project_id = ? AND pull_number = ? AND source_digest = ?`, params);
    if (actions.some(action => action.kind === kind)) return 'exists';
    if (kind === 'close' && !actions.some(action => action.kind === 'comment' && action.run_id === claim.runId && action.ref
      && Number(action.actor_id) === actorId)) return 'disabled';
    const grant = decisionDigest({ closeout, kind, actorId, body, repository: config.repository, runId: claim.runId });
    await execute(connection, `INSERT INTO github_declined_pull_actions(project_id, pull_number, source_digest, run_id, kind, actor_id, grant_digest)
      VALUES (?, ?, ?, ?, ?, ?, ?)`, [...params, claim.runId, kind, actorId, grant]);
    return 'started';
  });
}

export async function confirmDeclinedPullAction(pool: Pool, claim: Claim, kind: Kind, ref: string) {
  return transaction(pool, async connection => {
    if (!await validClaim(connection, claim)) throw new Error('lease_lost');
    const result = await execute(connection, `UPDATE github_declined_pull_actions SET ref = ?
      WHERE project_id = ? AND run_id = ? AND kind = ? AND (ref IS NULL OR ref = ?)`, [ref, claim.projectId, claim.runId, kind, ref]);
    if (result.affectedRows !== 1) throw new Error('pr_decline_receipt_changed');
  });
}
