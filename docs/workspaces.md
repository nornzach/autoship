# 联合工作区与真实服务验收

在 **添加项目 → 工作区与验收** 或 **项目 → 设置 → 工作区与验收** 点 **根据仓库建议**，也可以直接告诉 Agent 需要哪些仓库、依赖和测试。例如「API 的集成测试需要 PostgreSQL 17，写入后要用第二个连接读回」，下一轮可以接着说「保留脚本，把数据库内存改为 384 MiB」。对话使用当前选择的判断 Agent、供应商和模型，参考基础分支的文件清单、构建资料、项目说明和表单中的最新值。需要补充信息时，直接在同一处回复。对话中的修改先进入表单，创建或保存项目后生效。刷新页面后，可以基于已保存的配置继续描述要求。

Agent 可以按需浏览来源仓库基础分支的任意层级，分页读取目录和已提交的普通文本文件。选择「本地目录」后，平台从该仓库读取并向该仓库交付，包括设置了 GitHub `origin` 的本地克隆。需要监听 GitHub issue 或 PR 时，选择 GitHub 来源。

也可以直接添加或编辑 Docker 服务、仓库、版本引用、基础镜像、初始化脚本与独立验收脚本。完整的工作区 JSON 可展开编辑。一个项目监听一个 GitHub 来源，可以联合检出多个依赖仓库。

保存后点 **试跑验收**：按基础分支与锁定依赖准备干净检出，使用保存时的配置直接执行脚本。即使项目已暂停接单也能试跑。运行页保留结果、各仓 SHA、镜像和日志；修改配置后可发起新一轮。试跑不启动模型，不推分支、开 PR 或合并，不读取待验收分支里的 Compose 文件。

**独立验收脚本**由维护者配置，在干净的工作区从根目录用 `sh -e` 执行，失败时不会交付。它先于方案约定的验收命令和回归检查执行，适用于编码结果和判断为可合并的已有 PR。有明确验收方案时，编码 Agent 可以补充自测，但自测报告不会成为新的交付条件。调用仓库内脚本时让该脚本也返回真实失败状态；需要验证关键行为时，使用独立维护的断言，不要仅依据待合并分支自己修改的测试。只读判断或审查在一次性副本中进行，允许安装依赖和临时取证，退出即丢弃；不挂载原工作区。容器中的 Git 元数据只读。GitHub 凭据由平台拉取和交付使用，不注入容器。

Linux arm64/x64 的 Electron 可在 Docker 中配合 Xvfb 运行，不需要 UTM。默认 Docker 网络允许外联，不是宿主访问隔离。需要限制出口时，用 `AUTOSHIP_DOCKER_NETWORK` 指定预建的内部网络，为模型和包下载配置受限代理；临时服务使用本次运行专属的内部 Compose 网络，只有工作容器同时加入预建网络。严格隔离下可在镜像中预装工具或预热依赖缓存。宿主机执行不提供容器隔离，Docker 也不是恶意多租户的安全边界。

## GUI 与 OMP

| 条目来源 | 配置 | 运行时实际加载的 core |
| --- | --- | --- |
| `nornzach/oh-my-pi-gui` | [GUI 工作区](examples/gui-workspace.json) | 从本次 GUI 提交的 `sidecar-source.json` 读取完整 SHA，检出 fork；不取浮动 `main`。示例允许联动修复 core；只想验证则去掉 `writable`。 |
| `nornzach/oh-my-pi` | [OMP 工作区](examples/core-workspace.json) | 检出本次 OMP，GUI 是测试环境。GUI 的发布 pin 不得覆盖本次正在测试的 OMP。 |

两套布局都是 OMP 在工作区根目录，GUI 在 `packages/gui`。`primary` 是来源仓库相对工作区的位置。`repositories` 中的每个仓库用 `repo` 或绝对 `localPath` 指定来源。`ref` 可以是分支、标签或提交，留空时使用 `baseBranch`。基础分支留空时跟随来源的 HEAD。游离 HEAD 可以按提交检出，需要合并且无法唯一确定目标分支时，请填写交付分支。`pins` 从指定 JSON 文件的 `key` 字段读取依赖仓库的完整提交 SHA。只在一次运行首次准备时解析版本，快照、重试和重放按实际提交检出。不要把嵌套仓库放在父仓已经跟踪的目录上。

agent 和验证命令的起始目录都是**工作区根目录**。独立验收另建干净的组合检出，不拷贝未跟踪的 `node_modules`、预编译的二进制或编码自测的数据库。平台在运行详情和 bundle 中保留各仓基线、实际验证的 SHA 和按仓的交付动作。只有改动且允许交付的仓库才有 PR。两个 PR 都引用原 issue；按依赖顺序合并。如果由平台合并后的 SHA 不同（例如 squash），会重新检出真实结果、更新受影响的可交付 GUI pin、复验后再更新 GUI PR。合并和发布仍由来源项目的自治策略决定；关闭自动合并时，平台不会代替你合并或在已结束的任务里追踪之后的手动合并。

**GUI 验收示例**：从工作区根运行 `bun install`，然后在 `packages/gui` 运行：

```sh
node -e "require('electron/install.js')"
bun run build:omp
bun scripts/smoke-sidecar.mjs resources/omp
bun run build
xvfb-run -a bun run test:e2e e2e/move-workspace.e2e.ts e2e/real-core.e2e.ts
```

Bun 在干净检出中可能跳过依赖的安装脚本。第一条命令使用当前项目锁定的 Electron 安装器下载并校验本平台二进制，已安装则直接返回。Linux 可使用[工作镜像初始化脚本](examples/gui-environment.sh)安装 Bun、Electron 系统库和 Xvfb；macOS 宿主机验证去掉 `xvfb-run -a`。按 issue 选择实际操作用例；`e2e/move-workspace.e2e.ts` 与 `e2e/real-core.e2e.ts` 使用真实 sidecar。RPC 握手、UI 实际操作、安装包验证是三种不同证据。当 fork 的 `packageManager` 升级时同步调整 Bun。

使用出网代理时，还需考虑页面运行时加载的资源。例如 OMP `d8fa3fed` 的导出页从 `https://stencil.so/assets/omp/` 加载带完整性校验的 Markdown 和语法高亮脚本。该来源不可达时，真实 sidecar 用例会在导出窗口等待 `#messages`。可从锁定版本的导出模板核对所需来源。

## MySQL、Redis、ClickHouse、Redpanda

[四服务配置](examples/integration-services.json) 可以直接使用或删去不需要的服务。Docker Compose v2+ 需要支持 `up --wait`。`image`、`command`、`environment`、`healthcheck` 对应服务本身的配置，另可设置 `memoryMiB`（默认 512）与 `cpus`。填写**临时测试凭据**，不要写生产密码；配置会进入运行记录。

- Docker 编码自测和独立验证分别起栈。Compose 等待有健康检查的服务通过检查。对没有健康检查的镜像，Compose 等到容器运行，项目可以用自己的脚本等待实际连接可用。同轮多个命令可以读到前一条写入的数据，下一轮从空库开始。
- 使用容器 DNS，例如 `mysql:3306`、`redis:6379`、`clickhouse:8123`、`redpanda:9092`。不要用 `localhost`、宿主机公开端口、固定容器名或生产数据卷，也不需要在 agent 容器中挂 Docker socket。宿主机编码可以搭配 Docker 独立验证；声明了服务的验收必须选 Docker。
- 示例连接：MySQL 以 `fixture` 用户连接 `fixture` 库；ClickHouse 同名；Redis 和 Redpanda 在隔离网络中使用测试默认认证。健康检查只表示可以开始测，验收仍应有真实写入、读取和断言。
- 服务镜像在首次使用时锁定 digest，后续阶段和重放复用。就绪等待遵循服务自己的健康检查，失败或取消后也会回收临时容器、卷和网络。项目下载缓存挂在 `/cache`，默认工作镜像已配置常用包管理器、Bun、Electron 和 Playwright 的缓存路径，自定义镜像可以自行指定。
- 单进程内，带服务的测试栈按服务声明的内存加工作容器的预算排队；不改变 `maxConcurrentRuns`。这个预算不是整台机器的空闲内存：其他 Docker 项目、无服务任务和宿主机进程仍会竞争资源。运行台显示实际服务容器用量。示例 MySQL 关闭 native AIO 以兼容多套数据库共享 Docker VM 的情况，不修改宿主机内核参数。

## 全栈与落库验收

1. 用工作镜像提供 Go、Node 和包管理器。Vue、React 跟随各自项目的锁文件安装和构建；不要把运行中的数据库写进镜像。
2. 描述或添加需要的测试服务。脚本等服务就绪后运行真实 migration 和合成 seed，在工作容器里启动 Go、Node 和消费者。通过应用接口写入，再用独立连接断言事务提交后的数据库行、缓存、消息消费结果；仅检查 HTTP 成功或健康检查不算落库验收。
3. ClickHouse 需要验证存储时用 `MergeTree` 等落盘引擎；涉及 Redis 重启恢复的需求应启用 AOF，并单独做服务重启实测，不给验收容器 Docker socket。重试与下一轮使用新的数据目录，不复用生产库或上一轮数据卷。需要跨次复现的数据应该是版本化的 migration 与脱敏 fixture，运行记录只留断言和日志。

[全栈夹具](../tests/fixtures/full-stack) 通过 Go HTTP 入口提交订单，Node 写入 MySQL/InnoDB、Redis，发布 Redpanda 消息，消费者写入 ClickHouse/MergeTree。独立连接读回并断言 React、Vue 的服务端渲染结果；不等同于 Vue/React 浏览器交互回归或数据库进程重启恢复验证。

```sh
docker build -t autoship/full-stack-fixture:local tests/fixtures/full-stack
```

把夹具建立为独立本地 Git 仓库并接入 AutoShip，在完整 JSON 中填入[四服务示例](examples/integration-services.json)，基础镜像填 `autoship/full-stack-fixture:local`，独立验收脚本填 `sh check.sh`，保存后试跑。镜像预热 Node 锁定依赖缓存，运行中的 `npm ci` 可离线。对真实项目，替换成自己的迁移、启动与验收命令。

## 可重复的实测

验收记录按仓库、路径、提交、验收标准和环境绑定；外部 PR 更新时，从新 head 重新解析依赖 pin。旧运行没有这份证据时，在原运行中补验。运行页分别显示基线、实测和合并提交；发布前若实际合并提交不同，先验合并结果。导出的 `verify.sh` 从传入仓库取 Git 对象，在一次性工作区内执行，不挂载传入目录。

`tests/live-github.ts` 是显式运行的真实 GitHub 写入测试：只对当前账号可管理、说明标明 sandbox 的私有测试副本创建临时 Issue 和标签，并留下未合并的测试 PR。通过 `AUTOSHIP_TEST_GITHUB`、`AUTOSHIP_TEST_DEPENDENCY`、`AUTOSHIP_TEST_MODEL` 和 `AUTOSHIP_TEST_PROVIDER` 传入 GUI/依赖副本、模型及测试供应商。测试应用使用独立 MySQL、临时工作区和 Docker agent，不改源项目设置。默认是小型标记文件用例；要处理副本中的已有 GUI 测试问题，指定 `AUTOSHIP_TEST_ISSUE`、`AUTOSHIP_TEST_IMAGE` 和 `AUTOSHIP_TEST_CHECK=docs/examples/gui-verify.sh`。

```sh
npm test
node --import tsx --test tests/live-scheduler.ts
AUTOSHIP_TEST_ALL_SERVICES=1 node --import tsx --test tests/live-services.ts
AUTOSHIP_TEST_NO_MODEL=1 node --import tsx --test tests/live-workspace.ts
AUTOSHIP_TEST_NO_MODEL=1 AUTOSHIP_TEST_SQUASH=1 node --import tsx --test tests/live-workspace.ts
AUTOSHIP_TEST_AGENT=pi node --import tsx --test tests/live-workspace.ts
AUTOSHIP_CORE_CHECKOUT=/path/to/oh-my-pi node --import tsx --test tests/live-gui.ts
```

GUI 检出默认位于 OMP 的 `packages/gui`。两个仓库独立存放时，可用 `AUTOSHIP_GUI_CHECKOUT` 指定 GUI 来源目录。设置 `AUTOSHIP_GUI_IMAGE` 为已构建的 Linux 项目镜像，即通过 Docker 工作容器与 Xvfb 执行同一套 GUI 验收。默认使用临时下载缓存；传入可信的 Docker 卷名 `AUTOSHIP_GUI_CACHE` 可复用下载，源码仍按锁定提交干净检出。

服务测试只操作新建的测试容器与网络；不设置 `AUTOSHIP_TEST_ALL_SERVICES` 时逐个测试。双仓用例创建独立 MySQL 和两个临时本地 Git 仓库，交付不接触 GitHub。`AUTOSHIP_TEST_NO_MODEL=1` 注入固定编码结果，覆盖真实验证、部分合并失败和重试，不代表真实模型已跑通；去掉它才会调用本机登录的 agent。GUI 用例要求可用的图形会话及符合 core 要求的 Bun，使用干净检出，不修改提供的源码目录。
