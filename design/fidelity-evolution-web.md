# Evolution Web 设计轮：badge / filter / create / drawer / 进度 · TP-0234

> 需求：卡 `TP-0234` 的冻结验收——(1) `design/prototype` 的演化视图覆盖
> badge/filter/create/drawer/进度；(2) design oracle 测试与 i18n 文案通过；
> (3) 不改变 board/CLI 的契约面。
> 上游：父 epic `TP-0227` plan.md §9 的 web 行与 §10 P6。数据模型以本 lane 已合入的
> `src/core/domain/evolution.mjs`、`src/core/storage/migrations/0009_evolution.sql`、
> `0010_evolution_freeze.sql`、`src/foundation/wire.mjs` 的 `evolution` 字段为准。
> 分工：本轮写入面 `design/**` + i18n 数据镜像（`test/web/i18n.catalogue.mjs`、
> `web/src/i18n/catalogue.mjs`）+ `STALE_PROSE_COUNTS` 的重测值；`CHANGELOG.md` 不在此处。
> 轮次：**Evolution Web 设计轮**（非 R 系列；`DESIGN.md` §36）。
> 口径闭集（逐字使用）：`对齐` · `缺` · `简化` · `自创` · `口径` · `缺失口径`。
> 定位一律「文件:选择器」或「文件:符号」，不写行号锚。

## 0. 结论摘要

- **① 身份用 kind 徽章，不新增列。** 卡根与抽屉头各一枚 `[data-kind]`；`task` 是默认
  且**不画徽章**，`epic` / `review` / `evolution` 才画（glyph + 文字，颜色不是唯一信号）。
- **② 筛选栏加第 5 个字段 Kind。** 单选 `all | task | epic | evolution`，沿用 R15 的
  `dropdown` 家族；**review 不在 Kind 里**，仍由 ADR 0014 的既有开关管辖。
- **③ 创建面用同一个对话框内的 kind 切换。** Task 面保持 R18/R19 的一段描述；Evolution
  面收 Goal、逐行判据（`review` / `command` 评估）、检查点间隔 1–12、安全上限 1–64，
  并在提交前明示冻结。
- **④ 抽屉把 brief 与进度放进 Details 的新 section。** 不新增第七个 tab；普通卡整节隐藏，
  容器的 Assignee 行整体离开。
- **⑤ 进度只读既有权威。** `delivery_round` / `max_rounds` / criteria 的 met+total /
  `slice_rounds` / 当前增量子卡数；**不发明 epoch 计数器**。
- **⑥ 三面证据全绿。** design oracle + i18n 共 **110** 个测试 0 失败；宿主 Chromium 探针
  **48** 项检查 0 失败、0 console/page error、5 个宽度 0 横向溢出、en/zh + light/dark 两组取值。

## 1. 产品决策

| 问题 | 取值 | 被拒方案与理由 |
|---|---|---|
| 演化在板上的身份 | **kind 徽章** | 新增列/改灯带：列是状态轴，kind 是另一个轴，混用会让「列=进度」失真 |
| task 是否也显示徽章 | **不显示** | 默认值不是需要声明的事实；每张卡挂「任务」只花掉首行宽度 |
| filter 形态 | 单选 `All / Tasks / Epics / Evolutions` | 多选：一张卡只有一个 kind；把 review 并入：会成第二个「显示 review」的入口 |
| create 入口 | 同一对话框内的 kind 切换 | 第二枚顶栏按钮把「交给团队」与「冻结目标」混成同级；菜单会藏起唯一入口 |
| evolution create 的结构化字段 | Goal + Criteria + Evaluation + Slice/Max | 一段描述无法稳定推导机器逐轮评估的冻结判据 |
| 抽屉位置 | Details 内的 Evolution section | 第七个 tab：brief/进度属于「这张卡是什么」，不是另一册记录 |
| 进度模型 | `round / max_rounds` + criteria `met/total` + `slice` + 当前增量数 | epoch 计数器：checkpoint 的推导，第二计数源会和 `delivery_round` 打架 |

判据台账沿用既有验收列表的状态词汇：`met` / `partial` / `not_met` / `pending`
（`.td-dv-mark[data-acceptance-status]`），`not_met` 取 danger、`pending` 取虚线灰。

## 2. 原型契约

### 2.1 B04 · Kind 筛选

| 座位 | 本轮取值 |
|---|---|
| 容器 | `[data-filter-kind]` on `<details class="dropdown" data-dismiss-on-outside>` |
| 值 | `data-filter-kind-value` = `all \| task \| epic \| evolution` |
| Trigger | `[data-filter-kind-summary]` → `[data-filter-kind-text]` 复述所选行文案 |
| 行 | `[data-filter-kind-option]` × 4，各带 `data-kind-value` 与自己的 `aria-pressed` |
| 列序 | Assignee · Priority · Status · **Kind** · Label · Clear · count |
| 旧标记 | 没有 `data-kind` 的卡读作 `task`（`applyFilters` 的 `attr($card,"kind") \|\| "task"`） |

### 2.2 B07 · 卡与进度

| 座位 | 本轮取值 |
|---|---|
| 卡根 | `data-kind="task"` × 12 张静态任务卡；`data-kind="evolution"` 1 张（TD-135，In Progress） |
| 徽章 | `.td-kind` = `badge badge-sm td-chip`，12px glyph + `[data-i18n="kind.evolution"]`；`task` 不画 |
| 进度载体 | `[data-evo-summary]` 带 `data-evo-round="2"` `data-evo-max-rounds="12"` `data-evo-met="2"` `data-evo-total="5"` `data-evo-slice="12"` `data-evo-increment="4"` |
| 进度读面 | `[data-evo-meter]`（`<progress value=met max=total>`，`aria-hidden`）+ `[data-evo-metrics]` 可见数字 |
| 拖动 | 演化卡**不** `draggable`：容器不领取、不手移；状态跟随当前增量的子卡 |

### 2.3 B09 · 抽屉

> **部分收回（2026-11-21）。** 下表「内容」行的检查点、本轮增量、安全上限与冻结署名
> 已从抽屉移除（`DESIGN.md` §36.8）：卡片面已经说过前三项，进度行的分母就是
> `max_rounds`。判据台账自 TP-0368 起也只画在 Acceptance tab。下表是原设计轮的记录，
> 其余各行仍有效。

| 座位 | 本轮取值 |
|---|---|
| 头徽章 | `[data-detail-kind]`（`data-kind` 与卡一致；`task` 时 `hidden`）→ `[data-detail-kind-label]` |
| 节 | `[data-detail-evolution]` 位于 Properties 之后、Description 之前；无 slot 时整节 `hidden` |
| 内容 | Goal · Progress（`[data-evo-criteria-met]` / `[data-evo-round]` / `[data-evo-meter]` / `[data-evo-slice]` / `[data-evo-increment]`）· 判据台账 `[data-evo-criterion]`（`data-evo-status="met\|partial\|not_met\|pending"` + 评估词 + `[data-evo-round-note]`）· Budget `[data-evo-max]` / `[data-evo-frozen]`。**历史增量不在本节**：作为子任务卡迁入 Relations 的 Children 分组，按轮次分组（`[data-detail-child-round]`，本轮在前、旧轮由新到旧）并沿用统一的 ID/标题/状态行；原型里的 `<details class="td-evo-history">` / `[data-evo-history]` 已退役（与原型的有意偏差，见 BLOCKS.md §B09） |
| 容器行 | `[data-detail-assignee-row]` 同时落在 label 与 value 上，二者一起离开 |
| slot | `template[data-detail-for="TD-135"]` 内 `[data-slot="evolution"]`，由 `openDetail` 拷入 |

### 2.4 B10 · 创建

> **已撤回（R20，2026-11-20）。** 本节的 kind 切换与结构化 evolution 面板被
> `DESIGN.md` §37 撤回：创建面只剩 R18/R19 的一段描述、三条例句与项目；持续改进由 intake
> lane 从描述建 `backlog` 草稿、人再确认冻结。下表是 R20 之前的记录，仅作历史。

| 座位 | 本轮取值 |
|---|---|
| 状态 | `form[data-create-task-form][data-create-kind="task\|evolution"]` |
| 切换 | `[data-create-kind-option]` × 2，各带 `aria-pressed` |
| 面板 | `[data-create-panel="task"]` / `[data-create-panel="evolution"]`，`hidden` 互斥 |
| 标题/提交词 | `[data-create-task-title]` / `[data-create-task-submit]` 由 `writeCreateKind` 跟随 kind |
| 判据行 | `[data-create-evo-criterion]` 初始 2 行；`[data-create-evo-add]` 上限 128；`[data-create-evo-criterion-remove]` 至少留 1 行（最后一行只清空） |
| 评估 | `[data-create-evo-criterion-eval]` = `review \| command`；选 `command` 才显示 `[data-create-evo-criterion-command]` |
| 预算 | `[data-create-evo-slice]` 1–12（默认 12）· `[data-create-evo-max]` 1–64（默认 12） |
| 收据 | `toast.evolutionCreated`（人自己完成的创建） |

**`口径`：** 创建面的边界值来自领域而非布局——判据上限 128、slice 1–12、max 1–64 与
`src/core/domain/evolution.mjs` 的 `EVOLUTION_CRITERIA_MAX` /
`EVOLUTION_SLICE_ROUNDS_MAX` / `EVOLUTION_MAX_ROUNDS_CAP` 一致；原型不另造数字。

**P3 边界：** `command` 评估是 TP-0231（P3）的能力。P1 的 `normalizeEvolution` 对每条判据
写 `review`，服务端目前不存 command；实现卡在 P3 落地前不得接受 command 行或展示
「已冻结 command」的台账。

## 3. 实测

### 3.1 design oracle 与 i18n（宿主 Node 24）

| 套件 | 结果 |
|---|---|
| `test/web/blocks.contract.test.mjs` | 通过；重测 883 `data-i18n*` seats（566 + 194 + 98 + 12 + 13）、343 keys |
| `test/web/i18n.catalogue.test.mjs` | 通过；catalogue 324 键，prototype 343（19 prototype-only） |
| `test/web/i18n.parity.test.mjs` | 通过 |
| `test/design/mark-geometry.test.mjs` | 通过 |
| 合计 | **110 tests / 27 suites / 0 fail / 0 skipped** |

### 3.2 宿主 Chromium 探针（`design/prototype/index.html`，真实 handler）

探针脚本：卡工作区 `.meerkat/TP-0234/evidence/prototype-probe.cjs`（不入库）。

| 组 | 断言 | 实测 |
|---|---|---|
| badge | 演化卡存在、徽章文字、卡上计量 | `Evolution`；`2 of 5 criteria met · Round 2 of 12`；`value=2 max=5` |
| filter | 选 Evolution / Task / All | 只剩 1 张演化卡；`showing 1 of 13`；Task 后 12 张；trigger 复述 `Kind: Evolution` |
| drawer | 徽章、Assignee 行、Evolution 节、5 条判据、进度文案、历史 | 徽章可见；Assignee 行隐藏；Goal 含「500 cards」；`met,met,partial,pending,pending`；`2 of 5 criteria met` / `Round 2 of 12` / `Every 12 rounds` / `4 cards` / `12 rounds`；`Round 1 · 3 cards`；历史可展开 |
| 普通卡 | 三面隐藏 | Evolution 节、kind 徽章隐藏；Assignee 行保留 |
| create | 切换、标题、提交词、2 行判据、command 行、提交收据 | `New evolution` / `Create evolution`；command 字段出现；toast 含 `Evolution created — criteria frozen`；dialog 关闭 |
| zh | 卡、筛选、抽屉、历史 | `已达成 2 / 5 条判据 · 第 2 轮 / 共 12 轮`；`演化`；`类型：全部`；`第 1 轮 · 3 张卡` |
| 响应式 | 1512 / 1240 / 980 / 760 / 500 | 全部 0 横向溢出 |
| 暗色 | 徽章取 token | `color rgb(42,167,155)` / `border rgb(42,167,155)` / `background rgba(42,167,155,0.18)` |
| 错误 | console / pageerror | 0 |
| 合计 | | **48 checks / 0 failed** |

**过渡口径：** 抽屉的 `visibility` 与 `transform` 同为 180ms 过渡（`.td-drawer` /
`[data-state="open"]`），打开后固定 200ms 仍在 `visibility:hidden`。探针因此等
`data-state="open"` **且** computed `visibility:visible`，不以固定 sleep 判可见性。

## 4. 与既有面的关系

- **`对齐`：** 筛选栏的 `dropdown` 家族、`.td-label-trigger` 度量、`.td-dv-*` 验收列表
  与状态标记、抽屉的 head/section 结构、创建对话框的 shell 与 project 字段全部沿用；
  新增类只用既有 token，无颜色字面量、无新 CSS 变量。
- **`缺`：** 本轮不新增 board/CLI 契约、不新增迁移、不新增字段；进度数字全部读既有权威。
- **`简化`：** Evolution 面只保留冻结必需的四类输入（goal、判据、评估、预算）；判据台账
  只显示权威状态，不显示自造的轮次进度百分比。
- **`自创`：** 无。`command` 评估与命令行是 P3（TP-0231）已规划的能力，原型按终态设计，
  并在 §2.4 记录实现侧的 P3 前置条件。
- **修订记录：** `[data-detail-kind]` 的既有实现 supplement（TP-0075）对 `task` 也显示
  Task 徽章；本轮设计改为默认不显示，由 TP-0235 在实现侧一并调整。
- **退役：** 无。

## 5. 截图 / tw.css / 未跑

- **截图：** 本轮未重拍 `design/prototype/screenshots/`；证据是 §3 的实测量表与探针输出。
- **`tw.css`：** 本轮新组件规则只写在 `index.html` 的页内 `<style>`，**不重建**
  `tw.css`；实现卡把它们迁入 `web/src/input.css`（成本已记入 `DESIGN.md` §36.7）。
- **容器门：** `design/` 被 `.dockerignore` 排除，设计派生测试在镜像内自跳过；本轮不在
  编辑循环里跑 `npm run verify:docker`（pre-push/CI 的门）。
- **不在本轮：** `web/**` 实现（TP-0235）、board/CLI 契约、截图重拍。
