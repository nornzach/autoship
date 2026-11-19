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
  already_initialized: '工作区已初始化，请使用已有账号登录。',
  rate_limited: '尝试过于频繁，请稍后再试。',
  github_identity_verified: 'GitHub Token 已验证，账号身份已确认。',
  github_repository_access_verified: '当前连接已通过此仓库的读取与基线检查。',
  github_check_required: '已绑定 GitHub Token，请验证连接或运行仓库基线检查。',
  github_credential_invalid: 'GitHub Token 无效或已过期，请添加新的连接。',
  github_permission_denied: 'GitHub 拒绝访问此账号的仓库，请检查 Token 权限和组织授权。',
  github_connection_failed: '暂时无法读取 GitHub 仓库列表，请检查网络后重试。',
  live_decision_protocol_verified: '决策模型已实际返回有效判断。',
  live_chat_protocol_verified: '编码模型已实际返回有效响应。',
  executor_online: 'AutoShip 执行服务器在线。',
  executor_offline: 'AutoShip 执行服务器离线，暂不能执行任务或组合探针。',
  executor_not_ready: '所选执行主机未连接或已撤销，请启动 worker 并刷新状态。',
  model_budget_available: '预算可覆盖下一次请求的保守预留。',
  model_budget_exhausted: '预算或调用次数不足，请在连接管理中调整。',
  budget_below_usage: '预算不能低于已经使用或预留的金额和次数。',
  repository_already_exists: '此仓库已经绑定项目，请返回项目管理使用已有项目。',
  repository_binary_file_not_supported: '当前快照仅支持文本文件，仓库包含二进制资源，尚不能接入。',
  probe_interrupted: '检查被中断，未自动重试；未知调用的预算预留仍保留。',
  route_id_exists: '路线 ID 已存在，请修改 ID 或使用已有路线。',
  auth_already_initialized: '部署已初始化，请刷新账号状态并使用已有账号登录。',
  auth_not_initialized: '部署尚未初始化，请刷新账号状态后创建维护者账号。',
  invalid_credentials: '用户名或密码不正确。',
  password_incorrect: '当前密码不正确。',
  github_credential_required: '需要选择已保存的 GitHub Token。',
  github_credential_present: '已绑定 GitHub Token；仓库权限由基线检查确认。',
  credential_store_not_ready: '服务端凭据加密存储未就绪，请联系部署维护者。',
  credential_not_found: '凭据不存在，请刷新连接列表并重新选择。',
  credential_kind_mismatch: '凭据类型与路线不匹配，请选择同类 Key。',
  model_price_required: '自定义编码路线必须填写大于 0 的输入与输出单价，用于预算预留与结算。',
  model_protocol_not_supported: '不支持此接口协议，请选择 OpenAI Chat、Anthropic Messages 或 OpenAI Responses。',
  credential_not_configured: '此路线还没有绑定模型 API Key，请先选择已保存的连接。',
  live_route_not_supported: '这条路线的组合不受支持：决策只支持 TypeSafe Jev，编码需选择兼容协议并填写单价。',
  coding_probe_rejected: '编码模型已响应，但没有按探针要求返回预期内容，请核对模型名与协议。',
  model_http_400: '上游拒绝了请求（400），请核对模型名称、协议与接口地址。',
  model_http_401: '上游拒绝了 Key（401），请检查 API Key 是否正确、是否过期。',
  model_http_403: '上游拒绝访问（403），请检查 Key 权限或账户额度。',
  model_http_404: '上游返回 404，请核对接口地址与协议（Base URL 不要带具体路径）。',
  model_http_429: '上游限流或额度不足（429），请稍后再试。',
  model_usage_missing: '上游响应缺少 token 用量，无法结算预算，已按保守预留保留。',
  verification_image_not_ready: '部署缺少当前契约所需的固定验证镜像，请联系维护者。',
  verification_image_pinned: '固定验证镜像已配置。',
  agent_image_not_configured: '当前 Agent 尚未配置远端镜像。',
  routes_probed: '当前模型路线连接已验证。',
  route_probe_required: '需要运行当前路线版本的连接探针。',
  harness_probed: '当前 CLI、镜像与路线版本组合已验证。',
  harness_probe_required_paid: '需要到连接管理运行真实收费的 Agent 组合探针。',
  repository_check_required: '尚无当前契约的仓库基线检查，请运行下方检查。',
  repository_regression_passed: '当前仓库契约的基线回归已通过。',
  repository_regression_failed: '仓库基线回归未通过，请核对仓库原有测试与接入规则。',
  repository_access_denied: 'GitHub Token 没有目标仓库的读取权限。',
  repository_not_found: '仓库不存在或当前 Token 无权访问，请检查 owner/repo。',
  repository_branch_not_found: '目标分支不存在，请确认基线分支名称。',
  github_read_unavailable: 'GitHub 读取暂时不可用，请保留草稿后重试。',
  issue_restart_unavailable: '当前不符合重新接单条件。请核对 Issue、旧 PR 与任务状态；没有创建新任务。',
  run_replan_unavailable: '当前任务无法重新规划。请核对项目是否启用，以及是否已有其他运行或 GitHub 交付记录。',
  run_replan_scope_unchanged: '仓库的可编辑范围仍与旧运行相同。请先更新仓库规则，完成就绪检查后再重新规划。',
  run_replan_issue_changed: 'GitHub Issue 已关闭或内容已更新，请以当前 Issue 状态为准。',
  run_archive_unavailable: '当前任务状态已变化或尚未结束，请刷新后再操作。',
  repository_profile_changed: '仓库身份或基线与检查结果不一致，请重新检查仓库。',
  repository_context_limit: '上下文必须包含 go.mod，最多 20 个文件且不超过 256 KiB，请缩小选择。',
  repository_toolchain_unknown: '没有可识别的工程清单，不能生成执行规则。',
  repository_toolchain_unsupported: '此工具链尚未接通编码和独立验证。',
  repository_toolchain_mixed: '当前执行器不能对混合工具链进行完整回归。',
  repository_go_workspace_unsupported: '当前 Go 验证器只支持根目录的单个 Go 模块。',
  repository_go_module_invalid: '无法识别 go.mod 中的模块名。',
  repository_go_module_changed: '模块名与实际 go.mod 不一致，请重新检查仓库。',
  repository_no_editable_source: '仓库中没有当前支持的可编辑 Go 源码。',
  repository_selected_file_missing: '所选文件不在可用仓库快照中，请重新检查路径。',
  repository_acceptance_package_missing: '验收目录必须包含至少一个已选择的可编辑 Go 源文件。',
  acceptance_mount_already_exists: '仓库中已存在同名验收文件，需由维护者核对接入契约。',
  acceptance_mount_not_in_snapshot: '验收挂载路径不在快照范围内，请核对验收目录。',
  invalid_repository_selected_path: '选择了不可编辑或不受支持的路径，请只授权检查返回的源码。',
  invalid_repository_profile: '仓库规则不符合当前 Go 边界，请检查范围、imports 与验收配置。',
  invalid_acceptance_package: '验收包目录无效，请填写仓库内的相对目录。',
  invalid_acceptance_contract: '验收路径或执行参数与包目录不一致，请重新检查契约。',
  repository_tree_truncated: '仓库目录过大，GitHub 未返回完整文件树，无法安全接入。',
  repository_too_large: '仓库超出当前受限快照大小，请缩小接入范围。',
  repository_file_too_large: '所选文件超过当前大小限制，请缩小范围。',
  executor_payload_too_large: '快照超过远端执行主机的传输上限（8 MiB）。可使用主执行服务器运行。',
  scope_change_requires_reconciliation: '仍有任务或 GitHub PR 占用旧文件范围。请等任务完成或相关 PR 对账后，再启用自动选文件。',
  coding_route_not_ready: '编码路线尚未通过连接探针。',
  probe_configuration_changed: '探针期间配置已改变，此回执不能用于新版本。',
  harness_probe_verification_failed: 'Agent 组合探针的独立验证未通过。',
  agent_image_mismatch: '镜像启动的 Agent 与所选 Agent 不符，未保存探针结果。',
  setup_check_failed: '远端接入检查失败，请查看检查记录并联系维护者核对执行环境。',
};
export const setupReasonText = (reason: string) => setupReasons[reason] ?? reason;

export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (setupReasons[error.message]) return setupReasons[error.message]!;
    if (error.status === 413) return '请求内容过大，已被服务拒绝。请缩短内容后重新提交；字数未超限也可能超过请求字节上限。';
    if (error.status === 401) return '用户名、密码或初始化码无效，或会话已过期。请检查后重新登录。';
    if (error.message === 'setup_already_completed' || error.message === 'already_initialized') return '此部署已完成初始化，请刷新初始化状态后使用账号登录。';
    if (error.message === 'invalid_current_password') return '当前密码不正确，未修改密码。';
    if (error.message === 'model_budget_exhausted' || error.message === 'model_budget_not_configured') return '共享预算未配置或已耗尽，请先保存足够的金额与调用次数。';
    if (error.message === 'auto_merge_requires_ci') return '自动合并必须配置 CI workflow 和必需 jobs。';
    if (error.message === 'verification_image_not_pinned') return '部署尚未配置固定的验证镜像，请联系维护者完成部署。';
    if (error.message === 'project_not_ready') return '项目尚未就绪，请补齐下方检查项后再启用。';
    if (error.status === 429) return '请求过于频繁或额度不足，请稍后核对状态再操作。';
    if (error.message === 'idempotency_key_conflict') return '提交编号对应的内容发生冲突，未继续提交。请保留输入并核对已有任务。';
    if (error.message === 'configuration_changed_reload') return '配置版本已变化。请明确重新读取当前配置后再操作；编辑草稿不会自动覆盖远端内容。';
    if (error.message === 'external_action_reconciliation_required') return 'PR 外部动作已开始，需先对账；不能将已发生的提交直接标为取消。';
    if (error.message === 'artifact_unavailable') return '此产物未通过展示校验，不能读取代码内容。';
    if (error.message === 'route_not_ready_for_profile') return '请选择与当前执行模式一致且通过探针的路线。';
    if (error.message === 'agent_not_probed') return '当前 Agent 与本项目代码/备用路线的组合尚未通过验证。请重新读取就绪信息后选择；仍可暂停新任务派发。';
    if (error.message === 'endpoint_not_allowlisted') return '此地址不在远端允许的模型服务列表中。';
    if (error.status === 400) return '请求内容未通过校验，请检查填写内容及当前操作的限制。';
    if (error.status === 404) return '找不到所请求的项目、任务或路线，请重新读取。';
    return '服务未完成此请求。请查看当前状态与操作回执，再决定是否重试。';
  }
  return '暂时无法连接服务，尚不能确认操作结果。请检查连接并读取最新状态，避免重复发起操作。';
}
