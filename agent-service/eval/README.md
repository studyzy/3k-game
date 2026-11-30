# 固定局面 eval（战争 Agent）

用**真实 LLM**打固定局面的一个回合，检查它是否做出该做的动作。用来在改提示词 / 工具后快速发现能力回退。

## 运行

```bash
cd agent-service
npm run eval -- --dir eval/war --runs 1     # 每个局面跑 1 次
npm run eval -- --dir eval/war --runs 3     # 每个局面跑 3 次，看稳定性
```

需要 `agent-service/.env`（或用环境变量）：

```
LLM_BASE_URL=...
LLM_API_KEY=...
LLM_MODEL=...
```

会产生真实模型调用与费用，因此**不进 `npm test`**。`test/eval-fixtures.test.ts` 只校验局面文件合法，不跑 LLM。

## 判定口径

- **只看动作序列**：这个回合里 LLM 调用了哪些动作工具（move/attack/stratagem/retreat）。
- **状态由 stub 推进**：执行器只把行动者移到 `path` 终点并扣机动力（每格 4），`retreat` 置 `disabled`。
  **不结算伤害、不结算计策、不做白兵战、不重算合法动作。**
- 因此它回答「模型有没有做对方向」，**不能**验证战果或数值平衡。
- `estimate_*` 只读查询在 stub 下统一回答「无法预估」，不产生动作。

判定字段（`assert`）：

| 字段 | 含义 |
|---|---|
| `must_tools` | 这个回合必须出现的动作工具，缺一个就 FAIL |
| `forbid_tools` | 这个回合不得出现的动作工具，出现就 FAIL |
| `max_actions` | 动作总数上限 |
| `min_actions` | 动作总数下限 |

回合未以 `end` 结束（空闲超时 / 报错）也判 FAIL。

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
- `legal_actions` 至少要有一项；`move` 不需要出现在里面（路径由模型自己规划）。
- 各局面的 `turn_key` / `controlled_vstate_id` 应互不相同，避免看起来像同一局面的复制品。

## 新增局面

**来源是真实的 bad case**：在 `/ai/dashboard` 里看到模型在某个局面做了蠢事（该守不守、该斩首却跑去用计、乱撤退），把那一步的开场请求抄下来（去掉 `legal_actions` 里的无关项，保留至少一项），改成本目录的一个 JSON，`assert` 写清「必须是 / 禁止是」。修完提示词后它应该从 FAIL 变 PASS。

## 现有局面

| 文件 | 局面 | 必须是 | 禁止是 |
|---|---|---|---|
| `war/guard-main-gate.json` | 守方：敌主将三日内可到主攻门，门耐久低 | move | retreat |
| `war/breaker-gate-down.json` | 攻方：城门已破，敌守军退回太守府 | move | retreat |
| `war/attacker-opening.json` | 攻方开局：粮草充足，敌守军未出城 | move | — |
| `war/decaptitate.json` | 敌主将体力低且与我方高武武将相邻 | attack | — |
