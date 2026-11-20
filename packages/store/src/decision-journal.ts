import { createHash, randomUUID } from 'node:crypto';
import type { DecisionModelResponse, ModelRoute } from '../../contracts/src/delivery.js';
import { validClaim } from './claim.js';
import { execute, rows, transaction } from './db.js';
import { finishCallInTransaction, reserveCallInTransaction } from './model-budget.js';
import type { ModelContext, ModelSettlement } from './model-budget.js';
import { appendEvent } from './store.js';
import type { Claim } from './store.js';

export type DecisionContext = ModelContext & { claim: Claim };
type DecisionReservation = { status: 'reserved' | 'pending'; id: string; callId: string }
  | { status: 'completed'; id: string; callId: string; response: DecisionModelResponse };
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
interface DecisionRow {
  id: string; project_id: string; run_id: string; attempt_id: string; generation: number;
  policy: string; request_digest: string; route_id: string; route_revision: number; route_digest: string;
  model_call_id: string; status: 'reserved' | 'completed' | 'unknown';
  response: DecisionModelResponse | null; response_digest: string | null;
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function decisionDigest(value: unknown): string {
  // MySQL may reorder JSON object keys; storage order must not change receipt identity.
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError('decision_value_not_json');
  return createHash('sha256').update(canonicalJson(JSON.parse(json) as JsonValue)).digest('hex');
}

function completedResponse(decision: DecisionRow): DecisionModelResponse {
  if (decision.response === null || decision.response_digest === null
    || decisionDigest(decision.response) !== decision.response_digest) throw new Error('decision_response_unavailable');
  return decision.response;
}

function decisionEventData(claim: Claim, id: string, callId: string) {
  return { runId: claim.runId, stage: claim.stage, attemptId: claim.attemptId, generation: claim.generation,
    decisionId: id, modelCallId: callId };
}

export function reserveDecision(context: DecisionContext, route: ModelRoute, policy: string,
  requestDigest: string, legacyInputDigest: string, priorRequestDigest?: string): Promise<DecisionReservation> {
  const { claim } = context;
  return transaction<DecisionReservation>(context.pool, async connection => {
    if (!await validClaim(connection, claim)) throw new Error('lease_lost');
    const routeDigest = decisionDigest({ id: route.id, revision: route.revision, provider: route.provider,
      model: route.model, endpoint: route.endpoint, credentialRef: route.credentialRef });
    // The identity deliberately excludes route, run and attempt: none may enable a resample.
    const matches = await rows<DecisionRow>(connection, `SELECT * FROM decision_journal
      WHERE project_id = ? AND policy = ? AND request_digest IN (?, ?) FOR UPDATE`, [claim.projectId, policy, requestDigest, priorRequestDigest ?? requestDigest]);
    if (matches.length > 1) throw new Error('decision_identity_conflict');
    const decision = matches[0];
    if (decision) {
      if (decision.route_id !== route.id || decision.route_revision !== route.revision
        || decision.route_digest !== routeDigest) throw new Error('decision_route_changed');
      if (decision.status === 'completed') {
        const response = completedResponse(decision);
        await appendEvent(connection, claim.projectId, claim.runId, 'decision.reused',
          decisionEventData(claim, decision.id, decision.model_call_id));
        return { status: 'completed', id: decision.id, callId: decision.model_call_id, response };
      }
      return { status: 'pending', id: decision.id, callId: decision.model_call_id };
    }

    const [legacy] = await rows<{ id: string }>(connection, `SELECT id FROM stage_evidence WHERE project_id = ?
      AND ((evidence->>'$.policy' = ? AND evidence->>'$.inputDigest' = ?)
        OR (evidence->>'$.decision.policy' = ? AND evidence->>'$.decision.inputDigest' = ?)) LIMIT 1`,
    [claim.projectId, policy, legacyInputDigest, policy, legacyInputDigest]);
    if (legacy) throw new Error('decision_legacy_evidence_requires_reconciliation');

    const callId = await reserveCallInTransaction(connection, context, route, requestDigest);
    const id = randomUUID();
    await execute(connection, `INSERT INTO decision_journal(id, project_id, run_id, attempt_id, generation,
      policy, request_digest, route_id, route_revision, route_digest, model_call_id, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved')`,
    [id, claim.projectId, claim.runId, claim.attemptId, claim.generation, policy, requestDigest,
      route.id, route.revision, routeDigest, callId]);
    const event = { ...decisionEventData(claim, id, callId), policy, requestDigest,
      routeId: route.id, routeRevision: route.revision };
    await appendEvent(connection, claim.projectId, claim.runId, 'decision.requested', event);
    return { status: 'reserved', id, callId };
  });
}

export function settleDecision(context: DecisionContext, reservation: { id: string; callId: string },
  response: DecisionModelResponse | null, settlement: ModelSettlement | null, reason: string | null): Promise<boolean> {
  const { claim } = context;
  return transaction(context.pool, async connection => {
    const work = await validClaim(connection, claim);
    const [attempt] = await rows<{ owner: string; work_item_id: string; generation: number }>(connection,
      'SELECT owner, work_item_id, generation FROM attempts WHERE project_id = ? AND id = ?', [claim.projectId, claim.attemptId]);
    const [decision] = await rows<DecisionRow>(connection,
      'SELECT * FROM decision_journal WHERE id = ? AND project_id = ? FOR UPDATE', [reservation.id, claim.projectId]);
    if (!attempt || attempt.owner !== claim.owner || attempt.work_item_id !== claim.workItemId || attempt.generation !== claim.generation
      || !decision || decision.id !== reservation.id || decision.project_id !== claim.projectId
      || decision.run_id !== claim.runId || decision.attempt_id !== claim.attemptId
      || decision.generation !== claim.generation || decision.model_call_id !== reservation.callId) {
      throw new Error('decision_receipt_mismatch');
    }
    // Account for the original paid call even after cancellation/expiry; this grants no workflow authority.
    await finishCallInTransaction(connection, decision.model_call_id, settlement, reason);
    if (!work) return false;

    const responseJson = response === null ? null : JSON.stringify(response);
    const responseDigest = responseJson === null ? null : decisionDigest(JSON.parse(responseJson));
    if (decision.status !== 'reserved') {
      return decision.status === 'completed' && responseDigest !== null && decision.response !== null
        && decision.response_digest === responseDigest && decisionDigest(decision.response) === responseDigest;
    }
    const status = response === null ? 'unknown' : 'completed';
    const updated = await execute(connection, `UPDATE decision_journal SET status = ?, response = ?, response_digest = ?,
      reason = ?, finished_at = UTC_TIMESTAMP(6) WHERE id = ? AND project_id = ? AND run_id = ?
      AND attempt_id = ? AND generation = ? AND model_call_id = ? AND status = 'reserved'`,
    [status, responseJson, responseDigest, reason, decision.id, claim.projectId, claim.runId,
      claim.attemptId, claim.generation, decision.model_call_id]);
    if (updated.affectedRows !== 1) return false;
    const event = { ...decisionEventData(claim, decision.id, decision.model_call_id), responseDigest,
      ...(reason !== null ? { reason } : {}) };
    await appendEvent(connection, claim.projectId, claim.runId,
      status === 'completed' ? 'decision.completed' : 'decision.unknown', event);
    return true;
  });
}
