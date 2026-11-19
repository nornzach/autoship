# 03 harness 接口

harness 在指定临时沙盒中完成开发并返回候选改动。它不能自己签发发布权限。门控通过后由 executor 自动 push/merge/release，编码工具不持有这些写凭据。

## 接入要求

正式 adapter 类型包含 **pi、claude-code、codex、omp、dsh**。先用一个完整适配器验证核心，再逐个探针接入其余工具；所有接入者必须遵守统一模型路由、取消、状态移交和隔离契约，不能仅登录订阅便宣称完成集成。

harness、model、endpoint 与 credential 分离。自动路由由控制服务实现；CLI 支持热切换则在安全边界执行，不支持则 checkpoint 后重启或跨 harness 移交。兼容矩阵及自动切换细节见 [09](09-模型路由与执行器切换.md)。LiteLLM 等模型网关不等于完整编码 harness，首版不自建通用 bash agent。

适配器工作量包含：输出解析、异常退出、进程树清理、usage/预算、工具权限、路由切换与会话状态转换，不能以 spawn 的几十行代码估算全部。

## 已核验与未核验

2026-11-15 仅运行过帮助命令，没有发模型请求：

| CLI | 本机事实 | 仍待验证 |
|---|---|---|
| omp | help 显示 v17.2.15，支持 print、json mode、cwd、profile 等 | 安装版与 GUI sidecar 不是同一版本证明；模型切换、usage 与取消 |
| Claude Code | help 有 print、bare 等选项 | 当前可用模型/endpoint 范围、事件与安全切换 |
| Codex | exec help 有 stdin、cd、sandbox、ephemeral 等 | provider 配置、协议/模型兼容、usage 和移交 |
| pi / dsh | 未探测 | 唯一发行源/版本、全部 capability；不根据名称推断 |

镜像锁定 CLI/SDK 版本与 probe digest。进程 API 指定 cwd，prompt 经 stdin/受控文件传入；不把 issue 拼 shell，不给 issue 开放任意 extraArgs。各 adapter 使用独立临时 HOME/会话目录，禁用未经允许的 hooks、MCP 和插件自动发现。

## 内部接口草案

下列为设计契约，不是已编译的 SDK；厂商字段留在 adapter 内：

```typescript
interface RepoSnapshot {
  repositoryId: string;
  checkoutPath: string;
  baseSha: string;
  writablePaths: string[];
}

type SwitchMode = "per_request" | "turn_boundary" | "session_restart" | "harness_handoff";

interface HarnessCapabilities {
  version: string;
  probeDigest: string;
  structuredEvents: boolean;
  usage: "measured" | "estimated" | "unknown";
  cancellationVerified: boolean;
  switchModes: SwitchMode[];
  compatibleRouteProfileIds: string[];
}

interface HarnessTask {
  unitId: string;
  runId: string;
  workItemId: string;
  attemptId: string;
  generation: number;
  requirementRevisionIds: string[];
  graphRevision: string;
  planArtifactId: string;
  planHash: string;
  repositories: RepoSnapshot[];
  sandboxId: string;
  scopeClaimIds: string[];
  routeLeaseId: string;
  budgetReservationId: string;
  deadlineAt: string;
  maxToolCalls: number;
  handoffArtifactId?: string;
}

type HarnessEvent =
  | { type: "started"; processId: string }
  | { type: "progress"; summary: string }
  | { type: "log"; artifactId: string }
  | { type: "usage"; modelCallId: string; artifactId: string }
  | { type: "route_change_requested"; reason: string }
  | { type: "scope_expansion_requested"; resourceIds: string[] }
  | { type: "heartbeat"; at: string };

interface CandidateChange {
  repositoryId: string;
  baseSha: string;
  patchArtifactId: string;
  patchDigest: string;
  changedPaths: string[];
  candidateCommitSha?: string;
}

interface HarnessResult {
  status: "completed" | "failed" | "cancelled" | "timed_out" | "handoff";
  changes: CandidateChange[];
  exitCode: number | null;
  errorCategory?: "model" | "tool" | "environment" | "policy" | "unknown";
  logsArtifactId: string;
  modelCallIds: string[];
  cliVersion: string;
  imageDigest: string;
}

interface Harness {
  probe(): Promise<HarnessCapabilities>;
  run(task: HarnessTask, signal: AbortSignal,
      emit: (event: HarnessEvent) => Promise<void>): Promise<HarnessResult>;
  quiesce(attemptId: string): Promise<{ stopped: boolean; handoffArtifactId?: string }>;
}
```

这些 ID 是受限引用，不是 MySQL/Redis/GitHub 凭据。可信 supervisor 验证 generation、资源归属和路由权限。模型/代理自报 route 或 scope 只提出请求，不自动获得授权。

`completed` 只是 harness 结束。controller 从真实文件快照重新枚举差异与 hash，包括未跟踪文件、二进制、删除、模式、symlink、submodule/LFS 边界；不信任自报 changedPaths。多个 issue 的验收覆盖由 unit/evidence 层维护，不靠返回一个 success bool。

quiesce 必须得到无活跃写者的证明；若正常停机失败由 supervisor 终止进程树并撤销 generation。新 harness 不与旧 harness 并发写同一个 workspace。模型 call 的 unknown 费用、工具执行结果和部分 patch 随移交保留，不能靠切换重置预算。

## 准备、编码、验证与发布

| 环境 | 输入与网络 | 凭据与结果 |
|---|---|---|
| 准备 | 固定 SHA 的代码；依赖按 lockfile/profile 在隔离环境安装 | 拉取凭据不入 workspace；输出不可变基础快照 |
| 编码 | attempt 私有 Git/worktree；仅模型代理与允许测试服务出口 | 任务限额 token，无 GitHub 写/生产/控制数据库访问 |
| 验证 | 新 workspace 应用候选；可信测试计划；独立 fixture namespace | 外部采集结果；不继承编码可写缓存 |
| 集成 | 可信 manager 生成候选；冲突修复交隔离 agent | exact candidate SHA，重新过语义/运行 gate |
| 发布 | 固定 manifest、校验工件、受保护流程 | 自动 gate grant 后释放有限发布能力，不把 secret 交给 LLM |

CLI 在沙盒里请求云模型时不能使用完全断网配置，必须经限定代理；若模型控制在外、工具执行在内，则工具沙盒可断网。允许的模型出口仍会接收代码，数据政策必须涵盖自动切换后的供应商；不能因为 fallback 就改向未经允许的端点。

worktree 共享公共 .git 的风险、私有 clone 布局、取消/GC 与并行资源详见 [10](10-多Issue编排与沙盒并发.md)。

## ProjectAdapter 与配置

ProjectAdapter 描述仓库集合/嵌套布局、版本固定、依赖准备、验证矩阵、风险/合同资源映射、集成方式、release/恢复/客户关闭策略。核心不硬编码 `packages/gui` 或 DMG；跨仓库有多份 CandidateChange 和 PR，不承诺原子合并。

`.autoship.yaml` 可在仓库评审，生效配置由控制层从受信任版本导入并绑定 hash。候选分支不能自行改 policy、网络、test profile、模型供应商或 release 脚本并即时生效。

```yaml
# 内部配置概念示例；schema 和 profile 待实现、探测
schema_version: 2
project:
  id: omp-gui
  adapter: omp-gui-v1
infrastructure:
  state_store: mysql
  queue: redis-bullmq
execution:
  allowed_harnesses: [pi, claude-code, codex, omp, dsh]
  route_policy: adaptive-project-v1
  workspace_profile: private-worktree-ephemeral-sandbox
  concurrency: { intake: 8, planning: 4, coding: 4, verification: 4 }
  integration_per_target: 1
  promotion_per_channel: 1
decisions:
  profile: jev-project-calibrated-v1
  uncertainty: gather-then-escalate-model
policy:
  mode: auto-with-exceptions
  plan: layered-gate
  push_pr: layered-gate
  merge: layered-gate
  release: layered-gate
  close_issue: delivered-and-covered
  reply: evidence-and-privacy-gate
budget:
  per_unit_usd: 5.0
  per_project_day_usd: 100.0
  max_repair_cycles: 3
  max_harness_handoffs: 2
verification:
  profile: omp-gui-ci-v1
release:
  profile: omp-gui-runbook-v1
  enable_when: adapter-acceptance-passed
```

并发、额度和 profile 名为示例，不是当前已存在配置。`allowed_harnesses` 还需 registry 过滤，release 未完成接入验收就显示未就绪。达到前置条件后按自动 gate 执行，不需要逐个任务重复批准。项目总预算之外的扩权不能由代理修改此文件获取。
