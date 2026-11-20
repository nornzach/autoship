import type { Stage } from '../../contracts/src/index.js';

export const relationWaits = ['decision_adapter_not_configured', 'execution_disabled', 'overlapping_scope_waiting'];
export const observationWaits = ['github_checks_timeout', 'github_required_check_failed', 'merge_outcome_unknown', 'comment_outcome_unknown', 'release_outcome_unknown', 'pr_delivery_receipt_unknown', 'pr_state_changed_retry_reconciliation', 'issue_resolution_write_unknown'];
const pullWaits = ['pr_review_write_unknown', 'pr_decline_write_unknown', 'pr_merge_preview_pending', 'pr_merge_scope_waiting', 'pr_draft_awaiting_author', 'pr_merge_conflict'];
const planWriteWaits = ['issue_plan_comment_unknown', 'issue_plan_close_unknown'];
export const recoverableWaits = [...relationWaits, ...observationWaits, ...pullWaits, ...planWriteWaits, 'model_budget_exhausted', 'decision_outcome_unknown'];
const manualWaits = ['mock_fixture_not_supported', 'run_model_call_limit', 'attempt_model_call_limit', 'general_requires_live',
  'credential_not_found', 'credential_not_configured', 'credential_kind_mismatch', 'credential_store_not_ready', 'credential_decryption_failed',
  'github_credential_missing', 'configuration_snapshot_required', 'configuration_changed_reload', 'system_configuration_required', 'configuration_not_initialized', 'configuration_unavailable', 'sandbox_image_must_be_pinned',
  'ci_not_configured', 'review_evidence_too_large', 'plan_repository_blocked', 'plan_scope_not_declared', 'context_too_large', 'context_empty', 'no_editable_source_in_context', 'go_source_policy_denied',
  'issue_not_reproducible', 'acceptance_invalid', 'baseline_regression_failed', 'pr_head_or_state_changed',
  'decision_route_changed', 'decision_response_unavailable', 'decision_legacy_evidence_requires_reconciliation',
  'go_verification_contract_unavailable', 'go_verification_contract_denied', 'acceptance_manifest_missing', 'acceptance_manifest_changed', 'verification_contract_changed',
  'executor_not_ready', 'executor_revoked', 'executor_lease_expired', 'executor_outcome_unknown', 'executor_result_invalid', 'executor_payload_too_large',
  'executor_workspace_socket_path_too_long', 'agent_image_mismatch', 'workflow_audit_route_not_ready', 'workflow_merge_evidence_changed', 'model_request_too_large',
  'browser_observation_spec_changed', 'decision_identity_conflict', 'model_receipt_changed', 'browser_server_required', 'browser_acceptance_invalid', 'browser_acceptance_rejected', 'browser_acceptance_review_missing', 'browser_receipt_invalid', 'browser_baseline_missing', 'browser_upgrade_unavailable', 'browser_verification_missing',
  'release_not_authorized', 'release_tag_conflict', 'release_receipt_changed', 'release_merge_tree_changed', 'workflow_release_evidence_changed',
  'release_ci_receipt_missing', 'release_ci_receipt_changed', 'issue_resolution_main_changed', 'issue_resolution_authority_changed', 'issue_resolution_diff_unavailable',
  'pr_merge_authority_changed', 'pr_merge_scope_denied', 'pr_review_revision_changed', 'pr_merge_tree_changed', 'pr_merge_evidence_missing',
  'pr_acceptance_not_reproduced', 'pr_acceptance_failed'];

export function isWaitReason(reason: string): boolean {
  return recoverableWaits.includes(reason) || manualWaits.includes(reason);
}

export function recoveryKind(stage: Stage, reason: string): 'capacity' | 'poll' | 'decision' | null {
  if (reason === 'decision_outcome_unknown' && ['relations', 'planning', 'verification', 'pr_review', 'observing'].includes(stage)) return 'decision';
  if (reason === 'model_budget_exhausted') return 'capacity';
  if (stage === 'relations' && relationWaits.includes(reason)) return 'poll';
  if (stage === 'observing' && observationWaits.includes(reason)) return 'poll';
  if (stage === 'pr_review' && pullWaits.includes(reason)) return 'poll';
  if (['planning', 'verification'].includes(stage) && reason === 'issue_resolution_write_unknown') return 'poll';
  if (['planning', 'verification', 'observing'].includes(stage) && planWriteWaits.includes(reason)) return 'poll';
  return null;
}
