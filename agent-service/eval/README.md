# 固定局面 eval（战争 Agent）

用**真实 LLM**打固定局面的一个回合，检查它是否做出该做的动作。用来在改提示词 / 工具后快速发现能力回退。

## 运行

```bash
cd agent-service
npm run eval -- --dir eval/war --runs 1     # 每个局面跑 1 次
npm run eval -- --dir eval/war --runs 3     # 每个局面跑 3 次，看稳定性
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