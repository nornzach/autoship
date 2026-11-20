import type { Stage } from '../../../packages/contracts/src/index.js';
import { isWaitReason } from '../../../packages/core/src/recovery.js';
import { ModelUnavailable } from '../../../packages/delivery/src/models.js';

// Observing resumes from journaled external receipts, so a hard transient
// failure there gets the bounded retry budget; unknown writes still wait for
// reconciliation and other stages keep their permanent-failure semantics.
export function failureDisposition(stage: Stage, error: unknown): { reason: string; retry: boolean; wait: boolean } {
  const reason = error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : 'external_operation_failed';
  const wait = isWaitReason(reason);
  const retry = error instanceof ModelUnavailable || reason === 'external_operation_failed' || (stage === 'observing' && !wait);
  return { reason, retry, wait };
}