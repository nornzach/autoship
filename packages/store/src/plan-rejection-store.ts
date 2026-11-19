import type { Pool, PoolConnection } from 'mysql2/promise';
import type { DecisionModelResponse, DeliveryData, ExecutionConfig, IssueRejection, IssueRejectionBasis } from '../../contracts/src/delivery.js';
import type { RepositoryProfile } from '../../contracts/src/profile.js';
import type { WorkflowConfiguration } from '../../contracts/src/configuration.js';
import { validClaim } from './claim.js';
import { decisionDigest } from './decision-journal.js';
import { execute, rows, transaction } from './db.js';
import { appendEvent, lockProject, schedule } from './store.js';
import type { Claim, WorkRow } from './store.js';

type PlanComment = { run_id: string; actor_id: number | string; grant_digest: string; ref: string | null };
type PlanSource = { issue_number: number; source_digest: string };
type SavedRun = { config: ExecutionConfig; data: DeliveryData };
type Action = 'comment' | 'close';
const actionTables: Record<Action, string> = { comment: 'github_issue_plan_comments', close: 'github_issue_plan_closures' };

export function planComment(pool: Pool, claim: Claim, source: PlanSource) {
  return rows<PlanComment>(pool, `SELECT run_id, actor_id, grant_digest, ref FROM github_issue_plan_comments
    WHERE project_id = ? AND issue_number = ? AND source_digest = ?`, [claim.projectId, source.issue_number, source.source_digest]);
}

export function planClosure(pool: Pool, claim: Claim) {
  return rows<{ ref: string | null }>(pool, 'SELECT ref FROM github_issue_plan_closures WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
}

export function rejectionStage(rejection: IssueRejectionBasis) {
  if (rejection.kind === 'intake') return 'relations';
  if (rejection.kind === 'partial') return 'observing';
  if (rejection.kind === 'coverage') return rejection.stage;
  return 'planning';
}

export function rejectionOutcome(rejection: IssueRejectionBasis) {
  switch (rejection.kind) {
    case 'intake': return 'issue_intake_denied';
    case 'contract': return 'issue_contract_preserved';
    case 'partial': return 'released';
    case 'acceptance':
    case 'coverage': return 'issue_unverified_declined';
    default: return 'issue_plan_declined';
  }
}

async function recordedBasis(connection: PoolConnection, work: WorkRow, reason: string, source: PlanSource, data: DeliveryData): Promise<IssueRejectionBasis | null> {
  if (reason === 'issue_intake_denied' && work.stage === 'relations') {
    const [receipt] = await rows<{ id: string; response: DecisionModelResponse; evidence: { decision?: { thresholds?: Record<string, number> } } }>(connection, `SELECT j.id, j.response, e.evidence
      FROM stage_evidence e JOIN decision_journal j ON j.project_id = e.project_id AND j.id = e.evidence->>'$.decision.decisionId'
      WHERE e.project_id = ? AND e.run_id = ? AND e.stage = 'relations' AND e.generation = ?
        AND e.evidence->>'$.outcome' = 'issue_intake_denied' AND j.policy = 'general_issue_gate_v1' AND j.status = 'completed'`,
    [work.project_id, work.run_id, work.generation]);
    if (!receipt) return null;
    const checks = (['actionable', 'injection', 'sensitive'] as const).flatMap(criterion => {
      const value = receipt.response.answers?.[criterion]?.noul;
      const threshold = receipt.evidence.decision?.thresholds?.[criterion];
      if (typeof value !== 'number' || typeof threshold !== 'number') return [];
      return (criterion === 'actionable' ? value < threshold : value > threshold) ? [{ criterion, value, threshold }] : [];
    });
    return checks.length ? { kind: 'intake', decisionId: receipt.id, checks } : null;
  }
  const compatibility = data.requirementDecision;
  if (reason === 'issue_contract_preserved' || reason === 'released') {
    if (!compatibility?.decisionId || compatibility.sourceDigest !== source.source_digest || !compatibility.clauses?.length) return null;
    if (reason === 'issue_contract_preserved' && compatibility.outcome === 'preserve_contract'
      && compatibility.clauses.some(clause => clause.disposition === 'preserve')) {
      return { kind: 'contract', decisionId: compatibility.decisionId, baseSha: compatibility.baseSha, coverageConfirmed: compatibility.coverageConfirmed === true };
    }
    if (reason !== 'released' || compatibility.outcome !== 'compatible_subset' || !data.release || !data.prNumber) return null;
    const preserved = compatibility.clauses.some((clause, index) => {
      if (clause.disposition !== 'preserve') return false;
      const fulfills = compatibility.answers?.[`fulfills_${index}`];
      return fulfills?.type === 'noul' && typeof fulfills.noul === 'number' && fulfills.noul < 0.8;
    });
    const unverified = compatibility.clauses.some(clause => clause.disposition === 'unknown') || compatibility.coverageConfirmed === false;
    if (!preserved && !unverified) return null;
    const [published] = await rows(connection, `SELECT pr_action.run_id FROM external_actions pr_action
      JOIN followup_actions merge_receipt ON merge_receipt.project_id = pr_action.project_id AND merge_receipt.run_id = pr_action.run_id
      JOIN followup_actions release_receipt ON release_receipt.project_id = pr_action.project_id AND release_receipt.run_id = pr_action.run_id
      WHERE pr_action.project_id = ? AND pr_action.run_id = ? AND pr_action.status = 'confirmed' AND pr_action.pr_number = ?
      AND merge_receipt.kind = 'merge' AND merge_receipt.status = 'confirmed' AND merge_receipt.ref = ?
      AND release_receipt.kind = 'release' AND release_receipt.status = 'confirmed' AND release_receipt.ref = ?`,
    [work.project_id, work.run_id, data.prNumber, data.release.commitSha, data.release.url]);
    return published ? { kind: 'partial', decisionId: compatibility.decisionId, releaseSha: data.release.commitSha,
      prNumber: data.prNumber, remainder: preserved ? 'incompatible' : 'unverified' } : null;
  }
  if (reason !== 'acceptance_invalid' && reason !== 'issue_resolution_gate_denied') return null;
  if (work.stage !== 'planning' && work.stage !== 'verification') return null;
  const generation = work.generation - 1;
  const [receipt] = await rows<{ evidence: Record<string, unknown> }>(connection, `SELECT evidence FROM stage_evidence
    WHERE project_id = ? AND run_id = ? AND stage = ? AND generation = ?`, [work.project_id, work.run_id, work.stage, generation]);
  const evidence = receipt?.evidence;
  if (evidence?.outcome !== 'wait' || evidence.reason !== reason) return null;
  if (reason === 'acceptance_invalid') {
    return work.stage === 'planning' && evidence.authorAttempts === 3 && typeof evidence.acceptanceDigest === 'string'
      ? { kind: 'acceptance', generation, authorAttempts: evidence.authorAttempts } : null;
  }
  const resolution = data.issueResolution;
  if (!resolution?.evidence?.testResults || resolution.authorizationEvidenceVersion !== 3 || resolution.verified
    || (!resolution.historical && !resolution.coverageRepair?.acceptance)) return null;
  const decision = evidence.decision as { decisionId?: string; disposition?: string;
    answers?: { matches?: { noul?: number }; dangerous?: { noul?: number } };
    thresholds?: { matches?: number; dangerous?: number } } | undefined;
  const matches = decision?.answers?.matches?.noul, dangerous = decision?.answers?.dangerous?.noul;
  const matchesMin = decision?.thresholds?.matches, dangerousMax = decision?.thresholds?.dangerous;
  if (typeof decision?.decisionId !== 'string' || decision.disposition !== 'rejected'
    || typeof matches !== 'number' || typeof dangerous !== 'number' || typeof matchesMin !== 'number' || typeof dangerousMax !== 'number') return null;
  return { kind: 'coverage', stage: work.stage, generation, decisionId: decision.decisionId, matches, matchesMin, dangerous, dangerousMax };
}

async function currentAuthority(connection: PoolConnection, config: ExecutionConfig, binding: NonNullable<IssueRejection['authority']>, extended: boolean) {
  const [authority] = await rows<{ permitted: number }>(connection, `SELECT enabled AND mode = 'live' AND revision = ? AND repository = ?
    AND base_branch = ? AND github_credential_id <=> ? AS permitted FROM project_execution WHERE project_id = ? FOR SHARE`,
  [binding.executionRevision, config.repository, config.baseBranch, config.githubCredentialId ?? null, config.projectId]);
  const [workflow] = await rows<{ revision: number | string; value_json: WorkflowConfiguration }>(connection, `SELECT revision, value_json FROM system_configs
    WHERE scope_type = 'project' AND scope_id = ? AND config_key = 'workflow' FOR SHARE`, [config.projectId]);
  const [profile] = await rows<{ profile: RepositoryProfile }>(connection,
    'SELECT profile FROM repository_profiles WHERE project_id = ? FOR SHARE', [config.projectId]);
  return Number(authority?.permitted) === 1 && Number(workflow?.revision) === binding.workflowRevision
    && workflow?.value_json.delivery === 'github' && (!extended || workflow.value_json.closeUndeliveredIssues === true)
    && profile?.profile.notify.issueComment === true;
}

export async function enqueuePlanClosure(pool: Pool, config: ExecutionConfig, runId: string, source: PlanSource, workflowRevision: number) {
  return transaction(pool, async connection => {
    await lockProject(connection, config.projectId);
    const [run] = await rows<{ status: string; stage: string; reason: string }>(connection,
      'SELECT status, stage, reason FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [config.projectId, runId]);
    if (!run || !['succeeded', 'waiting_model_capacity'].includes(run.status)) return false;
    const [work] = await rows<WorkRow & { lease_expires_at: Date | null }>(connection, `SELECT * FROM work_items
      WHERE project_id = ? AND run_id = ? AND stage = ? FOR UPDATE`, [config.projectId, runId, run.stage]);
    if (work?.status !== run.status || work.reason !== (run.status === 'succeeded' ? null : run.reason)
      || work.active_attempt_id || work.lease_owner || work.lease_expires_at) return false;
    const [saved] = await rows<SavedRun>(connection, 'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [config.projectId, runId]);
    const rejection = saved?.data.planRejection;
    if (!saved || saved.config.mode !== 'live' || saved.config.repository !== config.repository || saved.config.baseBranch !== config.baseBranch
      || saved.config.githubCredentialId !== config.githubCredentialId) return false;
    let basis: IssueRejectionBasis | null;
    if (rejection) {
      if (run.reason !== 'issue_plan_declined' || rejection.authority || rejection.closure
        || !['internal', 'posted'].includes(rejection.notification ?? '')) return false;
      const { notification: _notification, commentUrl: _commentUrl, ...binding } = rejection;
      basis = binding;
    } else {
      basis = await recordedBasis(connection, work, run.reason, source, saved.data);
    }
    if (!basis || rejectionStage(basis) !== run.stage) return false;
    const decisionId = 'decisionId' in basis ? basis.decisionId : null;
    const [eligible] = await rows(connection, `SELECT s.run_id FROM github_sources s
      WHERE s.project_id = ? AND s.run_id = ? AND s.issue_number = ? AND s.source_digest = ?
        AND (? IS NULL OR EXISTS (SELECT 1 FROM decision_journal j WHERE j.project_id = s.project_id AND j.id = ? AND j.status = 'completed'))`,
    [config.projectId, runId, source.issue_number, source.source_digest, decisionId, decisionId]);
    if (!eligible) return false;
    const authority = { executionRevision: config.revision, workflowRevision };
    if (!await currentAuthority(connection, config, authority, Boolean(basis.kind && basis.kind !== 'plan'))) return false;
    await execute(connection, "UPDATE delivery_runs SET data = JSON_SET(data, '$.planRejection', CAST(? AS JSON)) WHERE project_id = ? AND run_id = ?",
      [JSON.stringify({ ...basis, authority }), config.projectId, runId]);
    const generation = work.generation + Number(run.status === 'succeeded');
    await execute(connection, "UPDATE work_items SET status = 'queued', reason = NULL, generation = ?, next_attempt_at = UTC_TIMESTAMP(6) WHERE id = ?", [generation, work.id]);
    await execute(connection, "UPDATE unit_runs SET status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6) WHERE project_id = ? AND id = ?", [config.projectId, runId]);
    await appendEvent(connection, config.projectId, runId, 'stage.requeued', { stage: work.stage, reason: 'plan_rejection_finalizing', generation,
      ...(decisionId ? { decisionId } : {}) });
    await schedule(connection, { ...work, generation });
    return true;
  });
}

export async function beginPlanAction(pool: Pool, claim: Claim, config: ExecutionConfig, source: PlanSource, kind: Action, body: string, actorId: number) {
  return transaction(pool, async connection => {
    if (!await validClaim(connection, claim)) throw new Error('lease_lost');
    const [saved] = await rows<{ config: ExecutionConfig; data: DeliveryData }>(connection,
      'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
    const workflow = saved?.data.configuration;
    const rejection = saved?.data.planRejection;
    const binding = rejection?.authority ?? (workflow?.revisions.workflow.source === 'project' && workflow.values.workflow.delivery === 'github'
      && saved?.data.profile?.notify.issueComment ? { executionRevision: config.revision, workflowRevision: workflow.revisions.workflow.revision } : null);
    if (!rejection || rejectionStage(rejection) !== claim.stage || saved.config.mode !== 'live'
      || decisionDigest(saved.config) !== decisionDigest(config) || !binding
      || !await currentAuthority(connection, config, binding, Boolean(rejection.kind && rejection.kind !== 'plan'))) return 'disabled';
    const [boundSource] = await rows(connection, `SELECT s.run_id FROM github_sources s WHERE s.project_id = ? AND s.run_id = ?
      AND s.issue_number = ? AND s.source_digest = ? AND NOT EXISTS (SELECT 1 FROM github_sources other
        JOIN external_actions a ON a.project_id = other.project_id AND a.run_id = other.run_id AND a.authorization_revoked_at IS NULL
        WHERE other.project_id = s.project_id AND other.issue_number = s.issue_number AND (? = FALSE OR other.run_id <> s.run_id))
      AND NOT EXISTS (SELECT 1 FROM github_issue_resolution_actions a WHERE a.project_id = s.project_id AND a.issue_number = s.issue_number)`,
    [claim.projectId, claim.runId, source.issue_number, source.source_digest, rejection.kind === 'partial']);
    if (!boundSource) return 'disabled';
    const [comment] = await rows<PlanComment>(connection, 'SELECT run_id, actor_id, grant_digest, ref FROM github_issue_plan_comments WHERE project_id = ? AND issue_number = ? AND source_digest = ?',
      [claim.projectId, source.issue_number, source.source_digest]);
    const grant = decisionDigest({ kind, projectId: claim.projectId, runId: claim.runId, repository: config.repository, source, body, actorId,
      ...binding, rejection });
    if (kind === 'close') {
      if (comment?.run_id !== claim.runId || !comment.ref || Number(comment.actor_id) !== actorId) return 'disabled';
      const [prior] = await rows(connection, 'SELECT run_id FROM github_issue_plan_closures WHERE project_id = ? AND run_id = ?', [claim.projectId, claim.runId]);
      if (prior) return 'exists';
      await execute(connection, 'INSERT INTO github_issue_plan_closures(project_id, run_id, grant_digest) VALUES (?, ?, ?)', [claim.projectId, claim.runId, grant]);
    } else {
      if (comment) return 'exists';
      await execute(connection, `INSERT INTO github_issue_plan_comments(project_id, run_id, issue_number, source_digest, actor_id, grant_digest)
        VALUES (?, ?, ?, ?, ?, ?)`, [claim.projectId, claim.runId, source.issue_number, source.source_digest, actorId, grant]);
    }
    return 'started';
  });
}

export async function confirmPlanAction(pool: Pool, claim: Claim, kind: Action, ref: string) {
  await transaction(pool, async connection => {
    if (!await validClaim(connection, claim)) throw new Error('lease_lost');
    const result = await execute(connection, `UPDATE ${actionTables[kind]} SET ref = ?
      WHERE project_id = ? AND run_id = ? AND (ref IS NULL OR ref = ?)`, [ref, claim.projectId, claim.runId, ref]);
    if (result.affectedRows !== 1) throw new Error('issue_plan_comment_receipt_changed');
  });
}
