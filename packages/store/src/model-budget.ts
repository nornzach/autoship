import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { ModelRoute } from '../../contracts/src/delivery.js';
import type { Claim } from './store.js';
import type { ConfigurationSnapshot } from '../../contracts/src/configuration.js';
import { validClaim } from './claim.js';
import { execute, rows, transaction } from './db.js';

export interface ModelLimits { maxRequestBytes: number; maxCalls: number; maxOutputTokens: number; maxRunCalls?: number; allowedTools?: string[]; maxTools?: number }
// 1 USD per million tokens is exactly 1 microUSD per token, so list prices apply directly.
export type RoutePricing = Pick<ModelRoute, 'provider'> & Partial<Pick<ModelRoute, 'inputUsdPerMtok' | 'outputUsdPerMtok'>>;
interface Rates { input: number; output: number }
const explicitRates = (route?: RoutePricing): Rates | null => typeof route?.inputUsdPerMtok === 'number' && typeof route.outputUsdPerMtok === 'number'
  ? { input: route.inputUsdPerMtok, output: route.outputUsdPerMtok } : null;
export function reservationMicrousd(limits?: Pick<ModelLimits, 'maxRequestBytes' | 'maxOutputTokens'>, route?: RoutePricing): number {
  // One token per UTF-8 byte bounds the verified tokenizer at cache-miss prices.
  // Routes without an explicit price keep the pilot price; configured prices raise the bound.
  const rates = explicitRates(route) ?? { input: 0.3, output: 1.2 };
  return Math.max(50000, Math.ceil((limits?.maxRequestBytes ?? 65536) * rates.input + (limits?.maxOutputTokens ?? 4096) * rates.output));
}
export function settlementRates(route: RoutePricing): Rates {
  return explicitRates(route) ?? (route.provider === 'typesafe' ? { input: 0.042, output: 0 } : { input: 0.3, output: 1.2 });
}
export interface ModelContext { pool: Pool; purpose: string; claim?: Claim; limits?: ModelLimits; configuration?: ConfigurationSnapshot }
export interface ModelSettlement { input: number; output: number; model: string; digest: string; cost: number }
export function reserveCall(context: ModelContext, route: ModelRoute, requestDigest: string): Promise<string> {
  return transaction(context.pool, connection => reserveCallInTransaction(connection, context, route, requestDigest));
}
export async function reserveCallInTransaction(connection: PoolConnection, context: ModelContext, route: ModelRoute, requestDigest: string): Promise<string> {
  const reservation = reservationMicrousd(context.limits, route);
  if (context.claim && !await validClaim(connection, context.claim)) throw new Error('lease_lost');
  const [budget] = await rows<{ limit_microusd: number | null; committed_microusd: number; max_calls: number | null; calls: number }>(connection,
    "SELECT * FROM model_budgets WHERE id = 'live-pilot' FOR UPDATE");
  if (!budget || (budget.max_calls !== null && budget.calls >= budget.max_calls)
    || (budget.limit_microusd !== null && Number(budget.committed_microusd) + reservation > budget.limit_microusd)) throw new Error('model_budget_exhausted');
  if (context.claim && (budget.max_calls !== null || budget.limit_microusd !== null)) {
    const [count] = await rows<{ n: number }>(connection, 'SELECT COUNT(*) AS n FROM model_calls WHERE run_id = ?', [context.claim.runId]);
    if (Number(count?.n) >= (context.limits?.maxRunCalls ?? 24)) throw new Error('run_model_call_limit');
  }
  const id = randomUUID();
  await execute(connection, "UPDATE model_budgets SET committed_microusd = committed_microusd + ?, calls = calls + 1 WHERE id = 'live-pilot'", [reservation]);
  await execute(connection, `INSERT INTO model_calls(id, budget_id, project_id, run_id, attempt_id, route_id, route_revision, purpose, request_digest, charged_microusd)
    VALUES (?, 'live-pilot', ?, ?, ?, ?, ?, ?, ?, ?)`, [id, context.claim?.projectId ?? null, context.claim?.runId ?? null,
    context.claim?.attemptId ?? null, route.id, route.revision, context.purpose, requestDigest, reservation]);
  return id;
}
export function finishCall(context: ModelContext, id: string, result: ModelSettlement | null, reason: string | null): Promise<void> {
  return transaction(context.pool, connection => finishCallInTransaction(connection, id, result, reason));
}
export async function finishCallInTransaction(connection: PoolConnection, id: string, result: ModelSettlement | null, reason: string | null): Promise<void> {
  await rows(connection, "SELECT id FROM model_budgets WHERE id = 'live-pilot' FOR UPDATE");
  const [call] = await rows<{ status: string; charged_microusd: number }>(connection, 'SELECT status, charged_microusd FROM model_calls WHERE id = ? FOR UPDATE', [id]);
  if (call?.status !== 'reserved') return;
  const charged = result ? Math.max(1, result.cost) : call.charged_microusd;
  await execute(connection, "UPDATE model_budgets SET committed_microusd = committed_microusd - ? + ? WHERE id = 'live-pilot'", [call.charged_microusd, charged]);
  await execute(connection, `UPDATE model_calls SET status = ?, charged_microusd = ?, input_tokens = ?, output_tokens = ?,
    response_model = ?, response_digest = ?, reason = ?, finished_at = UTC_TIMESTAMP(6) WHERE id = ?`,
  [result ? 'completed' : 'unknown', charged, result?.input ?? null, result?.output ?? null, result?.model ?? null, result?.digest ?? null, reason, id]);
}
