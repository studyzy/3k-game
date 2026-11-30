# AI Agent 高手化：引擎算账、模型定策

日期：2026-11-30
范围：战场 Agent（`agent.ts` / `tools.ts` / `war/AI/*`）与白兵战 Agent（`battle-agent.ts` / `battle-plan.ts` / `battle/AI/*`）。
不含：内政 AI、单挑 AI、白兵战布阵选择（布阵在 `battle_decide_formation` 同步决定，异步 LLM 赶不上，另立待办）。

## 1. 目标

让「大模型」难度的敌方 AI 达到高级玩家水平：会算账、不犯低级错、有跨回合的战略连贯性。
「变强」必须可度量：用 P0 的基线指标和固定局面回归说话，不凭感觉。

## 2. 现状诊断（读码结论）

### 2.1 战场 Agent

| # | 问题 | 证据 |
|---|---|---|
| W1 | 寻路交给模型：move 要求逐格 path，模型不会网格寻路，常撞墙/停错格 | `tools.ts:446-471`，11-26 设计文档实测案例 |
| W2 | 白兵战没有预估：只有用计预估，「打不打」靠模型心算战力公式 | `tools.ts:268`；引擎已有公式 `War_AI_Battle.gd:23` |
| W3 | 跨回合失忆：每回合新会话，只回喂上回合最后一句 reasoning | `agent.ts:416-422`、`session.ts:401` |
| W4 | 提示词要求做做不到的事：「记住第 1 天敌方兵力」「60% 触发推进」 | `agent.ts:61`、`agent.ts:200` |
| W5 | 提示词约 6500 字，规则字典占大半，规则互相打补丁（0.4 节调和两条铁律） | `agent.ts:37-352` |
| W6 | 可得信息没给：城门耐久引擎可读，提示词却说「看不到，别猜」 | `clCity.gd:216 get_door_hp`、`agent.ts:58` |

### 2.2 白兵战 Agent

| # | 问题 | 证据 |
|---|---|---|
| B1 | 快照每兵种只给「离敌主将最近」一个坐标，看不到阵型与各单位血量 | `BattleProjection.gd:84-121` |
| B2 | 墙钟 3 秒一拍 + LLM 数秒延迟，命令落地时引擎已走过数个行动轮 | `BattleAgent.gd:5`、`Battle_Auto_Run.gd:173` |
| B3 | 计策靠异步排队到「安全点」，常过期/被拒，状态机复杂 | `BattleAgent.gd:354-493`（TTL 8s、多重守卫） |
| B4 | LLM 被当成微操器用：既慢又不比规则准 | 架构层面 |
| B5 | 「包围」命令未开放，语义未确认 | `battle_change_state.gd:3`、`BattleProjection.gd:107-109` |

## 3. 设计原则

1. **引擎算账，模型定策**：寻路、可达、威胁、胜负预估、资源账一律由 Godot 用引擎真值算好；模型只在「已算好的选项」上做取舍。
2. **规则兜底不变**：服务不可用/超时/非法输出仍静默回退本地规则 AI（AGENTS.md `3.4）。
3. **只读路径零副作用**：任何预估不得改战局状态；需要调用会写字段的引擎方法时先存后还。
4. **两侧契约成对修改**：每个新字段/工具同时改 `validate.ts`（或对应校验器）、Godot 侧、契约测试。
5. **增量不推翻**：保留现有 `move(path)`、v2 快照解析作兼容，新路径稳定后再删。

## 4. P0：评估基线（先做）

没有度量就无法判断改动是变强还是变弱。

### 4.1 Trace 落盘

- `trace.ts`：`finish()` 时把整条 DecisionTrace 追加写入 `<K3G_TRACE_DIR>/YYYY-MM-DD.jsonl`（默认 `agent-service/data/traces/`，加入 `.gitignore`；mock/stub 模式不写）。
- 写盘失败只记日志，不影响主流程。

### 4.2 复盘报告脚本

`agent-service/scripts/trace-report.ts`（`npm run report -- <jsonl...>`），按 Agent 分别统计：

| 战场 | 白兵战 |
|---|---|
| 每回合动作数 / 只读调用数 / token / 耗时 | 每拍延迟、超时率、解析失败率 |
| 非法动作率（candidateHint 触发次数） | orders_rejected / tactic rejected 比例 |
| 移动「提前停下」率、「未移动」率 | 计策施放成功率、过期率 |
| 回合结束时剩余机动力（浪费） | 每场胜负、双方战损 |
| 回退本地 AI 的次数与原因 | 回退次数与原因 |

### 4.3 固定局面回归（opt-in，不进 `npm test`）

- `agent-service/eval/war/*.json`、`eval/battle/*.json`：从真实 trace 摘取的请求/快照 + 一组判定规则。
- 首批 6 个局面：守城主攻门判断、守方敌已破门、攻方开局（不冲门）、斩首机会（敌主将相邻可打）、粮尽边缘、白兵战主将残血。
- 判定用「必须/禁止」断言（如「守城局：回合结束时主攻门格上有我方有兵武将」「斩首局：首个动作是 attack 主将」），不比对具体动作序列。
- `npm run eval` 对真实 LLM 每局跑 N 次，输出通过率；改提示词/工具前后各跑一次对比。
- 战场局面需要执行动作才能推进：eval 用服务端 stub 执行器在 fixture 上做最小状态推演（落点、ap 扣减、只读工具返回 fixture 里预存的答案），只验证决策，不验证引擎结算。

## 5. P1：战场 Agent

### 5.1 `move_to`：引擎寻路的移动工具（修 W1）

- 新动作工具 `move_to(actor, to:[x,y], reasoning)`。
- Godot：`map.aStar.update_map_for_actor(wa)` → `get_path(wa.position, to)`；路线中若出现非正交相邻的一步，拆成两步正交（取可进入且更便宜的一条）；按 `_estimate_step_ap` 累计截取「今天走得起」的最长前缀，交给现有 `_move_stepwise` 逐格执行。
- outcome 沿用现有文本，额外写明「全程 N 机，今天走到 X，剩余 M 机，约 K 天到」。
- 无路可达 → `ok=false`，outcome 说明原因，不移动、不回退本地 AI。
- `move(path)` 保留，描述改为「仅在需要特定路线（如绕开范围计策）时使用」。

### 5.2 `estimate_attack`：白兵战预估（修 W2）

- 新只读工具 `estimate_attack(actor, target)`，走现有 ask 通道（`kind: "estimate_attack"`）。
- Godot 新文件 `war/AI/AttackProjection.gd`，返回一句话摘要 + 结构化字段：
  - 能否攻击、攻击机动力（`iwa.get_attack_ap`）；
  - 开战地形（取 target 所在格，与 `clBattleFight.get_terrian` 同口径）、城门耐久、守方是否被强制转弓/锁阵；
  - 双方兵力、体力、武、统、士气期望、战术值、战力（`War_AI_Battle.gd:23` 公式）、战力比；
  - 结论档位：碾压（≥2）/ 优势（≥1.3）/ 均势 / 劣势（≤0.77）/ 危险（≤0.5）。
- `War_Actor.battle_init(true)` 会改写 `battle_morale / battle_courage / battle_lead / battle_power / battle_tactic_point` 等字段并追加 `bf.battle_log`：调用前保存双方这些字段与 battle_log 长度，调用后恢复。

### 5.3 战况简报（修 W4/W6，降低心算需求）

- `TurnRequest` 新增可选字段 `briefing`，由新文件 `war/AI/WarBriefing.gd` 生成，`validate.ts` 校验为对象。
- 内容（全部引擎真值）：
  - `forces`：双方当前总兵力、开场总兵力、比值。开场值在本场战争首次投影时写入 war fight env（键 `AI.开场兵力.<wvId>`），之后只读。
  - `supply`：双方粮草、每日消耗（Σ兵力/250）、可支撑天数；剩余天数。
  - `doors`：每个城门 `{pos, hp, occupant}`；太守府 `{pos, occupant}`。
  - `threats`：每个敌将下一轮（按 ap_max、忽略阻挡）能攻击到的我方武将、能到达的城门/太守府。
  - `reach`：我方每个可动武将今天能到达的关键格（城门、太守府相邻格）及所需机动力。
- 性能：A* 次数 ≈ 敌将数 ×（门数 + 我方武将数）+ 我方武将数 × 关键格数；单次投影预算 200ms，超出时每个武将只算最近的 3 个目标。
- 简报放在开场消息动态段，静态段（身份 + 地图）不变，保持前缀缓存命中。

### 5.4 跨回合战役记忆（修 W3）

- 新增 `campaign_key`（Godot 生成：`<攻方vstate>-<目标城>-<开战年月日>`），唯一标识一场战争；`validate.ts` 校验为字符串。
- `end` 工具新增可选参数 `campaign: {mode, plan, assignments, notes}`（总长 ≤ 600 字，服务端截断）。
- 服务端新增 `CampaignStore`（内存 + TTL，键 = campaign_key + controlled_vstate_id），下回合开场消息附「你上回合定下的战役计划」。旧 `sessionStore` 的 intent/last_action 保留。
- 记忆只存模型自己的计划；客观数据（开场兵力等）一律由简报提供，不让模型记数字。

### 5.5 提示词重写为「打法手册」（修 W5）

- 目标 ≤ 2500 汉字，结构：
  1. 身份与胜负条件（精简）；
  2. 每回合流程：读简报与战役计划 → 定/改模式 → 给每个武将分配任务 → 执行 → `end` 时写 campaign；
  3. 攻方手册、守方手册、野战手册（各 5~8 条高手打法，含「何时推进/何时收缩」的量化触发，触发量全部来自简报字段）；
  4. 计策要点（只留选择原则，数值交给 estimate_stratagem）；
  5. 禁忌清单（从 P0 trace 总结的高频错误）。
- 规则字典（行军消耗表、命中公式等）移入对应工具描述或简报，不再常驻系统提示词。
- `test/turn.test.ts`、`test/trace.test.ts` 的提示词锚点断言同步改写（保留首段「战场指挥官」）。

## 6. P2：白兵战 Agent 分层控制

### 6.1 架构

```
LLM（低频，事件驱动）          Godot 规则执行层（每个 AI 行动轮）
  BattleIntent  ────────────▶  BattleIntentExecutor.gd
  {stance, base_orders,          · 按 triggers 顺序求值
   triggers, tactics,            · bf.set_unit_state 落命令
   memory, reasoning}            · 条件满足时同步发计策（before_AI_tactic）
                                 · 无意图 / 已回退 = 现有 AI_Control
```

### 6.2 快照 v3（修 B1）

- `battle_version: 3`，新增：
  - `units_detail`：双方每个单位 `{type, x, y, hp, order}`；
  - 双方 `morale / courage / lead / power / hp / tactic_point`；
  - `grid`：战场宽高与障碍格（只在 `/open` 下发一次）；
  - `engine_turn` 与 `events`（本次请求的触发原因，见 6.4）。
- v2 字段保留，`battle-plan.ts` 同时接受 v2/v3。

### 6.3 作战意图（修 B4）

```json
{
  "stance": "强攻|稳守|斩首|保将",
  "base_orders": {"弓": "待机", "步": "前进"},
  "triggers": [
    {"when": {"kind": "my_main_hp_below", "value": 40}, "orders": {"将": "后退"}},
    {"when": {"kind": "enemy_main_order", "value": "后退"}, "tactic": "咒缚"}
  ],
  "tactics": [{"tactic": "强弩", "when": {"kind": "enemy_main_in_shoot_range"}}],
  "memory": "≤120 字",
  "reasoning": "≤200 字"
}
```

- `when.kind` 为固定枚举（首批）：`my_main_hp_below`、`enemy_main_hp_below`、`soldier_ratio_below`、`soldier_ratio_above`、`enemy_main_order`、`enemy_main_in_shoot_range`、`enemy_adjacent_main`、`turn_at_least`。服务端 `battle-plan.ts` 校验，未知 kind 丢弃并记入 rejected。
- triggers ≤ 6 条，tactics ≤ 3 条；计策名必须在 `legal_tactics`。

### 6.4 执行层与请求节奏（修 B2/B3）

- `Battle_Auto_Run.gd:271` 的 managed 分支改为调用 `BattleIntentExecutor.apply(wa)`：按意图求值后 `bf.set_unit_state`；计策在 step 7 同步走 `before_AI_tactic`，与规则 AI 同一路径，删除 BattleAgent 的异步计策队列（TTL、安全点、验算块）。
- 硬护栏（不受意图影响）：太守府守方主将不后退；主将被贴脸且体力 < 25 时不前进；计策 cost/可用性用引擎真值复核。
- 请求时机（取代墙钟 3 秒）：开场一次；之后在以下事件发生、距上次请求 ≥ 2 秒且无在途请求时请求：每 3 个引擎回合、主将体力跨档（75/50/25）、兵力比跨 0.5/1/2、敌方开战术或 buff 变化、敌方任一兵种命令变化（含玩家暂停改命令）、单挑返回。暂停期间不请求。
- 意图到达前（开场），执行层走 `AI_Control.think_about_order`。
- 超时与失败阈值沿用（单次 20s/25s，连续 3 次失败回退）。

### 6.5 「包围」命令（B5，先调研）

已知：包围态的将/骑不射不投（`IUnitLogic.gd:73/225`），近身时把敌将当障碍跳过（`Battle_Unit.gd:506`）。P2 实施前读完移动与攻击相关代码，确认真实战术价值后再决定是否加入命令枚举。

## 7. P3：调参

用 P0 的 eval 与 trace 报告迭代：简报档位阈值、意图触发条件、手册条目、事件节奏。每轮改动的前后对比数据记入本文末「调参记录」。

## 8. 契约变更清单

| 变更 | 服务端 | Godot | 测试 |
|---|---|---|---|
| `move_to` 动作 | `tools.ts`、`ACT_TOOL_NAMES`、`validate.ts` | `War_AI_behavior_llm.gd` `_execute/_describe` | `gdscript-contract`、`turn.test` |
| `estimate_attack` ask | `tools.ts`、`READ_TOOL_NAMES`、`session.ts` ask 类型 | `_answer_asks` 新 kind、`AttackProjection.gd` | `gdscript-contract`、`godot3-parse` |
| `briefing` 字段 | `types.ts`、`validate.ts`、`buildUserMessage` | `WarBriefing.gd`、`StateProjection.build` | `validate.test`、`scenarios.test` |
| `campaign_key` + `end.campaign` | `types.ts`、`validate.ts`、`CampaignStore` | `StateProjection.build` | `session.test`、`turn.test` |
| 快照 v3 | `types.ts`、`battle-plan.ts` | `BattleProjection.gd` | `battle-plan.test`、`battle-gdscript.test` |
| BattleIntent | `battle-plan.ts`、`battle-agent.ts` | `BattleIntentExecutor.gd`、`BattleAgent.gd`、`Battle_Auto_Run.gd` | `battle.test`、`battle-gdscript.test` |
| trace 落盘 | `trace.ts`、`config.ts` | — | `trace.test` |

## 9. 风险

- **token 上涨**：简报 + 战役记忆增大开场消息；提示词瘦身对冲，P0 报告监控每回合 token。
- **A* 开销**：简报单次 200ms 预算，超出降级。
- **意图 DSL 表达力不足**：首批枚举覆盖常见战术，P3 按 trace 再扩。
- **改动 Battle_Auto_Run**：只改 managed 分支，非大模型难度零影响；契约 harness 覆盖。

## 10. 实施顺序

P0（trace 落盘 → 报告 → eval 框架与 6 个局面）→ P1（5.1 → 5.2 → 5.3 → 5.4 → 5.5，每步跑 eval）→ P2（6.5 调研 → 6.2 → 6.3 → 6.4）→ P3。

## 调参记录

（P3 起填写）
