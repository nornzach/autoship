# 13 远端部署与 Mock 闭环

日期：2026-11-16。本文记录 Mock 部署；当天新增 Live 能力与真实验收见 [14](14-真实模型接入与验收.md)。用户切换 Tailscale 后连接已恢复。当前用途为内部自动化验收，服务运行在 Tailscale 主机 `zach@100.90.162.47`，与该机器原有 MySQL/Redis 独立。

## 访问

- 本机浏览器推荐入口：`http://127.0.0.1:14100`。先双击 `scripts/open-remote.command`，会建立/复用 SSH 隧道并打开远端页面。
- 远端监听地址：`http://100.90.162.47:4100`，只绑定 Tailscale IP，没有绑定公网 `0.0.0.0`。2026-11-16 再次复现：本机 curl 与 SSH 均正常，浏览器直接访问此地址超时；不能用终端 HTTP 200 推断浏览器能够直连，浏览器默认使用上面的隧道入口。
- 手动建立同一 SSH 转发：

```bash
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:14100:100.90.162.47:4100 zach@100.90.162.47
# 浏览器打开 http://127.0.0.1:14100
```

也可以在本机双击 `scripts/open-remote.command`，自动建立/复用专用 SSH 隧道并打开页面。隧道的控制 socket 位于忽略目录 `.local/ui-tunnel.sock`，可用 `ssh -S .local/ui-tunnel.sock -O exit zach@100.90.162.47` 关闭。

这只是端口转发，API、数据库、构建、测试、Agent 均在远端。当前 Tailnet 未启用 HTTPS Serve，没有为了本项目修改账户设置。HTTP 流量传输在 Tailscale 加密网络内，当前入口仅供内部维护者。

### 单入口升级

只保留正式 `14100`（远端 `4100`）。旧兼容转发 `14220` 和验收转发 `14230`、`14231` 已关闭；验收栈已停止，原数据盘保留，不再部署或启动。历史段落中的其他端口与「未部署」代表当时状态。

把源码同步到远端新的 `~/autoship/releases/<release>`，不要覆盖其他运行环境的绑定目录。构建完同一份源码上的两个镜像后运行统一部署：

```bash
release="$HOME/autoship/releases/<release>"
cd "$release"
tag=${release##*/}
docker build --target control -t "autoship-control:$tag" -f deploy/Dockerfile .
docker build --target web -t "autoship-web:$tag" -f deploy/Dockerfile .
bash deploy/rollout-remote.sh "$release"
```

脚本检查运行任务和未知 GitHub 写入，记录旧镜像、备份 MySQL、应用迁移，再启动 API/Web；健康检查通过后才启动 worker。遇到正在执行的任务应等其结束后继续，不强行取消，也不自动恢复旧库。不要再逐个目录用旧版 `docker compose up`，否则会绕过镜像锁定。升级后用 EgoLite 刷新 `14100`，核对任务与服务心跳。

2026-11-17 接入版本已部署，当前浏览器验证入口为 `http://127.0.0.1:14101`（同一远端 4100）。首次打开“建立你的工作区”：`~/autoship/secrets/deployment.env` 中原 `API_TOKEN` 仅作为一次性初始化码，创建用户名及 12–256 字符的新密码；不再直接充当业务 Bearer。生产账号尚未代用户创建。后续使用用户名/密码登录，服务端保存 scrypt 哈希和会话 token 摘要；12 小时会话仅保留在页面内存中，刷新需重新登录，保留目标路由。改密撤销全部会话，登出撤销当前会话。本机旧 `.local/remote-access.json` 中的访问值只能用于首次初始化，不能再当新账号会话。

进入后从全局“连接”录入 GitHub Token、TypeSafe/DeepSeek Key，配置预算与路线并运行收费探针；从“项目”→“新建项目”读取实际仓库并创建暂停项目，完成基线检查后启用。凭据 AES-256-GCM 加密存 MySQL；主密钥单独保存在远端 `~/autoship/secrets/master_key`（0600），不可丢失或替换，应与数据库分别妥善备份。正常 API/supervisor 仅挂载主密钥，不再挂载原始 Git/模型 Key 文件；执行沙盒无上游密钥。

## 目录与信任边界

| 远端路径 | 用途 |
|---|---|
| `~/autoship/source` | 当前部署源码，含部署文件、迁移、可信 harness |
| `~/autoship/secrets/deployment.env` | 部署数据库凭据、内部 API token、项目与 sandbox image ID；0600 |
| `~/autoship/secrets/master_key` | 凭据库主密钥，仅挂载可信 API/supervisor；0600 |
| `~/autoship/secrets/github_token` | 旧部署原始 GitHub Key，已导入加密库，正常服务不再挂载 |
| `~/autoship/secrets/models/` | 旧 TypeSafe/DeepSeek Key，已导入加密库，保留但不再直接供运行服务读取 |
| `~/autoship/workspaces/` | 单 attempt 的私有临时源码/输入；正常结束删除，过期目录清理 |
| `~/autoship/evidence/` | 远端构建、检查、PR 验收与恢复结果，不包含密钥 |

控制服务和 supervisor 共享模块代码，但独立进程/容器。只有 supervisor 获得宿主 Docker socket 和 GitHub token；编码/验证容器不挂载控制源码、MySQL、Redis、秘密目录、宿主 HOME、Docker socket、共享 Git 元数据，网络为 none。

### 多主机执行器（隔离验收通过，未部署）

“执行主机”是运行受信任 executor worker 的本机或远端机器，不等于浏览器所在机器。当前 `primary` 指部署 supervisor 所在主机；其他主机在“连接 → 执行主机”注册后，使用一次性 token 运行 `npm run start:executor`。主机需要 Node.js 22.18+、Docker Engine、当前源码/依赖以及项目固定 digest 对应的 Agent/验证镜像。API 地址必须从该主机可达；本机 SSH 隧道地址只适用于同一台电脑上运行 worker。

项目配置固定 `executorId + agentId + route revisions`。编码、仓库回归检查、独立验证及 Agent 组合探针发到该主机；Jev/规划门控、MySQL/Redis 状态、预算、GitHub 读取与受控 PR/merge 仍由控制面和 supervisor 执行。远端 worker 不接收上游模型 Key、GitHub Token、数据库或 Redis 凭据，模型请求走带 attempt 租约和预算的控制面代理。

GitHub 是仓库的持久事实来源；当前执行器不维护一份长期可写 Git clone。控制面把冻结的、受 profile 限制的源码快照传给执行器，工作目录形如 `<WORKSPACE_ROOT>/<projectId>/<runId>/<attemptId>-<stage>`，工具完成后清理；diff、模型回执、阶段进度和验证证据持久保存在 MySQL。它不是可供用户长期编辑的工作区，也没有跨 attempt 的原始聊天 transcript；有界修复通过冻结源码、验收和失败证据续作。发布仍由可信 GitHub adapter 完成。

当前 executor 每个进程串行跑一个任务。撤销主机会暂停绑定的 enabled 项目、取消其 executor jobs，并拒绝旧 token/迟到结果。若 executor 离线或结果租约未知，不会把工作盲目重派到另一台机器。

2026-11-18 远端隔离验收：迁移 015 只应用于临时 MySQL；Node 22 类型检查、62 单测、121 项 MySQL/BullMQ 集成、build、intake smoke 通过。隔离浏览器完成首登、执行主机注册、一次性 token 显示、heartbeat 接受并转在线、撤销。未用真实主机执行 executor worker、固定 Agent 镜像/付费模型探针或 GitHub 仓库完整导入；生产 API、数据库、源码和配置均未改动。部署前仍须在目标主机验证当前源码与镜像 digest、真实 worker 生命周期及端到端 job fencing，不能在生产库手工应用迁移 015。

模型调用由可信 supervisor 执行，经受限 schema 接收文件编辑，再交给隔离容器。当前已通过实际 Jev/DeepSeek/pi 探针，并引入预算账本；Live profile 单独配置，详见 14。Mock 仍使用原单文件编辑协议。

GitHub 凭据当前是用户本机已授权的个人账号凭据，**其平台权限比单仓库 allowlist 更宽**；当前靠可信 supervisor 的固定 repository allowlist 限制动作，并通过沙盒不持有凭据防止编码代理直接使用。正式接入时替换为单仓库 GitHub App 安装 token；当前实现不宣称个人 token 已变成密码学意义上的单仓库凭据。

## 常用运维

接入版本迁移 009（账号）、010（凭据）和 011（项目/检查请求）已应用；生产无活动任务或未知外部动作时备份到 `~/autoship/evidence/onboarding-deploy-7KiQ7w/`，保留数据库、部署环境和旧镜像标签。主密钥生成后，可信一次性 `scripts/import-deployment-credentials.ts` 将旧 Git/模型 Key 导入固定历史引用，未覆盖旧任务配置或 grant；正常服务已去除原始 Key 挂载。不要重建/覆盖主密钥，也不要将数据库和主密钥一起公开分享。

当前 control 镜像 `sha256:633f9d7357108f879f8145f9e1dbd6d0fa59d139e739b66cafb813e94776a998`，web 镜像 `sha256:fb4cbf9a0e082eb5eb47527b43c5be77f6eeebed8e265847e85ab6f9987ca98b`。API/scheduler/supervisor/web 已更新，MySQL/Redis/Mock 未重建；生产 healthz=200，scheduler/supervisor 心跳在线，旧 API_TOKEN 访问业务返回401，浏览器首次账号设置页正常。创建生产账号后的业务页面尚未代用户登录验收；其完整入口行为在独立空库环境实测。

2026-11-17 审查后版本已部署，生产迁移 006（故障次数）/007（交付撤权与最终通知类型）/008（决策请求 journal）已应用。升级前已确认无 queued/running 工作项及未知后续动作，数据库和旧镜像备份位于 `~/autoship/evidence/mainline-deploy-XHJ0wx8O/`。llm-calculate 当前 profile revision 3 只更新验证镜像为 `sha256:b0a22967d07f5cf886773657dd48bf2f0c41e8a37dc80bd551dcd1eefefe25de`，历史任务冻结 profile 不变；继续使用原 Jev/DeepSeek/Claude Code 组合。下列命令是运维入口，不能替代每次部署后的状态核对。

2026-11-18 配置批次已部署生产：迁移 **012（system_configs）/013（run_interventions）/014（project_sync_health，外键级联）** 已应用；control 镜像 `sha256:d718dfa5b4493fdc3c5d14fda532b82db46afa8646b83864e81a4978074f09ae`，web 为拆分 bundle（index≈192KB）。`runtime.images` 经配置表写入生产固定镜像，claude-code 与 pi 均重探针绑定验证镜像 `b0a22967`。备份 `~/autoship/evidence/config-batch-deploy-20261118-020604/`。真实闭环 issue #23 → [PR #24](https://github.com/nornzach/llm-calculate/pull/24) → CI → auto-merge `5a596f15` 见 [12](12-开发进度与本地运行.md)/[14](14-真实模型接入与验收.md)。浏览器验收入口仍为隧道（本轮用 `127.0.0.1:14110`→远端 4100）；收尾时 Tailscale 断连，恢复后需重开隧道。

### 2026-11-18 GitHub 仓库选择器部署

经用户明确授权，将新版新建项目仓库选择器部署到现有生产入口，基于生产 014 源码制作兼容版本，未混入尚未验收的多主机 UI/API，也未运行迁移。仅变更 `apps/control/src/connections-api.ts`（新增按凭据完整分页读取仓库、返回已绑定项目）、`apps/web/src/project-wizard.tsx`（凭据选择、仓库筛选/选择、默认名称和分支、已接入项目直达）与 `apps/web/src/api.ts`（仓库读取错误文案）；创建 payload 保持生产现有契约。数据库迁移仍为 014，015 未部署。

部署前检查生产无项目、无任务、无 unknown 外部动作；数据库完整备份和旧文件/镜像记录在 `~/autoship/evidence/repo-selector-deploy-20261118-112724/`。旧镜像分别固定为 control `sha256:d718dfa5b4493fdc3c5d14fda532b82db46afa8646b83864e81a4978074f09ae` 与 web `sha256:074c865e88dc5c53f89a76bfc8e9da6618fa0f73395418e80bf8dec389729d19`。Node 22 `typecheck`、`npm test`、120 项真实 MySQL/BullMQ 集成及前后端 build 通过。部署后 control 为 `sha256:e08bbdabd4365cd0018d1a2a04e577d89ba30a29138b2fa4871d7d61e36be6b0`，web 为 `sha256:8070e942932fd8d47f7c736d6e218364de315cc4efaec090a4acb267990f2b25`；四个应用服务均已重启，`/healthz` 返回 200，未认证 `/api/repositories` 返回 401（未做认证态仓库请求）。经本机 SSH 隧道 `http://127.0.0.1:14100` 检查到新 bundle `index-BgTFc4pi.js`。未以生产 GitHub Token 发起仓库读取，未创建任何项目或调用模型；需用户登录后实际验证 Token 切换、仓库列表和选择流程。

SSH 后：

```bash
cd ~/autoship/source
# 查看服务
 docker compose --env-file ../secrets/deployment.env -f deploy/compose.remote.yaml ps
# 查看受控服务日志（应用不记录 token 或原始模型/客户内容）
 docker compose --env-file ../secrets/deployment.env -f deploy/compose.remote.yaml logs --tail=100 supervisor scheduler
# 更新镜像
 docker compose --env-file ../secrets/deployment.env -f deploy/compose.remote.yaml build api web
# 显式应用迁移，之后再更新服务
 docker compose --env-file ../secrets/deployment.env -f deploy/compose.remote.yaml run --rm --no-deps api node dist/scripts/migrate.js
 docker compose --env-file ../secrets/deployment.env -f deploy/compose.remote.yaml up -d api scheduler supervisor mock web
```

Nginx 使用 Docker DNS resolver 和动态 upstream，已实测 API 重启换 IP 后恢复，不缓存旧容器地址。

Compose 使用 `restart: unless-stopped`；保持服务运行，不依赖本次会话的 SSH 连接。MySQL/Redis 使用专用 Docker volumes，没有暴露数据库端口。停止该项目时不要删除 volumes，也不要操作主机已有的 `mysql` 容器或宿主 Redis。

数据库 bootstrap 通过 `scripts/bootstrap-remote.ts` 建立项目和 Mock/Live 占位路线。`scripts/bootstrap-fixture.ts` 只用于新建且为空的私有验收仓库；已有仓库不能重复初始化，不能对正式仓库运行。

## 页面操作

需求与任务、执行监控和系统配置已拆分为独立入口。提交后进入任务固定链接，完整流程、模型回执和历史执行证据见 [15 任务进度与执行监控](15-任务进度与执行监控.md)。以下模型与 Agent 操作均位于“系统配置”。

模型/Agent 下拉选择立即保存并增加配置 revision。已进入 relations 并领取范围的运行保存完整配置及模型路线快照；变更只作用于新执行。配置更新使用 revision CAS，过期页面不能覆盖新值。

- `mock-primary`：正常 Mock 代码响应。
- `mock-backup`：已 probe 的备用代码路线。
- `mock-failover`：探针正常、实际编码返回 503，用于真实走备用路径。
- `patch-agent`：远端单文件改动 + 一次干净验证。
- `patch-agent-strict`：同一远端执行器 + 两次独立干净验证。
- pi/Codex/Claude Code 按 agent、镜像与模型路线 revision 的实际探针组合启用；omp/dsh 仍不可用。历史探针与 worker 闭环范围见 14。审查后版本进一步按项目模式与所选路线计算能力，现已部署生产。

模型路线的 endpoint、model ID、credential reference 可以编辑，保存后撤销 probe，重新检查才可用。endpoint 受部署 allowlist 约束，拒绝任意 URL/重定向，不提供浏览器直连模型或数据库。

真实模型探针执行受预算约束的协议调用；pi 还需单独通过镜像/路线组合探针。Mock/Live 项目可执行池保持分离。探针通过不能证明通用生产校准或真实 issue 全链路已验收。

## 本次闭环证据

目标仓库：[nornzach/autoship-sandbox-20261116](https://github.com/nornzach/autoship-sandbox-20261116)，private。

| 需求 | 运行 | 结果 |
|---|---|---|
| issue #1：sum 加法错误 | `76f7308d-9ec3-471e-8882-94ad5bb04b58` | PR #4，独立验证两次及 PR CI 通过 |
| issue #2：greet 空白处理 | `2bfc0669-9acb-457f-82d1-4cc2d1fe481f` | PR #3，独立验证两次及 PR CI 通过 |

基线 SHA：`5de42cfa2ab181286a799dad07991c43d5369d96`。两条任务均由 GitHub 轮询触发，自动经历主路线 503 → backup；两条任务的 coding/verification attempt 时间有重叠，证据保存在 `acceptance.json`。本轮没有合并、打 tag、创建 release 或回复客户。

外部动作 grant 绑定固定基线、配置、artifact digest、独立验证、分支和 policy 版本。写分支前检查基线仍有效、原 issue 内容未变化；PR 重试使用确定性分支查询并核对 SHA。未知响应先读远端，不 force push，不重复覆盖已有不同结果。

CI 必须来自 GitHub Actions、指定 `.github/workflows/checks.yml`、`pull_request` 事件、当前 PR 编号和 head SHA。仅有 push workflow 成功不算 PR 验收。

## 远端检查

所有以下命令在远端源码目录运行，使用 Node 22 容器，避免宿主旧 Node 16。示例测试容器连接该部署网络，但数据库和 Redis prefix 独立：

```bash
docker run --rm --user 1000:1000 --network autoship_control \
  --env-file ../secrets/deployment.env \
  -e MYSQL_HOST=mysql -e MYSQL_PORT=3306 -e MYSQL_USER=autoship \
  -e MYSQL_DATABASE=autoship_test_remote \
  -e REDIS_URL=redis://redis:6379 -e QUEUE_PREFIX=autoship-test-remote \
  -v /home/zach/autoship/source:/app -w /app node:22-bookworm-slim \
  sh -c 'npm run typecheck && npm test && npm run smoke && npm run test:integration'
```

已有 intake 故障边界 12 项，新增交付边界 5 项：配置 CAS/未验证 Agent 拒绝、重叠 scope 争抢、取消后不能续租/推进/授权、过期 lease、action grant 不可改变。只覆盖关键行为，不用 mock 存储冒充真实数据库。

历史部署恢复演练结果保存在远端 `~/autoship/evidence/recovery.json`。当前的 `npm run smoke` 在隔离环境覆盖进程重启后的受理与调度恢复，`npm run test:integration` 覆盖文件范围争用和租约校验。

## 真实模型接入

本轮已接入用户提供的 TypeSafe/DeepSeek 凭据。实际模型、预算、pi 隔离代理、真实 PR/CI 证据与验收命令见 [14 真实模型接入与验收](14-真实模型接入与验收.md)。不在文档中记录 Key。
