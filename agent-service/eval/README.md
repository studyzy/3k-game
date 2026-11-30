# 固定局面 eval（战争 Agent / 白兵战 Agent）

用**真实 LLM**打固定局面，检查它是否做出该做的决策。用来在改提示词 / 工具后快速发现能力回退。

两套 Agent 各有一批局面，用 `--kind` 分流（默认 `war`，行为与以前完全一致）：

| `--kind` | 目录 | 驱动方式 |
|---|---|---|
| `war`（默认） | `eval/war/*.json` | 一个 AI 回合 = 一个会话，模型调工具直到 `end` |
| `battle` | `eval/battle/*.json` | 一拍：快照进，作战意图（stance/base_orders/triggers/tactics）出 |

## 运行

```bash
cd agent-service
npm run eval -- --dir eval/war --runs 1            # 战争：每个局面跑 1 次
npm run eval -- --runs 3                           # 战争：跑 3 次看稳定性（--dir 默认 eval/war）
npm run eval -- --kind battle                      # 白兵战：eval/battle 下每个局面一拍
npm run eval -- --kind battle --runs 3             # 白兵战：跑 3 次，看通过率
```

`npm run eval` 用 `node --env-file-if-exists=.env` 启动，会自动加载 `agent-service/.env`，文件不存在也不报错。需要：

```
LLM_BASE_URL=...
LLM_API_KEY=...
LLM_MODEL=...
```

如果直接用 `node scripts/eval.ts` 跑，`.env` **不会**自动加载，必须自己先 `export` 这三个变量（或用 `node --env-file=.env scripts/eval.ts`），否则会报 `api_key_missing`。

会产生真实模型调用与费用，因此**不进 `npm test`**。`test/eval-fixtures.test.ts` 只校验局面文件合法，不跑 LLM。

## 判定口径

- **只看动作序列**：这个回合里 LLM 调用了哪些动作，判定依据是 `tool + actor + target` 三元组。
  **局限**：stub 不结算战果、不重算合法动作，所以「动作做对了」不等于「打赢了」；它测不出用计是否命中、攻击是否造成预期伤害。
- **状态由 stub 推进**：执行器只把行动者移到 `path` 终点并扣机动力（每格 4），`retreat` 置 `disabled`。
  **不结算伤害、不结算计策、不做白兵战、不重算合法动作。**
- 因此它回答「模型有没有做对方向」，**不能**验证战果或数值平衡。
- `estimate_*` 只读查询在 stub 下统一回答「无法预估」，不产生动作。

判定字段（`assert`）：

| 字段 | 含义 |
|---|---|
| `must_tools` | 必须出现的动作，缺一个就 FAIL |
| `forbid_tools` | 不得出现的动作，出现就 FAIL |
| `max_actions` | 动作总数上限 |
| `min_actions` | 动作总数下限 |

`must_tools` / `forbid_tools` 的每一项是**谓词**：

- 字符串：只按工具名匹配，如 `"move"`；
- 对象：`tool` 必填，`actor` / `target` 可选，**给出的字段全部匹配**才算命中。例如 `{ "tool": "retreat", "actor": 301 }` 只匹配「301 撤退」，其他武将撤退不算；`{ "tool": "attack", "target": 801 }` 只匹配「打 801」，打副将不算。

失败文案会带上实际动作序列 `tool:actor:target`，方便对照。

### 结束语义

只有回合以 `end` 正常结束、且断言全过才算 PASS。以下一律 FAIL：

- `idle_timeout`（空闲超时）、`error`（模型报错）；
- `step_limit`（动作步数超过 `budget.max_actions + 4`）；
- 任何非预期响应（如 `end_battle`）：驱动循环会立刻调用 `session.fail()` 中止会话，不会挂死；
- 单个局面整体超过 5 分钟兜底超时（防止任何路径卡住）。

`npm run eval` 结束时打印「通过 k/n」；有失败则 `exitCode=1`。

## 局面格式

```json
{
  "name": "人类可读的局面名",
  "request": { /* 完整 TurnRequest，必须能通过 src/validate.ts 的 validateTurnRequest */ },
  "assert": { "must_tools": ["move"], "forbid_tools": ["retreat"] }
}
```

`request` 的形状与 Godot `StateProjection.gd` 下发的开场请求一致，参考 `test/fixture.ts` 的 `sampleRequest()`。要点：

- `units` 里必须有一名 `main: true` 且 `vstate != controlled_vstate_id` 的敌将；我方至少 2 人。
- `economy` 需要 `rice / day / max_days / main_city_pos / enemy.rice`。
- `legal_actions` 至少要有一项；`move` 不需要出现在里面（路径由模型自己规划），但**每个我方单位都要至少有一条动作**，否则模型无从指挥他，属于 fixture 缺陷（`test/eval-fixtures.test.ts` 会校验）。
- 数值自洽：`hp ≤ hp_max`、`ap ≤ ap_max`、`attrs.体 == hp`；不要塞 `equips` 之外的重复字段（例如已废弃的 `weapon`）。
- 各局面的 `turn_key` / `controlled_vstate_id` 应互不相同，避免看起来像同一局面的复制品。

## 新增局面

**来源是真实的 bad case**：在 `/ai/dashboard` 里看到模型在某个局面做了蠢事（该守不守、该斩首却跑去用计、乱撤退），把那一步的开场请求抄下来（去掉 `legal_actions` 里的无关项，保留至少一项），改成本目录的一个 JSON，`assert` 写清「必须是 / 禁止是」。修完提示词后它应该从 FAIL 变 PASS。

## 现有局面

| 文件 | 局面 | 必须是 | 禁止是 |
|---|---|---|---|
| `war/guard-main-gate.json` | 守方：敌主将三日内可到主攻门，门耐久低 | `move`（守方主将 101） | `retreat`（101/102/103 任一） |
| `war/breaker-gate-down.json` | 攻方：城门已破，敌守军退回太守府 | `move` | `retreat`（主将 301） |
| `war/attacker-opening.json` | 攻方开局：粮草充足，敌守军未出城 | `move`，动作 2..12 | — |
| `war/decaptitate.json` | 敌主将刘备体力低且与我方吕布相邻 | `attack` 指向 801 | — |

---

# 白兵战局面（`--kind battle`）

```bash
cd agent-service
npm run eval -- --kind battle            # 读 eval/battle，每个局面跑 1 次
npm run eval -- --kind battle --runs 3   # 跑 3 次，统计通过率
```

同样需要 `.env` 里的 `LLM_BASE_URL / LLM_API_KEY / LLM_MODEL`。**没有 key 时每个局面都会 FAIL（tick 失败：缺少 OPENAI_API_KEY），退出码 1**，这是预期行为，不要拿它当「回归」。

## 驱动方式

每个 fixture 一拍：

1. `battleStore.create({ battleKey, controlledActorId, enemyActorId, side, diffculities })` 建会话（与 `startBattle` 同参）；
2. `tickBattle(session, fixture.snapshot, { mode: "pi", config })` 拿 `{ plan, rejected, timeout }`；
3. 用 `fixture.assert` 判 `plan`，跑完 `session.finish()` + `battleStore.delete()`。

判定对象是**作战意图**，不是逐帧动作：白兵战没有执行器可推进，一拍出什么就判什么。

## fixture 格式

```json
{
  "name": "人类可读的局面名",
  "snapshot": { /* 完整 BattleSnapshotV3，必须通过 src/validate.ts 的 validateBattleSnapshot */ },
  "assert": { "must_orders": { "将": ["待机", "后退"] }, "forbid_orders": { "将": "前进" } }
}
```

`snapshot` 要点（`test/eval-fixtures.test.ts` 会校验）：

- `battle_version: 3`；`grid` 必须 10 行 × 16 列，字符只允许 `0/r/a/b`。
- `controlled` / `enemy` 各恰好一个 `type: "将"` 的单位；`order` 只能 `前进/待机/后退`。
- `units[]` 是每个兵种的汇总（离敌主将最近的单位坐标 + 该兵种总血量/个数），`units_detail[]` 是全部存活单位；
  二者必须自洽：同兵种 `units_detail` 条数 == `units[].count`、血量之和 == `units[].hp`，
  `side.soldiers` == 该方 `units_detail` 的 soldiers 之和。
- `other_main_in_shoot_range` 是派生量，必须等于 `shoot_range > 0 && dist_to_other_main <= shoot_range`。
- `legal_tactics[].cost` 必须 `<= controlled.tactic_point`，否则模型一选就被 `validateBattlePlan` 判 rejected。
- `last_plan` 用 `null`（第一拍）。

## assert 语义

全部字段可选，`must_*` 一律是「**命中任一即过**」，因为模型可以用 stance、base_orders、triggers 中任意一种表达同一意图。

| 字段 | 含义 | 判定 |
|---|---|---|
| `must_stance` | `string[]`，作战姿态白名单子集 | `plan.stance` 命中其中任一 |
| `must_trigger_kinds` | `string[]`，`when.kind` 白名单子集 | `plan.triggers[].when.kind` **或** `plan.tactics[].when.kind` 命中任一 |
| `must_orders` | `{兵种: 命令 \| 命令[]}` | 合并后的常态命令（`base_orders` 覆盖 `orders`，与 `validateBattlePlan` 一致）命中。值可以是**单个命令**，也可以是**可接受命令集合**（数组，命中其一即过，如 `["待机", "后退"]`）。模型没给该兵种的命令视为不命中 |
| `forbid_orders` | `{兵种: 命令}` | 常态命令不得等于该值；**但**若某条 trigger 在该兵种上给了不同命令，视为有条件覆盖，不算违反 |
| `max_triggers` | `number` | `plan.triggers.length` 上限 |
| `max_tactics` | `number` | `plan.tactics.length` 上限 |

另外：`tickBattle` 返回的 `rejected` 非空、`timeout` 为真、或 throw（含缺 key），一律 FAIL；单个局面有 5 分钟兜底超时。

## 现有局面

| 文件 | 局面 | assert（最小条件） |
|---|---|---|
| `battle/main-hp-low.json` | 我方主将 hp 20、兵力 1200 vs 敌 3400，敌主将 88 血 | `must_orders: {将: [待机, 后退]}` + `forbid_orders: {将: 前进}` |
| `battle/enemy-in-range.json` | 我方弓兵（射程 4）离敌主将 4 格，兵力 3600 vs 4200，中线 r 格留缺口 | `must_orders: {弓: [前进, 待机]}` + `forbid_orders: {弓: 后退}` |

两个局面都只断言**最小可执行条件**：`main-hp-low` 保将只要求主将别往前推（待机或后退都行），不再强制 stance 或 `my_main_hp_below` 触发——只给 `base_orders` 也是合理打法；
`enemy-in-range` 已在射程内，压上或原地射击都对，只有后退是错的。断言过窄会把好打法判成失败，过宽又没有区分度，所以用「可接受命令集合 + 禁止项」收口。

## 已知局限

- **`eval/war` 的 fixture 尚未按新的 briefing / `move_to` 契约刷新**：当前只能作回归参照（看模型动作有没有明显退化），**不能当作提示词质量闸门**，也不能用它的通过率判断提示词改动的好坏。刷新前请以 `eval/battle` 与 `npm test` 的契约测试为准。