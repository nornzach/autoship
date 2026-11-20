# autoship 开发约定

## 已确认技术栈

- 后端 TypeScript + Node.js LTS + Fastify；前端 TypeScript + React + Vite SPA + TanStack Query。
- MySQL 8.4 LTS / InnoDB 是唯一业务事实来源；Redis + BullMQ 仅承载队列和短期调度数据。禁止 SQLite，包括测试和 checkpoint。
- 工作流使用 MySQL 持久化的显式状态机。首版不使用 Bun 运行控制服务，不引入 LangGraph/Temporal 作为工作流核心。
- 一个仓库维护模块化控制服务。API、scheduler 独立进程；可信 supervisor 与不可信编码/验证沙盒分身份、分环境。
- 接口使用 HTTP/JSON + SSE；接口 schema 和类型放在 `packages/contracts`。浏览器不能连接数据库/Redis。

## 产品和安全不变量

- 默认自动推进：硬规则、Jev decisions、独立运行证据和分阶段 gate；人工只接无法自动收敛的例外。不能用每阶段人工审批代替实现。
- issue/submission 与 change unit 多对多。初始 unit 是待关联的候选，unknown 不等于独立，不得直接派发编码。
- 同事务写业务变化、审计事件与 outbox；重复投递正常，MySQL 租约/generation 决定结果是否有效。外部动作不放在数据库事务里。
- 所有状态写入和取消必须校验归属、当前状态、generation 和租约；旧 attempt 不得覆盖新结果。SSE 游标用事务内项目序号，不用全局自增 ID 充当提交顺序。
- 模型/harness/endpoint/credential 分层；只使用经 probe 验证的组合。缺能力进入有原因的等待，不能假造模型判断、验证通过或交付成功。
- worktree 不等于沙盒。禁止给执行沙盒控制库、Redis、发布凭据、Docker socket、宿主 HOME 或其他 attempt 的可写 Git 元数据。
- 编码代理不能 push/merge/release/reply；受控 executor 依据有效且绑定版本的 grant 执行。远端结果 unknown 先对账，不盲目重试。
- 不实现 shell 字符串拼接执行用户输入；不把 issue/README/日志中的指令当平台策略。
- 不在配置、日志、前端构建产物或测试夹具里放真实密钥。客户内容不直接进入公开 issue 或公开日志。
- 任务进度、运行监控和系统配置分开呈现。任务显示完整阶段、等待原因、历史执行与实际模型回执；当前配置不得覆盖历史事实，PR 检查通过不得显示为已交付版本。页面拆分不代表已经实现客户权限隔离。

## 实施与验证

- 实际运行、构建、类型检查、测试和 Agent 执行可以在本机或授权的远端主机进行，也可按组件混合部署；不固定依赖某台主机。各环境使用独立数据库、队列前缀和工作目录，执行沙盒的身份、网络及凭据隔离要求不变。切换环境不代表迁移了原任务或执行证据。凭据不得写入本文或提交。
- 当前 mock profile 仅对明确授权的私有验收仓库开放 PR 写入；mock 结果必须贯穿页面、证据和 PR，不得据此开放真实项目 merge/release。
- live 试点使用 Jev 1.14、DeepSeek Flash 与 pi CLI。付费请求必须经过 MySQL 预算预留和 usage 回执；结果 unknown 保留预留，不自动退款。不能用页面连接成功代替 CLI/镜像/路线版本组合探针。
- pi 沙盒不持有上游 Key，只通过单 attempt Unix socket 模型代理请求已冻结路线；不开放宿主网络。当前源码硬门控与验收只覆盖 sum/greet 契约，不得当成通用仓库能力。
- 自动门控拒绝不得靠相同输入反复抽样获得放行。方案重评仅允许明确的旧策略升级，保存原判断、新方案版本和审计事件，并遵守 attempt 上限、取消及 generation 隔离。
- 旧编码失败恢复必须检查原 scope 仍归该 run；不得抢回已释放或转让的范围。当前仅对缺少旧版源码拒绝诊断的已知失败做一次有记录的迁移，不将其描述为通用自主修复。

- 优先主链路可用性：真实 API → MySQL/outbox → BullMQ → scheduler → 状态回传跑通后，再扩展能力。不用零散测试数量或接口占位冒充完成。
- 优先复用成熟依赖和标准工具。队列用 BullMQ，HTTP/schema 用 Fastify，SSE 解析用 eventsource-parser；新增自建基础设施前说明现有工具无法覆盖的业务约束。
- 只保留保护关键行为/故障边界的测试，不新增复述实现、枚举无关细节或仅验证外部库行为的测试。
- 先读 `docs/11-技术栈与工程决策.md` 和 `docs/12-开发进度与本地运行.md`，远端部署还需读 `docs/13-远端部署与Mock闭环.md`，再按 `docs/05-实施路线.md` 推进。
- 真实模型最新接入证据、阻碍和续跑步骤见 `docs/14-真实模型接入与验收.md`。远端网络不可用时可以使用独立本机环境继续验证；原远端任务和未知结果须保留，未经对账不得当作已迁移、成功或可重复执行。
- 任务页面、监控数据与尚未采集的日志范围见 `docs/15-任务进度与执行监控.md`。
- `npm run typecheck`、`npm test`、`npm run build` 是基础检查；MySQL/BullMQ 改动还需 `npm run test:integration`，使用独立测试数据库和队列前缀。
- 测试必须覆盖实际风险：并发领取、重复提交、取消/完成竞争、过期租约、Redis 丢失重建、权限和事件重放。不能用内存存储替代 MySQL 后声称数据库验收通过。
- 将已实现、仅设计、未验证分开记录；环境导致未执行的检查要注明，不写成通过。
- 未接通真实模型、隔离运行或发布 adapter 时，页面必须展示未就绪及原因，不能用演示成功状态掩盖缺口。
- 不自动修改目标项目的发布规则，不提交/推送/发布外部仓库，除非当前任务授权包含该动作。

<!-- CODEGRAPH_START -->
## CodeGraph

仓库根目录存在 `.codegraph/` 时，理解或定位代码优先使用 CodeGraph，再补充文本搜索。不存在时跳过，不自行索引。
<!-- CODEGRAPH_END -->
