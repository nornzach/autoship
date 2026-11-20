export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, code: string) { super(code); this.status = status; }
}

// Carry the failed token so a late response cannot sign out a newer session.
export function sessionExpired(token: string) {
  if (token) window.dispatchEvent(new CustomEvent('autoship:session-expired', { detail: token }));
}

export async function api<T = unknown>(token: string, path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init?.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(`/api${path}`, { ...init, headers, credentials: 'omit' });
  if (!response.ok) {
    if (response.status === 401) sessionExpired(token);
    const body = await response.json().catch(() => ({ error: 'request_failed' })) as { error?: string };
    throw new ApiError(response.status, body.error ?? 'request_failed');
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const isConfigurationConflict = (error: unknown) => error instanceof ApiError && error.status === 409 && error.message === 'configuration_changed_reload';

const setupReasons: Record<string, string> = {
  already_initialized: '工作区已初始化',
  rate_limited: '请求过于频繁',
  github_identity_verified: 'GitHub 身份已验证',
  github_repository_access_verified: '仓库读取与基线已通过',
  github_check_required: '需验证连接或运行基线检查',
  github_credential_invalid: 'GitHub Token 无效或过期',
  github_permission_denied: 'GitHub 拒绝访问 · 检查权限与组织授权',
  github_connection_failed: 'GitHub 读取失败',
  live_decision_protocol_verified: '决策模型已返回有效判断',
  live_chat_protocol_verified: '编码模型已返回有效响应',
  executor_online: '执行主机在线',
  executor_offline: '执行主机离线',
  executor_not_ready: '主机未连接或已撤销',
  model_budget_available: '预算充足',
  model_budget_exhausted: '预算或调用次数不足',
  budget_below_usage: '预算低于已用或预留',
  invalid_model_origin: 'Origin 无效 · 公网需 HTTPS，私网可 HTTP',
  run_model_call_limit: '任务调用次数达到上限',
  attempt_model_call_limit: '单次执行调用次数达到上限',
  repository_already_exists: '仓库已绑定项目',
  repository_binary_file_not_supported: '旧快照不支持二进制文件',
  probe_interrupted: '检查中断 · 预留保留',
  route_id_exists: '路线 ID 已存在',
  auth_already_initialized: '部署已初始化',
  auth_not_initialized: '部署未初始化',
  invalid_credentials: '用户名或密码不正确',
  password_incorrect: '当前密码不正确',
  github_credential_required: '需选择 GitHub Token',
  github_credential_present: '已绑定 GitHub Token',
  credential_store_not_ready: '凭据加密存储未就绪',
  credential_not_found: '凭据不存在',
  credential_kind_mismatch: '凭据类型与路线不匹配',
  model_price_required: '需填写大于 0 的输入与输出单价',
  model_protocol_not_supported: '协议不支持',
  credential_not_configured: '路线未绑定模型 Key',
  live_route_not_supported: '路线组合不受支持',
  coding_probe_rejected: '模型响应不符合探针要求',
  model_http_400: '上游 400 · 核对模型名、协议与地址',
  model_http_401: '上游 401 · Key 无效或过期',
  model_http_403: '上游 403 · 权限或额度不足',
  model_http_404: '上游 404 · 核对地址与协议',
  model_http_429: '上游 429 · 限流或额度不足',
  model_usage_missing: '缺少 token 用量 · 预留保留',
  decision_response_truncated: '决策输出被截断',
  decision_response_json_invalid: '决策正文非有效 JSON',
  decision_response_answers_invalid: '决策答案缺失或格式不符',
  decision_response_invalid: '决策正文或结束标记缺失',
  model_response_json_invalid: '响应非有效 JSON',
  model_response_too_large: '响应超过接收上限',
  model_receipt_changed: '响应与保存摘要不一致',
  model_call_not_found: '找不到此模型调用',
  verification_image_not_ready: '缺少固定验证镜像',
  verification_image_pinned: '验证镜像已配置',
  agent_image_not_configured: 'Agent 镜像未配置',
  routes_probed: '路线连接已验证',
  route_probe_required: '需运行连接探针',
  harness_probed: 'Agent 组合已验证',
  harness_probe_required_paid: '需运行收费组合探针',
  repository_check_required: '需运行仓库基线检查',
  repository_regression_passed: '基线回归已通过',
  repository_regression_failed: '基线回归未通过',
  repository_access_denied: 'Token 无仓库读取权限',
  repository_not_found: '仓库不存在或无权访问',
  repository_branch_not_found: '分支不存在',
  github_read_unavailable: 'GitHub 读取暂不可用',
  issue_restart_unavailable: '不符合重新接单条件',
  run_replan_unavailable: '无法重新规划',
  run_replan_scope_unchanged: '编辑范围未变化',
  run_replan_capacity_unchanged: '调用限额未提高',
  browser_upgrade_profile_unchanged: '需先切换 Chromium 验收并通过探针',
  browser_upgrade_profile_changed: '升级只能改验证契约',
  browser_upgrade_unavailable: '不满足一次性升级条件',
  browser_upgrade_evidence_missing: '缺少原方案、源码或产物证据',
  browser_upgrade_project_paused: '项目已暂停',
  browser_upgrade_active_lease: '仍有活跃执行',
  browser_upgrade_execution_changed: '执行身份或路线已变化',
  browser_upgrade_external_action_exists: '已有外部写入授权',
  browser_upgrade_stale_generation: '任务代次已变化',
  recovery_scope_lost: '文件范围已释放',
  recovery_plan_evidence_missing: '方案或基线证据不完整',
  recovery_review_evidence_missing: '产物或验收证据不完整',
  browser_acceptance_rejected: '规格覆盖 / 区域 / 结果审查未通过',
  browser_acceptance_review_missing: '缺少绑定的规格审查回执',
  browser_specification_policy_upgraded: '规格已升级 · 待重新审查',
  browser_observations_requested: '已安排补齐浏览器观测',
  browser_observation_spec_changed: '冻结规格已变化',
  browser_check_required: '需真实浏览器基线探针',
  browser_check_failed: '浏览器基线检查未完成',
  run_replan_issue_changed: 'Issue 已关闭或更新',
  run_archive_unavailable: '任务状态已变化或未结束',
  repository_profile_changed: '仓库身份或基线不一致',
  repository_context_limit: '摘要限 20 文件 / 256 KiB · 工作区不裁剪',
  repository_toolchain_unknown: '未识别工程清单',
  repository_toolchain_unsupported: '工具链未接通编码与验证',
  repository_toolchain_mixed: '混合工具链不支持完整回归',
  repository_go_workspace_unsupported: 'Go 仅支持根目录单模块',
  repository_go_module_invalid: '无法识别 go.mod 模块名',
  repository_go_module_changed: '模块名与 go.mod 不一致',
  repository_no_editable_source: '无可编辑 Go 源码',
  repository_selected_file_missing: '所选文件不在快照中',
  repository_acceptance_package_missing: '验收目录缺少可编辑 Go 源文件',
  acceptance_mount_already_exists: '同名验收文件已存在',
  acceptance_mount_not_in_snapshot: '验收路径不在快照范围',
  invalid_repository_selected_path: '路径不可编辑或不受支持',
  invalid_repository_profile: '仓库规则不符合 Go 边界',
  invalid_acceptance_package: '验收目录无效',
  invalid_acceptance_contract: '验收路径或参数与目录不一致',
  repository_tree_truncated: 'GitHub 未返回完整文件树',
  repository_too_large: '旧检查触发快照限制 · 需完整仓库检查',
  repository_artifact_missing: '缺少完整源码制品',
  repository_checkout_incomplete: '源码未完整准备',
  repository_submodule_incomplete: '子模块未完整检出',
  repository_lfs_incomplete: 'LFS 对象未完整下载',
  repository_git_operation_failed: '源码准备失败',
  repository_file_too_large: '文件超过大小限制',
  executor_payload_too_large: '任务元数据超过 8 MiB',
  scope_change_requires_reconciliation: '旧范围仍被任务或 PR 占用',
  coding_route_not_ready: '编码路线未通过探针',
  probe_configuration_changed: '探针期间配置已变化',
  harness_probe_verification_failed: '组合探针独立验证未通过',
  agent_image_mismatch: '镜像 Agent 与所选不符',
  setup_check_failed: '接入检查失败',
  model_broker_storage_invalid: '模型代理存储配置不完整',
  model_broker_directory_unsafe: 'socket 目录归属或权限不合规',
  executor_workspace_socket_path_too_long: '工作区路径过长',
};
export const setupReasonText = (reason: string) => setupReasons[reason] ?? reason;

export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (setupReasons[error.message]) return setupReasons[error.message]!;
    if (error.status === 413) return '请求内容过大';
    if (error.status === 401) return '凭据无效或会话已过期';
    if (error.message === 'setup_already_completed' || error.message === 'already_initialized') return '部署已初始化';
    if (error.message === 'invalid_current_password') return '当前密码不正确';
    if (error.message === 'model_budget_exhausted' || error.message === 'model_budget_not_configured') return '预算未配置或已耗尽';
    if (error.message === 'auto_merge_requires_ci') return '自动合并需配置 CI';
    if (error.message === 'verification_image_not_pinned') return '未配置固定验证镜像';
    if (error.message === 'project_not_ready') return '项目未就绪';
    if (error.status === 429) return '请求过于频繁或额度不足';
    if (error.message === 'idempotency_key_conflict') return '提交编号内容冲突';
    if (error.message === 'configuration_changed_reload') return '配置版本已变化 · 请重新读取';
    if (error.message === 'external_action_reconciliation_required') return '外部动作待对账';
    if (error.message === 'artifact_unavailable') return '产物未通过展示校验';
    if (error.message === 'route_not_ready_for_profile') return '路线与模式不匹配或未通过探针';
    if (error.message === 'agent_not_probed') return 'Agent 组合未通过验证';
    if (error.message === 'endpoint_not_allowlisted') return '地址不在允许列表';
    if (error.status === 409 && /^[a-z][a-z0-9_]{0,127}$/.test(error.message)) return `条件不满足（${error.message}）`;
    if (error.status === 400) return '请求未通过校验';
    if (error.status === 404) return '找不到项目、任务或路线';
    return '服务未完成此请求';
  }
  return '无法连接服务 · 结果未确认';
}