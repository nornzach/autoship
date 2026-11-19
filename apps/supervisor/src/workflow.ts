import type { AuditBoundary, WorkflowConfiguration } from '../../../packages/contracts/src/configuration.js';
import type { ModelRoute, WorkflowAuditReceipt } from '../../../packages/contracts/src/delivery.js';
import { assessWorkflowAudit, DecisionUnavailable } from '../../../packages/delivery/src/live-models.js';
import type { ModelContext } from '../../../packages/store/src/model-budget.js';

export async function runAuditGroups(workflow: WorkflowConfiguration | undefined, boundary: AuditBoundary, evidence: Record<string, unknown>,
  context: ModelContext, signal: AbortSignal, routeFor: (id: string | null) => ModelRoute,
  record: (data: Record<string, unknown>) => Promise<void>) {
  const receipts: WorkflowAuditReceipt[] = [];
  const groups = workflow?.audits[boundary] ?? [];
  for (const [group, audits] of groups.entries()) {
    signal.throwIfAborted();
    const result = await Promise.allSettled(audits.map(async (audit, node) => {
      const route = routeFor(audit.routeId);
      const passed: WorkflowAuditReceipt[] = [];
      for (let pass = 0; pass < audit.repeats; pass++) {
        const identity = { boundary, group, node, pass, criterion: audit.name };
        await record({ outcome: 'workflow_audit_started', ...identity });
        try {
          const decision = await assessWorkflowAudit(route, { ...identity, evidence }, audit, context, signal);
          const receipt = { boundary, group, node, pass, name: audit.name, routeId: route.id, routeRevision: route.revision, ...decision };
          await record({ outcome: 'workflow_audit_decided', ...receipt });
          passed.push(receipt);
          if (!receipt.allowed) break;
        } catch (error) {
          await record({ outcome: 'workflow_audit_interrupted', ...identity,
            reason: error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : 'external_operation_failed',
            ...(error instanceof DecisionUnavailable ? { decisionId: error.decisionId } : {}) });
          throw error;
        }
      }
      return passed;
    }));
    for (const item of result) if (item.status === 'fulfilled') receipts.push(...item.value);
    if (receipts.some(receipt => !receipt.allowed)) return { allowed: false, receipts };
    const failed = result.find(item => item.status === 'rejected');
    if (failed) throw failed.reason;
  }
  return { allowed: true, receipts };
}
