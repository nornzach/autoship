import { Ajv } from 'ajv';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { configurationKeys } from '../../contracts/src/configuration.js';
import type { DeliveryData, ExecutionConfig } from '../../contracts/src/delivery.js';
import { repositoryProfileSchema, validateProfile } from '../../contracts/src/profile.js';
import { semanticExceptionInputSchema } from '../../contracts/src/recovery.js';
import type { RecoveryView, SemanticExceptionInput, SemanticExceptionReceipt, SemanticExceptionStage } from '../../contracts/src/recovery.js';
import { DomainError } from '../../core/src/invariants.js';
import { validClaim } from './claim.js';
import { validateConfigurationValue } from './configuration-store.js';
import { execute, rows, transaction } from './db.js';
import { decisionDigest } from './decision-journal.js';
import { appendEvent, lockProject, schedule } from './store.js';
import type { Claim, WorkRow } from './store.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256 = /^[a-f0-9]{64}$/, gitSha = /^[a-f0-9]{40}$/;
const ajv = new Ajv({ coerceTypes: false, removeAdditional: false, ownProperties: true });
ajv.addFormat('uuid', uuid);
const validInput = ajv.compile<SemanticExceptionInput>(semanticExceptionInputSchema);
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
  const held = await rows<{ resource: string }>(connection, 'SELECT resource FROM scope_claims WHERE project_id = ? AND run_id = ?', [projectId, runId]);
  if (!strings(data.scope) || data.scope.some(resource => !held.some(row => row.resource === resource))) return unavailable('recovery_scope_lost');
  const snapshot = await rows<SnapshotRow>(connection, 'SELECT path, content, blob_sha FROM snapshot_files WHERE project_id = ? AND run_id = ? ORDER BY path', [projectId, runId]);
  // JS lexical sorting also fixes order independently of the database collation.
  snapshot.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const acceptance = data.acceptance;
  if (!gitSha.test(data.baseSha ?? '') || !gitSha.test(data.baseTree ?? '') || !text(data.plan)
    || !strings(data.plannedPaths) || !data.plannedPaths.every(pathValid)
    || !snapshot.length || snapshot.some(row => !pathValid(row.path) || typeof row.content !== 'string' || !gitSha.test(row.blob_sha))
    || data.plannedPaths.some(path => !snapshot.some(row => row.path === path))
    || !acceptance || !text(acceptance.content) || !sha256.test(acceptance.digest) || jsonDigest(acceptance.content) !== acceptance.digest
    || !text(acceptance.path) || !pathValid(acceptance.path) || acceptance.path !== profile.verification.acceptance.mountPath
    || acceptance.packageDir !== profile.verification.acceptance.packageDir || !text(acceptance.authorRoute) || !text(acceptance.authorModel)
    || !strings(acceptance.tests) || !acceptance.tests.every(name => /^Test[A-Za-z0-9_]*$/.test(name))) return unavailable(missing);
  if (data.snapshotMeta && (data.snapshotMeta.files !== snapshot.length
    || data.snapshotMeta.totalBytes !== snapshot.reduce((sum, row) => sum + Buffer.byteLength(row.content), 0)
    || data.snapshotMeta.digest !== jsonDigest(snapshot.map(row => [row.path, row.blob_sha])))) return unavailable(missing);
  if (stage === 'planning' && (data.baseline?.reproduced !== true || data.baseline.acceptancePassed !== false
    || data.baseline.regressionPassed !== true || !sha256.test(data.baseline.outputDigest)
    || !object(data.isolation) || !Object.keys(data.isolation).length)) return unavailable(missing);
  let edits: { path: string; content: string }[] | null = null;
  if (stage === 'verification') {
    if (!Array.isArray(data.edits) || !data.edits.length || !sha256.test(data.artifactDigest ?? '')
      || !object(data.harness) || !Object.keys(data.harness).length) return unavailable(missing);
    if (data.edits.some(edit => !object(edit) || !text(edit.path) || !pathValid(edit.path) || typeof edit.content !== 'string'
      || !data.plannedPaths!.includes(edit.path) || !snapshot.some(row => row.path === edit.path))) return unavailable(missing);
    edits = data.edits.map(edit => ({ path: edit.path, content: edit.content }));
    // Historical artifact hashes use path/content insertion order, not MySQL's
    // JSON key order. Reconstruct that representation and bind the actual edits.
    if (new Set(edits.map(edit => edit.path)).size !== edits.length || jsonDigest(edits) !== data.artifactDigest) return unavailable(missing);
  }
  return { binding: decisionDigest({ projectId, runId, workItemId, stage, config,
    configurationDigest: data.configuration?.digest ?? null, profile, scope: [...data.scope].sort(),
    baseSha: data.baseSha, baseTree: data.baseTree, plan: data.plan, plannedPaths: data.plannedPaths, acceptance,
    ...(stage === 'planning' ? { baseline: { reproduced: data.baseline!.reproduced, acceptancePassed: data.baseline!.acceptancePassed,
      regressionPassed: data.baseline!.regressionPassed, outputDigest: data.baseline!.outputDigest }, isolation: stableHarness(data.isolation) }
      : { artifactDigest: data.artifactDigest, edits, harness: stableHarness(data.harness) }),
    decision, snapshot: snapshot.map(row => ({ path: row.path, content: row.content, blobSha: row.blob_sha })) }),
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
