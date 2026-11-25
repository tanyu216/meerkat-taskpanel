# 会话遥测设计轮：B16 Sessions 行 · TP-0415

> 需求：卡 `TP-0415` 的冻结验收——B16 样例补 Model / Tokens / Time / Skills 四行并覆盖
> running / closed / partial / no-telemetry 四种状态；原型 `MESSAGES`、两份 i18n 镜像、
> `BLOCKS.md` B16 与 `test/web/blocks.contract.mjs` 同轮同步；宿主浏览器腿覆盖四行、缺值
> `—`、多模型 `+N`、多技能 `+N` 与 partial 标记。
> 上游：会话遥测 plan（卡附件）§3.5、§8.1–§8.5、§11 P0、§13 #7。
> 分工：本轮写入面 `design/**` + i18n 数据镜像（`test/web/i18n.catalogue.mjs`、
> `web/src/i18n/catalogue.mjs`）+ `STALE_PROSE_COUNTS` 重测值 + 一条宿主浏览器腿；
> `web/src` 产品代码、存储/wire/CLI 不在此轮。
> 轮次：**Session telemetry 设计轮**（非 R 系列）。口径闭集（逐字使用）：`对齐` ·
> `缺` · `简化` · `自创` · `口径` · `缺失口径`。定位一律「文件:选择器」或「文件:符号」。

## 0. 结论摘要

- **① 一条轨迹，四条会话行。** B16 的样例不是四张页面，而是一张卡（TD-128）的会话轨迹：
  running / closed / partial / no-telemetry 是轨迹自身的四种数据状态，对应 plan §8.2 的表。
- **② 四行是定义列表。** 每条带遥测的会话行在 `[data-agent-session-id]` 之后挂
  `[data-session-telemetry]`，四行 Model / Tokens / Time / Skills，标签与值分座。
- **③ 缺值是 `—`，不是 `0`；未知带 `title`。** 缺值座位挂
  `data-i18n-title="drawer.session.notReported"`，0 只作为真实值出现。
- **④ 多模型与多技能都有上限出口。** 模型集是 primary + `+N`（全集在 `title`）；技能
  五个 chip + `+N`（全集与每个 chip 的来源/计数在 `title`）。partial read 仍算 read，
  可见标记 `read (partial)`，完整证据在 `title`。
- **⑤ 无遥测整条缺席。** 旧行/人工行不画空骨架：整条 `[data-session-telemetry]` 不存在。
- **⑥ 七个 hook 本轮只登记，不进 `required`。** `required` 会进入
  `implementationSelectors()`，而镜像内 `web/dist` 是构建出来的、`blocks.bundle` 腿要求
  这些属性名出现在 bundle 里；P0 不交付产品代码，所以加进 `required` 会让容器门变红。
  hook 面记录在 `design/BLOCKS.md` B16 与 B16 的 manual rule，P1 实现条时迁入 `required`。
- **⑦ 成本座位已移除（TP-0483，2026-11-26 人决定）。** Tokens 行只留 in / out / cached；
  `$x.xx est.` 与 `drawer.session.costEstimate` 从原型、三份 catalogue 与实现中删除，
  而采集、wire、CLI 与 DB 的 `cost_usd` 全部保留。本文件涉及成本的取值、键数与座位数
  已按移除后重测，历史记录保留并标注。

## 1. 产品决策

| 问题 | 取值 | 被拒方案与理由 |
|---|---|---|
| 四种状态怎么落 | 一张卡的**四条会话行** | 四张样例页：状态是数据，不是四个屏幕；一条轨迹本来就是一行一会话 |
| 遥测条的容器 | `dl[data-session-telemetry]`，四行 label/value | 自由文本行：读屏读不出「标签—值」配对；卡片网格：四行不是属性 |
| 缺值口径 | `—` + `title`，0 照写 | 缺值写 0：把「未上报」说成「用了零」；空串：不可见 |
| 模型身份 | 模型是徽章/集合，harness 是平台徽章 | 把 `owner_kind` 当模型：网关可把 claude 会话路由到非 Anthropic 模型（plan §3.4） |
| token 口径 | 四计数器分开，无总量标量 | 单一「total」：缓存读占真实样本 99%，总量会撒谎（plan §3.3） |
| 时长口径 | running 只给 active · since；closed 给 active · last turn · last active | 把 span 叫「工作时长」：含空闲/等回复时间 |
| 成本 | 不显示（TP-0483，2026-11-26 移除） | 客户端估价会被读成账单，而本机模型不在 CLI 价表；采集、wire、CLI 与 DB 的 `cost_usd` 仍保留 |
| 无遥测 | 整条缺席 | 空四行骨架：每张旧卡都挂一个「没有数据」的盒子 |

## 2. 原型契约

### 2.1 结构（`design/prototype/index.html`，TD-128 的 `[data-slot="agent-session"]`）

| 座位 | 本轮取值 |
|---|---|
| 会话行 | `[data-agent-session]` × 4（一条轨迹：running → closed → partial → no-telemetry） |
| 遥测条 | `dl[data-session-telemetry]`，三行带遥测的会话各一条 |
| Model 行 | `dt[data-i18n="drawer.session.model"]` + `dd[data-session-model]`；primary chip + `+1` |
| Tokens 行 | `dt[data-i18n="drawer.session.tokens"]` + `dd[data-session-tokens]`，三个可见计数器 in / out / cached（cache write 与来源只在 `title`），无成本座位 |
| Time 行 | `dt[data-i18n="drawer.session.duration"]` + `dd[data-session-duration]` |
| Skills 行 | `dt[data-i18n="drawer.session.skills"]` + `dd[data-session-skills]`，每技能一个 `[data-session-skill]`，证据在 `data-skill-sources` |

### 2.2 四种状态

| 状态 | 渲染 |
|---|---|
| running | 时长 `active · since`；`[data-agent-resume]` 仅此行的头部；`title` 写明 `last turn` 与轮数 |
| closed | 时长 `active · last turn · last active`（`time.hoursAgo` 复用相对时间）；最后快照保留 |
| partial | 已报字段照常，未报字段是 `—`，`title` = `drawer.session.notReported`；技能行整体 `—` |
| no-telemetry | 行仍在（平台徽章 + 会话 id），`[data-session-telemetry]` 不存在 |

多值：running 行两个模型 → `+1`；七个技能 → 五个 chip + `+2`；pdf 的 chip 文本
`read (partial)`，`title` 写 `read (partial) · main · 2026-11-24 19:02 · catalog`。

### 2.3 格式

`1.2k` / `187.8k` / `43.5M`；不显示费用（TP-0483）；时长 `<1m`、`4m`、`2h 14m`、`3d 4h`；
数值不按值着色；不计算总量标量（实现侧落在 `web/src/lib/session-telemetry.js`，本卡不写）。

## 3. 令牌与样式

`.td-st*` 规则只写在 `design/prototype/index.html` 的页内 `<style>`（与 `.td-dv-*`、
`.td-evo-*` 同一既有做法），**只读现有 token**：`--color-td-ink-2/3`、
`--color-td-line-strong`、`--color-td-surface`、`--r-full`、`--font-mono`。本节不新增
自定义属性、不写颜色字面量；`src/input.css` 与构建产物 `tw.css` 一字节未改（`tw.css` 是
构建输出，本树没有可复现的 tailwind 工具链）。实现卡负责把这几条规则搬进共享组件表。

## 4. i18n

`design/prototype/app.js` 的 `MESSAGES` 新增 21 个键 × 2 语言（plan §8.4 的 20 个 +
`drawer.session.durationLastActive`）：plan §8.1 的 closed 行需要「last active」标签，而
§8.4 的清单没有对应键，按 §8.1 补一个（en `last active` / zh `最后活跃`）。

- 原型 `MESSAGES`：en 339 / zh 339（逐键同序；TP-0483 移除 `drawer.session.costEstimate` 前为 340）。
- 交付目录：en 320 / zh 320（339 − 19 个 prototype-only 键）。
- `%s` 直方图：310 键无占位符、25 键一个、4 键两个；`drawer.session.modelsMore` = `+%s`。
- `data-i18n*` 座位：890（`data-i18n` 583 · `-arg` 195 · `-aria-label` 88 · `-title` 17 ·
  `-placeholder` 7；成本座位移除前为 894）。

## 5. 合同同步与已知边界

- `design/BLOCKS.md` B16 新增「Session telemetry strip」小节：四行表、四种状态、七个 hook。
- `test/web/blocks.contract.mjs` B16 新增一条 `manual` rule，逐字登记同一组 hook 与状态，
  并写明本轮**不**进 `required` 的理由。
- 七个 hook：`[data-session-telemetry]`、`[data-session-model]`、`[data-session-tokens]`、
  `[data-session-duration]`、`[data-session-skills]`、`[data-session-skill]`、
  `[data-skill-sources]`。
- **P1 必须做的事**：把七个 hook 迁入 B16 的 `required` 并落地实现条；否则 B16 的 `required`
  只描述到平台徽章一层。这是本设计轮的有意边界，不是遗漏。

## 6. 机检证据（宿主，2026-11-25）

| 检查 | 结果 |
|---|---|
| `node --test test/web/i18n.catalogue.test.mjs` | 15 tests / 0 fail；measured catalogue en 320 / zh 320（TP-0483 复测；原 321） |
| `node --test test/web/blocks.contract.test.mjs` | 44 tests / 0 fail；重测 890 座位 / 339 键 / README 339（TP-0483 复测；原 894 / 340 / 340） |
| `node --test test/web/*.test.mjs`（除 `blocks.dom`） | 612 tests / 0 fail |
| `node --test test/web/blocks.dom.test.mjs`（`web/dist` 已构建） | 3 legs / 0 fail；B16 腿 1.1 s |
| `node --test "test/web/**/*.test.mjs"`（全量，含 3 legs） | 615 tests / 0 fail / 0 skip |
| `node --test test/design/mark-geometry.test.mjs` | 45 tests / 0 fail |

浏览器腿（`web/scripts/session-telemetry-prototype.mjs`，由 `blocks.dom.test.mjs` 顺序调用）
打开原型 `file://`，点 TD-128、开抽屉、按 Sessions，断言：4 条会话行；3 条遥测条；每条
四行且标签顺序为 Model / Tokens / Time / Skills；running 行 `+1` 与五 chip `+2`；closed
行无 `+N` 且时长行含 last turn / last active；partial 行含 `—` 且 `—` 带 `title`、无 0；
partial read 的 chip `title` 含 `partial`；no-telemetry 行无 `[data-session-telemetry]`；
0 console error、0 page error。

几何与主题探针（同一宿主、同一原型）：1512 光/en、1512 光/zh、760·500·360 光/en，以及
1512·760·500·360 暗/zh，共 8 组读数——文档与三条遥测条均 0 横向溢出；暗色下标签色
`rgb(124,134,140)`、值色 `rgb(155,167,174)` 由 token 解析得出，无字面色值。截图自检
（EN/ZH 各一张）后修了一处：partial 行的未知成本由裸 `—` 改为 `— est.`，与 `$x.yy est.` 同形
（该成本座位已由 TP-0483 于 2026-11-26 整段移除）。

## 7. 局限与交接

- **截图未重拍。** `screenshots/03-drawer-agent.png` 仍是上一轮的抽屉截图；本轮的证据是
  可复跑的浏览器腿，不是一张会过期的 PNG。若产品要存档图，重拍属于截图工具链，不属于
  本卡。
- **未实现的座位**：`web/src` 没有遥测条（P1），所以 `blocks.bundle` 不要求新 hook；
  合同侧的 `required` 迁移见 §5。
- **等待下游**：P1（模型 + 时长 + 角色技能 + 条）、P2（Claude token）、P3（Codex/Pi
  token）、P4（全量 skill 证据）。本轮的样例是它们的结构 oracle。
