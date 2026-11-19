import type { DeliveryView, ModelCallView } from '../../../packages/contracts/src/delivery.js';
import type { RunSummary, Stage, ProjectEvent } from '../../../packages/contracts/src/index.js';
import { stages } from '../../../packages/contracts/src/index.js';

export function taskStages(view?: DeliveryView): readonly Stage[] {
  if (view?.pullRequestSource) return view.data?.externalPull ? ['intake', 'pr_review', 'observing'] : ['intake', 'pr_review'];
  const internal = view?.config?.mode === 'live' && view.data?.configuration?.values.workflow?.delivery === 'internal';
  return stages.filter(stage => stage !== 'pr_review' && (!internal || !['publishing', 'observing'].includes(stage)));
}

export const stageNames: Record<Stage, string> = { intake: '接收需求', pr_review: '审查 Pull Request', relations: '分析问题', planning: '制定方案', coding: '编写代码', verification: '独立验证', publishing: '创建 PR', observing: '核对与交付' };
export const stageDescriptions: Record<Stage, string> = {
  intake: '保存需求并进行受理校验。', pr_review: '读取固定 head/base 的 PR 改动与检查状态，生成内部审查结果。',
  relations: '判断是否可以处理、涉及哪些文件，以及是否存在风险。',
  planning: '固定代码基线，确定修复方案和验收条件。', coding: '编码 Agent 在远端隔离环境中读取并修改获准的文件。',
  verification: '复现原问题，在干净环境中测试修复，再审查改动。', publishing: '受控发布器核对证据后创建提交和 Pull Request。', observing: '核对 PR 状态和提交；配置了必需的 GitHub CI 时，核验相同提交的检查结果。',
};
export const statusNames: Record<string, string> = { queued: '排队中', running: '执行中', waiting_model_capacity: '等待条件', failed: '执行失败', cancelled: '已取消', succeeded: '已完成', pending: '未开始', unavailable: '未接通' };
const reasonNames: Record<string, string> = {
  issue_resolution_scheduled: '检测到相关合并，重新核对主线',
  issue_resolution_coverage_repair: '重新编写验收，覆盖原问题的全部要求',
  issue_resolution_evidence_upgraded: '补齐合并差异与执行结果后重新审计',
  issue_resolution_diff_unavailable: '无法读取完整合并差异，结案暂停',
  issue_resolution_not_verified: '现有合并未能证明此 Issue 已修复',
  issue_resolution_gate_denied: 'Jev 未确认验收覆盖 Issue 的全部要求',
  issue_resolution_write_unknown: 'Issue 结案写入结果未知，正在对账',
  issue_resolution_main_changed: '复核后主线已变化，结案暂停',
  issue_resolution_authority_changed: '项目交付配置已变化，结案暂停',
  issue_compatibility_uncertain: '现有证据不足以裁决兼容性',
  issue_contract_preserved: '已裁决保留现有契约',
  plan_rejection_finalizing: '方案复盘结束，正在保存最终处置',
  issue_plan_declined: '审查已结束 · 本次方案未采纳',
  issue_unverified_declined: '证据不足 · 本次执行已结案',
  issue_plan_comment_unknown: '正在对账原 GitHub 回复',
  issue_plan_close_unknown: '正在核对 GitHub 的关闭回执',
  external_pr_delivery_enabled: '已启用外部 PR 交付，安排独立验证',
  pr_delivery_receipt_scheduled: '安排发布 PR 交付评论',
  pr_delivery_receipt_unknown: '正在核对 GitHub PR 交付评论',
  pr_draft_awaiting_author: 'PR 仍是草稿，等待作者标记可合并',
  pr_merge_conflict: 'PR 与主线存在合并冲突',
  pr_merge_preview_pending: '等待 GitHub 生成预合并提交',
  pr_merge_scope_waiting: '等待其他任务释放编辑范围',
  pr_merge_scope_denied: '外部 PR 修改了仓库契约之外的文件',
  pr_merge_tree_changed: 'GitHub 合并树与验证树不一致',
  pr_merge_authority_changed: '外部 PR 的交付配置已变化',
  pr_merge_review_denied: '外部 PR 未通过变更门控',
  pr_acceptance_not_reproduced: '外部 PR 的验收未在基线复现原问题',
  pr_acceptance_failed: '预合并提交未通过独立验收',
  credential_not_found: '未找到可用的 Git 凭据', repository_not_allowlisted: '仓库不在当前凭据的允许列表',
  github_collaborator_permission_unavailable: '无法校验 Issue 作者的仓库权限', repository_profile_changed: '仓库基线或归档状态与契约不一致',
  repository_visibility_changed: '仓库公开/私有状态与契约不一致',
  decision_adapter_not_configured: '等待关联分析服务接手', execution_disabled: '项目已暂停新任务派发',
  pr_review_requires_live: 'PR 自动审查需要已验证的真实模型路线', pr_review_route_not_ready: 'PR 审查模型路线未通过探针',
  pr_review_diff_unavailable: 'PR 含无法完整读取的改动，未生成不完整审查', pr_review_diff_too_large: 'PR 改动超出单次审查上限，未截断或放行',
  pr_review_input_too_large: 'PR 描述与改动超出冻结模型输入上限，未截断或审查',
  pr_review_result_unknown: '审查请求结果未知；同一 SHA 不会重复付费请求', pr_review_revision_changed: 'PR head/base 在审查期间发生变化，旧版本未确认',
  pr_review_write_unknown: 'GitHub review 写入结果未知；系统只查询原 review，不会重复创建',
  pr_intake_denied: '外部 PR 未通过 Jev 的价值与风险分流，未执行审查写入',
  pr_decline_closeout_scheduled: 'PR 未通过分流，正在处理 GitHub 关闭回执',
  pr_draft_closeout_scheduled: '草稿 PR 已完成审查，正在处理 GitHub 关闭回执',
  pr_decline_write_unknown: '正在核对 PR 回复和关闭回执',
  github_source_too_large: '来源超过完整输入上限；任务已记录，但不会用截断内容自动修改仓库',
  workflow_audit_denied: '项目审计未通过，后续流程已阻断', workflow_audit_evidence_missing: '缺少冻结流程要求的审计回执',
  workflow_merge_evidence_changed: '合并前审计绑定的 PR 或 CI 证据已变化', workflow_audit_route_not_ready: '项目审计的 Jev 路线未就绪',
  workflow_internal_delivery: '冻结流程仅允许内部验证，未授权 GitHub 写入', scope_changed: '本次范围与已冻结范围不一致',
  internal_scope_retry: '恢复未取得写入范围的内部任务；不重跑原 Jev 判断',
  internally_verified: '内部验证通过，未写入 GitHub', model_request_too_large: '模型完整输入超过上限，未发送截断请求',
  live_contract_gate_denied: '需求未通过当前处理范围或风险门控', live_plan_gate_denied: '方案未通过自动门控',
  issue_intake_denied: 'Issue 未通过接单', code_review_route_not_ready: '代码审查模型未就绪',
  plan_counterexample_scheduled: '方案未通过，已安排自动复盘与补充验收',
  live_plan_counterexample_unverified: '自动复盘未获得足够的可验证证据',
  live_review_gate_denied: '改动未通过自动审查', source_policy_denied: '代码超出允许的语法范围',
  operator_semantic_exception: '已记录人工语义例外，原判断保留',
  overlapping_scope_waiting: '另一条任务仍占用改动范围', model_budget_exhausted: '模型调用预算已用尽',
  run_model_call_limit: '本任务达到模型调用次数上限', mock_fixture_not_supported: '超出 Mock 演练支持范围',
  operator_cancelled: '维护者取消了任务', live_pr_verified: 'PR 检查通过，尚未合并和发布', mock_pr_verified: 'Mock 演练 PR 检查通过',
  pr_created_without_ci: 'PR 已创建，未核验 GitHub CI',
  plan_policy_updated: '方案策略升级，自动重新评估', coding_policy_updated: '编码约束升级，自动恢复一次',
  legacy_source_policy_denied: '旧版代码被语法门控拦截，已记录恢复', lease_expired: '执行租约过期，等待恢复',
  retry_scheduled: '执行中断，已安排重试', retry_exhausted: '执行恢复次数已达上限',
  baseline_does_not_reproduce_issue: '基线未能复现报告的问题', independent_verification_failed: '独立验证未通过',
  all_model_routes_unavailable: '所有可用模型路线均未完成编码', external_operation_failed: '外部操作失败',
  executor_not_ready: '任务绑定的执行主机未就绪', executor_revoked: '任务绑定的执行主机已撤销',
  executor_lease_expired: '执行主机租约已过期，不能使用迟到结果', executor_outcome_unknown: '执行主机的任务结果未知',
  executor_result_invalid: '执行主机返回的验证回执不符合契约',
  agent_image_mismatch: '执行镜像的 Agent 与任务配置不符',
  executor_workspace_socket_path_too_long: '执行主机的模型代理路径过长，请缩短工作区根目录',
  general_requires_live: '通用仓库需要真实模型路线，Mock 不支持', live_issue_gate_denied: '需求未通过通用处理范围或风险门控',
  ci_not_configured: '任务冻结的契约未配置 CI，PR 等待明确授权', context_too_large: '上下文超出模型单次请求上限',
  context_empty: '没有可读取的上下文文件', no_editable_source_in_context: '上下文中没有获准修改的源码',
  go_source_policy_denied: '改动超出 Go 源码硬策略（导入 / 编译指令 / 包名）', issue_not_reproducible: '基线未能复现报告的问题',
  plan_author_invalid: '模型返回的方案不符合格式或文件范围要求', plan_repository_blocked: '方案缺少必要的源码或验收能力', acceptance_import_denied: '生成的验收测试包含未获准的 Go 导入',
  plan_evidence_missing: '方案缺少与当前基线绑定的复现、验收或执行隔离证据',
  acceptance_invalid: '独立验收测试无法在基线复现缺陷', baseline_regression_failed: '基线回归测试未通过',
  acceptance_failed: '修复未通过独立验收，已达修复上限', regression_failed: '修复未通过独立回归，已达修复上限',
  acceptance_compile_failed: '独立验收测试编译失败，已反馈编译器错误重写', acceptance_not_reproduced: '独立验收测试未在基线复现缺陷，已反馈重写',
  plan_scope_violation: '改动超出方案声明的文件范围，已反馈重写', empty_agent_output: '编码 Agent 未产出改动，已反馈重试',
  github_required_check_failed: 'PR 的 CI 检查未通过，等待处理', github_checks_timeout: 'CI 检查超时未返回，等待复核',
  pr_head_or_state_changed: 'PR 提交或状态被外部改变，等待对账', merged: 'PR 已合并，尚未发布',
  live_gates_missing: '发布门控证据不完整：缺少判断回执或 harness 与配置 agent 不一致',
  review_evidence_too_large: '完整改动超出审查输入上限，未截断证据或放行',
  plan_scope_not_declared: '历史方案未记录结构化文件范围，不能继续编码或发布',
  merge_outcome_unknown: '合并请求结果未知，正在对账原 PR', comment_outcome_unknown: '交付回执结果未知，正在对账原评论',
  released: 'GitHub 源码版本已发布', release_outcome_unknown: '发版请求结果未知，正在核对原 tag 和 Release',
  release_not_authorized: '发版需要项目级 GitHub 交付、指定 CI 和自动合并授权',
  release_tag_conflict: '目标 tag 已存在或未指向已验证提交', release_receipt_changed: 'GitHub 的发版回执与冻结记录不一致',
  release_merge_tree_changed: '合并提交未在目标分支，或文件树与已验证提交不同',
  release_ci_receipt_missing: '合并授权中缺少唯一的必需 CI 回执', release_ci_receipt_changed: 'GitHub CI 的原始 job 回执已变化',
  workflow_release_evidence_changed: '发布前审计绑定的证据已变化',
  release_audit_evidence_upgraded: '已补齐合并提交、文件树和必需 CI 的证据，按原策略继续发版审计',
  release_grant_encoding_fixed: '已修正 CI 证据读取顺序，继续核对原合并授权',
  pr_state_changed_retry_reconciliation: 'PR 状态发生变化，正在重新对账',
  base_revision_changed_replan_required: '基线分支已前移，需重新固定基线并重新验证',
  scope_not_owned: '原改动范围已释放或转移，禁止继续写入', external_authorization_revoked: '外部写入授权已撤销',
  pr_closed_without_merge: 'PR 未合并即关闭，任务已停止并撤销写入授权',
  closed_issue_redispatched: '旧 PR 已关闭未合并，Issue 已重新接单',
  issue_restarted_on_new_base: '主线已有相关合并，Issue 已重新接单',
  issue_restarted_with_current_budget: '已按当前预算重新接单',
  requirement_baseline_recheck: '安排在当前主线重跑历史验收',
  requirement_evidence_refinement: '根据复盘结果补充验收断言',
  refined_acceptance_restored: '恢复复盘验收并重新规划',
  refined_acceptance_plan_reused: '用补充验收重新审查原方案',
  review_endpoint_evidence_added: '补齐端点源码与逐项验收回执后复核',
  issue_post_delivery_recheck: '在已发布提交及当前主线复核原需求',
  requirement_baseline_replayed: '已在当前主线重跑历史验收',
  decision_outcome_unknown: '决策请求尚无可用回执，禁止重复抽样',
  decision_route_changed: '相同决策输入已绑定其他路线版本，不能换路线重新抽样',
  decision_response_unavailable: '已保存的决策回执未通过完整性校验',
  decision_legacy_evidence_requires_reconciliation: '已有旧版决策证据，需要核对而非重新抽样',
  go_verification_contract_unavailable: '冻结验证镜像不支持所需的 Go 验收契约',
  go_verification_contract_denied: '源码未通过 Go 验证前置检查',
  acceptance_manifest_missing: '历史验收未保存真实测试名单', acceptance_manifest_changed: '实际验收测试名单与冻结名单不一致',
  verification_contract_changed: '历史验证回执不满足当前发布门控，仅允许对账已有 PR',
  configuration_snapshot_required: '旧任务未冻结节点配置，需要明确采用配置后再恢复',
  configuration_changed_reload: '执行前配置发生变化，请核对最新设置',
  system_configuration_required: '系统配置尚未就绪',
};
export const reasonText = (reason: string | null | undefined) => reason ? reasonNames[reason] ?? `处理受阻（${reason}）` : '等待执行条件';
export function outcome(run: RunSummary) {
  if (run.status === 'succeeded') {
    if (run.reason === 'pr_declined_closed') return { title: 'PR 未通过分流，已关闭', next: '已在 GitHub 回复未通过的评判项并确认关闭。' };
    if (run.reason === 'pr_reviewed_draft_closed') return { title: '草稿 PR 已审查并关闭', next: '已按项目的草稿处置规则在 GitHub 回复并确认关闭。' };
    if (run.reason === 'pr_intake_denied') return { title: 'PR 分流已结束 · 未通过', next: '评判项和阈值保存在本次记录。此 PR 保留原 GitHub 状态。' };
    if (run.reason === 'issue_intake_denied') return { title: 'Issue 未通过接单', next: '查看接单判断与 GitHub 处置回执。' };
    if (run.reason === 'issue_plan_declined') return { title: reasonText(run.reason), next: '已保存未通过的评判项和阈值。此次运行结束。' };
    if (run.reason === 'issue_unverified_declined') return { title: reasonText(run.reason), next: '验收或结案复核已结束。GitHub 状态以处置回执为准。' };
    if (run.reason === 'issue_contract_preserved') return { title: '已裁决保留现有契约', next: '查看主线兼容性证据和 GitHub 处置回执。' };
    if (run.reason === 'issue_resolved_on_main') return { title: '主线修复已验证，Issue 已关闭', next: '平台复核了历史合并与当前主线，并保存了 GitHub 评论和关闭回执。' };
    if (run.reason === 'internally_verified') return { title: '内部验证通过，未写入 GitHub', next: '已保留改动、验证和审计回执。此任务冻结为内部模式，没有推送、创建 PR 或发布。' };
    if (run.reason === 'released') return { title: 'GitHub 源码版本已发布', next: '已核对 Release 与合并提交。未构建安装包或部署应用。' };
    if (run.reason === 'merged') return { title: 'PR 已合并，尚未发布', next: '改动已合并到目标分支；未创建 release，用户使用的版本还没有因此更新。' };
    if (run.reason === 'pr_reviewed') return { title: 'PR 自动审查已完成', next: '结果绑定到本次 head/base SHA；GitHub 评论是否已发布，以实际回执为准。' };
    if (run.reason === 'pr_created_without_ci') return { title: 'PR 已创建，等待维护者处理', next: '独立验证已通过；未配置 GitHub CI，不会自动合并或发布。' };
    return { title: '修复已通过检查，等待合并与发布', next: '已有 PR 检查通过回执，尚未记录合并或发布；用户使用的版本还没有因此更新。' };
  }
  if (run.status === 'cancelled') return { title: '任务已取消', next: '本次运行已停止，后续阶段不会继续。' };
  if (run.status === 'failed') return { title: `任务停在「${stageNames[run.stage]}」`, next: `${reasonText(run.reason)}。请查看本阶段的执行记录；当前未安排自动推进。` };
  if (run.status === 'waiting_model_capacity') {
    const next = run.reason === 'overlapping_scope_waiting' ? '系统会在上一条任务释放范围后继续检查。'
      : run.reason === 'decision_adapter_not_configured' ? '调度器将检查可用的关联分析执行器。'
      : run.reason === 'execution_disabled' ? '项目恢复自动派发后再继续。'
      : run.reason === 'ci_not_configured' ? '此任务冻结的契约没有 CI 条件；修改当前配置不会追溯授权，需先核对 PR 并明确更新此任务的验证授权。'
      : run.reason === 'github_required_check_failed' ? '查看 PR 的 CI 日志定位失败原因；修正后重新触发检查。'
      : run.reason === 'github_checks_timeout' ? '系统会继续观察原 PR 的 CI，不重新编码或重新抽样门控。'
      : run.reason === 'pr_head_or_state_changed' ? 'PR 被外部改动；先对账远端状态，再决定继续或关闭。'
      : run.reason === 'base_revision_changed_replan_required' ? '基线已前移；无 PR 的运行会自动重新快照并重新验证，已有 PR 的运行需操作者对账后继续。'
      : run.reason === 'model_budget_exhausted' ? '提高共享模型预算后自动继续。'
      : run.reason === 'decision_outcome_unknown' ? '原决策回执可用且执行范围无冲突时才能继续；结果未知则保留预算，不重新抽样。'
      : run.reason === 'release_outcome_unknown' ? '系统只查询原 tag 和 Release，不会重复创建。'
      : ['merge_outcome_unknown', 'comment_outcome_unknown', 'pr_state_changed_retry_reconciliation'].includes(run.reason ?? '') ? '系统会继续核对原 PR 和回执；确认远端结果前不重复合并或新建评论。'
      : run.reason === 'live_plan_gate_denied' ? '符合条件时，系统会复跑主线、补充独立验收并重新审查方案。原判断与复盘结果可在执行记录中查看。'
      : run.reason === 'live_plan_counterexample_unverified' ? '复盘未验证出新的验收证据，任务保留原判断和测试结果。'
      : run.reason === 'live_review_gate_denied' ? '查看改动审查与独立验收回执。原判断和阈值记录在本阶段。'
      : ['plan_scope_violation', 'acceptance_failed', 'regression_failed', 'empty_agent_output'].includes(run.reason ?? '') ? '当前没有可继续的有界修复；请核对失败证据，不会对相同输入重复抽样放行。'
      : '需要补足处理能力、策略或证据；当前条件下不会继续编码，也不会反复调用模型尝试放行。';
    return { title: reasonText(run.reason), next };
  }
  return { title: `${run.status === 'queued' ? '等待执行' : '正在'}「${stageNames[run.stage]}」`, next: stageDescriptions[run.stage] };
}
export function runLabel(run: RunSummary) {
  if (run.status === 'succeeded' && run.reason === 'issue_resolved_on_main') return 'Issue 已结案';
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
    ? `第 ${round} 次验收编写未通过，已反馈重写` : '验收编写未通过，已反馈重写（编写轮次未记录）';
}
export function eventText(event: ProjectEvent) {
  const stage = event.data.stage ? stageNames[event.data.stage] : '任务';
  if (event.kind === 'submission.accepted' && event.data.reason === 'github_delivery_enabled') return '已启用 GitHub 交付，原内部验证任务保留，按当前规则重新处理';
  if (event.kind === 'stage.progress' && event.data.outcome === 'exhausted_scope_released') return '任务达到调用上限，已释放文件范围，原任务保留等待状态';
  if (event.kind === 'stage.progress' && event.data.outcome === 'unknown_decision_scope_released') return '决策结果未知，已释放文件范围；原任务继续等待回执';
  if (event.kind === 'stage.progress' && event.data.outcome === 'configuration_frozen') return '执行配置已冻结，后续修改不覆盖本次任务';
  if (event.kind === 'stage.progress' && event.data.outcome === 'tests_passed') return '独立验收与回归回执已保存，语义审查单独判定';
  if (event.kind === 'stage.progress' && event.data.outcome === 'plan_counterexample_verified') return '已在主线验证新增验收，复盘后的方案进入审查';
  if (event.kind === 'stage.requeued' && event.data.reason === 'plan_counterexample_scheduled') return reasonText(event.data.reason);
  if (event.kind === 'stage.requeued' && ['release_audit_evidence_upgraded', 'release_grant_encoding_fixed'].includes(event.data.reason ?? '')) return reasonText(event.data.reason);
  if (event.kind === 'stage.progress' && event.data.outcome === 'workflow_audit_started') return `审计开始 · ${String(event.data.criterion)}`;
  if (event.kind === 'stage.progress' && event.data.outcome === 'workflow_audit_decided') return `审计${event.data.allowed ? '通过' : '拒绝'} · ${String(event.data.name)}`;
  if (event.kind === 'stage.progress' && event.data.outcome === 'workflow_audit_interrupted') return `审计中断 · ${String(event.data.criterion)}`;
  if (event.kind === 'stage.progress' && event.data.outcome === 'author_retry') return `${stage} · ${authorRetrySummary(event)}`;
  const labels: Record<string, string> = { 'submission.accepted': '需求已保存', 'intake.started': '开始受理', 'intake.completed': '受理完成，进入分析',
    'stage.started': `${stage}开始`, 'stage.completed': `${stage}完成`, 'stage.waiting': `${stage}等待条件`, 'stage.failed': `${stage}未完成`, 'stage.progress': `${stage}进度更新`,
    'stage.requeued': `${stage}重新入队`, 'lease.expired': '执行租约过期', 'run.cancelled': '任务已取消',
    'run.replanned': '已按当前仓库规则创建新任务', 'run.archived': '任务已归档', 'run.unarchived': '任务已恢复到列表', 'route.switched': '模型路线已切换',
    'stage.repair_scheduled': `${stage}未通过，已安排有界修复`, 'stage.replan_scheduled': `${stage}基线前移，已安排重新规划与验证`, 'delivery.notified': '已在 Issue 留下交付回执', 'delivery.notification_skipped': '未关联 Issue，无需发布 Issue 回执', 'delivery.merged': 'PR 已合并',
    'delivery.checkpointed': `${stage}结果已持久保存`, 'delivery.authorization_revoked': 'PR 关闭已核对，写入授权已撤销', 'issue.redispatched': '已创建新的 Issue 运行',
    'decision.requested': `${stage}决策请求已预留预算`, 'decision.completed': `${stage}决策回执已保存`,
    'decision.unknown': `${stage}决策结果未知，保留预留金额`, 'decision.reused': `${stage}复用已有决策回执，未重复请求` };
  return labels[event.kind] ?? event.kind;
}
