# LLM 路由规则（LLM Routing Rules）· 产品与技术设计规格

- **状态**：已冻结方向（standalone，无卡；已确认 D1–D4，2026-12-10）
- **关联记录**：`README.md` § Roadmap · `docs/adr/0052-three-layer-actor-platform-model-decoupling.md` · `docs/adr/0054-adapter-capabilities-fail-closed-contract.md` · `docs/adr/0055-llm-routing-rules.md`
- **下游交付形态**：1 个父 Epic + 4 张独立可合入 `dev` 的垂直切片子卡（`P0` 原型与保真契约 → `P1` 存储与 API/CLI 契约 → `P2` CLI 模型探测、主 Agent 语义路由与四大 Adapter 注入 → `P3` Web 编辑器与浏览器验收）

---

## 1 · 问题与产品定位

### 1.1 核心场景（Jobs-to-be-Done）

在多角色、多 Agent 平台（`claude`、`codex`、`pi`、`antigravity`）并存的研发团队看板中，不同卡片对底层推理模型的能力与成本诉求显著不同：

- **结构确定性分流**：例如「所有独立代码评审卡（`Kind = review`）统一路由到 `codex` 高推理模型做异构交叉审查」；
- **任务语义复杂度分流**：例如「`Linus` 负责的卡片中，涉及 SQLite 触发器、并发锁排查、状态机不变量或跨模块架构设计的任务路由至旗舰模型（如 `claude-opus-4-6`），常规样式微调与文案国际化路由至均衡/高性价比模型（如 `claude-sonnet-4-6`）」；
- **平台异构模型发现**：四个 Agent CLI 支持的模型集合各异（且用户可能通过本地配置或网关接入自定义模型），需要由各平台 CLI 探测上报可用模型清单，供 Web UI 直接选择。

### 1.2 现行基线缺口

1. **派发器无模型感知**：`src/orchestrator/runners.mjs` 中的 `resolveRoleTarget()` 仅按 `effectiveKindOrder` 选择首个安装了该角色技能且 CLI 可用的 `actor_kind`。若规则要求使用仅次选平台（如 `codex`）支持的模型，而主平台（如 `claude`）也安装了同一角色技能，现有平台先行逻辑会误选主平台。
2. **四大常驻 Adapter 未注入目标模型**：`src/orchestrator/actor-kinds/{claude,codex,pi,antigravity}.mjs` 仅采集运行时回传的 `model` 遥测，尚未在开会话或恢复会话时注入请求的目标 `model`。
3. **跨进程边界隔离**：浏览器仅与 `taskd`（HTTP + SSE）通信，而 `taskd` 零外部依赖、零网络、不派生任何 Agent CLI；`src/orchestrator/` 仅通过 `taskctl` 访问看板。

### 1.3 Goals 与 Non-Goals

| 维度 | Goals（纳入范围） | Non-Goals（明确排除） |
|---|---|---|
| **规则表达** | 非必选 `Role` / `Kind` 硬过滤前置粗筛 + 自然语言描述（`condition_prompt`）交由 Supervisor 调用主 Agent 模型语义匹配 | 不构建复杂的多字段布尔表达式 DSL 编辑器 |
| **模型目录** | Supervisor 按 `actor_kind` 本地探测并经 `taskctl` 幂等同步可用模型至看板；UI Combobox 同时支持选择上报模型与手输网关自定义模型 ID | `taskd` 绝不发起公网请求拉取云端厂商模型目录，也不内置 LLM API 代理网关 |
| **连续性** | 同一 `delivery_round` 内恢复会话锁定首次决议的 `(actor_kind, requested_model)`；跨轮次 Rework 支持随规则变更切换平台/模型并回放有界 `transcript` | 不在单轮 Turn 执行中途热切换模型（Mid-turn steering 属独立 Roadmap 项） |
| **遥测诚实性** | 分离记录「路由请求模型（`requested_model`、`routing_rule_id`、`routing_reason`）」与「运行时实报模型（`model` / `models_json`）」 | 绝不伪造未上报平台的运行时 `model` 或 `cost_usd` |

---

## 2 · 已冻结方向决策（Frozen Decisions · 2026-12-10）

| 编号 | 决策项 | 已确认取值 | 理由 |
|---|---|---|---|
| **D1** | 规则输入形态 | **非必选 `Role` / `Kind` 硬过滤标签做前置粗筛 + 自然语言描述（`condition_prompt`）** | 既保留纯标签规则（如 `Kind = review`）0 ms 免 LLM 直中的高效率，又具备对任务正文语义与复杂度的完整表达力；数据库 `CHECK` 约束两者至少填一 |
| **D2** | 语义分类超时/异常行为 | **优雅降级（Fail-soft）** | 单次分类硬超时 `20s` 或格式异常时，回退至角色首选可用平台的 CLI 默认模型并记录 `routing_reason`，绝不因分类抖动阻塞看板派发 |
| **D3** | 路由分类器自身模型 | **复用主 Agent（`opts.actorKind`）的 CLI 默认模型** | 零额外配置项，单次零工具闭集 JSON 分类仅数百 Token |
| **D4** | UI 承载落点与写权限 | **嵌入 B28 `Agents` 视图（`Overview \| Routing rules`）**，`PUT /api/v1/llm-routing` 采用常规看板 Bearer Token 写鉴权 | 与角色名册、平台徽章、近 7 天运行观测高内聚同页；不增加 B03 一级导航项，也不受 B19 窄弹窗与 loopback-only 凭证面板限制 |

---

## 3 · 系统架构与五级派发决议流水线

### 3.1 跨层职责边界

- **`src/core/` & `src/server/`（`taskd`）**：在 `board.sqlite` 中存储各平台可用模型快照（`agent_kind_models`）与有序路由规则表（`llm_routing_rules`）；提供纯函数前置粗筛器、HTTP 读写端点与 SSE `llm_routing.updated` 广播。零子进程派生、零外部网络。
- **`src/cli/`（`taskctl`）**：提供 `taskctl llm models list|sync`、`taskctl llm rules list|set` 与本地诊断命令 `taskctl llm match <identifier>`。
- **`src/orchestrator/`（Supervisor）**：低频探测宿主已安装 CLI 的可用模型并经 `taskctl` 同步；在 `poll` / `patrol` 派发前执行五级路由决议，调用主 Agent 完成语义匹配，再以决议出的 `actor_kind` 认领卡片并向常驻 Adapter 注入 `requested_model`。
- **`web/`（Vue 3 前端）**：在 B28 `Agents` 视图内提供 `Overview | Routing rules` 切换、模型状态条与整表草稿保存编辑器，并在 B16 详情抽屉 `Sessions` 段展示路由命中溯源。

### 3.2 五级门控与短路求值（Minimizing Token & Latency Cost）

```mermaid
flowchart TD
  Start["就绪待认领卡片 Card + 目标 Role"] --> G1{"Gate 1: 启用规则数 == 0?"}
  G1 -->|"是"| Default["默认派发: (Carriers[0], model = null) · 0 LLM"]
  G1 -->|"否"| G2["Gate 2: 确认已通过本地项目映射、依赖就绪与项目并发槽位准入"]
  G2 --> G3["Gate 3: 0ms 代码级粗筛<br/>Carriers = Role.installedOn ∩ AvailableKinds (∩ assignee_kind)<br/>过滤 Role / Kind 不匹配或目标平台不在 Carriers 的规则"]
  G3 --> CheckEmpty{"剩余候选规则 == 0?"}
  CheckEmpty -->|"是"| Default
  CheckEmpty -->|"否"| CheckPure{"首条候选规则无 condition_prompt<br/>(纯 Role/Kind 规则)?"}
  CheckPure -->|"是"| PureHit["直接命中首条纯标签规则 · 0 LLM"]
  CheckPure -->|"否"| G4{"Gate 4: 命中 llm-routes.cache.json<br/>sha256(card_id, version, rules_digest)?"}
  G4 -->|"是"| CacheHit["复用缓存决议 · 0 LLM"]
  G4 -->|"否"| G5["Gate 5: 同 Tick 就绪卡片批量打包<br/>调用主 Agent (primaryKind) 零工具闭集 JSON 分类 (超时 20s)"]
  G5 --> Ok{"返回合法候选 rule_id?"}
  Ok -->|"命中 rule_id"| SemHit["查表映射 (actor_kind, target_model) + 写入缓存"]
  Ok -->|"返回 null"| Unmatched["落入截断纯标签规则或平台默认模型 + 写入缓存"]
  Ok -->|"超时 / 异常"| FailSoft["Fail-soft 优雅降级至默认平台/模型 (记录 fallback 原因)"]
```

1. **纯标签截断规则（Ceiling Truncation）**：若粗筛后保留的规则序列为 `[R1(含自然语言), R2(含自然语言), R3(纯 Role=Linus 无自然语言), R4(...)]`，则 `R4` 永远不可达，`R3` 成为确定性兜底——仅需将 `[R1, R2]` 送交主 Agent 判断，若均不匹配则确定性落入 `R3`。
2. **闭集防幻觉与防参数注入（Closed-set Selection Sandbox）**：
   - 分类调用在无项目代码树上下文的独立只读会话中运行，**禁用全部工具**（`--disallowedTools` / `--exclude-tools`）；
   - 输入 **Card Digest**（`identifier`, `project`, `kind`, `role`, `priority`, `labels`, `delivery_round`, `title`, 截断至 1500 字符的 `description` 与 `acceptance`）及有序候选规则 `[{ rule_id, rank, condition_prompt }]`；
   - 模型**只允许输出 JSON** `{"decisions":[{"card":"TP-0801","rule_id":"rule_01"|null,"reason":"..."}]}`，**绝不直接输出模型名称**；
   - Supervisor 校验 `rule_id` 属于本次候选集后，从 SQLite 已校验的规则记录中查表解出 `(target_actor_kind, target_model)`（若 `target_actor_kind === 'auto'`，按 `effectiveKindOrder` 选取首个在 `Carriers` 中且上报支持该 `target_model` 的平台；若为自定义网关模型名未出现在探测表中，则选 `Carriers[0]`）。

---

## 4 · 四大平台 CLI 模型探测与 Adapter 注入契约

### 4.1 探测与注入矩阵

| `actor_kind` | Supervisor 模型探测路径（超时 `5s`，按二进制版本/配置 `mtime` 缓存） | 离线/回退基线（`source` 字段） | 常驻 Adapter 会话注入点 |
|---|---|---|---|
| **`codex`** | `codex app-server --listen stdio://` `initialize` 后调用 JSON-RPC `model/list` | 解析 `<home>/.codex/config.toml` 默认 `model`（`config`） | `src/orchestrator/actor-kinds/codex.mjs`：`threadStartParams` / `threadResumeParams` 注入 `model` |
| **`antigravity`** | `agy acp --stdio` 轻量会话读取 `models.availableModels[]` 与 `currentModelId` | 未登录或超时保留上次快照并标记 `available=0` | `src/orchestrator/actor-kinds/antigravity.mjs`：`open` 成功后若 `currentModelId !== requestedModel` 调用 `session/set_model` |
| **`pi`** | 执行 `pi --list-models`（或 `--mode rpc` 查询可用模型）解析已配置模型 ID | 解析 `<home>/.pi` 或 `<home>/.agents` 配置（`config`） | `src/orchestrator/actor-kinds/pi.mjs`：`sessionArgs` 追加 `--model <id>` |
| **`claude`** | 读取 `<home>/.claude/settings.json` 默认模型，合并 `agent_sessions` 已观测到的 `claude-*` 模型（`observed`） | 内置官方稳定别名（`opus`, `sonnet`, `haiku`, `opusplan`；`builtin`） | `src/orchestrator/actor-kinds/claude.mjs`：`sessionArgs` 追加 `--model <id>` |

### 4.2 Resume 与 Rework 连续性

- **同轮次恢复（Same-round Resume）**：`awaiting` 答复后恢复或进程中断恢复时，直接读取 `sessions.state.json` 已锁定的 `(actorKind, requestedModel)`，不重跑语义路由，保证原生会话 ID 与上下文缓存连续。
- **跨轮次重做（Rework `round r -> r+1`）**：新轮次重新求值路由规则。若 `(actorKind, requestedModel)` 未变，`planWorkerCarry`（`src/orchestrator/worker-session.mjs`）复用原会话；若平台或请求模型改变，自动开启新会话并注入上一轮有界 `transcript` 回放，旧平台会话行因 `ux_sessions_natural(task_id, seg, owner_kind, owner)`（ADR 0052）独立保留不覆盖。

---

## 5 · 数据模型、API 与 CLI 契约

### 5.1 追加式迁移 `src/core/storage/migrations/0017_llm_routing.sql`

1. **`agent_kind_models`**：
   - 列：`actor_kind`、`model_id`、`display_name`、`is_default`、`source` (`'cli_probe' | 'config' | 'builtin' | 'observed'`)、`available` (`0 | 1`)、`updated_at`；主键 `(actor_kind, model_id)`。
   - 安全不变量：`CHECK (length(model_id) BETWEEN 1 AND 128 AND model_id NOT LIKE '-%')`。
2. **`llm_routing_rules`**：
   - 列：`id` (`PRIMARY KEY`)、`rank` (`INTEGER NOT NULL UNIQUE CHECK (rank >= 0)`)、`enabled` (`0 | 1`)、`name` (`<= 80`)、`match_roles_json` (`DEFAULT '[]'`)、`match_kinds_json` (`DEFAULT '[]'`)、`condition_prompt` (`<= 1000`)、`target_actor_kind` (`'auto' | 'claude' | 'codex' | 'pi' | 'antigravity'`)、`target_model` (`1..128`, `NOT LIKE '-%'`)、`created_at`、`updated_at`。
   - 非空条件不变量：`CHECK (length(trim(condition_prompt)) > 0 OR match_roles_json != '[]' OR match_kinds_json != '[]')`。
   - 数量上限触发器：`BEFORE INSERT` 校验总行数 `<= 64`，超出触发 `VALIDATION_FAILED`。
3. **`agent_sessions` 扩展列**：
   - `requested_model TEXT`、`routing_rule_id TEXT`、`routing_reason TEXT`（既有 `model` / `models_json` 维持纯运行时实报语义）。

### 5.2 HTTP & SSE 表面

- `GET /api/v1/llm-routing`：返回 `{ rules, models_by_kind, limits: { max_rules: 64, max_condition_chars: 1000 } }`。
- `PUT /api/v1/llm-routing`：整表原子保存 `{ rules }`（事务内重写连续 `rank 0..N-1`，广播 SSE `llm_routing.updated`）；常规看板 Bearer Token 写鉴权。
- `POST /api/v1/llm-routing/models`：供 `taskctl llm models sync` 幂等同步平台模型快照（广播 SSE `llm_routing.updated`）。

### 5.3 `taskctl` 命令表面

- `taskctl llm models list [--actor-kind <kind>] [--json]`
- `taskctl llm models sync --file <path|->`
- `taskctl llm rules list [--json]`
- `taskctl llm rules set --file <path|->`
- `taskctl llm match <identifier> [--actor-kind <kind>] [--json]`（本地诊断：输出粗筛过程、主 Agent 语义匹配命中规则、一句话理由及最终 `(actor_kind, model)`）

---

## 6 · UI 交互与视觉规格（B28 `Agents` 视图扩展 · Quiet Precision）

严格遵循 `design/DESIGN.md`：零新颜色 Token、1px 发丝线边框、无卡片阴影、单一强调色 `--color-td-accent`（`#0F7A73`）、序号与模型 ID 统一 `tabular-nums` 等宽字体、五档视口（`1512 / 1240 / 980 / 760 / 430`）× `en / zh` × `light / dark` 零水平溢出。

1. **页头分段切换（B28 Header Sub-switch）**
   - 在 `[data-agents-head]` 右侧放置双值分段切换 `[data-agents-tab="overview|routing"]`（默认 `overview`，URL 可携带 `?tab=routing`，不改动顶栏 B02 `board|list` 切换器与侧栏 B03 导航项计数）。
2. **平台可用模型状态条（`[data-routing-platforms]`）**
   - 四个平台格（`claude`、`codex`、`pi`、`antigravity`）：复用 `.td-agent-badge[data-agent-platform]`、在线状态点、已上报模型数（缺数据或未安装显示 `—` + `title` 说明，绝不补 `0`）。
3. **有序路由规则账本（`[data-routing-rules]`）**
   - 每行 `[data-routing-rule]`：
     - 序号 `#1`（mono）+ 启用开关 `.td-toggle[data-routing-enabled]`；
     - 可选前置粗筛胶囊：`[data-routing-roles]`（默认 `All roles`）+ `[data-routing-kinds]`（默认 `All kinds`：`task` / `review` / `evolution`）；
     - 自然语言条件输入 `[data-routing-prompt]`（已选 `Role` 或 `Kind` 时占位提示“可选补充自然语言特征”，未选时必填）；
     - 目标区：平台选择 `[data-routing-target-kind]`（`Auto` 或具体平台）+ 模型 Combobox `[data-routing-target-model]`（按平台过滤上报模型，允许手输合法自定义模型 ID）+ 上移/下移/删除图标按钮。
   - 底部固定只读兜底行 `[data-routing-default]`：说明未命中任何规则时回落至角色首选平台的 CLI 默认模型。
   - 底部操作栏：未保存草稿提示 + 单一主按钮 `[data-routing-save]`（与 B19 `AccessPanel` 交互一致）。
4. **抽屉会话段路由溯源（B16 `[data-session-telemetry]`）**
   - 保持既有四行 `dl` 结构不变；当会话携带 `requested_model` 或 `routing_rule_id` 时，在 `dd[data-session-model]` 内以次级等宽标签/`title` 呈现路由来源与 `routing_reason`。

---

## 7 · 术语对照（Terminology）

完全沿用 `GLOSSARY.md` 与 `design/DESIGN.md` 既有词汇，仅登记以下受控概念：

| 术语 | 定义 | 禁用混用词 |
|---|---|---|
| **Routing rule**（路由规则） | `llm_routing_rules` 中的一条有序记录，由可选 `Role`/`Kind` 粗筛、自然语言 `condition_prompt` 与目标 `(actor_kind, model)` 组成 | policy, filter, prompt template |
| **Requested model**（请求模型） | 派发时由路由规则决议并注入 Adapter 的目标模型 ID（`agent_sessions.requested_model`），区别于运行时实报的 `model` | actual model, runtime model |
| **Model catalog**（模型目录） | Supervisor 探测各 `actor_kind` CLI 后同步至 `agent_kind_models` 的可用模型快照 | registry, provider store |

---

## 8 · 垂直切片交付计划与 Handoff

| 阶段子卡 | 角色 | 范围（单卡包含自身完整层改动、测试与文档，可独立落 `dev`） | 关键验证门禁 |
|---|---|---|---|
| **P0 · 设计与原型契约** | `Jobs` | `design/prototype/` B28 `Routing rules` 页签原型、`design/BLOCKS.md`、`design/fidelity-llm-routing.md`、中英 i18n 键（新选择器先登记至 prototype-only 排除清单，确保 `blocks.bundle` 在 P3 前常绿） | 五档视口 × `en/zh` × `light/dark` 零溢出、`i18n.parity`、`blocks.contract` |
| **P1 · 存储、粗筛域模型与 API/CLI 契约** | `Linus` | `0017_llm_routing.sql`、纯函数粗筛与参数校验（`src/core/domain/llm-routing.mjs`）、`/api/v1/llm-routing` + SSE、`taskctl llm models\|rules`、`api.snapshot.json` + `cli.snapshot.json` + `skills/meerkat-cli/references/cli.md` | `verify:migrations`、`contract.mjs`、`cli-contract.mjs`、`route-request.mjs`、`test/contract/**` |
| **P2 · CLI 模型探测、主 Agent 语义路由器与四大 Adapter 注入** | `Linus` | `src/orchestrator/model-catalog.mjs` 四平台探测同步、`src/orchestrator/semantic-router.mjs`（五级门控缓存 + 主 Agent 零工具闭集分类 + Fail-soft + `taskctl llm match`）、`claude`/`codex`/`pi`/`antigravity` 模型参数注入、Resume/Rework 连续性与 `requested_model` 遥测 | `test/orchestrator/**` 四平台桩测试、闭集防注入测试、超时 Fail-soft 与跨平台 Rework 测试 |
| **P3 · Web 路由编辑器与浏览器端到端验收** | `Linus` + `Turing` | `web/src/` B28 路由规则编辑器 + 模型 Combobox + B16 抽屉溯源 + SSE 同步、`blocks.contract.mjs` 选择器迁入 `required`、`test/web/blocks.dom.test.mjs` 新增浏览器腿 | `test/web/blocks.dom.test.mjs`、`enums.drift`、`npm run verify:docker` |

Outcome: Frozen product specification and ADR 0055 for LLM routing rules (optional Role/Kind 0 ms pre-filters + primary-agent closed-set natural-language routing + per-kind CLI model catalog).

## Handoff

- Design card: none — no card
- Validation brief: `design/specs/llm-routing-rules.md` §6 & §8 (`prototype: deferred to P0 card`)
- Spec / Prototype / PRD: `design/specs/llm-routing-rules.md`; `none — P0 prototype card`; `none — specification self-contained in design/specs/llm-routing-rules.md`
- Prototype card / verdict / commit: `none — no card`; `provisional`; `none — pending commit confirmation`
- Glossary / Product ADRs: `GLOSSARY.md` (unchanged); `docs/adr/0055-llm-routing-rules.md`
- Acceptance source: `design/specs/llm-routing-rules.md` §3–§6 & §8 (`P0–P3` vertical slice gates)
- Delivery shape: epic with children: `P0 UI prototype & fidelity contract`; `P1 SQLite migration, domain pre-filter & HTTP/SSE/CLI contracts`; `P2 CLI model discovery, primary-agent semantic router & 4-adapter model injection`; `P3 Web routing editor, drawer provenance & DOM browser verification`
- Downstream cards: `none — director or human creates on confirmation`
- Proposed implementation / verification: the four `P0–P3` child scopes above
- Open questions / leftovers: `none`
