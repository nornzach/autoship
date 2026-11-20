import type { DeliveryView, ModelCallView } from '../../../packages/contracts/src/delivery.js';
import type { RunSummary, Stage, ProjectEvent } from '../../../packages/contracts/src/index.js';
import { stages } from '../../../packages/contracts/src/index.js';

export function taskStages(view?: DeliveryView): readonly Stage[] {
  // An issue run that published its own PR also has a pullRequestSource ledger row;
  // only a genuine PR submission (externalPull, or a PR source with no issue source) uses the PR pipeline.
  const prSubmission = !!view?.data?.externalPull || (!!view?.pullRequestSource && !view?.source);
  if (prSubmission) return view.data?.externalPull ? ['intake', 'pr_review', 'observing'] : ['intake', 'pr_review'];
  const internal = view?.config?.mode === 'live' && view.data?.configuration?.values.workflow?.delivery === 'internal';
  return stages.filter(stage => stage !== 'pr_review' && (!internal || !['publishing', 'observing'].includes(stage)));
}

export const stageNames: Record<Stage, string> = { intake: '接收需求', pr_review: '审查 Pull Request', relations: '分析问题', planning: '制定方案', coding: '编写代码', verification: '独立验证', publishing: '创建 PR', observing: '核对与交付' };
export const stageDescriptions: Record<Stage, string> = {
  intake: '受理并校验需求', pr_review: '审查固定版本的 PR 改动',
  relations: '判断可行性、涉及文件与风险',
  planning: '固定基线，确定方案与验收', coding: '在隔离环境修改获准文件',
  verification: '复现问题并独立验证修复', publishing: '核对证据后创建 PR', observing: '核对 CI、合并与交付回执',
};
export const statusNames: Record<string, string> = { queued: '排队中', running: '执行中', waiting_model_capacity: '等待条件', failed: '执行失败', cancelled: '已取消', succeeded: '已完成', pending: '未开始', unavailable: '未接通' };
const earlyClosureReasons = ['issue_plan_declined', 'issue_unverified_declined', 'issue_contract_preserved', 'issue_already_satisfied_on_main', 'issue_resolved_on_main'];
export const closedEarly = (run: RunSummary) => run.status === 'succeeded' && earlyClosureReasons.includes(run.reason ?? '');
const reasonNames: Record<string, string> = {
  issue_resolution_scheduled: '复核主线相关合并',
  issue_resolution_satisfied_retry: '复核主线是否已满足',
  resolution_step_key_fixed: '恢复主线复核',
  browser_receipt_order_fixed: '恢复交付核对',
  issue_already_satisfied_on_main: '主线已满足 · 已结案',
  issue_resolution_coverage_repair: '重写验收补全覆盖',
  issue_resolution_evidence_upgraded: '证据补齐 · 重新审计',
  issue_resolution_diff_unavailable: '合并差异不可读',
  issue_resolution_not_verified: '未能证明 Issue 已修复',
  issue_resolution_gate_denied: '审查未确认验收覆盖',
  issue_resolution_write_unknown: '结案写入待对账',
  issue_resolution_main_changed: '主线已变化',
  issue_resolution_authority_changed: '交付配置已变化',
  issue_compatibility_uncertain: '兼容证据不足',
  issue_contract_preserved: '保留现有契约',
  plan_rejection_finalizing: '保存最终处置',
  issue_plan_declined: '方案未采纳',
  issue_unverified_declined: '证据不足 · 已结案',
  issue_plan_comment_unknown: 'GitHub 回复待对账',
  issue_plan_close_unknown: 'GitHub 关闭待对账',
  external_pr_delivery_enabled: '已启用外部 PR 交付',
  pr_delivery_receipt_scheduled: '安排交付评论',
  pr_delivery_receipt_unknown: '交付评论待对账',
  pr_draft_awaiting_author: '草稿 PR，待作者就绪',
  pr_merge_conflict: '存在合并冲突',
  pr_merge_preview_pending: '等待预合并提交',
  pr_merge_scope_waiting: '等待编辑范围释放',
  pr_merge_scope_denied: '改动超出仓库契约',
  pr_merge_tree_changed: '合并树与验证树不一致',
  pr_merge_authority_changed: '外部 PR 配置已变化',
  pr_merge_review_denied: '未通过变更门控',
  pr_acceptance_not_reproduced: '验收未在基线复现',
  pr_acceptance_failed: '预合并未通过验收',
  credential_not_found: '无可用 Git 凭据', repository_not_allowlisted: '仓库不在凭据允许列表',
  github_collaborator_permission_unavailable: '无法校验作者权限', repository_profile_changed: '仓库基线与契约不一致',
  repository_visibility_changed: '仓库可见性与契约不一致',
  decision_adapter_not_configured: '等待关联分析服务', execution_disabled: '项目已暂停派发',
  pr_review_requires_live: 'PR 审查需真实模型路线', pr_review_route_not_ready: '审查路线未通过探针',
  pr_review_diff_unavailable: '改动不可完整读取', pr_review_diff_too_large: '改动超出审查上限',
  pr_review_input_too_large: '输入超出模型上限',
  pr_review_result_unknown: '审查未知 · 不重复请求', pr_review_revision_changed: 'PR 版本已变化',
  pr_review_source_missing: '审查账本待补登记',
  pr_review_source_changed: '审查账本与回执不一致',
  operator_observation_retry: '人工重试观察与交付',
  operator_planning_retry: '人工重试规格编写',
  browser_acceptance_replanned: '操作者重新规划',
  observation_review_input_fixed: '审查输入已核对',
  observation_review_stage_fixed: '审查阶段已修正',
  pr_review_write_unknown: 'review 写入待对账',
  pr_intake_denied: 'PR 未通过分流',
  pr_decline_closeout_scheduled: '处理关闭回执',
  pr_draft_closeout_scheduled: '处理草稿关闭回执',
  pr_decline_write_unknown: '回复与关闭待对账',
  github_source_too_large: '来源超上限',
  workflow_audit_denied: '项目审计未通过', workflow_audit_evidence_missing: '缺少审计回执',
  workflow_merge_evidence_changed: '审计绑定证据已变化', workflow_audit_route_not_ready: '审计路线未就绪',
  workflow_internal_delivery: '仅内部验证', scope_changed: '范围与冻结不一致',
  repository_scope_changed: '仓库范围已变化',
  internal_scope_retry: '恢复内部任务',
  internally_verified: '内部验证通过', model_request_too_large: '输入超上限',
  live_contract_gate_denied: '未通过范围或风险门控', live_plan_gate_denied: '方案未通过门控',
  issue_intake_denied: 'Issue 未通过接单', code_review_route_not_ready: '代码审查模型未就绪',
  plan_counterexample_scheduled: '已安排复盘验收',
  live_plan_counterexample_unverified: '复盘证据不足',
  live_review_gate_denied: '改动未通过审查', source_policy_denied: '超出允许语法范围',
  operator_semantic_exception: '已记录人工语义例外',
  overlapping_scope_waiting: '改动范围被占用', model_budget_exhausted: '模型预算已用尽',
  run_model_call_limit: '达到任务调用上限', attempt_model_call_limit: '达到单次执行调用上限',
  model_capacity_changed: '按新限额创建新任务', mock_fixture_not_supported: '超出 Mock 支持范围',
  browser_verification_policy_upgraded: '验收策略升级 · 重验', browser_acceptance_not_reproduced: '浏览器验收未复现 · 已重写',
  browser_acceptance_rejected: '规格审查未通过',
  browser_acceptance_invalid: '浏览器验收规格无效',
  browser_acceptance_review_rejected: '规格被拒绝 · 已重写',
  browser_acceptance_review_missing: '缺少绑定的审查回执',
  browser_specification_policy_upgraded: '规格升级 · 重新审查',
  browser_observations_requested: '已安排补齐浏览器观测',
  browser_observation_spec_changed: '冻结规格已变化',
  browser_check_failed: '浏览器无法完成页面检查', browser_baseline_missing: '缺少基线浏览器观测',
  browser_receipt_invalid: '浏览器回执不完整', browser_verification_missing: '缺少浏览器验证证据',
  operator_cancelled: '维护者已取消', live_pr_verified: 'PR 检查通过 · 未合并', mock_pr_verified: 'Mock PR 检查通过',
  pr_created_without_ci: 'PR 已创建 · 无 CI',
  no_linked_issue: '无关联 Issue',
  plan_policy_updated: '方案策略升级 · 重评', coding_policy_updated: '编码约束升级 · 恢复一次',
  legacy_source_policy_denied: '旧版语法拦截 · 已恢复', lease_expired: '执行租约过期',
  lease_lost: '执行租约已失效',
  retry_scheduled: '已安排重试', retry_exhausted: '恢复次数达上限',
  baseline_does_not_reproduce_issue: '基线未复现问题', independent_verification_failed: '独立验证未通过',
  all_model_routes_unavailable: '无可用模型路线', external_operation_failed: '外部操作失败',
  executor_not_ready: '执行主机未就绪', executor_revoked: '执行主机已撤销',
  executor_lease_expired: '执行租约过期', executor_outcome_unknown: '执行结果未知',
  executor_result_invalid: '验证回执不符合契约',
  invalid_executor_job_step: '执行步骤与阶段不符',
  agent_image_mismatch: '镜像 Agent 与配置不符',
  executor_workspace_socket_path_too_long: '模型代理路径过长',
  general_requires_live: '通用仓库需真实模型', live_issue_gate_denied: '未通过范围或风险门控',
  ci_not_configured: '未配置 CI', context_too_large: '上下文超上限',
  context_empty: '无可读上下文', no_editable_source_in_context: '上下文无获准源码',
  go_source_policy_denied: '超出 Go 源码硬策略', issue_not_reproducible: '基线未复现缺陷',
  plan_author_invalid: '方案格式或范围不符', plan_repository_blocked: '方案缺少源码或验收能力', acceptance_import_denied: '验收含未获准导入',
  plan_evidence_missing: '方案缺少绑定证据',
  acceptance_invalid: '验收无法在基线复现', baseline_regression_failed: '基线回归未通过',
  acceptance_failed: '修复未通过验收', regression_failed: '修复未通过回归',
  acceptance_compile_failed: '验收编译失败 · 已重写', acceptance_not_reproduced: '验收未复现 · 已重写',
  plan_scope_violation: '超出方案范围 · 已重写', empty_agent_output: 'Agent 无产出 · 已重试',
  github_required_check_failed: 'CI 检查未通过', github_checks_timeout: 'CI 检查超时',
  pr_head_or_state_changed: 'PR 外部变化 · 待对账', merged: '已合并 · 未发布',
  source_revision_changed: '来源状态或内容已变化',
  live_gates_missing: '发布门控证据不完整',
  review_evidence_too_large: '改动超审查上限',
  plan_scope_not_declared: '历史方案未记录范围',
  merge_outcome_unknown: '合并未知 · 待对账', comment_outcome_unknown: '评论未知 · 待对账',
  released: '已发布', release_outcome_unknown: '发版未知 · 待对账',
  release_not_authorized: '发版未获授权',
  release_tag_conflict: 'tag 已存在或指向不符', release_receipt_changed: '发版回执与记录不一致',
  release_merge_tree_changed: '合并提交或文件树不符',
  release_ci_receipt_missing: '缺少必需 CI 回执', release_ci_receipt_changed: 'CI 原始回执已变化',
  workflow_release_evidence_changed: '发布审计证据已变化',
  release_audit_evidence_upgraded: '证据补齐 · 继续审计',
  release_grant_encoding_fixed: '证据读取已修正',
  pr_state_changed_retry_reconciliation: 'PR 状态变化 · 重新对账',
  base_revision_changed_replan_required: '基线前移 · 需重验',
  scope_not_owned: '范围已释放或转移', external_authorization_revoked: '写入授权已撤销',
  pr_closed_without_merge: 'PR 未合并即关闭',
  pr_merged: 'PR 已合并',
  closed_issue_redispatched: 'Issue 已重新接单',
  issue_restarted_on_new_base: 'Issue 已重新接单',
  issue_restarted_with_current_budget: '按当前预算重新接单',
  requirement_baseline_recheck: '主线重跑历史验收',
  requirement_evidence_refinement: '补充验收断言',
  refined_acceptance_restored: '复盘验收已恢复',
  refined_acceptance_plan_reused: '补充验收复审原方案',
  review_endpoint_evidence_added: '端点证据补齐 · 复核',
  issue_post_delivery_recheck: '发布后复核原需求',
  requirement_baseline_replayed: '已在主线重跑历史验收',
  decision_outcome_unknown: '决策未知 · 不重复抽样',
  decision_route_changed: '决策已绑定其他路线版本',
  decision_response_unavailable: '决策回执完整性校验未过',
  decision_response_truncated: '决策输出被截断',
  decision_response_json_invalid: '决策正文非有效 JSON',
  decision_response_answers_invalid: '决策答案缺失或格式不符',
  decision_response_invalid: '模型未返回可用决策',
  model_response_json_invalid: '上游响应非有效 JSON',
  model_response_too_large: '上游响应超上限',
  model_receipt_changed: '原始响应与摘要不一致',
  model_call_not_found: '找不到此模型调用',
  decision_legacy_evidence_requires_reconciliation: '旧决策证据需核对',
  go_verification_contract_unavailable: '镜像不支持所需验收契约',
  go_verification_contract_denied: '源码未通过验证前置检查',
  acceptance_manifest_missing: '历史验收未保存测试名单', acceptance_manifest_changed: '测试名单与冻结不一致',
  verification_contract_changed: '历史回执不满足当前门控',
  configuration_snapshot_required: '旧任务未冻结配置',
  configuration_changed_reload: '配置已变化',
  system_configuration_required: '系统配置未就绪',
};
export const reasonText = (reason: string | null | undefined) => reason ? reasonNames[reason] ?? `处理受阻（${reason}）` : '等待执行条件';
export function outcome(run: RunSummary) {
  if (run.status === 'succeeded') {
    if (run.reason === 'pr_declined_closed') return { title: 'PR 未通过分流，已关闭', next: '已回复并确认关闭' };
    if (run.reason === 'pr_reviewed_draft_closed') return { title: '草稿 PR 已审查并关闭', next: '已按草稿规则回复并关闭' };
    if (run.reason === 'pr_intake_denied') return { title: 'PR 分流未通过', next: '判断已保存 · PR 状态不变' };
    if (run.reason === 'issue_intake_denied') return { title: 'Issue 未通过接单', next: '见接单判断与处置回执' };
    if (run.reason === 'issue_plan_declined') return { title: reasonText(run.reason), next: '判断与阈值已保存' };
    if (run.reason === 'issue_unverified_declined') return { title: reasonText(run.reason), next: '复核结束 · GitHub 状态见回执' };
    if (run.reason === 'issue_contract_preserved') return { title: '保留现有契约', next: '见兼容性证据与处置回执' };
    if (run.reason === 'issue_resolved_on_main') return { title: '主线修复已验证，Issue 已关闭', next: '历史合并与主线已复核，回执已保存' };
    if (run.reason === 'issue_already_satisfied_on_main') return { title: '主线已满足要求，Issue 已关闭', next: '主线复跑冻结验收通过，无需改动' };
    if (run.reason === 'internally_verified') return { title: '内部验证通过', next: '未推送、未建 PR、未发布' };
    if (run.reason === 'released') return { title: '已发布', next: 'Release 与合并提交已核对' };
    if (run.reason === 'merged') return { title: '已合并，未发布', next: '改动已在目标分支 · 用户版本未更新' };
    if (run.reason === 'pr_reviewed') return { title: 'PR 审查完成', next: '绑定本次 head/base · 发布见回执' };
    if (run.reason === 'pr_created_without_ci') return { title: 'PR 已创建，待维护者处理', next: '验证通过 · 无 CI，不自动合并' };
    return { title: '检查通过，待合并与发布', next: '检查通过 · 未合并未发布' };
  }
  if (run.status === 'cancelled') return { title: '任务已取消', next: '运行已停止' };
  if (run.status === 'failed') return { title: `停在「${stageNames[run.stage]}」`, next: `${reasonText(run.reason)} · 见本阶段记录` };
  if (run.status === 'waiting_model_capacity') {
    const next = run.reason === 'overlapping_scope_waiting' ? '范围释放后自动继续'
      : run.reason === 'decision_adapter_not_configured' ? '等待关联分析执行器'
      : run.reason === 'execution_disabled' ? '项目恢复派发后继续'
      : run.reason === 'ci_not_configured' ? '无 CI · 需核对 PR 与授权'
      : run.reason === 'github_required_check_failed' ? '见 CI 日志，修正后重新触发'
      : run.reason === 'github_checks_timeout' ? '继续观察原 PR 的 CI'
      : run.reason === 'pr_head_or_state_changed' ? '先对账远端状态'
      : run.reason === 'base_revision_changed_replan_required' ? '无 PR 自动重验 · 有 PR 先对账'
      : run.reason === 'model_budget_exhausted' ? '提高预算后自动继续'
      : ['run_model_call_limit', 'attempt_model_call_limit'].includes(run.reason ?? '') ? '提高限额后重新接单'
      : run.reason === 'decision_outcome_unknown' ? '核对原响应 · 未知不重复抽样'
      : run.reason === 'release_outcome_unknown' ? '只查原 tag · 不重复创建'
      : ['merge_outcome_unknown', 'comment_outcome_unknown', 'pr_state_changed_retry_reconciliation'].includes(run.reason ?? '') ? '对账原 PR · 不重复写入'
      : run.reason === 'live_plan_gate_denied' ? '符合条件时自动复盘'
      : run.reason === 'live_plan_counterexample_unverified' ? '复盘证据不足 · 原判断保留'
      : run.reason === 'live_review_gate_denied' ? '见审查与验收回执'
      : ['plan_scope_violation', 'acceptance_failed', 'regression_failed', 'empty_agent_output'].includes(run.reason ?? '') ? '有界修复已用尽 · 见失败证据'
      : run.reason === 'issue_resolution_not_verified' ? '浏览器验收满足时自动结案'
      : '补足能力或证据后继续';
    return { title: reasonText(run.reason), next };
  }
  return { title: `${run.status === 'queued' ? '等待执行' : '正在'}「${stageNames[run.stage]}」`, next: stageDescriptions[run.stage] };
}
export function runLabel(run: RunSummary) {
  if (run.status === 'succeeded' && run.reason === 'issue_resolved_on_main') return 'Issue 已结案';
  if (run.status === 'succeeded' && run.reason === 'issue_already_satisfied_on_main') return 'Issue 已结案';
  if (run.status === 'succeeded' && run.reason === 'issue_contract_preserved') return '已裁决';
  if (run.status === 'succeeded' && run.reason === 'issue_plan_declined') return '本次方案未采纳';
  if (run.status === 'succeeded' && run.reason === 'issue_intake_denied') return '接单拒绝';
  if (run.status === 'succeeded' && run.reason === 'issue_unverified_declined') return '证据不足已结案';
  if (run.status === 'succeeded' && run.reason === 'internally_verified') return '内部验证通过';
  if (run.status === 'succeeded' && run.reason === 'released') return '已发布';
  if (run.status === 'succeeded' && run.reason === 'merged') return '已合并';
  if (run.status === 'succeeded' && run.reason === 'pr_reviewed') return '已审查';
  if (run.status === 'succeeded' && run.reason === 'pr_intake_denied') return '未通过分流';
  if (run.status === 'succeeded' && ['pr_declined_closed', 'pr_reviewed_draft_closed'].includes(run.reason ?? '')) return 'PR 已关闭';
  if (run.status === 'succeeded' && run.reason === 'pr_created_without_ci') return 'PR 已创建';
  return ({ queued: '排队中', running: '执行中', waiting_model_capacity: '等待条件', failed: '未完成', cancelled: '已取消', succeeded: 'PR 已通过' })[run.status];
}
export function relativeTime(value: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60000));
  return minutes < 1 ? '刚刚' : minutes < 60 ? `${minutes} 分钟前` : minutes < 1440 ? `${Math.floor(minutes / 60)} 小时前` : new Date(value).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}
export const dateText = (date: string | null | undefined) => date ? new Date(date).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '—';
export function elapsed(start: string, end?: string | null, now = Date.now()) {
  const milliseconds = Math.max(0, (end ? new Date(end).getTime() : now) - new Date(start).getTime());
  if (milliseconds < 1000) return `${milliseconds} 毫秒`;
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分`;
}
export const money = (microusd: number) => `$${(microusd / 1000000).toFixed(5)}`;
export const callStatus = (call: ModelCallView) => ({ completed: '已返回', reserved: '请求待回执', unknown: '结果未知' })[call.status];
export function modelsFor(view: DeliveryView, stage: Stage) {
  return [...new Set(view.calls?.filter(c => c.purpose === stage && c.responseModel).map(c => c.responseModel!) ?? [])];
}
export const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export const text = (value: unknown) => typeof value === 'string' ? value : null;
export function authorRetryIdentity(event: ProjectEvent): { stage: Stage; attemptId: string; generation: number } | null {
  const data = record(event.data);
  // Older progress events omitted execution identity. Never infer it from timestamps or author round numbers.
  if (!event.data.stage || !stageNames[event.data.stage] || typeof data.attemptId !== 'string' || !data.attemptId ||
    typeof data.generation !== 'number' || !Number.isSafeInteger(data.generation) || data.generation < 0) return null;
  return { stage: event.data.stage, attemptId: data.attemptId, generation: data.generation };
}
export function authorRetrySummary(event: ProjectEvent) {
  const round = event.data.attempt;
  return typeof round === 'number' && Number.isSafeInteger(round) && round > 0
    ? `第 ${round} 次编写未通过，已重写` : '编写未通过，已重写';
}
export function eventText(event: ProjectEvent) {
  const stage = event.data.stage ? stageNames[event.data.stage] : '任务';
  if (event.kind === 'submission.accepted' && event.data.reason === 'github_delivery_enabled') return '已启用 GitHub 交付 · 重新处理';
  if (event.kind === 'stage.progress' && event.data.outcome === 'exhausted_scope_released') return '调用上限 · 范围已释放';
  if (event.kind === 'stage.progress' && event.data.outcome === 'unknown_decision_scope_released') return '决策未知 · 范围已释放';
  if (event.kind === 'stage.progress' && event.data.outcome === 'configuration_frozen') return '配置已冻结';
  if (event.kind === 'stage.progress' && event.data.outcome === 'tests_passed') return '验收与回归回执已保存';
  if (event.kind === 'stage.progress' && event.data.outcome === 'plan_counterexample_verified') return '复盘验收已在主线验证';
  if (event.kind === 'stage.requeued' && event.data.reason === 'plan_counterexample_scheduled') return reasonText(event.data.reason);
  if (event.kind === 'stage.requeued' && ['release_audit_evidence_upgraded', 'release_grant_encoding_fixed',
    'browser_verification_policy_upgraded', 'browser_specification_policy_upgraded', 'browser_observations_requested'].includes(event.data.reason ?? '')) return reasonText(event.data.reason);
  if (event.kind === 'stage.progress' && event.data.outcome === 'workflow_audit_started') return `审计开始 · ${String(event.data.criterion)}`;
  if (event.kind === 'stage.progress' && event.data.outcome === 'workflow_audit_decided') return `审计${event.data.allowed ? '通过' : '拒绝'} · ${String(event.data.name)}`;
  if (event.kind === 'stage.progress' && event.data.outcome === 'workflow_audit_interrupted') return `审计中断 · ${String(event.data.criterion)}`;
  if (event.kind === 'stage.progress' && event.data.outcome === 'author_retry') return `${stage} · ${authorRetrySummary(event)}`;
  const labels: Record<string, string> = { 'submission.accepted': '需求已保存', 'intake.started': '开始受理', 'intake.completed': '受理完成',
    'stage.started': `${stage}开始`, 'stage.completed': `${stage}完成`, 'stage.waiting': `${stage}等待`, 'stage.failed': `${stage}未完成`, 'stage.progress': `${stage}进度`,
    'stage.requeued': `${stage}重新入队`, 'lease.expired': '租约过期', 'run.cancelled': '任务已取消',
    'run.replanned': '已创建关联新任务', 'run.archived': '已归档', 'run.unarchived': '已恢复', 'route.switched': '模型路线已切换',
    'stage.repair_scheduled': `${stage}未通过 · 有界修复`, 'stage.replan_scheduled': `${stage}基线前移 · 重新规划`, 'delivery.notified': '已留交付回执', 'delivery.notification_skipped': '无关联 Issue · 跳过回执', 'delivery.merged': 'PR 已合并',
    'delivery.review_posted': '审查已发布为 PR COMMENT', 'delivery.review_skipped': '审查回执未发布',
    'delivery.checkpointed': `${stage}结果已保存`, 'delivery.authorization_revoked': '写入授权已撤销', 'issue.redispatched': '已创建新 Issue 运行',
    'decision.requested': `${stage}决策已预留预算`, 'decision.completed': `${stage}决策回执已保存`,
    'decision.unknown': `${stage}决策未知 · 预留保留`, 'decision.reused': `${stage}复用已有决策` };
  return labels[event.kind] ?? event.kind;
}
