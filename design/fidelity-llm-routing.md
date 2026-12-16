# UI 保真契约 · B28 Agents 视图 Routing rules 页签与 B16 抽屉模型路由溯源

> 卡：`TP-0747`（P0 设计轮 · 父史诗 `TP-0746`）· 日期 2026-12-10 · 上游冻结规格 `design/specs/llm-routing-rules.md` §6 与 `docs/adr/0055-llm-routing-rules.md`。
> 契约唯一事实源：`design/prototype/index.html`（B28.3 页签与路由规则面板 + B16 TD-128 抽屉 `dd[data-session-model]` 溯源徽标）+ `design/prototype/app.js`（`selectAgentsTab` / `renderAgentsView` / `refreshRoutingLedger` / `openRoutingModelMenu` / `validateAndSaveRoutingRules` / `MESSAGES`）+ `design/prototype/src/input.css`（`.td-agents-tabs` / `.td-agents-panel` / `.td-routing-*` 家族）+ `design/prototype/tw.css`（重建，233139 bytes）+ `design/prototype/README.md`（I25 + Coverage + 410 key pairs）+ `design/BLOCKS.md`（B16 + B28.3）。
> 证据口径：每条断言都在**真实浏览器**（Chromium headless / Playwright，缓存 `chromium-1243` 经显式 `executablePath`，`127.0.0.1` 回环静态服务）里对原型实测；五档 **1512 / 1240 / 980 / 760 / 430** × **en / zh** × **light / dark**（20 组合）+ **JS-off** 五档结构腿 + B16 既有 `web/scripts/session-telemetry-prototype.mjs` 回归腿。机检脚本在本卡工作区（`.meerkat/TP-0747/verify/verify-llm-routing.mjs`，**不进仓**）；帧证据 `design/assets/llm-routing/`（进仓，6 帧）。
> 定位规则：一律「**文件:选择器**」或「文档名 §小节」，禁行号；断言只用 `data-*` 钩子 + 属性，禁以 class 名作锚。

## 0. 结论摘要

- **零导航扩张（D4）**：不新增 B03 侧栏一级导航项（`[data-nav-item]` 保持 5 项），不改动 B02 顶栏 `board | list` 切换器（`[data-view]` 保持 2 项）。在 B28 页头 `[data-agents-head]` 右侧嵌入双值分段切换 `[data-agents-tabs]`（`[data-agents-tab="overview"]` / `[data-agents-tab="routing"]`），单一真相为视图根 `[data-agents-view]` 的 `data-agents-active-tab="overview | routing"`（默认 `overview`，URL 支持 `?tab=routing` 直达）。
- **平台可用模型状态条（`[data-routing-platforms]`）**：展示四个循环平台（`claude`、`codex`、`pi`、`antigravity`），复用 `.td-presence` 与 `.td-agent-badge[data-agent-platform]`；未安装或未登录平台（样例中为 `antigravity`，`data-routing-available="false"`）渲染 em dash `—`（`.td-st-missing`）+ `title` 说明，**绝不补 `0`**。
- **有序路由规则账本（`[data-routing-rules]`）**：每行 `[data-routing-rule]` 承载等宽序号 `[data-routing-rank]`（`#1..#N`）、启用开关 `.td-toggle[data-routing-enabled]`、非必选多选粗筛胶囊 `[data-routing-roles]`（默认 `All roles`）与 `[data-routing-kinds]`（默认 `All kinds`：`task | review | evolution`）、自然语言条件输入 `[data-routing-prompt]`（有粗筛时占位切换为「可选」，无粗筛时必填）、目标平台 `[data-routing-target-kind]`（`auto | claude | codex | pi | antigravity`）、按平台过滤且支持自定义模型 ID 的 Combobox `[data-routing-target-model]` + `[data-routing-model-menu]`（拦截 `-` 前缀防 CLI 参数注入）、上移/下移/删除按钮；底部固定只读兜底尾行 `[data-routing-default]`，最下方为草稿状态与单一原子保存主按钮 `[data-routing-save]`。
- **B16 抽屉会话遥测路由溯源**：保持既有四行 `dl[data-session-telemetry]`（`Model / Tokens / Time / Skills`）结构不变；当会话携带 `requested_model` 或 `routing_rule_id` 时，在 `dd[data-session-model]` 内追加次级等宽徽标 `[data-session-routing][data-routing-rule-id]`，其 `title` 写明 `Requested: <model> · Rule #<rank> · <routing_reason>`，与运行时实报模型严格区分；既有 `session-telemetry-prototype.mjs` 全部断言保持全绿。
- **令牌守恒与零扫描器意外**：`:root` 自定义属性集合 **142 → 142（+0 / −0）**，零颜色字面量；使用钉版工具链（`tailwindcss@4.3.3` + `daisyui@5.7.47`，对基线 `223242 bytes` 逐字节复现）重建 `design/prototype/tw.css`：**223242 → 233139 bytes（+9897，+419/−1 行）**，逐行复审确认 diff 仅含本轮 `.td-agents-*` / `.td-routing-*` 规则与有意复用的 `.toggle-xs`，零意外工具类泄漏。
- **P3 前置镜像与容器门保护**：`MESSAGES` **372 → 410 键（+38，en/zh 1:1 同序、`%s` 同数）**，`index.html` `data-i18n*` 座位 **1027 → 1118（704 / 227 / 130 / 42 / 15）**。38 个新键登记入 `test/web/i18n.catalogue.test.mjs` 的 `PROTOTYPE_ONLY_KEYS`，新钩子登记入 `test/web/blocks.contract.mjs` 的 `B28`/`B16` `manual` 契约而不进 `required`/`states`，确保 `P3`（`TP-0750`）落地前 `blocks.bundle.test.mjs`、`blocks.contract.test.mjs`、`i18n.catalogue.test.mjs` 与 `i18n.parity.test.mjs` 全部常绿。

---

## 1. 结构契约（A 组）

### 1.1 页头分段切换与面板互斥

| # | 断言 | 实测 |
|---|---|---|
| A1 | B03 `[data-nav-item]` 计数 == 5；B02 `[data-view-toggle] [data-view]` 计数 == 2（`board, list`） | 5 / 2 |
| A2 | B28 `[data-agents-tabs]` 内恰 2 个 `[data-agents-tab]`（`overview, routing`）；静止时根属性 `data-agents-active-tab="overview"`，`[data-agents-panel="overview"]` 可见、`[data-agents-panel="routing"]` 带 `hidden` | 全同左 |

### 1.2 平台可用模型状态条（`[data-routing-platforms]`）

| # | 断言 | 实测 |
|---|---|---|
| A3 | `[data-routing-platform]` 计数 == 4，顺序 `claude, codex, pi, antigravity`；每格含 `.td-presence` + `.td-agent-badge[data-agent-platform]` + `[data-routing-platform-count]`；不可用平台 `antigravity`（`data-routing-available="false"`）渲染 `—` + 非空 `title`，**绝不渲染 `0`** | `4` 格，`antigravity` 读 `—`，`title="CLI unavailable or not logged in — model catalog not reported"` |

### 1.3 有序规则账本与原子保存栏（`[data-routing-rules]`）

| # | 断言 | 实测 |
|---|---|---|
| A4 | 静止样例 3 条 `[data-routing-rule]`（`rule_01` 启用纯 `Kind=review`、`rule_02` 启用 `Role=linus` + `Kind=task` + 自然语言、`rule_03` 禁用纯自然语言 + `auto`）；底部存在只读 `[data-routing-default]`；静止无修改时 `[data-routing-save]` 为 `disabled`、`[data-routing-discard]` 隐藏 | `rules=3`, `fallback=true`, `saveDisabled=true` |

### 1.4 B16 抽屉会话路由溯源（TD-128 `dd[data-session-model]`）

| # | 断言 | 实测 |
|---|---|---|
| A5 | TD-128 Sessions 页保持 4 条 `[data-agent-session]`、3 条 `dl[data-session-telemetry]` 与四行标签序（`Model / Tokens / Time / Skills`）；三条带遥测行的 `dd[data-session-model]` 内各含 1 个 `[data-session-routing][data-routing-rule-id]`，文本为 `routed #N`（zh：`命中规则 #N`），`title` 写明 `Requested: … · Rule #… · <reason>`；no-telemetry 第 4 行仍无遥测条 | 3 个路由徽标全匹配，且 `session-telemetry-prototype.mjs` 全绿 |

---

## 2. 几何与 JS-off 契约（B 组）

| # | 断言 | 实测 |
|---|---|---|
| B-MATRIX | 五档视口（`1512 / 1240 / 980 / 760 / 430`）× 双语（`en / zh`）× 明暗主题（`light / dark`）= **20 组合**，在 `Routing rules` 与 `Overview`（选中 `jobs`）两页签下均满足 `documentElement.scrollWidth <= clientWidth`、`console.error == 0`、`pageerror == 0`；深色下 `body` 解析为 `rgb(15, 20, 23)`、`[data-routing-prompt]` 与 `[data-routing-target-model]` 解析为 `rgb(22, 27, 30)` | 20/20 全通过，0 溢出，0 报错 |
| B-JSOFF | `javaScriptEnabled: false` 下五档视口均 0 水平溢出；DOM 完整承载 2 个页签、4 个平台格、3 条规则、1 条只读兜底尾行与 1 个保存按钮；原生 `<details>` 胶囊仍可展开阅读 | 5/5 全通过，结构完整 |

---

## 3. 交互契约（C 组；真实点击 / 真实输入 / 真实键盘）

| # | 断言 | 实测 |
|---|---|---|
| C1 | 点击侧栏 `[data-nav-item="agents"]` 落 `overview`；点击 `[data-agents-tab="routing"]` → `data-agents-active-tab="routing"`、`aria-pressed="true"`、`overview` 隐藏、`routing` 可见 | 全同左 |
| C2 | URL 携带 `?tab=routing` 打开时直达 B28 `Routing rules` 页签 | 全同左 |
| C3 | 切换 `[data-routing-rule="rule_03"] [data-routing-enabled]` → `data-routing-rule-enabled` 由 `"false"` 翻为 `"true"`、草稿进入 `data-routing-dirty="true"`、`[data-routing-save]` 启用、`[data-routing-discard]` 显示 | 全同左 |
| C4 | 多选粗筛胶囊：展开 `rule_01` 的 `[data-routing-roles]`，先后选中 `linus` 与 `turing` → 摘要读 `linus +1`、`data-routing-scoped="true"`；点击 `All roles` → 复原为 `All roles`、`data-routing-scoped="false"` | 全同左 |
| C5 | 动态占位与保存校验：点击 `[data-routing-add]` 新增 `#4`（未选 Role/Kind 时占位键为 `routing.rule.promptRequired`）；直接点保存被拦截（`[data-routing-prompt]` 置 `aria-invalid="true"`、`[data-routing-error]` 可见）；选中 `Kind = evolution` 后占位切为 `routing.rule.promptOptional`；模型输入 `--evil-flag` 点保存被拦截（`[data-routing-target-model]` 置 `aria-invalid="true"`，防 CLI 参数注入） | 全同左 |
| C6 | 平台联动模型 Combobox 与自定义 ID 保存：目标平台切至 `codex`，聚焦 `[data-routing-target-model]` 后 `[data-routing-model-menu]` 仅列出 `codex` 上报模型（含 `gpt-5.3-codex`，不含 `claude-opus-4-6`）；输入自定义网关 ID `gateway/qwen-3-max` 呈现自定义选项，点选并保存后 `rev` 自增（`128 → 129`）、脏态清零、错误隐藏 | 全同左 |
| C7 | 排序 / 删除 / 空态 / 撤销：点击 `[data-routing-move-up]` 重排并重算 `#1..#N`；删空全部规则显示 `[data-routing-empty]`；点击 `[data-routing-discard]` 完整恢复上次保存的规则列表 | 全同左 |
| C8 | 语言切换 `en → zh`：`路由规则`、`默认兜底`、`保存路由规则`、`antigravity` 的 `—` 悬停提示均同步重述为中文 | 全同左 |
| C9 | 键盘交互：聚焦模型输入展开 `[data-routing-model-menu]` 后按 `Escape` 立即收起 | 全同左 |

---

## 4. 视觉规格（Quiet Precision · 零新令牌）

- **页头分段切换**：直接复用 `.tabs.tabs-box.td-tabs` + `.tab.td-tab[aria-pressed="true"]`（B02/B27 同款），与标题水平对齐，≤760px 自动折至标题下方（`margin-left: 0`）。
- **平台可用模型状态条**：4 列等宽网格（`repeat(4, minmax(0, 1fr))`，≤980px 折为 2×2，≤520px 折为单列），发丝线 `--color-td-line`、无阴影；在线格用 `--color-td-surface`，离线/未上报格退为 `--color-td-sunken` 并将模型数渲染为 `.td-st-missing` em dash `—`。
- **有序规则账本**：单盒承装（`--color-td-surface` + `1px solid var(--color-td-line)` + `var(--r-md)`），行间发丝线分隔；禁用态 `[data-routing-rule-enabled="false"]` 将序号、胶囊与行体统一降不透明度至 `0.55`（开关与排序/删行按钮保持满对比度可操作）。
- **粗筛胶囊**：`<details class="dropdown td-routing-capsule" data-dismiss-on-outside>`，未限定时用 `--color-td-sunken` + `--color-td-ink-2`，已限定（`data-routing-scoped="true"`）切换为 `--color-td-accent` on `--color-td-accent-soft`。
- **规则主体**：≥981px 两列 `minmax(0, 1.55fr) minmax(260px, 1fr)`（左自然语言 `<textarea>`，右 `112px` 平台下拉 + 自适应等宽模型 Combobox）；≤980px 上下堆叠；≤760px 目标区内平台与模型再折为单列，保证 430px 下零横向溢出。
- **B16 路由溯源徽标**：`.td-st-route`（页内 `<style>` 与 `.td-st-chip` 同居），仅读 `--color-td-accent` / `--color-td-accent-soft` / `--color-td-line` / `--r-full`，与运行时模型 `.td-st-chip` 视觉层级区分清晰。

---

## 5. 演示数据（固定值，可复现）

### 5.1 平台可用模型快照

| 平台 | `available` | 上报模型数 | 模型清单（`source`） |
|---|---|---|---|
| `claude` | `true` | `4` | `claude-opus-4-6`, `claude-sonnet-4-6`, `claude-haiku-4-5`, `opusplan`（`config · builtin · observed`） |
| `codex` | `true` | `3` | `gpt-5.3-codex`, `gpt-5.2-codex`, `gpt-5.1-codex-mini`（`cli_probe`） |
| `pi` | `true` | `3` | `claude-sonnet-4-6`, `gemini-2.5-pro`, `deepseek-r1`（`cli_probe`） |
| `antigravity` | `false` | `—`（绝不补 `0`） | 未上报（`title`：`routing.platforms.unavailable`） |

### 5.2 规则账本初始示范

| 序号 | `id` | 启用 | Roles | Kinds | 自然语言条件 | 目标平台 | 目标模型 | 示范意图 |
|---|---|---|---|---|---|---|---|---|
| `#1` | `rule_01` | `true` | `[]` | `["review"]` | `""`（可选占位） | `codex` | `gpt-5.3-codex` | 纯 Kind 0ms 直中规则 |
| `#2` | `rule_02` | `true` | `["linus"]` | `["task"]` | SQLite 触发器/并发锁/状态机不变量/跨模块架构 | `claude` | `claude-opus-4-6` | Role + Kind + 语义复杂度混合规则 |
| `#3` | `rule_03` | `false` | `[]` | `[]` | 常规样式/文案/i18n 微调 | `auto` | `claude-sonnet-4-6` | 纯自然语言 + `auto` 平台 + 暂停态视觉 |

---

## 6. 机检与帧证据

| 腿 | 命令 | 结果 |
|---|---|---|
| A/B/C 真浏览器全量机检（17 组断言 + 20 矩阵 + JS-off 5 档） | `node .meerkat/TP-0747/verify/verify-llm-routing.mjs "$(pwd)"`（工作区脚本，不进仓） | **17/17 全绿**；`console.error` = 0、`pageerror` = 0、0 水平溢出 |
| B16 会话遥测回归腿 | `node web/scripts/session-telemetry-prototype.mjs` | **通过** |
| 令牌守恒与纯净性 | `:root` 属性集合比对 + CSS 颜色字面量扫描 + `app.js` 纯净扫描 | `:root` 142 → 142（+0/−0），0 颜色字面量，0 违规 |
| 契约与 i18n 回归套件 | `node --test test/web/blocks.contract.test.mjs test/web/i18n.catalogue.test.mjs test/web/i18n.parity.test.mjs test/web/blocks.bundle.test.mjs test/design/mark-geometry.test.mjs` | **115/115 通过** |
| 帧证据（进仓，6 帧，经截图自检复审） | `design/assets/llm-routing/` | `01-routing-rules-1512-light-en.png` · `02-routing-rules-1512-dark-zh.png` · `03-routing-rules-980-light-en.png` · `04-routing-rules-760-light-zh.png` · `05-routing-rules-430-dark-en.png` · `06-drawer-session-routing-1512.png` |

**截图自检记录**：首轮截图在点击主题切换后 0ms 抓拍，暴露了 `--dur-panel` 过渡期导致深色截图抓到半明半暗过渡帧的问题；已为验证脚本补充 350ms 过渡等待并增加深色令牌计算值硬断言（`body` `rgb(15, 20, 23)`、输入框 `rgb(22, 27, 30)`），二轮抓拍复审全部清晰准确。

---

## 7. 被否决备选（≥5 条）

1. **在 B03 侧栏新增一级导航项「Routing」** — 否：违反 ADR 0055 D4，稀释侧栏五项核心导航，割裂角色名册/运行态与路由配置的高内聚关系。
2. **塞入 B19 Access & token 弹窗** — 否：B19 是窄抽屉/弹窗且受 loopback-only 凭证面语义约束，无法容纳多条规则的对照排序与平台模型目录。
3. **行内平铺全部 6 个 Role + 3 个 Kind 切换按钮** — 否：3 条规则即产生 27 个按钮，视觉噪音过高且在 760px/430px 严重折行；多选胶囊在静止时仅占 2 枚胶囊，且 `<details>` 在 JS-off 下原生可读。
4. **表格摘要 + 弹窗编辑单条规则** — 否：割裂自上而下优先级对照视角，且与整表原子 `PUT /api/v1/llm-routing` 草稿保存交互不一致。
5. **用原生 `<datalist>` 替代自定义 Combobox** — 否：各浏览器对 `<datalist>` 的暗色主题样式与平台副标渲染不可控；复用 `.td-combo-menu` 可同时展示模型 ID、所属平台与「使用自定义模型 ID」提示。
6. **未上报平台显示 `0 models`** — 否：违背 P2/B28 的诚实遥测红线（缺数据不得补 `0`，必须渲染 `—` + `title` 说明）。

---

## 8. 红线与 P3（`TP-0750`）移交清单

| # | 红线 / 移交动作 |
|---|---|
| R1 | B28 页签单一真相为 `[data-agents-view]` 的 `data-agents-active-tab="overview \| routing"`；B02 保持 2 值、B03 保持 5 项。 |
| R2 | 不可用/未上报平台永远渲染 em dash `—` + `title`，绝不以 `0` 兜底。 |
| R3 | 规则校验镜像 SQLite 约束：Role/Kind/Label 粗筛与自然语言条件四选一至少填一；`target_model` 须匹配 `^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$`（禁止 `-` 开头）。 |
| R4 | B16 路由溯源徽标与运行时实报模型严格区分，且不得破坏既有四行 `dl` 与 `session-telemetry-prototype.mjs` 断言（closed 行不含 `+`，partial 行不含裸 `0`）。 |
| R5 | 零新颜色令牌、零颜色字面量；断言只用 `data-*` 钩子与属性，禁 class 锚、禁行号。 |
| P3-1 | **`TP-0750` 必做（契约迁移）**：Web 编辑器与 B16 溯源落地后，将本文件与 `test/web/blocks.contract.mjs` `B28`/`B16` `manual` 规则中登记的 `data-agents-tabs` / `data-agents-tab` / `data-routing-*` / `data-session-routing` 迁入 `required`/`states`，并保留 `blocks.bundle.test.mjs` 全绿。 |
| P3-2 | **`TP-0750` 必做（i18n 同步）**：从 `test/web/i18n.catalogue.test.mjs` 的 `PROTOTYPE_ONLY_KEYS` 中摘除本轮 38 个键，同步拷入 `test/web/i18n.catalogue.mjs` 与 `web/src/i18n/catalogue.mjs`，保持 `i18n.catalogue.test.mjs` 与 `i18n.parity.test.mjs` 全绿。 |
| P3-3 | **`TP-0750` 必做（浏览器腿）**：在 `test/web/blocks.dom.test.mjs` 新增对应浏览器腿（不新建第二个浏览器测试文件，遵守 `AGENTS.md` 单浏览器文件规矩）。 |

---

## 9. P4 空态一键初始化补充契约（`TP-0751`）

- **四态流转（Quiet Precision · 零新令牌）**：当 `llm_routing_rules` 为空时，`[data-routing-empty]` 承载 `data-routing-bootstrap-state="idle | pending | failed"`：
  - `idle`：展示空态说明 + `routing.bootstrap.hint` + `[data-routing-empty-actions]`（主按钮 `[data-routing-bootstrap]` 一键初始化 + 次按钮 `[data-routing-empty-add]` 手动添加）。
  - `pending`：隐藏操作行，展示 `[data-routing-bootstrap-pending]`（复用 `.td-presence[data-presence="running"]` 进度提示 + 超 30s 提示 `[data-routing-bootstrap-slow]` + 随时可点的 `[data-routing-bootstrap-cancel]` 取消按钮）；刷新页面经 `GET /api/v1/llm-routing` 的 `bootstrap` 字段完整保持 `pending` 态。
  - `completed`：Supervisor 完成并广播 SSE `llm_routing.updated` 后，Store 静默刷新规则列表并弹出 `routing.bootstrap.completedToast` Toast，`[data-routing-empty]` 自动隐藏，`[data-routing-rules]` 实时渲染生成的有序规则。
  - `failed`：内联展示 `[data-routing-bootstrap-error]`（`role="alert"`，文本插值 `[data-routing-bootstrap-error-detail]` 显示 `last_error`），主按钮文案切为 `routing.bootstrap.retry` 支持一键重试，同时保留 `[data-routing-empty-add]` 手动回退。
- **令牌守恒**：新增样式仅复用既有 `--color-td-ink` / `--color-td-ink-2` / `--color-td-line` / `--color-td-sunken` / `--color-td-danger` / `--r-sm`，`:root` 令牌零新增、零颜色字面量。
- **i18n 锁步**：新增 11 个 `routing.bootstrap.*` 键同步落入 `design/prototype/app.js`、`test/web/i18n.catalogue.mjs` 与 `web/src/i18n/catalogue.mjs`（`410 → 421` 键，en/zh 1:1 同序、`%s` 同数）。

---

## 10. 可选标签粗筛胶囊补充契约（`TP-0816`）

- **位置与风格复用**：在每条规则顶栏 `[data-routing-kinds]` 后紧邻新增同风格多选胶囊 `[data-routing-labels]`（`<details class="dropdown td-routing-capsule" data-routing-labels :data-routing-values :data-routing-scoped data-dismiss-on-outside>`），复用 `.td-routing-capsule-btn`、`formatCapsuleSummary`（默认 `All labels` / `全部标签`，多选渲染 `first +N`）、12×12px `svg.td-icon-xs` 箭头与 `.td-details-menu.td-routing-capsule-panel`。
- **候选来源与空态**：`deriveRoutingLabelOptions` 合并 `board.labels`、已加载任务卡标签与当前草稿规则的 `matchLabels`（大小写不敏感去重、排序）；无可用标签时在下拉内渲染 `[data-routing-labels-empty]`（`routing.rule.noLabels`）。
- **四选一校验与动态占位**：角色、任务类型、标签三项均为可选项（默认 `[]`）；任选其一（含纯标签规则）即把 `[data-routing-prompt]` 占位切为 `routing.rule.promptOptional`，四项皆空时拒绝保存并提示 `routing.draft.invalidCondition`。
- **i18n 与契约守恒**：新增 3 个实现侧键（`routing.rule.labelsLabel`、`routing.rule.allLabels`、`routing.rule.noLabels`）落入 `web/src/i18n/extra.mjs`，并同步更新 `routing.rules.subtitle`、`routing.rule.promptOptional`、`routing.rule.promptRequired` 与 `routing.draft.invalidCondition` 的四选一文案（en/zh 锁步）。由 `test/web/llm-routing.test.mjs`、`test/web/ui-primitives.test.mjs` 与 `web/scripts/llm-routing-dom.mjs`（`test/web/blocks.dom.test.mjs`）机检守卫。
