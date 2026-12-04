# UI 保真契约 · B28 Agents 视图 — 角色观测页（roster + 统计条 + 近期 runs）

> 卡：`TP-0613`（P3 设计轮 · 父史诗 `TP-0610`）· 日期 2026-12-04 · 范围「Sidebar Active agents 从 assignee 筛选入口重构为角色观测视图入口：press 带角色参数直达 + Agents 视图页（roster/统计条/近期 runs）」。
> 契约唯一事实源：`design/prototype/index.html`（B28 段 + 侧栏第五 nav 行）+ `design/prototype/app.js`（`selectAgentsRole` / `renderAgentsView` / 名册 press 处理器 / `MESSAGES`）+ `design/prototype/src/input.css`（`.td-agents-*` 家族）+ `design/prototype/tw.css`（重建，215977 bytes）+ `design/prototype/README.md`（I24 + Coverage）。
> 证据口径：每条断言都在**真实浏览器**（Chromium headless / Playwright，缓存 chromium-1243 经显式 `executablePath`，127.0.0.1 回环静态服务）里对原型实测；五档 **1512 / 1240 / 980 / 760 / 430** × **en / zh**（+ JS-off 结构腿）。机检脚本与原始读数在本卡工作区（`.meerkat/TP-0613/verify/`，**不进仓**）；帧证据 `design/assets/agents-view/`（进仓，5 帧）。
> 定位规则：一律「**文件:选择器**」或「文档名 §小节」，禁行号；断言只用 data 钩子 + 属性，禁以 class 名作锚。
> 前置修订：名册 press 的写值语义退役见 `design/fidelity-r13.md` §11（§10.1 row 1 退役条款）；本文件只立新视图的契约。
> 基线 commit：本节写作时 lane 的 HEAD。

## 0. 结论摘要

- **新块 B28**：`main.td-main` 的第五子（`[data-agents-view]`，静止 `hidden`），Beside board / list / B26 / B27。侧栏 nav 第五行 `[data-nav-item="agents"]`（nav 计数 4→5，与 M1 的 3→4 同类冻结基线扩展）。
- **单一真相**：视图根的 `data-agents-role` 属性。**在且非空 = 视图 scoping 到该角色；缺席/空 = 概览面**。一个写者（`selectAgentsRole`）+ 一个读者（`renderAgentsView`），一遍重述——B04 值驱动的同构形状。
- **两入口、一选择模型**：nav 行 press → 概览（清角色）；侧栏名册名 press → `setView("agents")` + 角色参数（同一动作落在该名）。视图内行选择同走 `selectAgentsRole`，重复选择幂等。
- **统计条**：每角色行内联五格——7d turns / 结局比（`✓n · ✗n`）/ 时长 p50·p90 / 成本 / last-active。**缺数据 → em dash + `title` 说明**（P2 契约：缺数据不出 0）；成本仅 claude 平台携带，其余平台常态 em dash。窗口固定 7d，无切换器。
- **近期 runs**：按选中角色 scoping；行复用抽屉会话段材质（平台徽 / session id / outcome / duration / cost / started），列头共享 grid 模板；只读。五个 run 组 + 一个**无组角色**（`linus`）——空态纯点击可达。
- **零新令牌、零颜色字面量**：run outcome 圆点走 waiting reasons 的一属性规则（`[data-run-outcome]` → `var(--status-color)`）；`tw.css` 210007 → **215977 bytes（+5970，全为新增行）**；钉版工具链（tailwindcss 4.3.3 / daisyUI 5.7.47）对基线**逐字节复现** ⇒ diff 全为本轮规则。
- **i18n 恰 +15 键**（en/zh 1:1）：`MESSAGES` 339 → **354**；`data-i18n*` 座位 890 → **1004**（653/218/94/32/7）。键入 `test/web/i18n.catalogue.test.mjs` 的 prototype-only 排除清单（消费者 P4/`TP-0614` 未落地）——P4 落地时摘除并拷入两份 catalogue。
- **机检 A/B/C 全绿 + `console.error` = 0 + `pageerror` = 0**（JS-on 五档 × en/zh、JS-off 结构腿、九组交互 C1–C9）。

---

## 1. 口径

继承 `design/fidelity-r13.md` §1（闭集口径 + 三腿归因 + 定位规则）。补充两条：

- **角色（role）** = 名册行名（`jobs` / `linus` / `simons` / `elon` / `turing` / `assistant`），与卡片的 `data-assignee` 同一词汇——视图不引入第二个「这张卡归谁」的来源。
- **run** = 一次会话运行（session 的观测面）。行键 `data-run-outcome` ∈ `running | completed | failed`（`DOMAINS` 既有结局词汇的投影）。

## 2. 结构契约（A 组）

### 2.1 入口（B03 扩展）

| # | 断言 | 实测 |
|---|---|---|
| A1 | `[data-nav-item]` 计数 == 5，值集 `board,list,activity,waiting,agents` | 5，同序 |
| A2 | Agents 行携带 `data-i18n="nav.agents"` 座位 | 同左 |
| A3 | `[data-agents-view]` 计数 == 1，是 `main.td-main` 第五子（序：filters, board, list, activity, waiting, agents），静止 `hidden` | 同左 |
| A4 | 顶栏 `[data-view-toggle]` 只有两值（board/list），agents 不入其域 | 不入 |

### 2.2 视图根与选择真相

| # | 断言 | 实测 |
|---|---|---|
| A5 | 静止：根无 `data-agents-role`（概览面） | 缺席 |
| A6 | 渲染后：恰一个 `[data-agents-select][aria-current="true"]`，其行 `data-agents-name` == 根的 `data-agents-role` | 1 |
| A7 | 概览面：`aria-current` 全 `"false"`，无行选中 | 0 |

### 2.3 roster（B28.1）

| # | 断言 | 实测 |
|---|---|---|
| A8 | `[data-agents-row]` 计数 == 6，`data-agents-name` 序 == `jobs,linus,simons,elon,turing,assistant`（镜像侧栏名册序） | 6，同序 |
| A9 | 每行恰 1 个 `[data-agents-select]`（真按钮，身份半：presence + 名 + 平台徽 + 可选 `[data-agents-now]`） | 6/6 |
| A10 | 每行恰 5 个 `[data-agents-metric]`，`data-agents-metric` 值域 == `turns,outcome,duration,cost,lastActive`（域固定，非演示形状） | 30 格，5 值域 |
| A11 | 每行恰 1 个 `[data-presence]`（与侧栏同一钩子、同一值域） | 6/6 |
| A12 | `[data-agents-now]` 计数 == 4（running 行的当前卡引用，只读 pill；`title` 携带卡号） | 4（TD-125 / TD-130 / TD-124 / TD-133） |
| A13 | JS-off：6 行、6 select、30 metric、结构完整；视图仍 `hidden`（无脚本文档的默认视图是 board） | 同左 |

### 2.4 近期 runs（B28.2）

| # | 断言 | 实测 |
|---|---|---|
| A14 | `[data-agents-run-group]` 计数 == 5（`jobs,simons,elon,turing,assistant`；`linus` **无组**——空态可达性由缺组承担），静止全 `hidden` | 5，全隐 |
| A15 | `[data-agents-run]` 文档计数 == 12（3/2/3/2/2）；`data-run-outcome` 值域 == `completed,failed,running` | 12 |
| A16 | 静止：`[data-agents-runs-unselected]` **不带** `hidden` 属性（开视图后的静止脸）；`[data-agents-runs-empty]` / `[data-agents-runs-body]` / `[data-agents-runs-role]` 带 `hidden` | 同左 |
| A17 | claude 平台 run 的 `[data-agents-run-cost]` 以 `$` 起；非 claude 平台（openclaw/codex/pi）恒为 em dash（`.td-st-missing` + `data-i18n-title="drawer.session.notReported"`） | `$0.41/$0.86/$0.32/$0.24/$0.44` · `—×7` |
| A18 | 四张互斥脸恰一张可见：角色组 / 空态 / 未选提示 /（视图隐藏时）全隐 | 每步 1 |

## 3. 交互契约（C 组；真实点击 / 真实键盘）

| # | 断言 | 实测 |
|---|---|---|
| C1 | nav 行 press → 视图可见、nav `aria-current == agents`、根无角色、未选提示可见、角色 chip 隐藏、`[data-filters]` 隐藏（`boardAreaShowsBar()` 对非 board 区返回 false，零新分支）、顶栏 toggle 两值皆未按压 | 全同左 |
| C2 | 侧栏 `[data-agent-assignee="jobs"]` press（自 board 起）→ 视图可见、`data-agents-role == "jobs"`、恰一行 `aria-current`、jobs 组可见 3 行、runs 表可见、chip 文本 `jobs`、空态不可见、toast 子节点 0、**assignee 值与 status 值前后不变**（`all` → `all`）、侧栏胶囊 active 计数 0 | 全同左 |
| C3 | 视图内点 `linus` 的 select → 角色 `linus`、空态可见且句中名随角色（`No runs from linus in the last 7 days.`）、runs 表不可见、行高亮与 chip 同步重述 | 同左 |
| C4 | nav 行再按 → 角色清除（概览面）、`aria-current` 0、组全隐、未选提示可见 | 同左 |
| C5 | 重复选择同角色 → 幂等（角色不变、`aria-current` 恰 1） | 同左 |
| C6 | 语言切 zh → `agents.title` 读 `Agent`、副题含 `近 7 天`、指标标签读 `Turn 数`、run outcome 读 `运行中`、`html[lang] == zh-CN` | 全同左 |
| C7 | 控件自身搜索写具名值（`lin` → 点 `linus` 行）→ 胶囊 `data-assignee-active="true"`、名按钮无 `aria-pressed`（D4 的证明：胶囊存活、写者是搜索行） | 同左 |
| C8 | 键盘：select 按钮 focus 可见环非透明；Enter/点击落地同角色 | `turing` |
| C9 | 回归：activity / waiting / list / board 四视图照常路由，各自可见时 agents 视图 `hidden` | 同左 |

**不得断言（负向）**：不得以 class 名或行号作锚；不得断言原型专用 `?theme=` / `?lang=` 开关形态；不得把 `[data-agent-assignee]` 的 press 断言为任何筛选写入（退役语义，`fidelity-r13.md` §11）。

## 4. 视觉规格（数值即结论）

- **视图语法与 B26/B27 一族**：两行头（16px/600 题 + 12px ink-3 副题）、每区一盒（`--color-td-surface` + `--color-td-line` + `--r-md`）、发丝线分行（行 `border-top`，首行免）、narrow band（≤760px）重排不挤压。
- **roster 行**：min-height 40px；身份半是真按钮（focus 环 `--color-td-focus` 2px / offset 1）；角色在力时名读 `--color-td-accent`（`aria-current` 驱动，值驱动、非 press 直写样式）；`[data-agents-now]` 是中性 pill（10px mono / sunken 底 / line 边 / 全圆角），**读作计数不作动作**。
- **统计条**：五格 label(11px ink-3) + value(11px ink，tabular-nums)，gap 16px；值格可省略（ellipsis）但标签同行保全；≤760px 条整体折行到身份半之下（五格齐走，gap 10px）。
- **runs 表**：一 grid 模板两处共享（head 与行，R8 ② 的规矩——标签永不漂移于其格）：`minmax(220px, 1.6fr) 110px 130px 90px 90px`，gap 10px；head 读 sunken 底；行 min-height 34px，hover `--color-td-hover`；session id 单行省略、徽 + id 一格；outcome = 6px 圆点（`--status-color`：running→`--color-td-st-progress`、completed→`--color-td-st-done`、failed→`--color-td-st-blocked`）+ 11px 词；started 右对齐。
- **空态 / 未选态**：空态走 `.td-empty` 家族（标题句带角色名，`data-i18n-arg` 由渲染器随选择重述）；未选提示是 12px ink-3 一句话。
- **令牌守恒**：零新自定义属性、零颜色字面量（`:root` 集合与基线逐字节相等——本轮唯一新增的属性名是既有的 `--status-color` 用法，随 waiting reasons 的规则）；`tw.css` 210007 → **215977**（+5970，全为新增行；钉版工具链对基线逐字节复现 ⇒ diff 全为本轮规则）。**扫描器意外两起，diff 复审抓到并改写**：daisyUI `.stats`（`agents.stats.*` 键名经 markup 座位触发 → 键改名 `agents.metric.*`）；Tailwind `.\!visible`（`app.js` 的 `!visible` 表达式 → 变量改名）。

## 5. 机检与证据

| 腿 | 命令 | 结果 |
|---|---|---|
| A/B/C 机检（本文件 §2–§3 的全部断言 + 五档几何 + JS-off） | `PW_MODULE=<playwright> node .meerkat/TP-0613/verify/verify-agents-view.mjs <worktree>`（工作区，不进仓） | **全绿**；`console.error` = 0、`pageerror` = 0 |
| 几何 | 五档 `documentElement.scrollWidth <= clientWidth` | 五档全 0 溢出 |
| ≤1023 可达性 | `[data-nav-item="agents"]` 可见而侧栏名册隐藏 | 同左（D1 的理由） |
| runs 表头共享模板 | head 与行 `grid-template-columns` 轨数相等 == 5 | 同左 |
| 帧证据 | `PW_MODULE=… node .meerkat/TP-0613/verify/shots-agents-view.mjs <worktree>` → `design/assets/agents-view/` | 5 帧：01 概览 / 02 jobs 落地 / 03 空态 / 04 zh 概览 / 05 760px |
| 令牌守恒 | `tw.css` diff + `:root` 集合比对（对 HEAD） | 守恒 |
| 回归 | `node --test test/web/blocks.contract.test.mjs test/web/i18n.catalogue.test.mjs test/web/i18n.parity.test.mjs` | **65/65 通过** |
| 抽屉回归 | `web/scripts/session-telemetry-prototype.mjs`（开原型驱动抽屉 Sessions 页） | 本轮不动抽屉 → 腿不受影响（worktree 无 web/dist 的 dom 腿照例自跳，**不读作 pass**——本条的验证在 host 完成） |

## 6. 演示数据（固定值，可复现——B26 的定钟规矩）

| 角色 | 平台 | presence | turns | 结局 | p50/p90 | 成本 | last-active | 当前卡 | runs |
|---|---|---|---|---|---|---|---|---|---|
| jobs | claude | running | 42 | 39✓ · 3✗ | 4m / 18m | $2.87 | 12m ago | TD-125 | 3（running/completed/failed） |
| linus | claude | idle | — | — | — | — | — | — | **无组（空态可达）** |
| simons | claude | running | 9 | 8✓ · 1✗ | 3m / 11m | $0.68 | 35m ago | TD-130 | 2 |
| elon | openclaw | running | 15 | 14✓ · 1✗ | 5m / 24m | — | 18m ago | TD-124 | 3 |
| turing | codex | idle | 4 | 4✓ · 0✗ | 7m / 12m | — | 1d ago | — | 2 |
| assistant | pi | running | 11 | 9✓ · 2✗ | 6m / 21m | — | 27m ago | TD-133 | 2 |

Session id 遵循抽屉格式（`sess_<platform>_<ulid>`）；started 走既有 `time.*` 键。

## 7. 被否决备选（≥5 条）

1. **仅名册 press 入口（无 nav 行）** — 否：≤1023 名册整体隐藏，视图在窄轨不可达；观测页需要无参概览落点。
2. **区头「Active agents」当入口** — 否：label 无可供性；nav 行是目的地的既有形状（R12x 的教训是「每个名字必须通向某处」，正向同理）。
3. **master-detail（左名册右详情）** — 否：≤760 塌陷、与抽屉的职责重叠；账行形态让全角色健康一屏可扫（观测价值本体）。
4. **卡片栅格** — 否：6 角色 × 5 指标读作营销瓦片而非运维面；纵向浪费。
5. **runs 行整卡复用抽屉会话段** — 否：5+ 行过高不可扫读；取其材质（徽 / id / 词汇）装进行形态，列头共享模板。
6. **runs 行加 open 钮（钻取到卡）** — 否：验收只列三区；钻取是抽屉 Sessions 页的既有职责；只读行不承诺按钮。
7. **保留 `aria-pressed` 作纯显示** — 否：press 不再切换它，toggle 钮的 ARIA 语义失真；`aria-current` 与导航动作同义。
8. **统计条进侧栏名册行** — 否：侧栏行宿主只有 143/144px（R13 §2.1），五格无可能不截断；侧栏保持 presence 小部件 + 入口。
9. **原型接 URL 层（`#/agents?role=`）** — 否：R16 §⑤ 实测原型无路由层、零新增 DOM 是其设计；角色参数由属性承载，`/agents?role=` 归 P4 的 ROUTABLE。

## 8. 红线（后续卡片必须遵守）

| # | 红线 |
|---|---|
| R1 | 选择真相只有**一个**：根的 `data-agents-role`。不得另立 JS 变量 / localStorage / 第二处 DOM 值表达它。 |
| R2 | 行高亮、chip、四张脸必须由值重述（`renderAgentsView()` 一遍）；不得让 press 直写行样式。 |
| R3 | 统计条五格是**域**（`data-agents-metric` 五值），不是演示形状；缺数据的格子渲染 em dash + `title` 说明，**不得补 0**。 |
| R4 | 成本仅 claude 平台携带；其余平台常态 em dash，不得以 0 兜底。 |
| R5 | runs 行只读；outcome 圆点走一属性规则（`[data-run-outcome]` → `--status-color`），组件不得自带色相。 |
| R6 | 列头与行共享同一 grid 模板（R8 ②）；不得让标签漂移于其格。 |
| R7 | 名册名按钮的 press 只路由 + 传参；**不得**回写任何筛选值（`fidelity-r13.md` §11）。 |
| R8 | 零新令牌 / 色相；`tw.css` 的 `:root` 集合与基线逐字节相等。 |
| R9 | 断言只用 data 钩子 + 属性；禁 class 锚、禁行号。 |
| R10 | i18n 两份 catalogue lockstep：P4 落地时摘除 15 键的排除并拷入 `web/src/i18n/catalogue.mjs`（parity 测试守门）。 |

## 9. 未决 / 移交 P4

| # | 事项 | 说明 |
|---|---|---|
| O-1 | 侧栏名册与视图行册的**镜像** | 原型两侧都是静态 markup；P4 由板数据派生两侧（presence 数据源不变，epic 约束），渲染器只读值不拥有数据。 |
| O-2 | SSE 开视图拉取 + 去抖刷新 | P4 冻结验收既有（复用 events.js，无新事件类型）；原型的固定值即其展示形状。 |
| O-3 | `DOMAINS.NAV` 增 `agents` + nav 计数扩展 | P4 落地时随视图 `active` 化一并（`blocks.contract.mjs` B28 条目注释已写明动作清单）。 |
| O-4 | 顶栏 toggle 不含 agents | 冻结基线（B02 只有两个值）；agents 是 nav 目的地，不是 board/list 的第三值——与 `waiting` 同判。 |
EOF
echo written; wc -l design/fidelity-agents-view.md