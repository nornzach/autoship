import { Ajv } from 'ajv';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { isArtifactRef } from '../../contracts/src/artifact.js';
import { validRepositoryPath } from '../../delivery/src/repository-archive.js';
import { configurationKeys } from '../../contracts/src/configuration.js';
import { browserAcceptancePolicy, browserTestNames } from '../../contracts/src/browser.js';
import { browserTests, parseBrowserSpec } from '../../delivery/src/browser-verification.js';
import type { DeliveryData, ExecutionConfig } from '../../contracts/src/delivery.js';
import { repositoryProfileSchema, validateProfile } from '../../contracts/src/profile.js';
import type { RepositoryProfile } from '../../contracts/src/profile.js';
import { restartClosedIssueSchema, semanticExceptionInputSchema } from '../../contracts/src/recovery.js';
import type { RecoveryView, RestartClosedIssueInput, SemanticExceptionInput, SemanticExceptionReceipt, SemanticExceptionStage } from '../../contracts/src/recovery.js';
import { DomainError } from '../../core/src/invariants.js';
import { generalPlanEvidencePolicy } from '../../core/src/pilot-policy.js';
import { digest } from '../../delivery/src/models.js';
import { validClaim } from './claim.js';
import { validateConfigurationValue } from './configuration-store.js';
import { execute, rows, transaction } from './db.js';
import { decisionDigest } from './decision-journal.js';
import { assertProjectOnboarding } from './onboarding-store.js';
import { appendEvent, lockProject, schedule } from './store.js';
import type { Claim, WorkRow } from './store.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256 = /^[a-f0-9]{64}$/, gitSha = /^[a-f0-9]{40}$/;
const ajv = new Ajv({ coerceTypes: false, removeAdditional: false, ownProperties: true });
ajv.addFormat('uuid', uuid);
const validInput = ajv.compile<SemanticExceptionInput>(semanticExceptionInputSchema);
const validBrowserUpgradeInput = ajv.compile<RestartClosedIssueInput>(restartClosedIssueSchema);
const validProfile = ajv.compile(repositoryProfileSchema);
const receiptColumns = `id, project_id AS projectId, run_id AS runId, work_item_id AS workItemId,
  generation, stage, actor_id AS actorId, reason, binding, decision,
  DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt`;
const denialReason = { planning: 'live_plan_gate_denied', verification: 'live_review_gate_denied' } as const;
type RunRow = { stage: string; status: string; reason: string | null };
type RecoveryWork = WorkRow & { lease_expires_at: Date | null };
type SavedRun = { config: ExecutionConfig; data: DeliveryData };
type SnapshotRow = { path: string; content: string; blob_sha: string };
type BoundSubject = { binding: string; subject: NonNullable<RecoveryView['exception']['subject']> };
type Eligibility = BoundSubject & { decision: Record<string, unknown> };
const isStage = (stage: string): stage is SemanticExceptionStage => stage === 'planning' || stage === 'verification';
const object = <T>(value: T): value is T & Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(text)
  && new Set(value).size === value.length;
// Concrete repository paths, never globs, absolute paths or traversal.
const pathValid = (value: string) => value.length <= 512 && !/[\u0000-\u001f\\*?]/.test(value)
  && value.split('/').every(part => part.length > 0 && part !== '.' && part !== '..');
const jsonDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function scopeIds(projectId: string, runId: string): void {
  if (!uuid.test(projectId) || !uuid.test(runId)) throw new DomainError('invalid_recovery_scope', 400);
}
function unavailable(reason: string): never { throw new DomainError(reason, 409); }

async function lockedRun(connection: PoolConnection, projectId: string, runId: string): Promise<RunRow> {
  await lockProject(connection, projectId);
  const [run] = await rows<RunRow>(connection,
    'SELECT stage, status, reason FROM unit_runs WHERE project_id = ? AND id = ? FOR UPDATE', [projectId, runId]);
  if (!run) throw new DomainError('run_not_found', 404);
  return run;
}
async function lockedWork(connection: PoolConnection, projectId: string, runId: string): Promise<RecoveryWork[]> {
  return rows(connection, 'SELECT * FROM work_items WHERE project_id = ? AND run_id = ? ORDER BY id FOR UPDATE', [projectId, runId]);
}
async function assertHeldScope(connection: PoolConnection, projectId: string, runId: string, scope: DeliveryData['scope']): Promise<string[]> {
  const held = await rows<{ resource: string }>(connection, 'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, runId]);
  // The project lock serializes ownership changes. Never recreate released claims.
  if (!strings(scope) || scope.some(resource => !held.some(row => row.resource === resource))) return unavailable('recovery_scope_lost');
  return scope;
}

// Only the original Jev judgment is exposed, not the stage's plan, source,
// excerpts, route/config snapshots or credentials. Preserve factual values;
// never infer a model response from the waiting reason alone.
function originalDecision(evidence: unknown, stage: SemanticExceptionStage): Record<string, unknown> {
  if (!object(evidence) || evidence.reason !== denialReason[stage] || evidence.outcome !== 'wait'
    || evidence.mode !== 'live' || evidence.recovery !== undefined || evidence.interventionId !== undefined
    || evidence.allowed === true || evidence.judgmentPassed === true || evidence.gateMode === 'advisory'
    || (evidence.disposition !== undefined && evidence.disposition !== 'rejected')
    || typeof evidence.inputDigest !== 'string' || !sha256.test(evidence.inputDigest) || !object(evidence.answers)) {
    return unavailable('recovery_decision_evidence_missing');
  }
  const answers: Record<string, unknown> = {};
  for (const key of ['matches', 'dangerous']) {
    const answer = evidence.answers[key];
    if (!object(answer) || answer.type !== 'noul' || typeof answer.noul !== 'number'
      || !Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1) return unavailable('recovery_decision_evidence_missing');
    answers[key] = { type: answer.type, noul: answer.noul };
  }
  const decision: Record<string, unknown> = { mode: evidence.mode, reason: evidence.reason,
    outcome: evidence.outcome, inputDigest: evidence.inputDigest, answers };
  for (const key of ['model', 'policy', 'decisionId', 'modelCallId', 'planVersion', 'gateMode', 'disposition']) {
    if (typeof evidence[key] === 'string') decision[key] = evidence[key];
  }
  for (const key of ['allowed', 'judgmentPassed', 'reused']) {
    if (typeof evidence[key] === 'boolean') decision[key] = evidence[key];
  }
  for (const [key, fields] of [['thresholds', ['matches', 'dangerous']],
    ['usage', ['input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens']]] as const) {
    const value = evidence[key];
    if (object(value)) decision[key] = Object.fromEntries(fields.filter(field => typeof value[field] === 'number').map(field => [field, value[field]]));
  }
  return decision;
}

function configurationComplete(data: DeliveryData, stage: SemanticExceptionStage): boolean {
  // Absence is the sole legacy review exception. Null/partial/corrupt snapshots
  // are not legacy and cannot be filled from today's runtime configuration.
  if (!Object.hasOwn(data, 'configuration')) return stage === 'verification';
  const config = data.configuration;
  if (!config || !sha256.test(config.digest ?? '') || !object(config.values) || !object(config.revisions)) return false;
  try {
    for (const key of configurationKeys) {
      if (key === 'workflow' && !Object.hasOwn(config.values, key) && !Object.hasOwn(config.revisions, key)) continue;
      validateConfigurationValue(key, config.values[key]);
      const revision = config.revisions[key];
      if (!revision || !['system', 'project'].includes(revision.source) || !Number.isSafeInteger(revision.revision) || revision.revision < 1) return false;
    }
    return decisionDigest({ values: config.values, revisions: config.revisions }) === config.digest;
  } catch { return false; }
}

// Harness metadata can include execution identifiers; these are not the subject
// approved by the operator. All remaining frozen harness facts remain bound.
function stableHarness(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableHarness);
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => ![
    'attemptId', 'attempt_id', 'sessionId', 'session_id', 'createdAt', 'created_at',
    'startedAt', 'started_at', 'finishedAt', 'finished_at', 'endedAt', 'ended_at',
    'updatedAt', 'updated_at', 'completedAt', 'completed_at', 'timestamp',
  ].includes(key)).map(([key, item]) => [key, stableHarness(item)]));
}

async function boundSubject(connection: PoolConnection, projectId: string, runId: string, workItemId: string,
  stage: SemanticExceptionStage, decision: Record<string, unknown>): Promise<BoundSubject> {
  const [current] = await rows<{ enabled: number }>(connection, 'SELECT enabled FROM project_execution WHERE project_id = ?', [projectId]);
  if (Number(current?.enabled) !== 1) return unavailable('recovery_project_paused');
  const [action] = await rows(connection, 'SELECT run_id FROM external_actions WHERE run_id = ? LIMIT 1', [runId]);
  if (action) return unavailable('external_action_reconciliation_required');
  const [saved] = await rows<SavedRun>(connection, 'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ?', [projectId, runId]);
  const missing = stage === 'planning' ? 'recovery_plan_evidence_missing' : 'recovery_review_evidence_missing';
  if (!saved || !object(saved.config) || !object(saved.data)) return unavailable(missing);
  const { config, data } = saved, profile = data.profile;
  if (config.projectId !== projectId || config.mode !== 'live' || data.mode !== 'live' || config.enabled !== true
    || !Number.isSafeInteger(config.revision) || config.revision < 1 || !text(config.baseBranch)
    || !text(config.decisionRoute) || !text(config.codingRoute) || !text(config.agentId)
    || !(config.fallbackRoute === null || text(config.fallbackRoute)) || !validProfile(profile)
    || profile?.adapter !== 'general' || profile.repository !== config.repository || profile.baseBranch !== config.baseBranch) return unavailable(missing);
  try { validateProfile(profile); } catch { return unavailable(missing); }
  if (!configurationComplete(data, stage)) return unavailable(missing);
  const scope = await assertHeldScope(connection, projectId, runId, data.scope);
  const hasArtifact = Object.hasOwn(data, 'repositoryArtifact');
  const sourcePathValid = hasArtifact ? validRepositoryPath : pathValid;
  let snapshotBinding: unknown;
  let snapshotPaths: Set<string>;
  if (hasArtifact) {
    const ref = data.repositoryArtifact, meta = data.snapshotMeta, fileModes = data.repositoryFileModes;
    if (!isArtifactRef(ref) || !object(meta) || !object(fileModes)) return unavailable(missing);
    // Recovery holds the project lock. Validate only immutable ready metadata on
    // this connection, never load archive chunks or fall back to legacy rows.
    const [artifact] = await rows<{ id: string; project_id: string | null; state: string; digest: string | null; byte_size: string | number }>(connection,
      'SELECT id, project_id, state, digest, byte_size FROM source_artifacts WHERE id = ? FOR SHARE', [ref.id]);
    if (!artifact || artifact.state !== 'ready' || artifact.project_id !== projectId
      || !isDeepStrictEqual(ref, { id: artifact.id, digest: artifact.digest, bytes: Number(artifact.byte_size) })) return unavailable(missing);
    const entries = Object.entries(fileModes);
    if (!entries.length || entries.some(([path, mode]) => !validRepositoryPath(path) || !['100644', '100755', '120000'].includes(mode))
      || !Number.isSafeInteger(meta.files) || meta.files !== entries.length
      || !Number.isSafeInteger(meta.totalBytes) || meta.totalBytes < 0 || !text(meta.digest) || !sha256.test(meta.digest)) return unavailable(missing);
    // files/totalBytes cover binary files and symlinks too, not the model text
    // view. Only regular-file keys may establish planned/edit path existence.
    snapshotPaths = new Set(entries.filter(([, mode]) => mode === '100644' || mode === '100755').map(([path]) => path));
    snapshotBinding = { repositoryArtifact: ref, snapshotMeta: meta, repositoryFileModes: fileModes };
  } else {
    const snapshot = await rows<SnapshotRow>(connection, 'SELECT path, content, blob_sha FROM snapshot_files WHERE project_id = ? AND run_id = ? ORDER BY path', [projectId, runId]);
    // Preserve the historical ordering, content/hash checks and binding exactly.
    snapshot.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    if (!snapshot.length || snapshot.some(row => !pathValid(row.path) || typeof row.content !== 'string' || !gitSha.test(row.blob_sha))) return unavailable(missing);
    if (data.snapshotMeta && (data.snapshotMeta.files !== snapshot.length
      || data.snapshotMeta.totalBytes !== snapshot.reduce((sum, row) => sum + Buffer.byteLength(row.content), 0)
      || data.snapshotMeta.digest !== jsonDigest(snapshot.map(row => [row.path, row.blob_sha])))) return unavailable(missing);
    snapshotPaths = new Set(snapshot.map(row => row.path));
    snapshotBinding = snapshot.map(row => ({ path: row.path, content: row.content, blobSha: row.blob_sha }));
  }
  const acceptance = data.acceptance;
  if (!gitSha.test(data.baseSha ?? '') || !gitSha.test(data.baseTree ?? '') || !text(data.plan)
    || !strings(data.plannedPaths) || !data.plannedPaths.every(sourcePathValid)
    || data.plannedPaths.some(path => !snapshotPaths.has(path))
    || !acceptance || !text(acceptance.content) || !sha256.test(acceptance.digest) || jsonDigest(acceptance.content) !== acceptance.digest
    || !text(acceptance.path) || !pathValid(acceptance.path) || acceptance.path !== profile.verification.acceptance.mountPath
    || acceptance.packageDir !== profile.verification.acceptance.packageDir || !text(acceptance.authorRoute) || !text(acceptance.authorModel)
    || !strings(acceptance.tests)) return unavailable(missing);
  if (profile.verification.acceptance.kind === 'browser') {
    try {
      const spec = parseBrowserSpec(acceptance.content, profile.verification.acceptance.testPrefix);
      if (decisionDigest(acceptance.tests) !== decisionDigest(browserTestNames(spec)) || !data.baseline?.browser
        || !browserTests(spec, data.baseline.browser).failed.length) return unavailable(missing);
    } catch { return unavailable(missing); }
  } else if (!acceptance.tests.every(name => /^Test[A-Za-z0-9_]*$/.test(name))) return unavailable(missing);
  if (stage === 'planning' && (data.baseline?.reproduced !== true || data.baseline.acceptancePassed !== false
    || data.baseline.regressionPassed !== true || !sha256.test(data.baseline.outputDigest)
    || !object(data.isolation) || !Object.keys(data.isolation).length)) return unavailable(missing);
  let edits: { path: string; content: string }[] | null = null;
  if (stage === 'verification') {
    if (!Array.isArray(data.edits) || !data.edits.length || !sha256.test(data.artifactDigest ?? '')
      || !object(data.harness) || !Object.keys(data.harness).length) return unavailable(missing);
    if (data.edits.some(edit => !object(edit) || !text(edit.path) || !sourcePathValid(edit.path) || typeof edit.content !== 'string'
      || !data.plannedPaths!.includes(edit.path) || !snapshotPaths.has(edit.path))) return unavailable(missing);
    edits = data.edits.map(edit => ({ path: edit.path, content: edit.content }));
    // Historical artifact hashes use path/content insertion order, not MySQL's
    // JSON key order. Reconstruct that representation and bind the actual edits.
    if (new Set(edits.map(edit => edit.path)).size !== edits.length || jsonDigest(edits) !== data.artifactDigest) return unavailable(missing);
  }
  return { binding: decisionDigest({ projectId, runId, workItemId, stage, config,
    configurationDigest: data.configuration?.digest ?? null, profile, scope: [...scope].sort(),
    baseSha: data.baseSha, baseTree: data.baseTree, plan: data.plan, plannedPaths: data.plannedPaths, acceptance,
    ...(stage === 'planning' ? { baseline: { reproduced: data.baseline!.reproduced, acceptancePassed: data.baseline!.acceptancePassed,
      regressionPassed: data.baseline!.regressionPassed, outputDigest: data.baseline!.outputDigest }, isolation: stableHarness(data.isolation) }
      : { artifactDigest: data.artifactDigest, edits, harness: stableHarness(data.harness) }),
    decision, snapshot: snapshotBinding }),
    subject: { plan: data.plan, paths: stage === 'planning' ? data.plannedPaths : edits!.map(edit => edit.path),
      base: data.baseSha!, artifact: stage === 'verification' ? data.artifactDigest! : null } };
}

async function eligible(connection: PoolConnection, projectId: string, runId: string, run: RunRow,
  work: RecoveryWork | undefined, allWork: RecoveryWork[]): Promise<Eligibility> {
  if (!isStage(run.stage) || run.status !== 'waiting_model_capacity' || run.reason !== denialReason[run.stage]
    || !work || work.stage !== run.stage || work.status !== run.status || work.reason !== run.reason) return unavailable('recovery_not_semantic_wait');
  if (allWork.some(item => item.status === 'running' || item.lease_owner !== null || item.active_attempt_id !== null || item.lease_expires_at !== null)) return unavailable('recovery_active_lease');
  if (work.generation < 2 || work.generation >= 4294967295) return unavailable('recovery_generation_unavailable');
  const [priorException] = await rows(connection, 'SELECT id FROM run_interventions WHERE project_id = ? AND run_id = ? AND work_item_id = ? AND generation = ?',
    [projectId, runId, work.id, work.generation - 1]);
  if (priorException) return unavailable('recovery_decision_evidence_missing');
  const [evidence] = await rows<{ evidence: unknown }>(connection,
    'SELECT evidence FROM stage_evidence WHERE project_id = ? AND run_id = ? AND stage = ? AND generation = ?',
    [projectId, runId, run.stage, work.generation - 1]);
  const decision = originalDecision(evidence?.evidence, run.stage);
  return { decision, ...await boundSubject(connection, projectId, runId, work.id, run.stage, decision) };
}

export class RunRecoveryStore {
  constructor(readonly pool: Pool) {}

  async retryObservation(projectId: string, runId: string, input: RestartClosedIssueInput, actorId: string): Promise<{ id: string; stage: string; generation: number }> {
    return this.retryStageWait(projectId, runId, input, actorId, 'observing', 'failed', null, 'operator_observation_retry');
  }
  async retryPlanning(projectId: string, runId: string, input: RestartClosedIssueInput, actorId: string): Promise<{ id: string; stage: string; generation: number }> {
    return this.retryStageWait(projectId, runId, input, actorId, 'planning', 'waiting_model_capacity', ['browser_acceptance_rejected', 'acceptance_invalid', 'browser_acceptance_invalid'], 'operator_planning_retry');
  }
  private async retryStageWait(projectId: string, runId: string, input: RestartClosedIssueInput, actorId: string,
    stage: 'observing' | 'planning', status: string, reason: string | readonly string[] | null, interventionReason: string): Promise<{ id: string; stage: string; generation: number }> {
    scopeIds(projectId, runId);
    if (!validBrowserUpgradeInput(input) || !uuid.test(actorId)) throw new DomainError('invalid_observation_retry', 400);
    return transaction(this.pool, async connection => {
      const run = await lockedRun(connection, projectId, runId);
      const allWork = await lockedWork(connection, projectId, runId);
      const work = allWork.find(item => item.stage === stage);
      const [existing] = await rows<{ id: string }>(connection, `SELECT id FROM run_interventions
        WHERE project_id = ? AND run_id = ? AND stage = ? AND reason = ?
          AND generation = ? AND actor_id = ? LIMIT 1`, [projectId, runId, stage, interventionReason, input.generation + 1, actorId]);
      if (existing) return { id: existing.id, stage, generation: input.generation + 1 };
      const reasonList = reason === null ? null : typeof reason === 'string' ? [reason] : reason;
      if (run.stage !== stage || run.status !== status || (reasonList && !reasonList.includes(run.reason ?? '')) || !work || work.status !== status
        || (reasonList && !reasonList.includes(work.reason ?? '')) || allWork.some(item => item.status === 'cancelled')) return unavailable('recovery_not_available');
      if (stage === 'planning' && run.reason === 'acceptance_invalid') {
        const [prof] = await rows<{ profile: { verification: { acceptance: { kind: string } } } }>(connection,
          'SELECT profile FROM repository_profiles WHERE project_id = ? FOR SHARE', [projectId]);
        if (prof?.profile.verification.acceptance.kind !== 'browser') return unavailable('recovery_not_available');
      }
      if (work.generation !== input.generation) return unavailable('recovery_stale_generation');
      if (allWork.some(item => item.status === 'queued' || item.status === 'running' || item.lease_owner !== null
        || item.active_attempt_id !== null || item.lease_expires_at !== null)) return unavailable('recovery_active_lease');
      const [unknown] = await rows(connection, `SELECT 1 FROM external_actions WHERE project_id = ? AND run_id = ? AND status = 'unknown'
        UNION ALL SELECT 1 FROM followup_actions WHERE project_id = ? AND run_id = ? AND status = 'unknown'
        UNION ALL SELECT 1 FROM github_pr_review_actions WHERE project_id = ? AND run_id = ? AND status = 'unknown' LIMIT 1`,
      [projectId, runId, projectId, runId, projectId, runId]);
      if (unknown) return unavailable('external_action_reconciliation_required');
      const [activeAttempt] = await rows(connection, `SELECT a.id FROM attempts a JOIN work_items w
        ON w.project_id = a.project_id AND w.id = a.work_item_id
        WHERE w.project_id = ? AND w.run_id = ? AND (a.status = 'running' OR a.ended_at IS NULL) LIMIT 1`, [projectId, runId]);
      const [activeJob] = await rows(connection, `SELECT id FROM executor_jobs WHERE project_id = ? AND run_id = ?
        AND (status IN ('queued', 'running', 'cancel_requested', 'unknown') OR lease_expires_at IS NOT NULL) LIMIT 1`, [projectId, runId]);
      if (activeAttempt || activeJob) return unavailable('recovery_active_lease');
      const [current] = await rows<{ enabled: number }>(connection, 'SELECT enabled FROM project_execution WHERE project_id = ? FOR UPDATE', [projectId]);
      if (!current || Number(current.enabled) !== 1) return unavailable('recovery_project_paused');
      const [saved] = await rows<SavedRun>(connection, 'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ? FOR UPDATE', [projectId, runId]);
      const binding = jsonDigest({ stage, generation: input.generation, reason: run.reason,
        prNumber: saved?.data.prNumber ?? null, headSha: saved?.data.headSha ?? null, mergeSha: saved?.data.integration?.mergeSha ?? null });
      const id = randomUUID(), generation = work.generation + 1;
      await execute(connection, `INSERT INTO run_interventions
        (id, request_id, project_id, run_id, work_item_id, generation, stage, actor_id, reason, binding, decision, request_digest)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, randomUUID(), projectId, runId, work.id, generation, stage, actorId, interventionReason, binding,
        JSON.stringify({ outcome: 'retry', reason: run.reason }), jsonDigest(input)]);
      const queued = await execute(connection, `UPDATE work_items SET status = 'queued', reason = NULL, generation = ?, next_attempt_at = UTC_TIMESTAMP(6)
        WHERE project_id = ? AND run_id = ? AND id = ? AND generation = ? AND stage = ? AND status = ?
          AND lease_owner IS NULL AND lease_expires_at IS NULL AND active_attempt_id IS NULL`,
      [generation, projectId, runId, work.id, input.generation, stage, status]);
      const resumed = await execute(connection, `UPDATE unit_runs SET status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6)
        WHERE project_id = ? AND id = ? AND stage = ? AND status = ?`, [projectId, runId, stage, status]);
      if (queued.affectedRows !== 1 || resumed.affectedRows !== 1) return unavailable('recovery_stale_generation');
      await appendEvent(connection, projectId, runId, 'stage.requeued', { stage, reason: interventionReason, generation: input.generation, interventionId: id });
      await schedule(connection, { ...work, generation });
      return { id, stage, generation };
    });
  }
  async view(projectId: string, runId: string): Promise<RecoveryView> {
    scopeIds(projectId, runId);
    return transaction(this.pool, async connection => {
      const run = await lockedRun(connection, projectId, runId);
      const allWork = await lockedWork(connection, projectId, runId), work = allWork.find(item => item.stage === run.stage);
      const history = await rows<SemanticExceptionReceipt>(connection,
        `SELECT ${receiptColumns} FROM run_interventions WHERE project_id = ? AND run_id = ? ORDER BY created_at, id`, [projectId, runId]);
      const exception: RecoveryView['exception'] = { available: false, reason: null, workItemId: work?.id ?? null,
        generation: work?.generation ?? null, stage: isStage(run.stage) ? run.stage : null, binding: null, subject: null };
      try {
        const result = await eligible(connection, projectId, runId, run, work, allWork);
        return { exception: { ...exception, available: true, binding: result.binding, subject: result.subject }, history };
      } catch (error) {
        if (!(error instanceof DomainError) || error.statusCode !== 409) throw error;
        return { exception: { ...exception, reason: error.code }, history };
      }
    });
  }

  async allow(projectId: string, runId: string, input: SemanticExceptionInput, actorId: string): Promise<SemanticExceptionReceipt> {
    scopeIds(projectId, runId);
    if (!validInput(input) || !uuid.test(actorId)) throw new DomainError('invalid_semantic_exception', 400);
    const requestDigest = decisionDigest({ projectId, runId, input, actorId });
    return transaction(this.pool, async connection => {
      const run = await lockedRun(connection, projectId, runId);
      // Replay precedes all mutable state checks, including pause/cancel/stage.
      const [previous] = await rows<SemanticExceptionReceipt & { requestDigest: string }>(connection,
        `SELECT ${receiptColumns}, request_digest AS requestDigest FROM run_interventions WHERE project_id = ? AND run_id = ? AND request_id = ?`,
        [projectId, runId, input.requestId]);
      if (previous) {
        if (previous.requestDigest !== requestDigest) throw new DomainError('idempotency_key_conflict', 409);
        const { requestDigest: _digest, ...receipt } = previous;
        return receipt;
      }
      const allWork = await lockedWork(connection, projectId, runId), work = allWork.find(item => item.id === input.workItemId);
      if (!work) throw new DomainError('work_item_not_found', 404);
      if (work.generation !== input.generation) return unavailable('recovery_stale_generation');
      const result = await eligible(connection, projectId, runId, run, work, allWork);
      if (input.binding !== result.binding) return unavailable('recovery_binding_changed');
      const id = randomUUID(), generation = work.generation + 1;
      await execute(connection, `INSERT INTO run_interventions
        (id, request_id, project_id, run_id, work_item_id, generation, stage, actor_id, reason, binding, decision, request_digest)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, input.requestId, projectId, runId, work.id, generation, work.stage, actorId, input.reason, result.binding, JSON.stringify(result.decision), requestDigest]);
      // The waiting generation is revoked as well. Only this queued generation
      // can consume the authorization; retry/expiry/cancel cannot reuse it.
      const queued = await execute(connection, `UPDATE work_items SET status = 'queued', reason = NULL, generation = ?, next_attempt_at = UTC_TIMESTAMP(6)
        WHERE project_id = ? AND run_id = ? AND id = ? AND generation = ? AND stage = ? AND status = 'waiting_model_capacity'
          AND reason = ? AND lease_owner IS NULL AND lease_expires_at IS NULL AND active_attempt_id IS NULL`,
      [generation, projectId, runId, work.id, input.generation, work.stage, work.reason]);
      const resumed = await execute(connection, `UPDATE unit_runs SET status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6)
        WHERE project_id = ? AND id = ? AND stage = ? AND status = 'waiting_model_capacity' AND reason = ?`,
      [projectId, runId, work.stage, work.reason]);
      if (queued.affectedRows !== 1 || resumed.affectedRows !== 1) return unavailable('recovery_stale_generation');
      // Existing contracts intentionally remain unchanged; full operator identity
      // and intervention ID live in the immutable receipt, not a fabricated model event.
      await appendEvent(connection, projectId, runId, 'stage.requeued', { stage: work.stage, reason: 'operator_semantic_exception' });
      await schedule(connection, { ...work, generation });
      const [receipt] = await rows<SemanticExceptionReceipt>(connection, `SELECT ${receiptColumns} FROM run_interventions WHERE id = ?`, [id]);
      return receipt!;
    });
  }

  async upgradeBrowserVerification(projectId: string, runId: string, input: RestartClosedIssueInput, actorId: string, observeBeforeReview = false): Promise<{ id: string }> {
    scopeIds(projectId, runId);
    if (!validBrowserUpgradeInput(input) || !uuid.test(actorId)) throw new DomainError('invalid_browser_upgrade', 400);
    return transaction(this.pool, async connection => {
      const run = await lockedRun(connection, projectId, runId);
      const allWork = await lockedWork(connection, projectId, runId), work = allWork.find(item => item.stage === 'verification');
      const [saved] = await rows<SavedRun>(connection,
        'SELECT config, data FROM delivery_runs WHERE project_id = ? AND run_id = ? FOR UPDATE', [projectId, runId]);
      if (!saved || !object(saved.config) || !object(saved.data) || run.status === 'cancelled'
        || allWork.some(item => item.status === 'cancelled')) return unavailable('browser_upgrade_unavailable');
      const { config, data } = saved;
      // Unknown or revoked writes retain their authority and cannot be replaced.
      const [action] = await rows(connection, `SELECT r.id FROM unit_runs r WHERE r.project_id = ? AND r.id = ? AND (
        EXISTS (SELECT 1 FROM external_actions a WHERE a.project_id = r.project_id AND a.run_id = r.id)
        OR EXISTS (SELECT 1 FROM followup_actions a WHERE a.project_id = r.project_id AND a.run_id = r.id)
        OR EXISTS (SELECT 1 FROM github_pr_review_actions a WHERE a.project_id = r.project_id AND a.run_id = r.id)
        OR EXISTS (SELECT 1 FROM github_issue_resolution_actions a WHERE a.project_id = r.project_id AND a.run_id = r.id)
        OR EXISTS (SELECT 1 FROM github_issue_plan_comments a WHERE a.project_id = r.project_id AND a.run_id = r.id)
        OR EXISTS (SELECT 1 FROM github_issue_plan_closures a WHERE a.project_id = r.project_id AND a.run_id = r.id)
        OR EXISTS (SELECT 1 FROM github_declined_pull_actions a WHERE a.project_id = r.project_id AND a.run_id = r.id))`, [projectId, runId]);
      if (action || ['grantDigest', 'headSha', 'prNumber', 'prUrl', 'integration', 'release', 'externalPull',
        'issueResolution', 'planRejection', 'declinedPullCloseout', 'workflowMergeBinding', 'workflowReleaseBinding']
        .some(key => Object.hasOwn(data, key))) return unavailable('browser_upgrade_external_action_exists');
      const previous = data.browserUpgrade;
      if (observeBeforeReview) {
        await assertHeldScope(connection, projectId, runId, data.scope);
        const recorded = data.browserObservationUpgrade;
        if (recorded) {
          if (recorded.actorId === actorId && recorded.generation === input.generation) return { id: recorded.id };
          return unavailable('browser_upgrade_unavailable');
        }
        if (!previous || previous.policy !== 'browser_acceptance_v2' || previous.prepared || !previous.test || data.browserReview
          || previous.test.digest !== digest(previous.test.content) || data.profile?.verification.acceptance.kind !== 'browser') return unavailable('browser_upgrade_unavailable');
        try { parseBrowserSpec(previous.test.content, data.profile.verification.acceptance.testPrefix); } catch { return unavailable('browser_upgrade_evidence_missing'); }
      } else if (previous !== undefined) {
        await assertHeldScope(connection, projectId, runId, data.scope);
        if (!object(previous) || !text(previous.id) || !uuid.test(previous.id)) return unavailable('browser_upgrade_unavailable');
        if (previous.generation === input.generation && previous.actorId === actorId) return { id: previous.id };
        if (previous.previous?.generation === input.generation && previous.previous.actorId === actorId) return { id: previous.previous.id };
        if (previous.policy !== undefined || previous.previous || previous.prepared !== true || data.browserReview
          || data.profile?.verification.acceptance.kind !== 'browser') return unavailable('browser_upgrade_unavailable');
      }
      const waitReason = observeBeforeReview ? 'decision_outcome_unknown' : 'acceptance_failed';
      if (run.stage !== 'verification' || run.status !== 'waiting_model_capacity' || run.reason !== waitReason
        || !work || work.status !== run.status || work.reason !== run.reason) return unavailable('browser_upgrade_unavailable');
      if (work.generation !== input.generation) return unavailable('browser_upgrade_stale_generation');
      if (!Number.isSafeInteger(work.generation) || work.generation < 1 || work.generation >= 4294967295
        || !Number.isSafeInteger(work.dispatch_seq) || work.dispatch_seq < 0 || work.dispatch_seq >= 4294967295) {
        return unavailable('browser_upgrade_generation_unavailable');
      }
      if (allWork.some(item => item.status === 'queued' || item.status === 'running' || item.lease_owner !== null
        || item.active_attempt_id !== null || item.lease_expires_at !== null)) return unavailable('browser_upgrade_active_lease');
      const [activeAttempt] = await rows(connection, `SELECT a.id FROM attempts a JOIN work_items w
        ON w.project_id = a.project_id AND w.id = a.work_item_id
        WHERE w.project_id = ? AND w.run_id = ? AND (a.status = 'running' OR a.ended_at IS NULL) LIMIT 1`, [projectId, runId]);
      const [activeJob] = await rows(connection, `SELECT id FROM executor_jobs WHERE project_id = ? AND run_id = ?
        AND (status IN ('queued', 'running', 'cancel_requested', 'unknown') OR lease_expires_at IS NOT NULL) LIMIT 1`, [projectId, runId]);
      if (activeAttempt || activeJob) return unavailable('browser_upgrade_active_lease');
      const unknownDecisions = observeBeforeReview ? await rows<{ id: string }>(connection, `SELECT d.id FROM decision_journal d
        JOIN stage_evidence e ON e.project_id = d.project_id AND e.run_id = d.run_id AND e.generation = d.generation
          AND e.stage = 'verification' AND e.evidence->>'$.decisionId' = d.id
        JOIN model_calls c ON c.id = d.model_call_id
        WHERE d.project_id = ? AND d.run_id = ? AND d.generation = ? AND d.policy = 'browser_acceptance_v2_coding'
          AND d.status = 'unknown' AND d.response IS NULL AND d.reason = 'decision_response_unknown'
          AND c.status = 'unknown' AND c.response_model IS NULL
          AND NOT EXISTS (SELECT 1 FROM model_response_receipts r WHERE r.model_call_id = d.model_call_id) FOR UPDATE`,
      [projectId, runId, work.generation - 1]) : [];
      if (observeBeforeReview && unknownDecisions.length !== 1) return unavailable('browser_upgrade_evidence_missing');
      const profile = data.profile, acceptance = data.acceptance, baseline = data.baseline, planDecision = data.planDecision;
      if (!validProfile(profile) || profile?.adapter !== 'general'
        || profile.verification.acceptance.kind !== (previous ? 'browser' : 'go-test')
        || !text(data.profileDigest) || !sha256.test(data.profileDigest) || !acceptance
        || !object(baseline) || baseline.reproduced !== true || baseline.acceptancePassed !== false
        || baseline.regressionPassed !== true || !sha256.test(baseline.outputDigest) || typeof baseline.excerpt !== 'string'
        || !object(planDecision) || !Object.keys(planDecision).length || !data.configuration || !configurationComplete(data, 'verification')
        || !text(config.executorId) || !text(config.githubCredentialId) || !Array.isArray(data.routes)
        || [config.decisionRoute, config.codingRoute, ...(config.fallbackRoute ? [config.fallbackRoute] : [])]
          .some(id => !data.routes!.some(route => object(route) && route.id === id))) return unavailable('browser_upgrade_evidence_missing');
      if (planDecision.policy !== generalPlanEvidencePolicy || data.reviewDecision
        || data.configuration.values.workflow.audits.before_coding.length) return unavailable('browser_upgrade_unavailable');
      const subject = await boundSubject(connection, projectId, runId, work.id, 'verification', planDecision);
      const [current] = await rows<ExecutionConfig>(connection, `SELECT project_id AS projectId, revision, enabled, mode, repository,
        base_branch AS baseBranch, decision_route AS decisionRoute, coding_route AS codingRoute, fallback_route AS fallbackRoute,
        agent_id AS agentId, executor_id AS executorId, github_credential_id AS githubCredentialId
        FROM project_execution WHERE project_id = ? FOR UPDATE`, [projectId]);
      if (!current || Number(current.enabled) !== 1) return unavailable('browser_upgrade_project_paused');
      const identity = ['projectId', 'mode', 'repository', 'baseBranch', 'executorId', 'agentId',
        'githubCredentialId', 'decisionRoute', 'codingRoute', 'fallbackRoute'] as const;
      if (identity.some(key => current[key] !== config[key])) return unavailable('browser_upgrade_execution_changed');
      const currentConfig: ExecutionConfig = { ...current, enabled: true };
      const [repository] = await rows<{ profile: RepositoryProfile }>(connection,
        'SELECT profile FROM repository_profiles WHERE project_id = ? FOR UPDATE', [projectId]);
      const currentProfile = repository?.profile;
      if (!validProfile(currentProfile) || !currentProfile) return unavailable('browser_upgrade_profile_invalid');
      try { validateProfile(currentProfile); } catch { return unavailable('browser_upgrade_profile_invalid'); }
      // MySQL reorders JSON keys, so compare canonical values.
      if (!previous && decisionDigest(currentProfile) === decisionDigest(profile)) return unavailable('browser_upgrade_profile_unchanged');
      if (currentProfile.verification.acceptance.kind !== 'browser'
        || decisionDigest(observeBeforeReview ? currentProfile : { ...currentProfile, verification: profile.verification }) !== decisionDigest(profile)) {
        return unavailable('browser_upgrade_profile_changed');
      }
      await assertProjectOnboarding(connection, currentConfig);
      const id = randomUUID(), generation = work.generation + 1, profileDigest = digest(currentProfile);
      const browserUpgrade: NonNullable<DeliveryData['browserUpgrade']> = { id, actorId, generation: input.generation, policy: browserAcceptancePolicy,
        ...(previous ? { previous: { id: previous.id, actorId: previous.actorId, generation: previous.generation, acceptance, baseline, planDecision,
          ...(previous.authorAttempts !== undefined ? { authorAttempts: previous.authorAttempts } : {}) } } : {}),
        prior: previous?.prior ?? { profile, profileDigest: data.profileDigest, acceptance, baseline, planDecision } };
      const observationUpgrade: DeliveryData['browserObservationUpgrade'] = observeBeforeReview ? { id, actorId, generation: input.generation,
        decisionId: unknownDecisions[0]!.id, acceptanceDigest: previous!.test!.digest } : undefined;
      const updated = observationUpgrade
        ? await execute(connection, `UPDATE delivery_runs SET data = JSON_SET(data, '$.browserObservationUpgrade', CAST(? AS JSON))
          WHERE project_id = ? AND run_id = ?`, [JSON.stringify(observationUpgrade), projectId, runId])
        : await execute(connection, `UPDATE delivery_runs SET data = JSON_SET(data,
          '$.browserUpgrade', CAST(? AS JSON), '$.profile', CAST(? AS JSON), '$.profileDigest', ?)
          WHERE project_id = ? AND run_id = ?`, [JSON.stringify(browserUpgrade), JSON.stringify(currentProfile), profileDigest, projectId, runId]);
      const queued = await execute(connection, `UPDATE work_items SET status = 'queued', reason = NULL, generation = ?, next_attempt_at = UTC_TIMESTAMP(6)
        WHERE project_id = ? AND run_id = ? AND id = ? AND generation = ? AND stage = 'verification' AND status = 'waiting_model_capacity'
          AND reason = ? AND lease_owner IS NULL AND lease_expires_at IS NULL AND active_attempt_id IS NULL`,
      [generation, projectId, runId, work.id, input.generation, waitReason]);
      const resumed = await execute(connection, `UPDATE unit_runs SET status = 'queued', reason = NULL, updated_at = UTC_TIMESTAMP(6)
        WHERE project_id = ? AND id = ? AND stage = 'verification' AND status = 'waiting_model_capacity' AND reason = ?`, [projectId, runId, waitReason]);
      if (updated.affectedRows !== 1 || queued.affectedRows !== 1 || resumed.affectedRows !== 1) return unavailable('browser_upgrade_stale_generation');
      await appendEvent(connection, projectId, runId, 'stage.requeued', { stage: 'verification',
        reason: observeBeforeReview ? 'browser_observations_requested' : previous ? 'browser_specification_policy_upgraded' : 'browser_verification_policy_upgraded', actorId, generation, workItemId: work.id,
        upgradeId: id, policy: browserAcceptancePolicy,
        ...(observationUpgrade ? { decisionId: observationUpgrade.decisionId } : {}),
        digest: profileDigest, acceptanceDigest: observationUpgrade?.acceptanceDigest ?? acceptance.digest, inputDigest: subject.binding });
      await schedule(connection, { ...work, generation, status: 'queued', reason: null });
      return { id };
    });
  }

  async exceptionFor(claim: Claim): Promise<SemanticExceptionReceipt | null> {
    if (!isStage(claim.stage)) return null;
    const stage = claim.stage;
    try {
      return await transaction(this.pool, async connection => {
        if (!await validClaim(connection, claim)) return null;
        const [receipt] = await rows<SemanticExceptionReceipt>(connection, `SELECT ${receiptColumns} FROM run_interventions
          WHERE project_id = ? AND run_id = ? AND work_item_id = ? AND generation = ? AND stage = ?`,
        [claim.projectId, claim.runId, claim.workItemId, claim.generation, stage]);
        if (!receipt) return null;
        const decision = originalDecision(receipt.decision, stage);
        const subject = await boundSubject(connection, claim.projectId, claim.runId, claim.workItemId, stage, decision);
        return subject.binding === receipt.binding ? receipt : null;
      });
    } catch (error) {
      if (error instanceof DomainError && (error.statusCode === 404 || error.statusCode === 409)) return null;
      throw error;
    }
  }
}
