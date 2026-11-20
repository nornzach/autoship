# autoship

持续值守 GitHub issues，自动理解和归并需求、规划、开发、测试、合并、发布并回复客户。通过多层门控控制风险，把人工介入集中到自动处理无法收敛的例外。

首个计划接入的生产项目是 [omp-gui](https://github.com/nornzach/oh-my-pi-gui)。autoship 独立于目标项目；设计目标包括多个 issue 共享或拆分变更单元、依赖编排、多沙盒并行，以及执行器和模型自动切换。当前执行范围见下方状态说明。

## 当前决策

- **工程栈：TypeScript + Node.js LTS + Fastify；React + Vite + TanStack Query；HTTP API + SSE。** 工作流固定使用 MySQL 持久化显式状态机。详见 [技术栈决策](docs/11-技术栈与工程决策.md)。

- **存储与中间件：MySQL + Redis。禁止 SQLite。** MySQL 保存业务事实、关系、授权、预算和 outbox；Redis/BullMQ 负责队列、延时重试、并发和短期配额/健康度。
- **默认自动化：** 规则校验 + Jev 决策 + 独立运行证据 + 集成/发布 gate；通过即自动推进，缺证据先自动补充，不逐单逐阶段审批。
- **动态执行：** 目标是让 pi / Claude Code / Codex / omp / dsh 通过统一模型路由接入；兼容池内切换，必要时保存状态后换会话/工具，认证方式独立配置。
- **并发与隔离：** 先建立需求关系图，再按依赖、语义资源和容量派发。私有 worktree 管分支，临时沙盒管代码执行权限；独立任务并行，组合结果经集成队列验证。
- **交付闭环：** 自动 release 按渠道与证据控制，客户门户、真实交付状态和异常恢复属于正式范围。

**状态：受限仓库的真实自动交付链路已有验收，通用仓库、任意 Agent 和任意模型组合不因此视为可用。** 当前能力、历史 Mock/Live 证据及未完成事项以 [开发进度](docs/12-开发进度与本地运行.md) 和 [真实模型接入与验收](docs/14-真实模型接入与验收.md) 为准。

**部署位置、执行主机、Agent 与模型路线分别选择。** 控制面可以放在本地或服务器；执行器可以同机或在另一台主机；项目显式绑定执行主机、Agent 与已验证路线。浏览器所在机器不决定代码在哪里执行。下面是新实例的完整首启步骤；旧试点的个人地址只是 [历史部署记录](docs/13-远端部署与Mock闭环.md)，不是安装前提。

页面分为 **需求与任务、执行监控、系统配置**。每条任务有独立链接，展示当前阶段、完整处理流程、判断和方案、各次执行记录、实际模型/Agent、调用耗时与 PR/CI 结果。监控查看队列、有效执行租约、服务心跳、等待原因和共享预算。使用与验收见 [任务进度与执行监控](docs/15-任务进度与执行监控.md)；当前仍为内部维护者入口。

从空工作区开始的逐步验收、模型 Key/预算/探针区别、部署镜像前置条件和已验证边界见 [从零验收与已知边界](docs/16-从零验收与已知边界.md)。

## 部署：控制面与执行器分开安装

| 文件 | 用途 |
|---|---|
| `compose.yaml` + `.env.example` | 保留开发兼容性：只有 MySQL/Redis，不是完整站点 |
| `deploy/compose.standalone.yaml` | 完整控制面：MySQL、Redis、API、scheduler、supervisor、Web |
| `deploy/compose.executor.yaml` | 单独注册、单独启动的可信 executor worker |
| `deploy/standalone.env.example` / `deploy/executor.env.example` | 两种部署各自的环境变量示例，不共用秘密 |
| `deploy/compose.remote.yaml` | 兼容旧的一体式部署，supervisor 仍可本机执行；新实例优先用 standalone |

standalone 仅发布 `127.0.0.1:4100` 的 Web/API 统一入口，数据库和 Redis 不发布宿主端口。API/scheduler/supervisor **都不挂载 Docker socket**，固定 `AUTOSHIP_LOCAL_EXECUTION=false`：supervisor 在线不代表 `primary` 有执行能力，必须注册执行器。控制面首次解析/启动不需要 executor token、Agent 镜像或模型 Key，也不会预建演示项目或伪造就绪。

只有可信 worker 获得 Docker socket；它没有数据库、Redis、GitHub、主密钥或上游模型凭据。Agent/验证沙盒继续无网络、不挂 socket，通过单 attempt 代理调用冻结的模型路线。Docker socket 本身相当于宿主高权限，worker 必须放在可信、专用执行环境中，不是恶意多租户的强隔离边界。

### 1. 准备目标主机与全新配置

以下命令供部署者在**选择的目标主机**手动执行，不自动 SSH 或部署现有生产。构建、运行和验证可以在本机或授权远端进行，各环境使用独立数据库、队列前缀和工作目录；切换环境不会自动迁移原任务与执行证据。

前置条件：Docker Engine（Linux 容器）、Docker Compose v2.24.4+、OpenSSL，以及本仓库完整源码。Dockerfile 使用 Node 22 LTS，并从固定版本的多架构 `docker:28.5.2-cli` 复制 Docker CLI，不再挂载宿主 `/usr/bin/docker`；宿主不必安装 Node/npm。Linux amd64/arm64 不强制同一种架构；Docker Desktop 需要目录共享，同机 worker 可使用 bridge 网络与 `host.docker.internal` 访问宿主入口。**Linux amd64 隔离实例已验收；macOS arm64 / Docker Desktop 已验证镜像构建、控制面首启、页面登录和独立 worker 心跳，尚未验证完整 Agent 沙盒与模型交付链；Windows 尚未验收。**

- 使用新的实例名、镜像 tag、数据目录和空闲端口；不要复用生产库、队列、volume、工作区或 master key。
- 将源码放在 `SOURCE_ROOT`，配置/秘密放在源码与 Docker build context **之外**。以下示例假定源码已在 `$HOME/autoship-source`；按实际绝对路径修改。
- 控制服务和 worker 使用 uid/gid `1000:1000`。主密钥必须能被 uid 1000 读取、模式保持 `0600`；工作区必须归 uid 1000、模式 `0700`。不递归改 HOME 或已有源码的权限。

```bash
export SOURCE_ROOT="$HOME/autoship-source"
export STATE_ROOT="$HOME/autoship-new"
# STATE_ROOT 必须不存在，其父目录必须存在；不使用 sudo 跑整个初始化脚本。
bash "$SOURCE_ROOT/deploy/init-standalone.sh" "$SOURCE_ROOT" "$STATE_ROOT"
```

脚本只新建 `0700` 目录及两个 `0600` 文件：`deployment.env`（随机数据库密码、一次性初始化码、独立项目名/tag/队列前缀）和 `master_key`（32 随机字节的 base64）。任何已存在目录/文件/符号链接都拒绝覆盖，不启动服务。失败时保留新目录供人工检查，不自动删除。若不用脚本，参照 `deploy/standalone.env.example` 手工创建同等配置，密码和初始化码必须新生成，不能留空。

若 Linux 操作者 UID 不是 1000，只调整**刚生成的那个**主密钥文件的属主（保留 `0600`），不要修改已有密钥或整个目录树：

```bash
if [ "$(id -u)" != 1000 ]; then
  sudo chown 1000:1000 "$STATE_ROOT/master_key"
fi
```

用私密编辑器检查 `deployment.env`，有端口冲突时修改 `AUTOSHIP_WEB_PORT`；仅在明确需要跨主机访问时把 `AUTOSHIP_BIND_ADDRESS` 改为选定的私网接口地址。不要通过 `source` 执行 env 文件，不把 `docker compose config` 的展开内容、初始化码或主密钥贴入日志。`config --quiet` 只检查配置、不输出秘密。

### 2. 启动控制面，显式迁移，再创建账号

在同一 shell 中执行（后续运维也必须使用同一个 env 文件和 Compose 文件）：

```bash
control() {
  docker compose --env-file "$STATE_ROOT/deployment.env" \
    -f "$SOURCE_ROOT/deploy/compose.standalone.yaml" "$@"
}
control config --quiet
control build api web
control up -d --wait mysql redis
control run --rm --no-deps api node dist/scripts/migrate.js
control up -d --wait api scheduler supervisor web
control ps
# 若改过绑定地址或端口，这里使用配置中的真实地址。
curl --fail --silent --show-error http://127.0.0.1:4100/healthz
```

migration 必须先于应用服务启动；API 不会代替操作者自动迁移。`/healthz` 成功只说明控制服务可访问，不代表执行器、Agent 或交付已就绪。浏览器访问 `http://127.0.0.1:4100`，在“建立你的工作区”输入 `deployment.env` 中的 `API_TOKEN`，设置维护者账号和新密码；此码不是后续登录 token，也不是 executor token。初始化后使用账号密码登录。

远端控制面可保持 loopback 绑定，只给浏览器建立 SSH 隧道。先在 SSH config 中配置自己的连接别名，或把 `AUTOSHIP_SSH_HOST` 设为自己的 `user@host`：

```bash
AUTOSHIP_SSH_HOST=autoship-server \
AUTOSHIP_SSH_TARGET_HOST=127.0.0.1 \
AUTOSHIP_WEB_PORT=4100 AUTOSHIP_LOCAL_PORT=14100 \
bash "$SOURCE_ROOT/scripts/open-remote.command"
```

脚本使用 `http://127.0.0.1:14100`，没有固定用户/IP；缺 SSH host 时明确退出，首次 SSH 身份确认/密钥登录需自行完成。target 是 **SSH 服务端视角**的 Web 地址；不同主机、目标或端口使用不同专用控制 socket，脚本输出关闭隧道命令。也可把 SSH host 作为唯一参数传入。

### 3. 在所选执行主机上准备路径并注册

控制面与执行器不必同机；执行主机需有同版本源码、Docker daemon 和允许其 uid 1000 使用的 socket。下列命令在**执行主机**上执行，变量与控制面所在 shell 独立：

```bash
export SOURCE_ROOT="$HOME/autoship-source"
export EXECUTOR_STATE="$HOME/autoship-executor-new"
export WORKSPACE_ROOT="$HOME/as-work1"
umask 077
# 两个目录都必须是全新的；不使用 -p，不改已有目录权限。
mkdir -m 700 "$EXECUTOR_STATE" "$WORKSPACE_ROOT"
(set -C; cat "$SOURCE_ROOT/deploy/executor.env.example" > "$EXECUTOR_STATE/executor.env")
if [ "$(id -u)" != 1000 ]; then
  sudo chown 1000:1000 "$WORKSPACE_ROOT"
fi
# Linux：记录输出填入 DOCKER_GID；Docker Desktop 见下方容器内检查。
stat -Lc '%g' /var/run/docker.sock
```

Docker Desktop 的 socket 在 macOS 与 Linux 容器内可能显示不同组号；`DOCKER_GID` 必须填容器内的值，不能照搬宿主 `stat`。可以只读检查，不打印任何凭据：

```bash
docker run --rm --network none --read-only \
  --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock,readonly \
  alpine:latest stat -c '%g' /var/run/docker.sock
```

**宿主路径要求不可省略：** `SOURCE_ROOT` 和 `WORKSPACE_ROOT` 必须是 Docker daemon 所在宿主实际可见的绝对路径，不是 Docker 客户端另一台机器的路径。worker 将工作区读写挂在同一路径，将 `SOURCE_ROOT/sandbox` 只读挂在同一路径；它创建的兄弟沙盒再从宿主绑定到 `/workspace`、`/harness`。不能改成命名卷、只存在于 worker 内的目录或宿主 HOME 挂载。源码需可读，工作区保持独占且路径尽量短，不含逗号；初始化助手进一步限制空格/元字符。每个 worker 用独立工作区，不共享 attempt 目录。

在页面“连接 → 执行主机”注册名称及上述 `WORKSPACE_ROOT` 的**精确绝对路径**，保存只显示一次的 ID/token。私密编辑 `executor.env`，填写 `SOURCE_ROOT`、`WORKSPACE_ROOT`、`DOCKER_GID`、`AUTOSHIP_EXECUTOR_ID`、`AUTOSHIP_EXECUTOR_TOKEN` 和 API origin（不带 `/api`）。仅此文件属于执行主机；不要复制控制面的 `deployment.env` 或任何上游 Key。

| 拓扑 | worker 网络与 API origin |
|---|---|
| Linux 同机控制面与执行器 | `AUTOSHIP_EXECUTOR_NETWORK_MODE=host`，`AUTOSHIP_EXECUTOR_API_URL=http://127.0.0.1:4100`（按实际端口） |
| 分开的主机 | 默认 `bridge`；填写 worker 容器能访问的 HTTPS 或加密私网地址。控制面需显式绑定对应私网接口，或由受控 HTTPS 反向代理转发 |
| 执行主机上另有 SSH 隧道 | Linux 使用 `host` 网络并填写**执行主机自己的**隧道端口；浏览器机器的隧道不会自动转发给另一台 worker |
| Docker Desktop 同机 | 使用 `bridge`，API origin 为 `http://host.docker.internal:4100`（按实际端口）；本机 arm64 已验证该连接和 worker 心跳，仍需检查共享路径及该组合的沙盒能力 |

不要把 bridge worker 内的 `127.0.0.1` 当成宿主。不要为图省事开放数据库/Redis 或把 bearer token 经公网明文 HTTP 传输；本模板不自动安装 TLS/改防火墙。

```bash
worker() {
  docker compose --env-file "$EXECUTOR_STATE/executor.env" \
    -f "$SOURCE_ROOT/deploy/compose.executor.yaml" "$@"
}
worker config --quiet
worker build executor
# 验证容器内 CLI 与 socket 权限，不运行 Agent 或付费模型。
worker run --rm --no-deps executor docker version
worker up -d executor
worker logs --tail=50 executor
```

看到页面中该执行主机的实际心跳在线后，再进行组合探针。多个 worker 分别注册，使用不同 `AUTOSHIP_EXECUTOR_PROJECT_NAME`、token 和工作区；不要把这两个 Compose 文件用 `-f ... -f ...` 合并，也不要先解析 worker 文件再等页面注册。

### 4. 准备固定镜像，选择 Agent/路线，接入项目

在执行主机上构建 Go 验证镜像和自己选用的 Agent 镜像，不要求安装所有 Agent：

```bash
docker build -f "$SOURCE_ROOT/deploy/Dockerfile.verify" \
  -t autoship-verify:portable "$SOURCE_ROOT"
# 选择 pi、codex 或 claude（页面中对应 Claude Code）；每种分别构建/探针。
AGENT=pi
docker build -f "$SOURCE_ROOT/deploy/Dockerfile.$AGENT" \
  -t "autoship-agent:portable-$AGENT" "$SOURCE_ROOT"
docker image inspect --format '{{.Id}}' autoship-verify:portable
docker image inspect --format '{{.Id}}' "autoship-agent:portable-$AGENT"
```

把输出的完整 `sha256:...` 填到“系统配置 → 运行资源”的验证器和相应 Agent 镜像字段，不填浮动 tag。worker 用 `--pull never` 执行，所有绑定主机都必须已拥有任务指定的精确镜像；不能把另一架构的 image ID 当成可用镜像。

1. 在“连接”保存并验证 GitHub Token，保存决策/编码模型凭据；上游 Key 只加密保存在控制库，worker/Agent 不持有。
2. 设置预算，创建 Jev 决策路线与自己选择的编码路线，填写协议、端点、模型、凭据和计费单价；新增端点先在运行配置中允许其 origin。当前决策后端仍为 Jev，不能把任意模型填成可用决策器。
3. 运行路线连接探针，再对**选定执行器 × Agent × 固定镜像 × 路线版本**运行组合探针。探针可能收费，需明确确认；在线心跳/连接成功都不能代替组合探针。
4. 新建项目向导读取授权 GitHub 仓库，选择已注册执行器及 Agent/路线；完成仓库基线检查后才启用自动派发。当前受限 Go 契约可进入编码/独立验收；未接通的语言/浏览器验收、未配置或未通过探针的 Agent 须诚实保持未就绪。
5. 项目按自己的规则决定 PR、CI、合并和源码 Release；本部署不会替目标仓库改 CI/发布规则。源码 Release 不等于产品制品已构建或部署。

### 自定义 Agent：不再改平台枚举

在“全局设置 → 运行资源 → 注册其他 Agent”填写独立 ID、名称、固定镜像、模型工具名称及单次调用上限，再在连接页组合选择执行器与模型路线。不同项目可选择不同组合；相同 CLI 的不同版本或不同架构镜像可注册成不同 Agent。内置 pi/Codex/Claude runner 也接受自定义注册 ID，并在回执中另外保存实际 driver。

新 CLI 的镜像须实现 `autoship-v1` 容器契约，不是允许在宿主执行任意命令：

- 从 `/input/task.json` 读取 `agentId`、`model`、`issue`、`plan`、`paths` 等冻结输入，在 `/workspace` 内修改获准文件。镜像 ENTRYPOINT 是启动入口，平台不拼接 shell 命令。
- 通过 `/broker/model.sock` 的 HTTP `POST /v1/chat/completions`、`/v1/messages` 或 `/v1/responses` 使用本次执行的模型代理；没有上游 Key 或宿主网络。模型工具名称必须与注册声明一致。
- 正常退出时 stdout 只输出一个 JSON 对象，至少含 `agent`（输入的 `agentId`）、`version`、`toolCalls` 和 `turns`；诊断写 stderr。实际模型调用次数由代理计数，源码差异和验证由平台独立检查。
- 注册不会使镜像自动就绪：在每台目标执行主机上准备镜像，并通过该主机的组合探针。更改注册定义需要新探针；迁移 031 按定义摘要保存多个版本，不覆盖旧任务依赖的历史探针。

standalone 不运行 Mock 服务，`GITHUB_ALLOWED_REPOSITORIES` 空值只拒绝旧 Mock 交付，不是 Live 项目的全局仓库白名单；Live 按页面保存的仓库/凭据/授权绑定执行。

### 运维与验证边界

- 更新前先确认没有活动任务或未知外部动作，分别备份 MySQL 与原 master key；升级仍显式迁移。丢失/替换 master key 会使已有加密凭据不可读。停止只用当前实例的 `control stop` / `worker stop`，不要删除 volumes 或重置数据库。
- 旧 `compose.remote.yaml` 的 `name: autoship` 和默认本机执行行为保留；Web 与 release-production override 统一读取 `AUTOSHIP_BIND_ADDRESS`（默认 `127.0.0.1`）、`AUTOSHIP_WEB_PORT`（默认 `4100`），主机名称读取 `EXECUTOR_NAME`，Mock 仓库列表显式配置。**既有部署升级前必须自行填回所需绑定地址/名称/Mock 列表；本轮不修改生产 env、不运行 rollout、不重部署。** 新实例不要调用面向旧栈的 `rollout-remote.sh`。
- 已在独立 Linux amd64 环境构建 Docker CLI 28.5.2 与应用镜像，首次迁移/启动完整控制面，确认 API/scheduler/supervisor 无 Docker socket；页面注册的独立 Compose worker 已连接 Docker 29.5.3 并上报在线。已有状态再次初始化会被拒绝，主密钥未改变。生产实例未升级。
- 双执行器验收使用真实 pi/Claude CLI、Docker、MySQL/BullMQ；两个自定义身份各完成 8 个作业、两次独立验证及交付回执。模型与 GitHub 是隔离 HTTP 夹具，没有真实外部写入或付费调用；两个执行器仍在同一物理主机，不等于跨物理主机或任意第三方 CLI 已验收。
- Nginx 请求上限对齐 API 的 1,100,000 字节，具体路由仍保留自己的更小限制。新环境需验证网络可达性与该主机自己的组合探针；已有证据不能跨主机复用。
- 复验命令（使用一次性 MySQL/Redis、独立库与队列）：

```bash
bash -n "$SOURCE_ROOT/deploy/init-standalone.sh" "$SOURCE_ROOT/scripts/open-remote.command"
AUTOSHIP_REMOTE_TEST=1 bash "$SOURCE_ROOT/tests/remote/checks.sh"
# 然后只在全新隔离实例执行上述 control/worker config、build、首启及页面探针。
```

## 阅读顺序

| 文档 | 内容 |
|---|---|
| [00 需求审查与范围](docs/00-需求审查与范围.md) | 产品目标、固定技术决策、需求与人工例外边界 |
| [01 架构总览](docs/01-架构总览.md) | MySQL/Redis 职责、outbox、租约、故障恢复 |
| [02 流水线逻辑](docs/02-流水线逻辑.md) | 正常链路、自动 gate、证据、发布与反馈 |
| [03 harness 接口](docs/03-harness接口.md) | 执行契约、模型切换能力、项目 adapter |
| [04 安全与可观测性](docs/04-安全与可观测性.md) | 权限、临时环境、供应链、预算和门户 |
| [05 实施路线](docs/05-实施路线.md) | 基础探针、并发编排、自动交付、GUI 发布约束 |
| [06 开源方案与选型](docs/06-开源方案与选型.md) | 复用候选与待核验能力 |
| [07 验收与故障演练](docs/07-验收与故障演练.md) | 重复执行、模型切换、并发冲突、自动门控等验收 |
| [08 自动决策与 Jev 门控](docs/08-自动决策与Jev门控.md) | 六层 gate、窄问题决策、自动升级与校准 |
| [09 模型路由与执行器切换](docs/09-模型路由与执行器切换.md) | 工具/模型/端点/认证、故障切换和状态交接 |
| [10 多 Issue 编排与沙盒并发](docs/10-多Issue编排与沙盒并发.md) | 50 issue 示例、功能重叠、依赖图、worktree 与集成 |
| [11 技术栈与工程决策](docs/11-技术栈与工程决策.md) | 已确认选型、进程边界与首期状态事务契约 |
| [12 开发进度与运行验收](docs/12-开发进度与本地运行.md) | 已实现、真实验证与未就绪边界 |
| [13 远端部署与 Mock 闭环](docs/13-远端部署与Mock闭环.md) | 访问入口、部署、凭据边界、Mock PR 证据 |
| [14 真实模型接入与验收](docs/14-真实模型接入与验收.md) | Jev/DeepSeek/pi、预算与代理、真实 PR/CI、门控修复及能力边界 |
| [15 任务进度与执行监控](docs/15-任务进度与执行监控.md) | 独立导航、任务全过程、真实模型回执、监控数据与页面验收 |

开发先后不改变产品默认行为：先在测试项目跑通自动链路，再逐个接入可验证的项目 profile。首期使用显式状态机，LangGraph/Temporal 只作为未来候选，不进入当前运行依赖。未接通的能力显示未就绪，不通过加入永久人工审批来冒充自动化完成。

当前开发出口以真实主链路为准：`npm run smoke` 启动实际 API/scheduler，验证 HTTP 受理、MySQL/outbox、BullMQ、状态回传和进程重启恢复。此入口已在远端重新运行通过，范围为需求受理和调度；新增的远端 issue→PR 验收与部署恢复另有真实证据，不能互相代替。优先复用已有工具，测试保护关键故障边界，不以数量衡量进度。
