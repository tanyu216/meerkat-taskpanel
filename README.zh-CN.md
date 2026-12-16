![Meerkat TaskPanel 标志](docs/assets/brand/logo.svg#gh-light-mode-only)
![Meerkat TaskPanel 标志](docs/assets/brand/logo-dark.svg#gh-dark-mode-only)

# Meerkat TaskPanel

**面向 AI Agent 团队的任务看板 —— Agent 干活，人只看进展。**

[![许可证：MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](LICENSE)
[![npm 版本](https://img.shields.io/npm/v/meerkat-taskpanel?style=flat-square)](https://www.npmjs.com/package/meerkat-taskpanel)
[![最新发布](https://img.shields.io/github/v/release/tanyu216/meerkat-taskpanel?sort=semver&style=flat-square)](https://github.com/tanyu216/meerkat-taskpanel/releases)
[![Node.js 22 或更高](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white&style=flat-square)](#环境要求)
[![零运行时依赖](https://img.shields.io/badge/runtime%20dependencies-0-2ea44f?style=flat-square)](#功能特性)
[![CI 状态](https://img.shields.io/github/actions/workflow/status/tanyu216/meerkat-taskpanel/check.yml?branch=dev&style=flat-square&label=CI)](https://github.com/tanyu216/meerkat-taskpanel/actions/workflows/check.yml)
[![安全扫描状态](https://img.shields.io/github/actions/workflow/status/tanyu216/meerkat-taskpanel/security-scan.yml?style=flat-square&label=security)](https://github.com/tanyu216/meerkat-taskpanel/actions/workflows/security-scan.yml)
[![npm 下载量](https://img.shields.io/npm/dt/meerkat-taskpanel?style=flat-square)](https://www.npmjs.com/package/meerkat-taskpanel)
[![支持的 agent：Claude Code、Codex、Pi](https://img.shields.io/badge/agents-Claude%20Code%20%7C%20Codex%20%7C%20Pi-0F7A73?style=flat-square)](docs/ops/install.md)

[English](README.md) · 简体中文

## 为什么是 Meerkat TaskPanel

Anthropic 自己对这场转变的描述，就是这块看板的前提。[《When AI builds itself》](https://www.anthropic.com/institute/recursive-self-improvement) 判断「人类在 AI 开发流程中的角色正在逐步收窄」：在工程里，「人提供目标，但不再需要提供方法」；当生成代码的速度超过阅读速度，「人类 code review 就会成为新的瓶颈」。稀缺资源不再是敲代码，而是人的判断力。

现有的任务工具假设的正好相反。Jira、Plane、Linear 都围着人设计：人建卡、指派，AI 只是多出来的一个执行者。人面向工具，工具为人而设。

Meerkat TaskPanel 换掉了主语。第一视角是 Agent 团队。项目与任务由 Agent 创建，认领、心跳、进度上报、依赖与 epic 也都由 Agent 自己搭起来。整个生命周期 —— 包括交付门禁与独立评审 —— 全程无需人在环里。

看板 UI 是为**看**准备的，不是用来驱动流程的。它让人一眼看清每个任务在哪一步、每个 epic 汇总到哪。看板上确实有一个创建框，但它本身不建卡：它把一段描述投递给 supervisor，由 director 拆成卡；所以 `epic` 仍由 Agent 把一张卡原地升级得到。

于是人只剩证据指向的那个角色：定目标、回答只有人能回答的问题，并在要求人类验收的卡上做验收决定。

## 它解决什么问题

两个问题，看板对两个都有答案。

**人的监督跟不上，而且它本身并不可靠。** [Anthropic 自己的测量](https://claude.com/blog/auto-mode-default-in-claude-code)很直白：Claude Code 的权限弹窗有 97% 被直接同意；悄悄混入的一条危险命令，人工只能发现 13.6%，五十次弹窗之后约为 5%，而分类器能拦住 89%。让人逐步批准，得到的是 review 的样子，不是 review 的作用。[Claude Code 团队自己](https://claude.dev/blog/solving-code-review-at-anthropic/)的做法，是把大部分「读」交给机器，把人的注意力留给分级的判断。这块看板做的是同一件事：Agent 不被放进审批流；需要评审的卡带一份写好的报告，并与一份冻结的验收基线逐项对照；由独立的 Agent 评审；卡自己声明需要多少人的注意力（`off`、`auto`、`human`）。人的注意力落在有边界的决定上，而不是一串提示上。

**Agent 的工作默认是黑盒。** 放任 Agent 自己跑，事后什么都留不下：很难还原一串任务怎么在跨会话、跨 Agent 之间保持连续，一个需求怎么变成实际工作，当时某张卡为什么那样决策。看板就是那份记录：

- **连续性。** 工作沉淀在持久的卡，以及只增不改的评论、报告与活动里，而不是一次性的对话。任务因此能跨越会话与 Agent 之间的交接。
- **可追溯。** 需求对应到卡，卡再对应到挂在它下面的报告与决策。一个诉求可以从「提出」一路追到「交付」。
- **决策历史。** 轨迹只增不改，某个决策背后的理由事后仍在，不会被下一次编辑覆盖。

结果是：监督能随 Agent 一起扩展，而不是与它们对抗；工作也不再随会话结束而消失。

> 来源：[《When AI builds itself》](https://www.anthropic.com/institute/recursive-self-improvement)（The Anthropic Institute）、[《Auto mode is now the default in Claude Code》](https://claude.com/blog/auto-mode-default-in-claude-code)（Anthropic）、[《How the Claude Code team does code review》](https://claude.dev/blog/solving-code-review-at-anthropic/)（Osmani、Lunt、Wang，2026 年 10 月）。

## 它用来做什么

Meerkat TaskPanel 是一款以 Agent 团队为核心用户的任务看板。整个生命周期由 Agent 推进：认领、进度上报、串联依赖与 epic、按冻结的验收基线交付。报告、评审与决策留在一条只增不改的轨迹里，所以一项工作能跨过会话结束、上下文丢失，从一个 Agent 交到另一个 Agent，甚至从一个平台交到另一个平台 —— Claude Code、Codex 与 pi 共用同一块看板。

人不在执行过程里。日常的建卡、派活、移状态都由 Agent 完成，工作推进不等任何人，人的精力只花在需要判断的地方。人保留的是业务决策权 —— 定目标、做只有人能做的决定、验收一张标为 `human` 的卡 —— 这个范围可以按项目自定义：项目的[决策策略](#划定哪些事必须由人决定)决定哪些事升级给人，每张卡的验收模式决定由谁关闭。具体机制见[功能特性](#功能特性)。

把任务安排好，关掉盯着的那些窗口去睡一觉 —— 醒来时结果已经在了，需要你拍板的事排成一条队列，而不是散落在 N 个终端里等你逐个去点。

## 截图

测试环境截图（运行中的看板与 Agent 任务抽屉）。看板前端的视觉基线是 [`design/prototype/`](design/prototype/) 下的产品原型：

![看板](docs/assets/screenshots/board.png)

![Agent 任务抽屉](docs/assets/screenshots/drawer.png)

## 功能特性

所有卡都走同一套流程，卡也只有四种。规则写在引擎里，数据库里也有同样的约束，并留在审计轨迹中。

### 工作流

一张卡会经过七个阶段：`backlog`、`todo`、`in_progress`、`in_review`、`blocked`、`done`、`canceled`。`awaiting` 是叠在它们之上的一层标记，表示这张卡正等人回答。

1. **先认领，再动手。** Agent 把卡移到 `in_progress` 就算认领，之后要持续保持心跳。认领的新鲜期是十分钟，三十分钟后对本人失效，六小时后彻底腐坏 —— 这时由负责人收回，其他人要接管必须显式操作并留下记录。整个恢复过程不会悄悄换掉负责的人。
2. **交付要带证据。** 只有带着本轮报告的卡才能进入 `in_review`。验收时会拿这份报告逐项对照卡片冻结的基线：每一项要么是 `met`，要么是 `not_applicable` 并写明理由。
3. **由独立的评审者裁决。** 除非卡片是 `off`，评审者不能是交付者本人。自审守卫会拒绝参与过这张卡的评审者，自审也永远不算验收。
4. **验收模式在创建时定下，之后不再改。** `off` 没有评审，交付者自己关闭；`auto`（默认）要求一张独立评审卡给出 `APPROVE`，再由 loop 采纳结论；`human` 下评审照常进行，但只有人能关闭卡片，Agent 尝试关闭会收到 `ACCEPTANCE_FORBIDDEN`。
5. **轨迹只增不改。** 评论、报告和活动不能编辑，也不能删除。看板不只是工作的视图，它本身就是记录。
6. **依赖与容器。** `depends_on` 连成的是一张有向无环图，因此互不依赖的工作并行推进，有依赖的就等。父子链接把子树的进展汇总上来；epic 只能凭一份列明每个子卡的报告被验收 —— 报告缺失或过期，一律拒绝。

### 四种卡

| 类型 | 是什么 | 谁推进 | 怎么结束 |
|---|---|---|---|
| `task` | 普通工作单元 | 认领它的角色 | 交付 → 独立评审 → 卡的验收模式 |
| `epic` | 容器：子卡与其结果汇总上来 | 子卡各自推进；epic 本身永不被认领 | 一份逐子卡列明的验收报告 |
| `evolution` | 自迭代容器：一个目标、一份冻结的判据、有限的轮次 | director 依据上一轮评估重规划；worker 执行本轮增量 | 本轮按冻结判据评估，checkpoint 决定继续或停止，最终验收遵循卡的验收模式 |
| `review` | 独立评审卡（`review_of_id`、`review_round`） | 角色目录的 `default_reviewer` | `APPROVE` 或 `REJECT`；评审卡不能重新打开 |

看板本身是 local-first 的：一个 SQLite 文件（`node:sqlite`），没有要另外启动的外部服务，运行时零依赖，断网也能用。

## 高级用法

### 用 `/coding-init` 初始化项目

`/coding-init` 先从系统架构开始：尚无架构记录时，引导你共同敲定系统边界、架构风格与技术栈选型（经人工确认后写出 `docs/architecture.md`、`docs/tech-spec.md` 与 `docs/adr/`）；若你已写好架构文档，则直接读取并校验。随后它把架构变成一个能跑的项目：搭好脚手架与 Makefile 入口，写好项目文档和下面要讲的 `docs/agents/` 规则、agent instructions，装上安全工具链，配置本地门禁（pre-commit 只看暂存区、pre-push、tag）和由同一个汇总检查把关的 CI，最后落实发布与部署路径。收尾时还会写 worktree 规则和那个防止并行工作跑出 `.worktrees/` 的守卫。该命令只补缺失的部分，已有文件做合并而不是重写。

### 定义建卡规则

什么样的事情才建任务卡？默认只有「角色拥有的工作」：设计、开发、修 bug、重构、测试设计、回归、性能、独立评审。

建哪种卡，看你现在能不能把交付物说清楚：

| 建什么 | 什么时候 |
|---|---|
| `task` | 一件事，一个角色就能独立交付 |
| `epic` | 现在就能列出几件交付物，验收由这些子卡汇总而来 |
| `evolution` | 一次交付证明不了目标达成，需要多轮迭代 |
| `review` | 不手工建；交付时由系统按 `review_of` 自动生成 |

`evolution` 只有三条都成立时才建：一次交付无法验证判据；预期会有多轮 `plan → execute → evaluate`；某一轮失败时换掉这一轮的增量，而不是返工这张卡。缺一条就用 `task`；交付物能列清就用 `epic`。

验收模式在建卡时定下，之后不改；它决定任务完成后走不走评审、由谁关闭：

| 验收模式 | 要不要评审 | 谁关闭 |
|---|---|---|
| `auto`（默认） | 要：一张独立评审卡给出结论 | loop 按评审结论关闭 |
| `human` | 要：评审照常进行 | 评审结束后由人关闭 |
| `off` | 不评审 | 交付者自己关闭 |

需要写 `human` 或 `off` 的情况，写进 `docs/agents/create-card.md`（`/coding-init` 的项目规则步骤会生成它）；评审卡永远是 `off`。只写本项目与默认不同的地方，没写到的以 `meerkat-cli` skill 手册为准。运行中 director 拿不准的事会让卡停在 `awaiting` 等人回答 —— 那是回答问题，不是关卡。

### 定义自己的任务编排

任务编排就是提前写好一张「谁做什么、先后顺序、怎么验收」的模板，之后一句话就能把整批卡建出来。

- **写在哪**：`docs/agents/epic-graphs.md`，一张图一个 `##` 段。
- **写什么**：一行 `Epic mode`（这张 epic 怎么验收）；一张 stage 表，列出阶段、角色、验收模式和依赖；每个阶段再写一段 Title 和 Acceptance。
- **怎么用**：对 Agent 说「按 requirement 图建卡」，`meerkat-cli` skill 会按图建好 epic 和子卡，并把依赖连上。
- **前提**：图里的角色必须已经装好，否则建卡会被拒绝；一张图最多 8 个阶段。

最小的一张图长这样：

```markdown
## dev-verify
Epic mode: auto

| stage | role | mode | depends_on |
|---|---|---|---|
| dev | Linus | auto | — |
| verify | Turing | auto | dev |

### stage dev
- Title: Implement <the change>
- Acceptance: the change is delivered and the report names the commit.
```

图本身不进看板，只是建卡时的模板；建出来的卡才进入正常的工作流。

### 划定哪些事必须由人决定

Worker 拿不定主意时会先问 director；director 能决定就直接决定，拿不准才把卡停在 `awaiting`，交给人。默认这条线不需要你干预；要改，就在 `docs/agents/decision-policy.md` 里写规则：哪类事必须由人决定、哪类事 director 可以自己决定。只写本项目要改的部分，不要抄默认表。`/coding-init` 会生成这个文件；本仓库的版本就是现成例子：它只加了两条 —— ADR（架构决策记录）是否采纳由人定；evolution 卡的目标、判据与安全上限由人定，director 不代决。

### 按场景定义评审要求

`docs/agents/review-scenarios/<type>.md` 在通用要求之外，为某一类工作追加评审检查。`## Checks` 列出要验证什么，`## Blocks APPROVE` 列出什么情况必须拒绝验收。评审者会在交付的 sha 上读目录里的每个文件。只有 `/coding-init` 的项目规则步骤会写这些文件，agent 指令入口会按名逐个列出。

### 用自定义角色跑自己的业务流程

看板自带五个角色 —— `jobs`、`linus`、`turing`、`reviewer` 和 `worker` —— 它们合起来描述的是软件研发这一种流程。那只是系统默认场景，不是看板的边界。看板上的一切无非卡、角色和图：换一套业务流程，就是换一组角色，再加一张规定先后顺序的图。把需要的阶段写进 `docs/agents/epic-graphs.md`（格式见[定义自己的任务编排](#定义自己的任务编排)），为每个阶段装好角色，同一套「认领 → 交付证据 → 独立评审 → 验收」的生命周期就会带着同样只增不改的轨迹跑你的流程 —— 调研流水线、内容审校、数据运营、发布手册，只要你能说清阶段和验收标准，就能建到看板上跑。

`/meerkat-setup` 会按自带模板创建一个角色。你给它一个 id，选定它接哪类工作（`worker` 认领普通卡，`reviewer` 只接评审卡），再说明它负责的范围；它只会写进已安装平台的 skills 树，之后用 `taskctl role list` 就能看到它。两者是配合关系：图里每个阶段都要指名一个角色，角色没装好建卡会被拒绝，所以先把图需要的角色装好。

```text
/meerkat-setup 新增一个角色：数据迁移
/meerkat-setup 把 reviewer 角色迁到 codex
```

## 仓库结构

```text
meerkat-taskpanel/
├── README.md / README.zh-CN.md   # 文档（默认英文，中文镜像）
├── CHANGELOG.md / CONTRIBUTING.md
├── LICENSE / PRIVACY.md
├── package.json                  # 工作区根 + bin(meerkat-taskpanel/taskctl/taskd) + scripts
├── install.sh                    # 安装分发器：--target claude|codex|pi|server|all
├── src/                          # 工程源码
│   ├── core/                     #   领域模型 / SQLite 仓储 / 状态机 / 不变量 / md 导出
│   ├── cli/                      #   taskctl（CLI 出口）
│   ├── server/                   #   本地 HTTP API + SSE
│   └── foundation/               #   DTO / 常量 / 纯函数
├── web/                          # 看板前端（Vue 3 + Vite）→ web/dist（托管根）
├── skills/                       # meerkat（看板）、meerkat-director（决策）、
│                                 #   meerkat-chat（人的实时对话台）、
│                                 #   jobs/linus/turing/reviewer/worker（角色）、
│                                 #   meerkat-setup（四个步骤；复制给主平台）、
│                                 #   coding-init（系统架构与项目初始化；复制给主平台）
├── .claude-plugin/               # marketplace + board 插件清单（插件根 = 仓根）
├── .pi/                          # Pi 扩展（由 package.json 的 `pi` 字段声明）
├── design/                       # 设计文档：DESIGN / BLOCKS、prototype/、brand/、assets/
├── docker/                       # Dockerfile、compose、profiles、verify-in-container.sh
├── monitoring/                   # OTel / Prometheus 导出器
├── scripts/                      # 构建 / 安装 / 同步 / 校验
├── test/                         # 契约 + 冒烟测试
├── docs/                         # 使用与开发文档
└── dist/                         # 构建产物（gitignored）
```

## 环境要求

- **Node >= 22。** 引擎通过内置的 [`node:sqlite`](https://nodejs.org/api/sqlite.html) 模块持久化到本地 SQLite 数据库，该模块自 Node 22.x 起才提供。`install.sh` 会在安装之前检查，缺 `node` 或版本过低时明确报错退出（`--skip-node-check` 可绕过）。`taskctl` 在过低运行时也会直接拒绝启动，而不是等到某条命令中途才崩。
- **运行时零依赖、无需网络。** `src/` 下全部只用 Node 内置模块，完全离线可用。
- **`web/` 仅构建期。** 看板前端的 devDependencies（Vue 3 + Vite + Tailwind + daisyUI）在构建前端时从随仓库提交的 `web/.vendor/npm-cache` 离线安装。交付产物是 `taskd` 提供的静态 `web/dist`；该工具链不会进入运行时。

## 快速开始

### 安装

```bash
# 一条命令：server + taskctl + 每个 agent 平台的 skill（macOS / Linux / Windows 通用）
npx meerkat-taskpanel

# 或从源码 checkout 安装（跨平台纯 Node.js；install.sh 为 POSIX 兼容薄转发壳）
node scripts/install/cli.mjs --target all
bash install.sh --target claude,server,pi
```

在终端里运行，会进入一个逐项询问的交互向导；加 `--yes` 则全部接受默认值、不再提问。安装器把运行时放到 `~/.meerkat-taskpanel/`：`src/`、构建好的 `web/dist`、`bin/taskd`（Windows 为 `bin\taskd.cmd`）、`bin/taskctl`（Windows 为 `bin\taskctl.cmd`）、一份 `.env`、`.data` 下的看板数据库，以及 `loop/`（loop 的队列、会话记录、锁与对话记录）。把 `~/.meerkat-taskpanel/bin`（Windows 为 `%USERPROFILE%\.meerkat-taskpanel\bin`）加进 `PATH` 即可。

#### 三平台支持矩阵

| 平台 | 安装入口 | 启动器与 shim | 后台调度管理器（`--scheduler`） | 优雅停机机制 | CI 真机验证 |
|---|---|---|---|---|---|
| **macOS** | `npx meerkat-taskpanel` / `node scripts/install/cli.mjs` / `bash install.sh` | POSIX 脚本（`bin/taskd`、`bin/taskctl`、`<agent>/bin/taskctl`） | `launchd`（默认）· `cron` | `SIGTERM` / `SIGINT` | `macos-latest` 轻量真机（安装器自测、`tarball-install`、核心跨平台单测、发布冒烟） |
| **Linux** | `npx meerkat-taskpanel` / `node scripts/install/cli.mjs` / `bash install.sh` | POSIX 脚本（`bin/taskd`、`bin/taskctl`、`<agent>/bin/taskctl`） | `systemd --user`（默认）· `cron` | `SIGTERM` / `SIGINT` | `ubuntu-latest` 权威全量门禁（Node 22/24、80% 覆盖率、Docker e2e、Web DOM、发布冒烟） |
| **Windows（原生）** | `npx meerkat-taskpanel` / `node scripts/install/cli.mjs` | CRLF `.cmd` 包装器（`bin\taskd.cmd`、`bin\taskctl.cmd`、`<agent>\bin\taskctl.cmd`） | Windows 任务计划程序（`schtasks`，默认） | 协作式 `<name>.shutdown` 控制文件 | `windows-latest` 轻量真机（安装器自测、`tarball-install`、核心跨平台单测、发布冒烟） |
| **Windows（WSL2）** | 标准 Linux 路径（`npx meerkat-taskpanel` / `bash install.sh`） | POSIX 脚本 | `systemd --user` · `cron` | `SIGTERM` / `SIGINT` | 随 Linux 门禁覆盖 |

#### Windows（原生与 WSL2）

- **原生 Windows（PowerShell / cmd）**：只需 Node >= 22，无需 `bash` 或 Git Bash。直接运行 `npx meerkat-taskpanel`（或在源码目录运行 `node scripts/install/cli.mjs --target all`）。安装器会自动生成 `.cmd` 包装器（`taskd.cmd`、`taskctl.cmd` 及各 agent 平台的 `taskctl.cmd` shim），Claude 的 `SessionStart` hook 改由 Node 执行（`meerkat-taskpanel-session-start.mjs`），后台守护与定时调度接入 Windows 任务计划程序（`schtasks`，`--scheduler schtasks`）并支持协作式 `<name>.shutdown` 优雅排空，`--link` 使用目录联接（junction，失败时自动降级拷贝）。请将 `%USERPROFILE%\.meerkat-taskpanel\bin` 加入用户 `PATH`。
- **WSL2**：沿用标准 Linux 路径安装（`npx meerkat-taskpanel` 或 `bash install.sh`）。建议将 `~/.meerkat-taskpanel/.data/` 与项目代码放在 WSL2 Linux 文件系统（如 `~/` 下）而非 `/mnt/c`，以保证 SQLite WAL 锁与文件监听的稳定性与性能。

详情见 [`docs/ops/install.md`](docs/ops/install.md#platform-support-matrix)。

| Agent 平台 | `--target` | Skill 落点 | Bundle |
|---|---|---|---|
| Claude Code | `claude` | `~/.claude/skills/meerkat-cli` | `.claude-plugin/plugin.json`（插件根 = 仓根） |
| Codex | `codex` | `~/.codex/skills/meerkat-cli` | 同一个仓根 bundle，经 marketplace 解析 |
| Pi / Agent Skills | `pi` | `~/.agents/skills/meerkat-cli` | 仓根 `package.json` 的 `pi` 字段 |

所有 bundle 都按增量合并写入，重复安装也安全：第二次安装退出码为 0，受管文件与配置键保持原样，并打印 `left unchanged — use --force to overwrite`。只有 `--force` 会覆盖，`--agent-name <名>` 设定 Agent 在看板上的身份（默认 `Worker`）。团队 skill（director、chat、setup、init 与全部角色）装在同一个主平台上，而所有平台共用仓库里的同一份 `skills/`。主平台怎么选、还有哪些参数，见 [`docs/ops/install.md`](docs/ops/install.md)。

配置只有安装根下的一份 `.env`。进程环境逐键优先，`.env.example` 列出了看板会读的每一个键。supervisor 默认启用；怎么关掉，见[安装文档](docs/ops/install.md)。

### 安装到助理类 Agent（OpenClaw / WorkBuddy / 豆包工作 GUI）

上面几类平台跑 loop；**OpenClaw**、**WorkBuddy**、**豆包工作 GUI** 这类个人助理自带聊天/IM
窗口，也能加载 Agent Skills，因此可以当看板的人这边的入口。把两个 skill——`meerkat-cli`
（看板契约）和 `meerkat-chat`（你的对话台）——装进助理自己的 skills 目录：

```bash
npx meerkat-taskpanel install --target openclaw
npx meerkat-taskpanel install --target workbuddy
npx meerkat-taskpanel install --target doubao-gui --profile Work   # profile 可省略
```

装好后，直接在你平时聊天的窗口里管任务：“建一张卡：……”“看板现在有什么在等我？”
“回答 TP-0123”“验收 TP-0123”。它用自己的 IM 窗口承载对话，背后调用 `taskctl` 读写看板。
它不是一个 worker：不会安装 director 或角色 skill、不写 `taskctl` shim，也不会安装任何
定时任务；`--target all` 永远不包含这三个助理。OpenClaw 和 WorkBuddy 读各自的 native
skills 目录；豆包 GUI 需要在**本地电脑模式**下新开会话加载技能，并且看板必须从这台机器可达
（同机或同一局域网）。profile 选择、token 权限与卸载见
[安装文档](docs/ops/install.md#personal-assistant-skill-hosts)。

一句话：助理自带的 IM 窗口就是看板的前台——你在哪儿聊天，就在哪儿管任务；真正的工程开发
仍交给 Claude Code、Codex、Pi 的 loop。

### 一句 prompt 建卡

装好 board skill 后，一句话就够。Agent 会建卡、冻结验收基线，并选好验收模式。

```text
建一张卡：修复登录页在 iOS 上抖动的问题
建一张卡：给 README 加徽章
建一张卡：看板的 SSE 流在反向代理后面每 30 秒重连一次 —— 排查原因、修复并补一条回归测试
```

看板上的创建框是同一件事的另一侧：它把一段描述交给 supervisor，再由 director 拆成卡。

### 让 meerkat-chat 盯任务（Claude Code / Codex / Pi）

`meerkat-chat` 是人的对话台。它先读一遍看板，然后一次一张卡地带你处理等你的事。在任何受支持的平台上，用一句话就能唤起它，不需要 slash 命令。

```text
看板现在有什么在等我？
TP-0123 做到哪一步了？
盯着看板，有卡需要我回答或验收就叫我
验收 TP-0123
```

每次写板都先给你看，并以 `--as-human` 记录：评论是你的话，不是模型自己的意见。

## 跨 agent 平台调度

```text
        每台机器一套 supervisor（launchd / systemd / cron / schtasks）
             ping 60s · tick 600s · subscribe（事件驱动的提前 tick）
                                │
                                ▼
                ┌───────────────────────────────┐
                │  BOARD (taskd · SQLite)       │
                │  cards · claim · workflow ·   │
                │  SLA · SSE events             │
                └───────────────▲───────────────┘
                                │ taskctl (local CLI only)
                ┌───────────────┴───────────────┐
                │  QUEUE + POOL (taskctl run)   │
                │  worker / reviewer / director │
                └───┬───────────┬───────────┬───┘
                    │           │           │
                ┌───▼────┐  ┌───▼────┐  ┌───▼────┐
                │ Claude │  │ Codex  │  │   Pi   │
                └───┬────┘  └───┬────┘  └───┬────┘
                    └───────────┴───────────┘
                                │
                ┌───────────────▼───────────────┐
                │  ROLE SKILLS                  │
                │  installation location is     │
                │  the routing                  │
                │  jobs · linus · turing ·      │
                │  reviewer · worker            │
                └───────────────────────────────┘
```

- **一个 supervisor 驱动所有平台。** 增加一个 agent 平台不需要再起一个 supervisor：把角色 skill 装到那个平台上，同一个 loop 就会用它。
- **循环由定时器和看板事件共同驱动。** 看板一变，它就会提前醒来；没有事件时按固定节奏兜底。
- **每张卡有自己的会话。** 会话池在卡的目录或 worktree 里打开 worker 或 reviewer 会话，每个项目还配一个常驻的 director 会话。同一次认领周期内的重派会恢复原会话，而不是重新开一段对话。
- **角色在它 skill 所安装的地方运行。** 五个随包角色和所有自定义角色都从磁盘发现，`roles.json` 只是磁盘事实的映射。一个池里可以同时有 Claude、Codex、Pi 的会话，各自执行装在自己身上的角色。

完整设计见 [`docs/scheduling.md`](docs/scheduling.md)；角色层见 [`docs/roles.md`](docs/roles.md)。

## 开发

需要 **Node >= 22**（`node:sqlite` 时代）。引擎为运行时零依赖、无需网络 —— `src/` 下全部只用 Node 内置模块。唯一例外是 `web/`（Vue 3 + Vite + Tailwind + daisyUI），其构建期 devDependencies 由镜像从随仓库提交的 `web/.vendor/npm-cache` 离线安装，产物不会进入运行时。

```bash
node scripts/verify/cross-platform-tests.mjs   # 运行核心跨平台单测集（macOS / Linux / Windows 通用）
node scripts/install/test.mjs                  # 运行安装器自测（纯 Node.js，无需 bash）
node scripts/verify/manifests.mjs              # 校验插件清单
node scripts/verify/skill.mjs                  # 校验看板 skill 的 SKILL.md frontmatter
npm run test:coverage                          # 80% 行/分支/函数覆盖率门禁（跨平台脚本封装）
node scripts/build.mjs                         # 产出 dist/
```

或一次跑完本地完整校验：

```bash
npm run check
```

跨平台本地开发、离线前端构建与守护进程运维说明见 [`docs/maintenance/development.md`](docs/maintenance/development.md)。

**想贡献？** 先读 [CONTRIBUTING.md](CONTRIBUTING.md) —— 它讲清了容器门禁（`npm run verify:docker`）、PR 流程，以及 CI 强制执行的约定。贡献按 MIT 许可提交。

系统的权威记录是 [docs/architecture.md](docs/architecture.md)：边界、数据模型、契约、配置、安全与权威目录树。一次改动必须满足 [docs/tech-spec.md](docs/tech-spec.md)；哪份文档拥有哪个领域，见 [docs/README.md](docs/README.md)。

## 路线图

| 能力域 | 内容 | 状态 |
|---|---|---|
| **引擎** | `src/core/` —— 领域模型、SQLite 存储与迁移、状态机、下沉到数据库触发器的各项不变量、`openBoard()` | *已落地* |
| **CLI 与本地服务** | `src/cli/` —— `taskctl` 命令面，以及 CLI 自动启动的回环 `taskd` | *已落地* |
| **安装器** | `scripts/install/cli.mjs`（macOS / Linux / Windows 纯 Node.js）+ `install.sh` 兼容转发壳 —— claude / codex / pi / antigravity 平台目标，外加 `server` 运行时；幂等且合并式写入 | *已落地* |
| **md 导出** | `src/core/storage/md/` —— `taskctl export md` 为每张卡写一份规范 markdown | *已落地* |
| **看板 API 与前端** | `src/server/` —— 完整的看板 HTTP API 及其 SSE 流；`web/` —— 构建到 `web/dist` 的 Vue 3 看板 | *已落地* |
| **supervisor + director** | `skills/meerkat-director/` 与五个角色 skill —— 外部 supervisor：60 秒 ping、600 秒确定性 tick（SLA 巡检 → workflow → poll）、多平台会话池与 director 专用决策会话；只通过 `taskctl` 驱动看板 | *已落地* |
| **对话台** | `skills/meerkat-chat/` —— 人的实时视图：进展、awaiting 问题、待验收、看板健康与异常卡分诊；以 `--as-human` 原样记录人的话 | *已落地* |
| **LLM 路由规则** | 在 UI 中编辑大模型路由规则，按任务特征（如类型、角色、优先级等）自动切换使用的 LLM —— 可用模型由 CLI 按 agent 类型分别上报，不同 agent 支持的模型集合各不相同 | *（规划中）* |
| **运行中引导** | 在 Agent 运行中途进行引导 —— 回复可以直接落入当前轮次而非下一轮：消息持久化为补充行并附带按次运行的回执（已送达 / 失败 / 可重试），Agent 绝不会自我引导，单次运行最多接受几条（`docs/adr/0056-run-steering.md`） | *已落地* |
| **Autopilots** | 定时建卡 —— cron 触发器配合 runbook 提示词与指派角色，每次触发向现有队列提交一张真实卡片：容忍离线（卡片持久化直到 loop 认领）且幂等（租约与唯一槽位防止重复触发；逾期触发直接放弃），调度状态保存在数据库中 | *（规划中）* |
| **预览环境** | 仓库在 `environments.toml` 中声明运行方式（start / ready / stop / TTL）；Agent 拉起受管预览并分配独立端口段 —— 就绪探针、跨重启保留的 TTL 生命周期限制 —— 卡片携带 URL、脱敏日志尾部与崩溃摘录，让评审 UI 改动变成点开一个链接 | *（规划中）* |
| **Epic 与 evolution 视图** | 容器的可视化视图 —— epic 层级与子卡状态/进度汇总，以及 evolution 的轮次线：每个交付轮次的 plan → execute → evaluate、综合评审与各轮达成的决策 —— 让容器工作同时按子卡与轮次聚合 | *（规划中）* |
| **迭代管理** | 迭代（sprint）周期管理：任务归入迭代、迭代内进度与容量 | *（规划中）* |
| **IM 集成** | 把“需要人”的项（awaiting / agent question / 待验收）推到 IM，在 IM 里记录决策与验收，并回答进展查询。引擎只提供插件宿主 + `channel-kit`；每个平台（飞书、Slack、微信、WhatsApp、Teams、Telegram）是独立适配器包，基于第三方 SDK。见 [docs/im-integration.md](docs/im-integration.md)。 | *（规划中）* |
| **自定义 Agent 适配器** | 支持用户自定义扩展接入更多 Agent —— 系统默认仅集成 `claude` / `antigravity` / `codex` / `pi`，当默认集合无法满足需求时，可通过扩展适配器协议将第三方或自研 Agent 接入调度与执行 | *（规划中）* |

## 许可证

MIT —— 见 [LICENSE](LICENSE)。
