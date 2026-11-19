# 10 多 Issue 编排与沙盒并发

## 调度对象：需求不等于编码任务

```text
Issue revisions ──多对多── Change units ──依赖 DAG── Work items / attempts
                                 │                         │
                                 └── 验收标准集合          └── Sandbox + private worktree
                                             ↓
                               Integration candidate → Release batch
```

- **issue** 是客户入口；每条需求保留自己的内容修订、可见性、验收项和反馈状态。
- **change unit** 是一个有明确验收与独立整合边界的变更单元。多个重复 issue 可以映射同一个 unit；一个大 issue 可以拆为多个 unit。一个 unit 常对应一个 PR，跨仓库可对应一组关联 PR。
- **work item** 是 unit 的调查、规划、编码、验证、集成等具体工作；**attempt** 是一次执行。队列重投不等于新 attempt。
- **unit run** 是一次完整工作流，包含这些 work item；重跑创建关联 run，但共享 unit/项目总预算，不能重置已发生费用。
- **release batch** 收集已经集成且依赖闭合的 unit；发布节奏不要求每个 issue 都立即发一个版本。

状态投影按映射汇总：只有某条 issue 的全部必需验收项已覆盖并交付，才能自动回复“已解决”并关闭。共享 unit 完成不能提前关闭仍有额外需求的 issue；拆分/合并也不能丢掉原客户的需求。

费用归属也按同样映射处理：一次共享修复的实际费用只入账一次，客户/issue 视图可以分摊但不能重复计费。合并前各 run 的已花费用和在途预留保留；拆分后子任务的额度来自父项剩余额度与项目预算，不能每拆一个子项又获得全新的默认预算。归并/拆分在事务内更新 lineage、验收覆盖、预算引用和受影响 grant。

## 关系分类与调度方式

关系不只是文件冲突，至少有以下类型。同一对 unit 可以同时有“依赖”和“触及同一模块”等多个维度，不能用一个互斥标签掩盖事实。

| 关系 | 如何识别 | 自动编排 |
|---|---|---|
| duplicate | 相同触发/预期、根因或完全被同一修复覆盖 | 关联 canonical unit；其他 issue 保留单独验收与通知，不再重复编码 |
| shared_root_cause | 不同现象但定位到相同缺陷 | 一个根因修复 unit，汇总多条复现/回归；表现不同不能仅凭相似标题判定 |
| overlapping_requirement | 部分功能/验收相交 | 小而紧密则合并验收并集；否则抽共享基础 unit，保留独立子功能 |
| depends_on | B 需要 A 的接口/状态/迁移结果 | A→B DAG；B 可提前调查，默认 A 集成后才基于新 base 编码 |
| conflicting_intent | 同一场景要求互不相容的行为 | 按产品规则/用户配置隔离自动化解；否则仅阻塞相关冲突组 |
| shared_contract | 共同修改接口、存储语义、配置解释、权限或全局依赖 | 合同资源串行所有权或组成一个 unit；不能仅检查路径交集 |
| textual_overlap | 改同一文件/行，但目标可能无关 | 同文件不同符号可并行，进入集成时自动解决和验证；高重叠自动排序 |
| independent / unknown | 无已知交互 / 证据未足够 | independent 并行但保留组合验证；unknown 先自动调查，不当作独立 |

避免用“传递闭包合并一切”：A 像 B、B 像 C 不证明 A/B/C 是同一需求。合并检查整个 cluster 的验收一致性、规模上限和可交付边界。过大的 cluster 自动拆为共享基础 + 子功能，避免一个巨大 PR 阻塞所有客户。

## 关系发现分四个时间点

1. **接收时**：结构化提取产品模块、平台、版本、复现、行为和验收；检索正在运行/待集成/近期完成任务。先用 issue 引用、关键词/堆栈/符号/标签和批准的相似索引做召回，再用 Jev 判断关系。不能每次让模型读整个 backlog。
2. **规划后**：planner 产生预期 read/write sets、API/事件/数据/schema/配置 contract IDs、测试范围；基于代码依赖补边。没有完备静态图时降低独立判断的确信度，不把图当全知。
3. **编码中/完成时**：可信 supervisor 从实际 diff、命令/依赖变化重新提取影响范围。发现新 shared contract、意外核心改动时申请资源升级，重新过 gate；不得带旧计划继续进入集成。
4. **集成前**：在当前 main 与待集成队列上重新比对。即使 Git merge 没冲突，也必须检查行为、调用者、状态格式和测试组合。

关系记录包含 source/target revisions、证据、推断来源、model/question version、graph revision、状态（proposed/confirmed/stale）。代码变更或新证据使相关边失效/重评；变更协调器串行提交同一冲突组的 graph 更新，防止两个 scheduler 同时把 A 合进 B、B 又合进 A。

全图 revision 用于审计，授权有效性使用 unit 的相关子图版本/hash。只有改变前置 milestone、合同资源、验收或冲突关系才使该 unit 的 gate 失效；新增无关节点不能触发全部运行任务重评。新候选仍需与相关活跃单元做召回/比较，不能用局部失效机制忽略新出现的交互。

初始可设短暂批量归并窗口（例如 10 秒，上限可配）；新事件持续到来不能无限推迟调度。高优先级任务可跳过等待，但仍必须与活跃任务判关联。后到的重复报告接入现有 unit，而不是再开一个 agent。

## 示例：50 个 issue 同时到达

以下数字是编排示例，不是容量实测：

1. 50 个输入全部可靠落 MySQL；以 8 个 intake/decision 槽并行调查，不立即开 50 个编码进程。
2. 其中 10 个为问答、需要补信息或私密处理，走各自路径；剩余 40 个编码候选。
3. 其中 8 个与其他候选重复，保留映射后有 32 个 canonical 候选。
4. 其中 6 个组成 3 对小范围重叠需求，经完整验收检查形成 3 个 unit，最终 29 个 change units。
5. 建立 29 个 unit 的依赖/冲突图。两个相互矛盾的 unit 等待自动消歧；其余最多 27 个也不是全部 ready，仍需满足依赖、资源和预算。
6. 可用 4 个编码槽、4 个验证槽、每仓库 1 条集成通道以及每发布渠道 1 条推广通道。无关 unit 并行；依赖 unit 等父项集成；冲突组不占槽拖住无关任务。
7. 已完成的 unit 按发布窗口和依赖闭包组批；高优先级修复可走独立小批次，不能带入尚未验证的相关功能。

| 示例 issue | 关系 | 执行安排 |
|---|---|---|
| #101/#102：同一保存失败 | duplicate，共享 U1 | 一次修复，两条复现和独立客户通知 |
| #103：自动保存；#104：保存状态提示 | shared foundation | U2 统一保存状态协议，U3/U4 消费；U2 集成后 U3/U4 可并行 |
| #105：共享设备默认记住凭据；#106：默认不保留凭据 | conflicting_intent | 先按隐私策略/设置隔离自动决策；不能两边各自实现再覆盖 |
| #107：语言翻译；#108：文件导出 | 初步 independent | 独立沙盒并行，集成时仍检查共同文件/依赖与回归 |

## 队列和资源预算

确定采用 **MySQL 8.4 + Redis 7.4/BullMQ 5**。业务状态、依赖、预算、gate、租约 generation 在 MySQL；Redis 承担 ready jobs、delayed retries、分阶段并发、短期速率/健康度。BullMQ 是调度运输层，不能把它的 completed 当业务交付成功。控制服务和可信 worker 固定使用 Node.js LTS；目标项目可按自己的 profile 使用其他构建工具。持久化与失败恢复见 [01](01-架构总览.md)。

| 队列 | 并发样例 | 其他约束 |
|---|---|---|
| intake / relations / decisions | 8 | decisions RPM/TPM、召回成本、每项目公平性 |
| planning | 4 | 质量档、上下文预算、依赖证据 |
| coding | 4 | CPU/RAM/磁盘/PID、provider quota、unit 写所有权 |
| verification | 4 | 测试平台、独立环境、数据库 fixture/端口隔离 |
| integration | 每 repo/target 1 个候选推进者 | merge queue/expected base、组合验证 |
| release-build | 按 runner 平台槽位 | 各平台并行构建；共享 candidate manifest |
| publish / promote | 每 project/channel 1 | 版本锁、前一批次状态与交付检查 |

这些值需要按机器和 provider 实测调整。编码与验证不能共享一个“max_concurrent=4”计数而让所有长任务饿死短任务；同时还需全局机器资源总量约束。接收和用户反馈保留容量，测试排队过长时降低新编码派发。公平策略结合优先级、aging、每项目/作者配额；不要只做无限高优先级抢占。

调度器只有在前置 unit 满足指定 milestone、没有有效互斥 claim、模型容量与预算可预留、worker 平台资源可用时才发起 attempt。依赖等待状态留 MySQL，父项完成事件和周期性修复扫描唤醒；不让 worker sleep 持有槽位。release/CI 等待也释放编码资源。

## 写所有权与动态冲突

使用两层机制，不能单靠 Redis 分布式锁：

- **硬资源 claim**：例如 `contract:settings-storage-v2`、`schema:user-preferences`、`dependency-lock:gui`、`repo:gui:target:main`。MySQL 持久资源行、owner、generation、expiry；短事务内按稳定顺序锁定资源行并检查兼容性。资源 ID 必须来自 ProjectAdapter 的版本化资源目录和别名归一规则，模型只能提议新增资源，不能自造名称绕过互斥。先建立规范化资源行，不能依赖“查不到行”保护并发插入。Redis 只加速竞争和通知，最终授权检查 MySQL。
- **软冲突评分**：文件/符号重叠、共同调用者、可能共享行为。可并行开发但标记预计集成成本，必要时自动降并发。修改同一个大文件不意味着所有任务必须串行。

scope lease 可跨编码/等待集成阶段保留，计算槽不能跟着占用；设置最大等待时间、老化和撤销策略。协调器续租资源所有权，worker 续租执行租约，两者分开。长时间卡住的 unit 释放/重排 scope 前先使旧 generation 失效，不能让“锁过期但还在写”的进程继续发布结果。

编码扩大 scope 时，优先停止在工具边界、checkpoint、撤销旧写权限，再申请新资源集合；跨多个资源按全局顺序申请，冲突则释放可释放 claim 后重排，避免互相持锁等待。并发仍可能发现未建模的语义冲突，最终集成验证是必需层。

两个任务已经写到一半才发现同根因时：冻结双方的整合资格，保存两份 patch，自动比较证据与验收覆盖，选一个 canonical unit 或生成共享 foundation；将另一份有用改动通过受控整合任务移入，旧 run 标 superseded。不能让两个 agent 直接往对方目录写。合并后的新候选重新验证每条原始验收。

## Worktree 与临时沙盒

worktree 隔离工作目录和分支，**不隔离进程、网络、秘密或公共 Git 元数据**。同一 Git 仓库的 worktree 共享 common git dir；把它可写挂给恶意代码会让任务互相改 refs、config 或对象。因此不是“一份宿主 repo + 50 个可任意访问公共 .git 的目录”。

推荐布局：

```text
可信 workspace manager
  └─ 只读源码/对象缓存，固定 SHA；仅 manager 可更新
       ├─ attempt-A 私有 clone / 私有 Git 元数据
       │    ├─ worktree-A → 临时 sandbox A
       │    └─ verifier 从候选工件创建全新环境
       └─ attempt-B 私有 clone / 私有 Git 元数据
            └─ worktree-B → 临时 sandbox B
可信 integration manager
  └─ 私有候选 worktree，产出 immutable candidate 给验证沙盒
```

使用缓存加速的私有 clone 要有独立对象所有权：显式避免可写共享 hardlink；若使用 `--reference`，需 `--dissociate` 或等价复制/写时复制机制，防止缓存 GC/修改影响执行。若任务需要 worktree，其 parent/common git dir 也必须仅属于该任务。另一种实现是 manager 用宿主 worktree 准备快照，再导出内容到沙盒自己的 Git 仓库；不能直接暴露公共 common dir。

- 每 attempt 创建临时容器/gVisor/VM，固定镜像 digest；工作区、临时目录、HOME、工具状态和 dependency write cache 均独立。
- port、测试数据库、Redis fixture、Electron user-data-dir、socket、浏览器 profile、session/cache namespace 按 attempt 隔离。测试不能连 autoship 控制 MySQL/Redis 或生产环境。
- 新 runner 从可信源码和依赖 profile 准备，只有模型代理等批准出口；控制面凭据不可见。
- parent repo + GUI nested repo 使用两份私有 clone 的固定布局，分别记录 SHA，不让相对路径逃到宿主。
- 沙盒有 heartbeat、TTL、磁盘/PID/CPU/RAM 限制。取消/租约丢失时终止进程树、撤销模型 token、清理 namespace；没有活跃 lease 才执行 worktree prune。
- 等待依赖/客户/发布时销毁算力，保留脱敏日志、patch/snapshot、环境 digest 和可恢复引用。清理由 controller registry 对账，不能只按目录年龄删除。

## 依赖 DAG、投机开发与循环

硬依赖满足的 milestone 必须明确是 `contract_frozen`、`merged` 还是 `delivered`。默认代码依赖等待父项 merged 后重新固定 base；不在未稳定接口上浪费编码预算。文档/调查可提前执行。

可选 stacked PR/投机模式仅用于预计等待很长的依赖：父候选 SHA 和 contract 冻结后，子任务基于该候选开发，明确“尚未可合并”；父项改变使受影响子项 stale，自动 rebase/重验证。父项取消时取消依赖或重规划，不能让子 PR 独立落主分支。对投机算力设独立上限，避免十层链反复重做。

关系图更新后做 cycle 检测。循环依赖优先抽公共 foundation、统一一个紧密 unit 或重设计接口；自动处理不能收敛再进例外队列。不能因为有环让所有节点永远 waiting。

取消某条 issue 时先判断共享 unit 是否仍被其他有效 issue 需要；不能直接杀掉共享修复。删除一条需求后更新验收集合并重新过范围 gate，保留审计。

## 集成队列与跨 issue 回归

每仓库/目标分支只有一个集成推进者，其他任务继续并行开发/验证。它不只是拿锁后 `git merge`：

1. 读取当前远端 base，选择已通过 gate 且依赖闭合的候选；初版逐个推进，成熟后按低冲突小批次尝试。
2. 在独立 integration worktree 应用候选，得到精确 candidate SHA；冲突由隔离的整合 agent 解决，不能在 main 上改。
3. 重新判断实际 diff/关系和每条验收；测试候选的影响面及共同契约。A/B 单独绿不等于 A+B 绿。
4. 通过 GitHub merge queue 或服务端严格 up-to-date/required checks/no bypass 合并。main 被别人推进则候选失效，自动重建；本地锁不能约束外部维护者。
5. 合并后记录真实 merge SHA 与树/测试候选对应关系，再唤醒依赖任务。若 squash 等改变 commit identity，记录映射并验证最终树；不把旧 SHA 测试冒充新 SHA 的结果。
6. 组合测试失败时先对 flaky/环境失败有界复查；然后逐个/分组缩小失败组合，寻找最小已复现冲突集合（不假设失败单调，简单二分可能漏跨项交互），隔离相关 unit，让无关候选继续。创建有界整合修复任务，恢复后重新过 gate。

保留检测不到的跨模块语义回归风险，用稳定的全量/关键路径测试及发布后观测补齐。若仓库远端缺少自动安全合并所需能力，标 adapter 不就绪并修配置，不能悄悄绕过或声称多分支已安全集成。

## 发布批次

可按时间窗口、累计 unit 数、紧急程度触发发布；窗口与批次上限是项目策略。候选只含已合并、依赖闭合、验收和风险 gate 完成的 unit；发布分支与 main 的发展解耦，用固定双仓库/多仓库 manifest。

同渠道推广串行，各平台构建可并行。慢或失败平台保持 partial，只重试缺失部分；一条失败 unit 不应永久堵住其他已验证修复。首版候选使用固定主线 SHA；已经合并的坏 unit 不能仅从清单删除，须先向前修复或按 policy 创建受门控 revert，检查依赖闭包、重新固定 SHA 后重建和验证。选择性 cherry-pick/独立发布分支需另行实现并验证。跨仓库没有原子 merge，需要向后兼容的 foundation、发布 pin 和 forward repair；不可兼容的组合在通过专门 adapter 前不自动推广。

## 监控要能解释调度

除时间线外，页面显示 issue→unit 映射、关系图、依赖 milestone、冲突组、scope claims、ready/blocked 原因、队列位置、资源与模型配额、当前 harness/model、沙盒生命周期、投机工作量、候选 SHA、发布批次。

决策日志必须能回答：为什么 #102 没再开一个 agent、为什么 #104 等 #103、为什么两个不同文件仍被串行、为什么合并队列重新测试、为什么换模型、哪些客户实际被同一个修复覆盖。大部分解释来自持久规则/证据，不需要人工逐一回复。
