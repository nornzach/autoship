import type { Pool, PoolConnection } from 'mysql2/promise';
import type { DeliveryData, ExecutionConfig, IssueResolution, IssueResolutionCandidate } from '../../contracts/src/delivery.js';
import type { WorkflowConfiguration } from '../../contracts/src/configuration.js';
import type { RepositoryProfile } from '../../contracts/src/profile.js';
import { verificationPolicy } from '../../contracts/src/profile.js';
import { browserVerificationValid } from '../../delivery/src/browser-verification.js';
import { validClaim } from './claim.js';
import { decisionDigest } from './decision-journal.js';
import { execute, rows, transaction } from './db.js';
import { appendEvent, lockProject, schedule } from './store.js';
import type { Claim, WorkRow } from './store.js';

type Kind = 'comment' | 'close';
interface Action { run_id: string; grant_digest: string; actor_id: number | string; ref: string | null; }

async function currentAuthority(connection: PoolConnection, config: ExecutionConfig, resolution: IssueResolution): Promise<boolean> {
  const [execution] = await rows<{ permitted: number }>(connection, `SELECT enabled AND mode = 'live' AND revision = ?
    AND repository = ? AND base_branch = ? AND executor_id = ? AND github_credential_id <=> ? AS permitted
    FROM project_execution WHERE project_id = ? FOR SHARE`, [resolution.executionRevision, config.repository, config.baseBranch,
    config.executorId, config.githubCredentialId ?? null, config.projectId]);
  const [policy] = await rows<{ revision: number | string; value_json: WorkflowConfiguration }>(connection, `SELECT revision, value_json
    FROM system_configs WHERE scope_type = 'project' AND scope_id = ? AND config_key = 'workflow' FOR SHARE`, [config.projectId]);
  const [profile] = await rows<{ profile: RepositoryProfile }>(connection, 'SELECT profile FROM repository_profiles WHERE project_id = ? FOR SHARE', [config.projectId]);
  return Number(execution?.permitted) === 1 && !!policy && Number(policy.revision) === resolution.workflowRevision && policy.value_json.delivery === 'github'
    && profile?.profile.integration.merge === 'auto' && profile.profile.notify.issueComment;
}

export class IssueResolutionStore {
  constructor(readonly pool: Pool) {}

  async enqueue(config: ExecutionConfig, runId: string, issueNumber: number, sourceDigest: string, workflowRevision: number, title?: string): Promise<boolean> {
    return transaction(this.pool, async connection => {
      await lockProject(connection, config.projectId);
      const [run] = await rows<{ status: string; stage: string; reason: string }>(connection,
        'SELECT status, stage, reason FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [config.projectId, runId]);
      const afterDelivery = run?.status === 'succeeded' && run.stage === 'observing' && run.reason === 'released';
      if (!run || (!afterDelivery && run.status !== 'waiting_model_capacity')) return false;
      const awaitingPlan = run.stage === 'planning' && run.reason === 'decision_outcome_unknown';
      const historical = awaitingPlan || run.stage === 'planning' && ['issue_not_reproducible', 'issue_resolution_gate_denied', 'issue_resolution_not_verified'].includes(run.reason);
      if (!afterDelivery && !historical && (run.stage !== 'verification' || !['live_review_gate_denied', 'issue_resolution_gate_denied'].includes(run.reason))) return false;
      const [work] = await rows<WorkRow & { lease_expires_at: Date | null }>(connection,
        'SELECT * FROM work_items WHERE project_id = ? AND run_id = ? AND stage = ? FOR UPDATE', [config.projectId, runId, run.stage]);
      if (!work || work.status !== run.status || work.reason !== (afterDelivery ? null : run.reason) || work.active_attempt_id || work.lease_owner || work.lease_expires_at) return false;
      const [saved] = await rows<{ data: DeliveryData; config: ExecutionConfig }>(connection, 'SELECT data, config FROM delivery_runs WHERE project_id = ? AND run_id = ?', [config.projectId, runId]);
      if (!saved || saved.config.mode !== 'live' || saved.config.repository !== config.repository || saved.config.baseBranch !== config.baseBranch
        || saved.config.githubCredentialId !== config.githubCredentialId || saved.config.executorId !== config.executorId
        || saved.data.profile?.adapter !== 'general' || !saved.data.decision || saved.data.planRejection) return false;
      if (!historical && (!saved.data.baseline?.reproduced || !saved.data.acceptance?.tests?.length || !saved.data.verification?.passed
        || saved.data.verification.policy !== verificationPolicy(saved.data.profile) || !browserVerificationValid(saved.data) || !saved.data.plannedPaths?.length)) return false;
      if (afterDelivery) {
        const decision = saved.data.requirementDecision;
        if (!saved.data.release || decision?.outcome !== 'compatible_subset' || decision.sourceDigest !== sourceDigest
          || saved.data.issueResolution || !decision.clauses?.length) return false;
        const coverageCanBeRechecked = decision.clauses.every((clause, index) => {
          const fulfills = decision.answers?.[`fulfills_${index}`];
          return clause.disposition !== 'unknown' && (clause.disposition !== 'preserve' || fulfills?.type === 'noul' && (fulfills.noul ?? 0) >= 0.8);
        });
        if (!coverageCanBeRechecked) return false;
      }
      if (run.reason === 'live_review_gate_denied' && saved.data.requirementDecision?.outcome === 'compatible_subset' && work.attempt_count <= 5) {
        const [endpointReview] = await rows(connection, `SELECT 1 FROM stage_evidence e
          WHERE e.project_id = ? AND e.run_id = ? AND e.stage = 'verification' AND e.generation = ?
            AND e.evidence->>'$.policy' = 'issue_compatible_change_v2'
            AND NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.project_id = e.project_id AND a.run_id = e.run_id
              AND a.kind = 'stage.requeued' AND a.data->>'$.reason' = 'review_endpoint_evidence_added')`,
        [config.projectId, runId, work.generation - 1]);
        if (endpointReview) return false;
      }
      const [source] = await rows(connection, `SELECT s.run_id FROM github_sources s WHERE s.project_id = ? AND s.run_id = ?
        AND s.issue_number = ? AND s.source_digest = ?
        AND NOT EXISTS (SELECT 1 FROM github_sources other JOIN external_actions action ON action.project_id = other.project_id AND action.run_id = other.run_id
          WHERE other.project_id = s.project_id AND other.issue_number = s.issue_number AND action.authorization_revoked_at IS NULL
            AND (? = FALSE OR other.run_id <> s.run_id))`,
      [config.projectId, runId, issueNumber, sourceDigest, afterDelivery]);
      if (!source) return false;
      const previous = saved.data.issueResolution;
      if (awaitingPlan && (previous || !title || title.length > 148)) return false;
      const repairCoverage = previous && !previous.historical && !previous.coverageRepair;
      const upgradeEvidence = previous && !previous.authorizationEvidenceVersion && !repairCoverage;
      const replayIndividualTests = previous?.authorizationEvidenceVersion === 2 && !!previous.evidence && !previous.evidence.testResults
        && !!(previous.historicalAcceptance ?? previous.coverageRepair?.acceptance ?? saved.data.acceptance)?.tests?.length;
      const upgradeHistoricalReplay = previous?.historical && !previous.historicalReplayVersion && !previous.evidence && run.reason === 'issue_resolution_not_verified';
      let browserSatisfiedRetry = false;
      if (previous?.historical && !previous.evidence && !previous.satisfied && !previous.verified
        && run.reason === 'issue_resolution_not_verified' && saved.data.profile?.verification.acceptance.kind === 'browser'
        && saved.data.browserReview?.allowed && saved.data.browserReview.decisionId) {
        const [frozen] = await rows<{ n: number }>(connection, `SELECT COUNT(*) AS n FROM stage_evidence
          WHERE project_id = ? AND run_id = ? AND stage = 'planning' AND evidence->>'$.reason' = 'issue_not_reproducible'
            AND evidence->>'$.acceptanceDigest' = ? AND JSON_LENGTH(evidence, '$.tests.expected') > 0`,
          [config.projectId, runId, saved.data.browserReview.acceptanceDigest]);
        browserSatisfiedRetry = Number(frozen?.n) > 0;
      }
      if (previous && (previous.verified || previous.issueNumber !== issueNumber || previous.sourceDigest !== sourceDigest
        || (!upgradeHistoricalReplay && !browserSatisfiedRetry && (run.reason !== 'issue_resolution_gate_denied' || !previous.evidence || (!repairCoverage && !upgradeEvidence && !replayIndividualTests))))) return false;
      const delivered = awaitingPlan ? await rows<IssueResolutionCandidate>(connection, `SELECT a.pr_number AS prNumber, a.pr_url AS prUrl, a.head_sha AS headSha, m.ref AS mergeSha
        FROM external_actions a JOIN followup_actions m ON m.project_id = a.project_id AND m.run_id = a.run_id
        JOIN delivery_runs d ON d.project_id = a.project_id AND d.run_id = a.run_id
        JOIN unit_runs r ON r.project_id = a.project_id AND r.id = a.run_id
        JOIN change_units u ON u.project_id = r.project_id AND u.id = r.unit_id
        WHERE a.project_id = ? AND a.status = 'confirmed' AND a.pr_number IS NOT NULL AND m.kind = 'merge' AND m.status = 'confirmed'
          AND d.config->>'$.mode' = 'live' AND d.config->>'$.repository' = ? AND d.config->>'$.baseBranch' = ?
          AND d.data->>'$.verification.passed' = 'true' AND d.data->>'$.integration.merged' = 'true'
          AND d.data->>'$.integration.mergeSha' = m.ref AND d.data->>'$.externalPull.number' = CAST(a.pr_number AS CHAR)
          AND (BINARY u.title = BINARY ? OR BINARY u.title = BINARY CONCAT('[autoship] ', ?))
        ORDER BY m.updated_at DESC LIMIT 3`, [config.projectId, config.repository, config.baseBranch, title!, title!]) : [];
      if (awaitingPlan && !delivered.length) return false;
      const candidates = afterDelivery ? await rows<IssueResolutionCandidate>(connection, `SELECT a.pr_number AS prNumber, a.pr_url AS prUrl, a.head_sha AS headSha, m.ref AS mergeSha
        FROM external_actions a JOIN followup_actions m ON m.project_id = a.project_id AND m.run_id = a.run_id AND m.kind = 'merge'
        JOIN followup_actions published ON published.project_id = a.project_id AND published.run_id = a.run_id AND published.kind = 'release'
        WHERE a.project_id = ? AND a.run_id = ? AND a.status = 'confirmed' AND a.pr_number IS NOT NULL
          AND m.status = 'confirmed' AND m.ref = ? AND published.status = 'confirmed' AND published.ref IS NOT NULL`,
      [config.projectId, runId, saved.data.release!.commitSha]) : historical ? previous?.candidates ?? delivered : previous?.evidence ? [previous.evidence] : await rows<IssueResolutionCandidate>(connection, `SELECT a.pr_number AS prNumber, a.pr_url AS prUrl, a.head_sha AS headSha, m.ref AS mergeSha
        FROM external_actions a JOIN followup_actions m ON m.project_id = a.project_id AND m.run_id = a.run_id
        JOIN delivery_runs d ON d.project_id = a.project_id AND d.run_id = a.run_id
        WHERE a.project_id = ? AND a.status = 'confirmed' AND a.pr_number IS NOT NULL AND m.kind = 'merge' AND m.status = 'confirmed'
          AND d.config->>'$.mode' = 'live' AND d.config->>'$.repository' = ? AND d.config->>'$.baseBranch' = ?
          AND d.data->>'$.verification.passed' = 'true' AND d.data->>'$.integration.merged' = 'true'
          AND d.data->>'$.integration.mergeSha' = m.ref AND m.ref <> ?
          AND JSON_OVERLAPS(JSON_EXTRACT(d.data, '$.edits[*].path'), CAST(? AS JSON))
        ORDER BY m.updated_at DESC LIMIT 4`, [config.projectId, config.repository, config.baseBranch, saved.data.baseSha ?? '', JSON.stringify(saved.data.plannedPaths)]);
      if (!historical && !candidates.length) return false;
      const authority = { issueNumber, sourceDigest, executionRevision: config.revision, workflowRevision, authorizationEvidenceVersion: 3 } as const;
      const { evidence: _previousEvidence, ...previousWithoutEvidence } = previous ?? {};
      const resolution: IssueResolution = replayIndividualTests
        ? { ...previousWithoutEvidence, ...authority, candidates: [previous.evidence!] }
        : browserSatisfiedRetry ? { ...previous!, ...authority }
        : upgradeEvidence && !upgradeHistoricalReplay ? { ...previous, ...authority }
        : { ...authority, candidates, ...(afterDelivery ? { afterDelivery: true } : {}), ...(historical ? { historical: true, historicalReplayVersion: 2 } : {}),
          ...(repairCoverage && previous.evidence ? { coverageRepair: { previous: previous.evidence } } : {}) };
      if (!await currentAuthority(connection, config, resolution)) return false;
      await execute(connection, 'UPDATE delivery_runs SET data = ? WHERE project_id = ? AND run_id = ?', [JSON.stringify({ ...saved.data, issueResolution: resolution }), config.projectId, runId]);
      const generation = work.generation + Number(afterDelivery);
      await execute(connection, "UPDATE work_items SET status = 'queued', reason = NULL, generation = ?, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?", [generation, work.id]);
      await execute(connection, "UPDATE unit_runs SET status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6) WHERE id = ?", [runId]);
      await appendEvent(connection, config.projectId, runId, 'stage.requeued', { stage: work.stage,
        reason: afterDelivery ? 'issue_post_delivery_recheck' : browserSatisfiedRetry ? 'issue_resolution_satisfied_retry' : upgradeEvidence || upgradeHistoricalReplay || replayIndividualTests ? 'issue_resolution_evidence_upgraded' : repairCoverage ? 'issue_resolution_coverage_repair' : 'issue_resolution_scheduled', generation });
      await schedule(connection, { ...work, generation });
      return true;
    });
  }

  async actions(claim: Claim): Promise<Partial<Record<Kind, Action>>> {
    const actions = await rows<Action & { kind: Kind }>(this.pool, `SELECT kind, run_id, grant_digest, actor_id, ref
      FROM github_issue_resolution_actions WHERE project_id = ? AND run_id = ?`, [claim.projectId, claim.runId]);
    return Object.fromEntries(actions.map(action => [action.kind, action]));
  }

  async begin(claim: Claim, config: ExecutionConfig, resolution: IssueResolution, kind: Kind, actorId: number): Promise<boolean> {
    return transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim) || claim.stage !== (resolution.afterDelivery ? 'observing' : resolution.historical ? 'planning' : 'verification')) throw new Error('lease_lost');
      const [saved] = await rows<{ data: DeliveryData }>(connection, 'SELECT data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      const decisionId = resolution.verified?.decisionId ?? resolution.satisfied?.reviewDecisionId;
      if (!decisionId || decisionDigest(saved?.data.issueResolution) !== decisionDigest(resolution)
        || !await currentAuthority(connection, config, resolution)) throw new Error('issue_resolution_authority_changed');
      const [decision] = await rows(connection, "SELECT id FROM decision_journal WHERE project_id = ? AND id = ? AND status = 'completed'",
        [claim.projectId, decisionId]);
      if (!decision) throw new Error('issue_resolution_authority_changed');
      const [source] = await rows(connection, `SELECT s.run_id FROM github_sources s WHERE s.project_id = ? AND s.run_id = ? AND s.issue_number = ? AND s.source_digest = ?
        AND NOT EXISTS (SELECT 1 FROM github_issue_plan_comments c WHERE c.project_id = s.project_id AND c.issue_number = s.issue_number)`,
        [claim.projectId, claim.runId, resolution.issueNumber, resolution.sourceDigest]);
      if (!source) throw new Error('issue_resolution_authority_changed');
      if (kind === 'close') {
        const [comment] = await rows(connection, `SELECT ref FROM github_issue_resolution_actions WHERE project_id = ? AND run_id = ?
          AND issue_number = ? AND source_digest = ? AND kind = 'comment' AND ref IS NOT NULL`, [claim.projectId, claim.runId, resolution.issueNumber, resolution.sourceDigest]);
        if (!comment) throw new Error('issue_resolution_comment_missing');
      }
      const [prior] = await rows<Action>(connection, `SELECT run_id, grant_digest, actor_id, ref FROM github_issue_resolution_actions
        WHERE project_id = ? AND issue_number = ? AND source_digest = ? AND kind = ?`, [claim.projectId, resolution.issueNumber, resolution.sourceDigest, kind]);
      if (prior) return false;
      const grant = decisionDigest({ kind, actorId, runId: claim.runId, repository: config.repository, resolution });
      await execute(connection, `INSERT INTO github_issue_resolution_actions(project_id, run_id, issue_number, source_digest, kind, grant_digest, actor_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, [claim.projectId, claim.runId, resolution.issueNumber, resolution.sourceDigest, kind, grant, actorId]);
      await appendEvent(connection, claim.projectId, claim.runId, 'stage.progress', { stage: claim.stage, generation: claim.generation, outcome: `issue_resolution_${kind}_started` });
      return true;
    });
  }

  async confirm(claim: Claim, kind: Kind, ref: string): Promise<void> {
    await transaction(this.pool, async connection => {
      if (!await validClaim(connection, claim)) throw new Error('lease_lost');
      const updated = await execute(connection, `UPDATE github_issue_resolution_actions SET ref = ?
        WHERE project_id = ? AND run_id = ? AND kind = ? AND (ref IS NULL OR ref = ?)`, [ref, claim.projectId, claim.runId, kind, ref]);
      if (updated.affectedRows !== 1) throw new Error('issue_resolution_receipt_changed');
    });
  }
}
