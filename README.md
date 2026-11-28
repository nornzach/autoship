# autoship

开源维护者的自动值班员。

- 从 GitHub（issue、PR、评论）拉取条目，或者接收你在页面上发的消息。
- agent 结合项目的说明、规则和记忆，判断该怎么处理：回复、打标签、关闭、合并 PR，或者动手写代码。
- 需要写代码时，在独立的仓库副本里唤醒 coding agent（pi、Claude Code），模型随便配（OpenAI Chat、OpenAI Responses、Anthropic Messages 协议都行）。
- 编码过程实时可看；完成后在干净的环境里独立验证，再按自治策略推分支、开 PR、合并、发布、回复。
- 每次运行都能导出成标准格式的记录（指令、环境、验证脚本、过程、结果），可以换 agent 或模型重放对比。

设计和取舍见 [docs/design.md](docs/design.md)。

## 运行

需要 Node.js 24+、MySQL 8.4。用 Docker 执行时还需要 Docker（macOS 上可以用 colima）。

一键启动：macOS 双击 `start.command`，Linux 在终端运行 `./start.sh`（或双击 `autoship.desktop`）。脚本会装依赖、构建、启动，并打开页面。本机没有 MySQL 时，用 Docker 自动起一个（容器 `autoship-mysql`，数据在卷 `autoship-mysql`）；Docker 没开时会尝试启动 colima / Docker Desktop。已有 MySQL 或设了 `DATABASE_URL` 就直接用。

```bash
npm install
npm run build
npm start
```

打开 http://127.0.0.1:4100，第一次进入时设置访问密码。

开发时：

```bash
npm run dev
```

```bash
npm run dev:web
```

前端开发服务器在 http://127.0.0.1:5173，接口转发到 4100。

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `DATABASE_URL` | `mysql://root@127.0.0.1:3306/autoship` | 库不存在会自动创建，表在启动时建好 |
| `AUTOSHIP_HOME` | `~/.autoship` | 仓库镜像、运行目录、宿主机安装的 agent、加密密钥 |
| `HOST` / `PORT` | `127.0.0.1` / `4100` | 监听地址 |

Docker 执行时，容器要能挂载 `AUTOSHIP_HOME` 下的目录。用 colima 时启动参数加 `--mount ~/.autoship:w`。

## 第一次使用

1. **设置 → 模型**：添加一个模型供应商（协议、Base URL、Key、模型）。
2. **设置 → Agents**：构建 Docker 工作镜像，或者把 pi / Claude Code 安装到宿主机。宿主机模式下也可以直接用 agent 自己的登录。
3. **添加项目**：填 GitHub 仓库或本地目录，自动识别基础分支，并读入仓库里的 AGENTS.md / CLAUDE.md 作为项目说明。怎么验证由 agent 判断；沙盒里必须知道的事实（依赖版本、要启动的服务）写进「记忆 → 前置记忆」。
4. **设置 → GitHub**：默认用本机 `gh` 的登录，也可以填 Token。

之后新的 issue / PR 每分钟拉取一次；按 ⌘K 可以直接发消息。

GUI 依赖另一个 Git 仓库、或者集成测试需要真实数据库时，见[联合工作区与服务验收](docs/workspaces.md)。项目设置可选启用，不影响单仓项目。

## 一次运行

```
条目 → 判断（只读会话）→ 按自治策略：
          ├─ 回复 / 打标签 / 关闭 / 合并 PR → 平台执行
          └─ 动手做 → 编码（读写会话）→ 验证（平台跑 agent 选的命令，失败交回 agent 再修）
                                          → 推分支 → 开 PR → 等 CI → 合并 → 发布 → 回复 → 关闭
```

每类对外动作在项目的「自治」页里设成自动、问我或不做。新项目默认：回复、打标签、编码、开 PR 自动；关闭问你；合并和发布不做。

需要自动发安装包或其他构建产物时，见[按仓库规则自动发布](docs/releases.md)。平台按对应版本的工作流和实际上传的附件验收，不把创建 Release 当作打包完成。

每个项目固定一个环境：工作镜像（node、go、rust、java、python）加上项目的初始化脚本，agent 缺系统依赖时会自己追加。每个任务一个新容器、一个分支，基础分支有新提交时自动变基，冲突交回 agent 解决。「运行台」里能看到每个任务在做什么、占多少资源、为什么在排队。

在项目的「流程」页可以往判断之后、验证通过之后、交付之后插入自己的 agent 节点（代码审核、需求复核、数据检查……），写明要求即可。验证通过之后的节点没通过，会把问题交回编码 agent 再改一轮。

方案评审指出具体缺口后，Agent 会修订方案并重新送审。编码后按方案里的复现步骤、预期结果和验收命令验证，失败日志会自动交回 Agent 继续修复。维护者可以随时停止运行。需要维护者决定，或同一问题下代码、验收命令和环境都没有进展时，运行页会说明原因。

每次运行停下来都会生成一份简报（判断、改动、验证、节点、交付、等你做什么、用量），显示在运行详情顶部；在项目的「通知」页加上渠道（目前支持飞书机器人 Webhook），简报会推送过去。

## 运行记录

运行详情页的「导出」下载一个 `tar.gz`：

```
bundle/
  task/instruction.md       交给 agent 的完整指令
  task/task.json            仓库与基线提交、执行环境、agent 与模型、验证命令、流程节点、判断
  task/environment/         Dockerfile
  task/tests/verify.sh      独立验证脚本
  trajectory/events.jsonl   统一事件流
  trajectory/sessions/      各 agent 会话的原始输出
  result/                   diff.patch、验证日志、节点结论、对外动作、用量、简报
```

「重放」用另一个 agent 或模型从同一个基线和同一份指令重跑，并用同样的验证命令打分；重放不会推送、评论或合并。
