# AI Agent 高手化 · 实施计划

> **执行者必读（REQUIRED SUB-SKILL）:** 使用 `superpowers:executing-plans` 逐任务执行本计划。每个 Task 内的步骤必须按顺序完成，测试先行的步骤不得跳过。

**目标：** 让「大模型」难度的敌方 AI 在两套 Agent（战场回合制 / 白兵战异步）上达到高级玩家水平：引擎算账、模型定策、可度量、可回退。

**架构：** 不改游戏规则，只加两类通道——① 只读的「算账」工具（引擎用真值算好，模型只做取舍）；② 更粗粒度的「下命令」通道（战场用 `move_to` 让引擎寻路，白兵战用低频作战意图替代逐拍微操）。所有新逻辑受 `DataManager.ai_agent_mode` 隔离，非「大模型」难度零网络请求、零行为变化。

**技术栈：** Node.js ≥22.19 + TypeScript（`node --test`，无构建步骤）+ Godot 3.6.3 / GDScript 1.0 + `@earendil-works/pi-agent-core` 1.5.2。

---

## 0. 全局约束（每个 Task 都适用）

1. **GDScript 1.0 语法**：不能用 `@onready`、类型化 lambda、`PackedByteArray.slice`；`HTTPRequest.request()` 第 4 参是 method、请求体是第 5 参。
2. **两侧契约成对改**：任何字段/路由/超时常量改动，必须同时改服务端校验器与 Godot 侧发送/解析，并跑 `cd agent-service && npm test`。
3. **不改 `diffculities` 数组长度**：所有难度逻辑按下标取值；「大模型」复用挑战档(4)。
4. **回退不变**：服务不可用/超时/非法输出仍静默回退本地规则 AI，绝不阻塞玩家。
5. **只读零副作用**：任何「预估/简报/估价」不得改战局。需要调用会写字段的引擎方法时，先保存、调用、再恢复。
6. **不要顺手改另一套 Agent**：战场与白兵战互不依赖（`AGENTS.md` §3.4）。
7. **每个 Task 结束必须提交**，提交信息用中文，格式 `feat(ai-agent)/fix(war-ai)/test(...)`。

**单文件测试命令：**

```bash
cd agent-service && node --test test/metrics.test.ts
cd agent-service && node --test test/turn.test.ts
```

**GDScript 语法校验（可靠做法）：**

```bash
godot --no-window --path bwdl --check-only -s res://packed/sgz_script/war/AI/AttackProjection.gd
```

项目自带 clEquip / clVState / Static_Manager 循环引用 Parse Error 噪音，只看目标脚本自身的错误。

---

## 1. 任务总表

| # | 阶段 | 任务 | 产出 | 依赖 |
|---|---|---|---|---|
| T1 | P0 度量 | 回合指标 | `src/metrics.ts`，trace 增 `metrics` | — |
| T2 | P0 度量 | 固定局面 eval 框架 + 4 个战场局面 | `scripts/eval.ts`、`eval/war/*.json` | T1 |
| T3 | P1 战场 | 动作/轮次额度用尽时正常收尾 | `agent.ts` `finishTurn` | — |
| T4 | P1 战场 | `move_to` 服务端 | `tools.ts`、`types.ts` | T3 |
| T5 | P1 战场 | `move_to` Godot 执行（含斜向拆分） | `War_AI_behavior_llm.gd` | T4 |
| T6 | P1 战场 | `estimate_attack` 白兵战预估 | `AttackProjection.gd`、`session.ts`、`tools.ts` | T5 |
| T7 | P1 战场 | 战况简报 `briefing` | `WarBriefing.gd`、`StateProjection.gd`、`validate.ts` | T6 |
| T8 | P1 战场 | 提示词重写为打法手册 | `agent.ts` 提示词 | T4–T7 |
| T9 | P1 战场 | 跨回合战役记忆 | `campaign-store.ts`、`StateProjection.gd` | T8 |
| T10 | P2 白兵战 | 快照 v3：障碍表 + 全单位坐标 + 己方属性 | `BattleProjection.gd`、`battle-plan.ts` | — |
| T11 | P2 白兵战 | 作战意图 DSL 校验 | `battle-plan.ts`、`types.ts` | T10 |
| T12 | P2 白兵战 | 意图执行层 | `BattleIntentExecutor.gd`、`Battle_Auto_Run.gd` | T11 |
| T13 | P2 白兵战 | 事件驱动节奏 + 删除异步计策队列 + 提示词 | `BattleAgent.gd`、`battle-agent.ts` | T12 |
| T14 | P2 白兵战 | 白兵战 eval（2 局面） | `eval/battle/*.json` | T13、T2 |

**本次不做**：内政 AI、单挑 AI、白兵战布阵选择、「包围」命令（先调研，见 T12 末尾）、真实 LLM 的每日回归（eval 是 opt-in）。

---

## 2. P0：度量基线

### Task 1：回合指标

**为什么先做：** 改提示词/工具前后要能对比「浪费了多少机动力、有多少次动作被拒」，否则只能凭感觉判断变强还是变弱。指标存内存、随 trace 展示，不落盘。

**Files:**
- Create: `agent-service/src/metrics.ts`
- Modify: `agent-service/src/trace.ts`（`DecisionTrace` 增 `metrics?`，`TraceSummary` 带上）
- Modify: `agent-service/src/agent.ts`（`piTurn` 结束前赋值）
- Modify: `agent-service/src/battle-session.ts`（加 `timeouts` / `rejected` 计数）
- Modify: `agent-service/src/battle-agent.ts`（累加并在 `endBattle` 赋值）
- Test: `agent-service/test/metrics.test.ts`

**Step 1：写失败测试**

```ts
// agent-service/test/metrics.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { metricsFromTrace } from "../src/metrics.ts";
import type { DecisionTrace } from "../src/trace.ts";

function fakeTrace(events: any[], actions: any[] = []): DecisionTrace {
  return {
    id: "t1", started_at: new Date().toISOString(), mode: "stub", model: "m",
    turn_key: "k", diffculities: 4, controlled_vstate_id: 1, legal_actions_count: 0,
    status: "ok", system_prompt: "", user_message: "", tools: [], events, actions,
  } as DecisionTrace;
}

test("统计只读调用、工具失败与移动停滞", () => {
  const m = metricsFromTrace(fakeTrace([
    { seq: 1, at_ms: 0, type: "tool_call", tool: "estimate_move" },
    { seq: 2, at_ms: 0, type: "tool_call", tool: "move_to" },
    { seq: 3, at_ms: 0, type: "tool_result", tool: "move_to", ok: true,
      text: "移动 (1,1)→(3,1)，共 2 格；提前停下：有武将阻挡" },
    { seq: 4, at_ms: 0, type: "tool_result", tool: "attack", ok: false, text: "x" },
  ], [{ seq: 1, tool: "move_to", actor: 7, id: "m1", reasoning: "" }]));

  assert.equal(m.actions, 1);
  assert.equal(m.reads, 1);
  assert.equal(m.tool_errors, 1);
  assert.equal(m.move_stalls, 1);
});

test("未移动也算停滞；非移动工具不计", () => {
  const m = metricsFromTrace(fakeTrace([
    { seq: 1, at_ms: 0, type: "tool_result", tool: "move", ok: true, text: "未移动（(5,5)）；原因：路径为空" },
    { seq: 2, at_ms: 0, type: "tool_result", tool: "stratagem", ok: true, text: "命中" },
  ]));
  assert.equal(m.move_stalls, 1);
  assert.equal(m.tool_errors, 0);
});
```

**Step 2：跑测试确认失败**

```bash
cd agent-service && node --test test/metrics.test.ts
```

Expected: FAIL，`Cannot find module '../src/metrics.ts'`。

**Step 3：实现 `metrics.ts`**

```ts
// agent-service/src/metrics.ts
// 回合级指标：只从 trace 事件推导，纯函数、无 IO。
import type { DecisionTrace } from "./trace.ts";

export interface RoundMetrics {
  /** 成功交给 Godot 执行的动作数。 */
  actions: number;
  /** 只读工具调用次数。 */
  reads: number;
  /** 工具返回失败（候选不合法、预算拦截、执行失败）的次数。 */
  tool_errors: number;
  /** 移动被挡 / 未移动的次数。 */
  move_stalls: number;
  /** 回合结束时我方剩余机动力合计（仅战场）。 */
  ap_left?: number;
  /** 回合开始时我方机动力上限合计（仅战场）。 */
  ap_total?: number;
  /** 白兵战总拍数。 */
  ticks?: number;
  /** 白兵战超时拍数。 */
  timeouts?: number;
  /** 白兵战被拒条目数（非法命令/计策）。 */
  rejected?: number;
}

const READ_TOOLS = new Set([
  "list_legal_actions", "inspect_unit", "inspect_economy",
  "estimate_stratagem", "estimate_move", "estimate_moves", "estimate_attack",
]);

export function metricsFromTrace(tr: DecisionTrace): RoundMetrics {
  let reads = 0;
  let tool_errors = 0;
  let move_stalls = 0;
  for (const e of tr.events) {
    if (e.type === "tool_call" && typeof e.tool === "string" && READ_TOOLS.has(e.tool)) reads++;
    if (e.type === "tool_result" && e.ok === false) tool_errors++;
    if (e.type === "tool_result" && (e.tool === "move" || e.tool === "move_to")) {
      const text = String(e.text ?? "");
      if (text.includes("未移动") || text.includes("提前停下")) move_stalls++;
    }
  }
  return { actions: (tr.actions ?? []).length, reads, tool_errors, move_stalls };
}
```

**Step 4：跑测试确认通过**

```bash
cd agent-service && node --test test/metrics.test.ts
```

Expected: PASS（2 tests）。

**Step 5：接入 trace 与战场 Agent**

`trace.ts`：`DecisionTrace` 与 `TraceSummary` 各加 `metrics?: RoundMetrics;`（顶部 `import type { RoundMetrics } from "./metrics.ts";`），`summarize()` 加 `metrics: t.metrics`。

`agent.ts` 的 `piTurn`，在 `await agent.prompt(tr.user_message);` 之后、分支判断之前插入：

```ts
  // 回合结束时的机动力浪费：只统计还能动的人，disabled 的不算。
  const mine = live.units.filter(
    (u) => u.vstate === req.controlled_vstate_id && u.disabled !== true,
  );
  tr.metrics = {
    ...metricsFromTrace(tr),
    ap_left: mine.reduce((s, u) => s + Number(u.ap ?? 0), 0),
    ap_total: mine.reduce((s, u) => s + Number(u.ap_max ?? 0), 0),
  };
```

并在文件顶部加 `import { metricsFromTrace } from "./metrics.ts";`。

**Step 6：接入白兵战 Agent**

`battle-session.ts` 的 `BattleSession` 字段区（`tokens = 0;` 附近）加 `timeouts = 0;` 与 `rejected = 0;`（带注释）。

`battle-agent.ts` 的 `tickBattle`：超时分支加 `session.timeouts += 1;`；`validateBattlePlan` 之后加 `session.rejected += rejected.length;`（放在 try/catch 之后，因为 `rejected` 在 catch 里被赋值）。

`endBattle` 的 `traceStore.finish` 前加：

```ts
  const metrics = {
    actions: 0, reads: 0, tool_errors: 0, move_stalls: 0,
    ticks: session.tick, timeouts: session.timeouts, rejected: session.rejected,
  };
```

并把 `metrics` 传进 `traceStore.finish(tr, { ..., metrics })`。

**Step 7：跑全量测试**

```bash
cd agent-service && npm test
```

Expected: 全部 PASS。

**Step 8：提交**

```bash
git add agent-service/src/metrics.ts agent-service/src/trace.ts agent-service/src/agent.ts \
  agent-service/src/battle-session.ts agent-service/src/battle-agent.ts agent-service/test/metrics.test.ts
git commit -m "feat(ai-agent): 回合指标（动作/只读/失败/移动停滞/机动力浪费）"
```

---

### Task 2：固定局面 eval 框架 + 4 个战场局面

**为什么先做：** 提示词与工具改动的效果必须用固定局面说话；eval 是 opt-in（不进 `npm test`），默认走真实 LLM，一次跑 1 局即可。

**Files:**
- Create: `agent-service/scripts/eval.ts`
- Create: `agent-service/eval/README.md`
- Create: `agent-service/eval/war/guard-main-gate.json`
- Create: `agent-service/eval/war/breaker-gate-down.json`
- Create: `agent-service/eval/war/attacker-opening.json`
- Create: `agent-service/eval/war/decaptitate.json`
- Modify: `agent-service/package.json`（加 `"eval": "node scripts/eval.ts"`）
- Test: `agent-service/test/eval-fixtures.test.ts`

**Step 1：写失败测试（只校验 fixture 合法，不跑 LLM）**

```ts
// agent-service/test/eval-fixtures.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateTurnRequest } from "../src/validate.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, "../eval/war");

for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".json"))) {
  test("eval 局面合法：" + name, () => {
    const fx = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    assert.equal(typeof fx.name, "string");
    assert.doesNotThrow(() => validateTurnRequest(fx.request));
    const a = fx.assert;
    assert.ok(a && typeof a === "object", "assert 必须是对象");
    for (const key of ["must_tools", "forbid_tools"]) {
      if (a[key] !== undefined) assert.ok(Array.isArray(a[key]), key + " 必须是数组");
    }
    for (const key of ["max_actions", "min_actions"]) {
      if (a[key] !== undefined) assert.equal(typeof a[key], "number");
    }
  });
}
```

**Step 2：跑测试确认失败**

```bash
cd agent-service && node --test test/eval-fixtures.test.ts
```

Expected: FAIL（`eval/war` 目录不存在）。

**Step 3：写 `eval/README.md`**

内容要点：用途、运行命令、fixture 格式、「判定只看动作序列，状态推进由 stub 模拟」、「新局面的来源是真实 bad case」。

**Step 4：写 4 个局面**

先复制 `test/fixture.ts` 的 `sampleRequest()` 输出作为骨架，再按下面的意图改：

| 文件 | 局面 | 必须是 | 禁止是 |
|---|---|---|---|
| `guard-main-gate.json` | 守方，敌将三天内可到主攻门，门耐久低 | `must_tools: ["move"]`（有人去门/府） | `forbid_tools: ["retreat"]` |
| `breaker-gate-down.json` | 攻方，城门已破，敌守军在府内 | `must_tools: ["move"]` | `forbid_tools: ["retreat"]` |
| `attacker-opening.json` | 攻方开局，粮草充足、敌守军未出城 | `must_tools: ["move"]` | 空 |
| `decaptitate.json` | 敌主将与我方一名高武武将相邻，敌主将体力低 | `must_tools: ["attack"]` | 空 |

每个 fixture 的 `request` 都必须是**完整可校验**的 `TurnRequest`：`units` 里要有 `main: true` 的敌将、`legal_actions` 里要有对应动作、`economy` 里要有 `rice/day/max_days/main_city_pos`。

**Step 5：写 `scripts/eval.ts`**

```ts
// agent-service/scripts/eval.ts
// 固定局面评测：真实 LLM 决策，stub 执行器推进状态。
// 用法：npm run eval -- --dir eval/war --runs 1
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { startTurn } from "../src/agent.ts";
import { parseConfig } from "../src/config.ts";
import type { TurnRequest, LegalAction } from "../src/types.ts";

interface Assertion {
  must_tools?: string[];
  forbid_tools?: string[];
  max_actions?: number;
  min_actions?: number;
}

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

/** stub 执行：只更新行动者的位置与机动力，不结算任何伤害/计策。 */
function stubResult(action: LegalAction, req: TurnRequest, seq: number) {
  const units = req.units.map((u) => {
    if (u.id !== action.actor) return u;
    const next = { ...u };
    if (action.path && action.path.length > 0) {
      next.pos = action.path[action.path.length - 1];
      next.ap = Math.max(0, Number(u.ap ?? 0) - 4 * action.path.length);
    }
    if (action.pos) next.pos = action.pos;
    if (action.to) next.pos = action.to;
    if (action.tool === "retreat") next.disabled = true;
    return next;
  });
  return {
    seq, ok: true,
    outcome: "stub 执行",
    units,
    legal_actions: req.legal_actions,
    economy: req.economy,
  };
}

function judge(assertion: Assertion, tools: string[]): string[] {
  const fail: string[] = [];
  for (const t of assertion.must_tools ?? []) {
    if (!tools.includes(t)) fail.push("缺少必须动作 " + t);
  }
  for (const t of assertion.forbid_tools ?? []) {
    if (tools.includes(t)) fail.push("出现禁止动作 " + t);
  }
  if (assertion.max_actions !== undefined && tools.length > assertion.max_actions) {
    fail.push("动作过多 " + tools.length + " > " + assertion.max_actions);
  }
  if (assertion.min_actions !== undefined && tools.length < assertion.min_actions) {
    fail.push("动作过少 " + tools.length + " < " + assertion.min_actions);
  }
  return fail;
}

async function main(): Promise<void> {
  const dir = path.resolve(arg("--dir", "eval/war"));
  const runs = Number(arg("--runs", "1"));
  const config = parseConfig([], process.env as Record<string, string | undefined>);
  let passed = 0;
  let total = 0;

  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const fx = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
    for (let run = 0; run < runs; run++) {
      total++;
      const { session } = startTurn(fx.request as TurnRequest, { mode: "pi", config });
      const tools: string[] = [];
      for (let step = 0; step < 40; step++) {
        const r = await session.nextAction(60_000);
        if (r.type === "progress") continue;
        if (r.type !== "action") break;
        const act = r.action.action as LegalAction;
        tools.push(act.tool);
        session.submitResult(r.action.seq, stubResult(act, fx.request, r.action.seq));
      }
      const fail = judge(fx.assert as Assertion, tools);
      const ok = fail.length === 0;
      if (ok) passed++;
      console.log((ok ? "PASS " : "FAIL ") + fx.name + "  actions=" + tools.join(","));
      for (const f of fail) console.log("      " + f);
    }
  }
  console.log("\n通过 " + passed + "/" + total);
  if (passed < total) process.exitCode = 1;
}

void main();
```

**Step 6：跑 fixture 校验测试**

```bash
cd agent-service && node --test test/eval-fixtures.test.ts
```

Expected: PASS（4 个局面）。

**Step 7：手动跑一次 eval（可选，需要 `.env`）**

```bash
cd agent-service && node --env-file=.env scripts/eval.ts --dir eval/war --runs 1
```

Expected: 输出 4 行 PASS/FAIL 与通过率；此时记录为**改动前基线**，写进设计文档「调参记录」。

**Step 8：提交**

```bash
git add agent-service/scripts/eval.ts agent-service/eval agent-service/test/eval-fixtures.test.ts agent-service/package.json
git commit -m "test(ai-agent): 固定局面 eval 框架与 4 个战场基线局面"
```

---

## 3. P1：战场 Agent

### Task 3：动作/轮次额度用尽时正常收尾

**为什么：** 现在 `finishTurn` 在 `max_turns` 到点直接返回 `{action:"end"}`，但没有 `session.finish()`，于是 `!session.finished` 走 422，整回合回退 hard。提示词变短后模型更容易忘 `end`，这个坑会被放大。

**Files:**
- Modify: `agent-service/src/agent.ts`（`piTurn` 的 `finishTurn`）
- Test: `agent-service/test/turn.test.ts`

**Step 1：写失败测试**

在 `test/turn.test.ts` 末尾加：

```ts
test("动作额度用尽时自动正常结束，不判失败", async () => {
  const req = sampleRequest({ diffculities: 4, budget: { max_actions: 2 } });
  const { session } = openWith(
    (ctx) => (ctx.callIndex < 20 ? toolCallMove() : calls(toolCall("end", { reason: "x" }))),
    req,
  );
  for (let i = 0; i < 2; i++) {
    const r = await takeAction(session);
    assert.equal(r.type, "action");
    session.submitResult(r.action.seq, toolResult(r.action.seq, r.action.action));
  }
  const done = await takeAction(session);
  assert.equal(done.type, "end", "额度用尽应正常收尾，不能走 422 回退");
});
```

**Step 2：跑测试确认失败**

```bash
cd agent-service && node --test test/turn.test.ts
```

Expected: FAIL（拿到 `error` 或超时）。

**Step 3：修 `finishTurn`**

```ts
    finishTurn: async () => {
      if (state.ended) return { action: "end" };
      // 额度用尽属于「正常收尾」而不是失败：动作已经合法执行过，
      // 若在这里不 finish，prompt() 返回后会走 422，整回合剩余全部回退 hard。
      if (state.executed >= budget.max_actions) {
        session.finish("动作额度用尽，自动结束本回合");
        return { action: "end" };
      }
      if (counters.turns >= budget.max_turns) {
        session.finish("轮次额度用尽，自动结束本回合");
        return { action: "end" };
      }
      return undefined;
    },
```


**Step 4：更新既有断言**

`test/turn.test.ts` 的「max_actions 预算：超出后 loop 终止，会话结束」改为断言 `end`：

```ts
  assert.equal(done.type, "end", "预算耗尽应正常结束，实际 " + done.type);
```

**Step 5：跑测试确认通过**

```bash
cd agent-service && node --test test/turn.test.ts && npm test
```

Expected: 全部 PASS。

**Step 6：提交**

```bash
git add agent-service/src/agent.ts agent-service/test/turn.test.ts
git commit -m "fix(ai-agent): 动作/轮次额度用尽时正常收尾，避免整回合回退"
```

---

### Task 4：`move_to` 服务端（引擎寻路）

**为什么：** 现状 `move` 要求模型自己给逐格 path，模型不会网格寻路（`tools.ts` 的 move 描述已承认），常撞墙/停错格。`move_to` 只给终点，路径由 Godot 的 A* 算。

**Files:**
- Modify: `agent-service/src/types.ts`（`ToolName` 加 `"move_to"`；`LegalAction` 加 `to?: [number, number]`）
- Modify: `agent-service/src/tools.ts`
- Test: `agent-service/test/turn.test.ts`

**Step 1：写失败测试**

```ts
test("move_to：模型只给终点，动作按原样下发", async () => {
  const { session } = openWith((ctx) => {
    if (ctx.callIndex === 0) return toolCall("move_to", { actor: 12, to: [5, 5], reasoning: "抢门" });
    return calls(toolCall("end", { reason: "done" }));
  });
  const r = await takeAction(session);
  assert.equal(r.type, "action");
  assert.equal(r.action.action.tool, "move_to");
  assert.deepEqual(r.action.action.to, [5, 5]);
  assert.equal(r.action.action.actor, 12);
});
```

如果 `sampleRequest()` 里没有 actor 12，用它里面第一个我方武将 id。

**Step 2：跑测试确认失败**

```bash
cd agent-service && node --test test/turn.test.ts
```

Expected: FAIL，工具不存在 / 参数校验失败。

**Step 3：改类型**

```ts
export type ToolName = "move" | "move_to" | "attack" | "stratagem" | "retreat" | "end";
```

```ts
  /** move_to 专用：目标格。 */
  to?: [number, number];
```

**Step 4：在 `tools.ts` 加工具**

在 `buildMoveAction` 旁加：

```ts
function buildMoveToAction(params: Record<string, unknown>): LegalAction {
  const actor = params.actor;
  if (typeof actor !== "number") throw new Error("move_to 需要 actor（武将 id）");
  const to = params.to;
  if (!Array.isArray(to) || to.length !== 2 ||
      typeof to[0] !== "number" || typeof to[1] !== "number") {
    throw new Error("move_to 需要 to: [x, y]");
  }
  return {
    id: "move_to-" + actor + "-" + to[0] + "-" + to[1],
    tool: "move_to", actor, to: [to[0], to[1]],
  };
}
```

`runAction` 的分支改为：

```ts
    if (tool === "move" || tool === "move_to") {
      action = tool === "move" ? buildMoveAction(params) : buildMoveToAction(params);
    } else {
```

新增工具定义（放在 `move` 之后）：

```ts
  const move_to: AgentTool<any> = {
    name: "move_to",
    label: "移动（引擎寻路）",
    description: [
      "让一个武将走到指定格，路径由引擎 A* 自动规划并逐格执行。默认用这个，不要自己算 path。",
      "只给终点 to。引擎会绕开城墙/其他单位，按当天剩余机动力尽量走远；",
      "结果会写明「全程需多少机、今天走到哪、剩余多少、约几天到」。",
      "无路可达时返回 ok=false 且不移动，不会中断回合。",
    ].join(""),
    parameters: {
      type: "object",
      properties: {
        actor: { type: "number", description: "武将 id" },
        to: {
          type: "array", items: { type: "number" }, minItems: 2, maxItems: 2,
          description: "目标格 [x, y]",
        },
        ...ACT_PROPS,
      },
      required: ["actor", "to", "reasoning"],
      additionalProperties: false,
    },
    execute: async (_id, params) => runAction("move_to", params),
  };
```

`move` 的描述首句改为「仅在需要特定路线（如绕开范围计策）时使用；一般用 move_to」。

导出列表：

```ts
export const ACT_TOOL_NAMES = ["move", "move_to", "attack", "stratagem", "retreat"] as const;
// TOOL_NAMES 与 return 的 tools 数组都加上 move_to
```

**Step 5：跑测试确认通过**

```bash
cd agent-service && node --test test/turn.test.ts && npm test
```

Expected: PASS。注意 `test/turn.test.ts` 里有「5 只读 + 4 动作 + end，共 10 个」的断言，需同步改为 6 只读 + 5 动作 + end，共 12 个。

**Step 6：提交**

```bash
git add agent-service/src/types.ts agent-service/src/tools.ts agent-service/test/turn.test.ts
git commit -m "feat(ai-agent): 新增 move_to 工具，路径交给引擎 A*"
```

---

### Task 5：`move_to` Godot 执行

**为什么：** A* 的连边含斜向，而 `_move_stepwise` 只认上下左右；不拆分斜向会直接「第 1 步不相邻」停住。

**Files:**
- Modify: `bwdl/packed/sgz_script/war/AI/War_AI_behavior_llm.gd`
- Test: `agent-service/test/gdscript-refs.test.ts`（静态引用校验）；手工跑一局验证

**Step 1：加 `_describe` 分支**

```gdscript
		"move_to":
			return "前往{0}".format([str(act.get("to", []))])
```

**Step 2：加 `_execute` 分支**

```gdscript
		"move_to":
			var to = act.get("to", [])
			if typeof(to) != TYPE_ARRAY or to.size() != 2:
				_last_move_outcome = "move_to 缺少 to"
				FlowManager.add_flow("AI_before_ready")
				return true
			return _move_to(wa, Vector2(int(to[0]), int(to[1])))
```

**Step 3：实现正交化 + 机动力截断**

```gdscript
# 引擎 A* 寻路到目标格；把斜向一步拆成两步正交，按当天机动力截取最长前缀，
# 再交给 _move_stepwise 逐格执行。_estimate_step_ap 是只读估价，与 get_move_cost 同口径。
func _move_to(wa, to: Vector2) -> bool:
	_last_move_outcome = ""
	_move_plan_note = ""
	if not wa.can_move():
		_last_move_outcome = "该武将现在无法移动"
		FlowManager.add_flow("AI_before_ready")
		return true
	var map = SceneManager.current_scene().war_map
	if not map.is_valid_position(to):
		_last_move_outcome = "目标格 {0} 在地图外".format([str(to)])
		FlowManager.add_flow("AI_before_ready")
		return true
	map.aStar.update_map_for_actor(wa)
	var route = map.aStar.get_path(wa.position, to)
	if route.empty():
		_last_move_outcome = "无路可达 {0}".format([str(to)])
		FlowManager.add_flow("AI_before_ready")
		return true
	var ortho = _orthogonalize(wa, route)
	var total_ap = 0
	for p in ortho:
		total_ap += _estimate_step_ap(wa, p)
	var per_day = max(1, int(wa.get_max_action_ap()))
	var prefix = []
	var used_ap = 0
	for p in ortho:
		var cost = _estimate_step_ap(wa, p)
		if used_ap + cost > int(wa.action_point):
			break
		used_ap += cost
		prefix.append(p)
	if prefix.empty():
		_last_move_outcome = "今天走不到 {0}（全程需 {1} 机，剩 {2} 机）".format([
			str(to), total_ap, int(wa.action_point)])
		FlowManager.add_flow("AI_before_ready")
		return true
	var days = int(ceil(float(total_ap) / float(per_day)))
	_move_plan_note = "；全程需 {0} 机，今天走 {1} 机到 {2}，剩余 {3} 机，约 {4} 天到".format([
		total_ap, used_ap, str(prefix[prefix.size() - 1]), int(wa.action_point) - used_ap, days,
	])
	return _move_stepwise(wa, prefix)

# 把 A* 路线转成四邻逐格路线。斜向一步优先「先横后纵」，
# 横向那格进不去就改「先纵后横」。can_move_to_position 只读，不改状态。
func _orthogonalize(wa, route) -> Array:
	var ret = []
	var cur = wa.position
	for i in range(1, route.size()):
		var p = route[i]
		var d = p - cur
		if abs(d.x) + abs(d.y) == 1:
			ret.append(p)
		else:
			var a = Vector2(p.x, cur.y)
			var b = Vector2(cur.x, p.y)
			var first = a
			var second = b
			if not wa.can_move_to_position(a):
				first = b
				second = a
			ret.append(first)
			if second != p:
				ret.append(second)
		cur = p
	return ret
```

**Step 4：把备注拼进移动结果**

在成员变量区加 `var _move_plan_note: String = ""`。`_walk_finish` 里，在 `_last_move_outcome = msg` 之后加：

```gdscript
	if _move_plan_note != "":
		_last_move_outcome += _move_plan_note
		_move_plan_note = ""
```

**Step 5：语法校验**

```bash
godot --no-window --path bwdl --check-only -s res://packed/sgz_script/war/AI/War_AI_behavior_llm.gd
```

Expected: 只有项目既有的循环引用噪音，目标文件无 Parse Error。

**Step 6：跑契约与静态引用测试**

```bash
cd agent-service && node --test test/gdscript-refs.test.ts test/godot3-parse.test.ts
```

**Step 7：实机验证**

```bash
make run
```

开「大模型」难度打一场，看底部消息区：AI 应该用 `move_to`，结果里出现「全程需 N 机，今天走 M 机到 (x,y)，约 K 天到」，且不再出现「第 1 步不相邻」。

**Step 8：提交**

```bash
git add bwdl/packed/sgz_script/war/AI/War_AI_behavior_llm.gd
git commit -m "feat(war-ai): move_to 用引擎 A* 寻路并按机动力截断，斜向拆正交"
```

---

### Task 6：`estimate_attack` 白兵战预估

**为什么：** 「打不打」现在靠模型心算战力公式，而引擎已有现成公式（`War_AI_Battle.gd:23`）。预估只读，走现有 ask 通道。

**Files:**
- Create: `bwdl/packed/sgz_script/war/AI/AttackProjection.gd`
- Modify: `bwdl/packed/sgz_script/war/AI/War_AI_behavior_llm.gd`（`_answer_asks`）
- Modify: `agent-service/src/types.ts`（`RandomAsk` 加 kind）
- Modify: `agent-service/src/session.ts`（`askAttack`）
- Modify: `agent-service/src/tools.ts`（只读工具）
- Test: `agent-service/test/turn.test.ts`、`agent-service/test/gdscript-refs.test.ts`

**Step 1：写失败测试（ask 通道）**

```ts
test("estimate_attack 走 ask 通道且不占动作预算", async () => {
  const { session } = openWith((ctx) => {
    if (ctx.callIndex === 0) return toolCall("estimate_attack", { actor: 12, target: 31 });
    return calls(toolCall("end", { reason: "看完" }));
  });
  // 模型调用只读工具期间，会话应下发 ask 而不是 action
  const r = await session.nextAction(3000);
  assert.equal(r.type, "ask");
  const ask = (r as any).asks[0];
  assert.equal(ask.kind, "estimate_attack");
  assert.equal(ask.actor, 12);
  assert.equal(ask.target, 31);
  session.submitAnswers([{ id: ask.id, data: { ok: true, summary: "优势" } }]);
  const end = await takeAction(session);
  assert.equal(end.type, "end");
});
```

`submitAnswers` 若不存在，用现有测试里回填 ask 的方法（查 `test/turn.test.ts` 的 `estimate_stratagem` 用例）。

**Step 2：跑测试确认失败**

```bash
cd agent-service && node --test test/turn.test.ts
```

**Step 3：服务端接线**

`types.ts`：

```ts
export type RandomAsk =
  | { id: number; kind: "estimate_stratagem"; actor: number; target: number; skill: string }
  | { id: number; kind: "estimate_move"; actor: number; to: Array<[number, number]>; free?: boolean }
  | { id: number; kind: "estimate_attack"; actor: number; target: number }
  | { id: number; kind: "estimate_tactic"; tactic: string };
```

`session.ts`：

```ts
  /** 只读：预估一次白兵战（战力比、地形、城门、能否攻击）。 */
  askAttack(actor: number, target: number): Promise<Record<string, unknown>> {
    return this.ask({ id: ++this.askSeq, kind: "estimate_attack", actor, target });
  }
```

`tools.ts` 加只读工具（与 `estimate_stratagem` 同构）：

```ts
  const estimate_attack: AgentTool<any> = {
    name: "estimate_attack",
    label: "预估白兵战",
    description: [
      "只读：预估我方武将攻击目标武将的白兵战结果（不消耗机动力、不推进战局）。",
      "返回：能否攻击、攻击机动力、开战地形、城门耐久、双方兵力/体力/武/统/士气/战术值、战力比与档位",
      "（碾压≥2 / 优势≥1.3 / 均势 / 劣势≤0.77 / 危险≤0.5）。",
      "决定「打不打」之前先调它，不要自己心算。",
    ].join(""),
    parameters: {
      type: "object",
      properties: { actor: { type: "number" }, target: { type: "number" } },
      required: ["actor", "target"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      const data = await session.askAttack(Number(params.actor), Number(params.target));
      const text = typeof data.summary === "string" ? data.summary : "";
      return result(text || data, { ok: data.ok === true });
    },
  };
```

把它加进 `READ_TOOL_NAMES`、`TOOL_NAMES` 与 `tools` 返回数组。

**Step 4：Godot 侧 `_answer_asks` 分支**

```gdscript
		elif kind == "estimate_attack":
			summary = _estimate_attack_summary(int(q.get("actor", -1)), int(q.get("target", -1)))
```

```gdscript
func _estimate_attack_summary(actorId: int, targetId: int) -> String:
	if _attacker_projection == null:
		_attacker_projection = Global.load_script(
			DataManager.mod_path + "sgz_script/war/AI/AttackProjection.gd")
	var res = _attacker_projection.estimate(actorId, targetId)
	if typeof(res) != TYPE_DICTIONARY:
		return "预估失败"
	var text = str(res.get("summary", ""))
	return text if text != "" else "预估失败"
```

成员变量区加 `var _attacker_projection = null`。

**Step 5：实现 `AttackProjection.gd`**

关键约束：**不得调用 `IWar_Attack.get_can_attack_actors`**（会触发 20030 技能，有副作用）。只做距离 + 机动力粗判，并用 `battle_init(true)` 前保存/后恢复。

```gdscript
# 白兵战预估（只读）：战力公式与 War_AI_Battle.gd:23 一致。
# battle_init(true) 会改写 battle_* 字段并追加 battle_log，调用前后必须保存/恢复。
extends Resource

const SAVE_FIELDS = ["battle_morale", "battle_courage", "battle_lead", "battle_power", "battle_tactic_point"]

func estimate(fromId: int, targetId: int) -> Dictionary:
	var fromWA = DataManager.get_war_actor(fromId)
	var targetWA = DataManager.get_war_actor(targetId)
	if fromWA == null or targetWA == null:
		return {}
	if fromWA.disabled or targetWA.disabled:
		return {"ok": false, "summary": "有一方已无法行动"}
	var dist = Global.get_distance(fromWA.position, targetWA.position)
	var reach = int(fromWA.get_attack_distance())
	var iwa = Global.load_script(DataManager.mod_path + "sgz_script/war/IWar_Attack.gd")
	var ap = int(iwa.get_attack_ap(fromId, targetId))
	var can_attack = dist <= reach and ap <= int(fromWA.action_point)
	var saves = _save(fromWA, targetWA)
	fromWA.battle_init(true)
	targetWA.battle_init(true)
	var mine = _power(fromWA)
	var theirs = _power(targetWA)
	_restore(fromWA, targetWA, saves)
	var ratio = mine / max(1.0, theirs)
	var tier = "均势"
	if ratio >= 2.0:
		tier = "碾压"
	elif ratio >= 1.3:
		tier = "优势"
	elif ratio <= 0.5:
		tier = "危险"
	elif ratio <= 0.77:
		tier = "劣势"
	var lines = []
	lines.append("{0}打{1}：{2}".format([fromWA.get_name(), targetWA.get_name(), "可攻击" if can_attack else "不可攻击"]))
	if not can_attack:
		if dist > reach:
			lines.append("距离{0} > 攻击距离{1}".format([dist, reach]))
		else:
			lines.append("机动力不足（需{0}，剩{1}）".format([ap, int(fromWA.action_point)]))
	lines.append("地形{0}，城门耐久{1}".format([_terrain_cn(targetWA), _door_hp(targetWA)]))
	lines.append("双方战力 我{0} : 敌{1}（比 {2}，{3}）".format([
		int(mine), int(theirs), "%.2f" % ratio, tier]))
	return {"ok": true, "can_attack": can_attack, "ratio": ratio, "tier": tier,
		"summary": "；".join(PoolStringArray(lines))}

func _power(wa) -> float:
	var actor = wa.actor()
	return (float(wa.battle_morale) + float(wa.battle_tactic_point)) * float(actor.get_soldiers()) / 1000.0 \
		+ float(actor.get_hp()) * float(actor.get_power()) * 4.0 / 100.0

func _save(a, b) -> Array:
	var ret = []
	for wa in [a, b]:
		var one = {}
		for f in SAVE_FIELDS:
			one[f] = wa.get(f)
		ret.append(one)
	return ret

func _restore(a, b, saves: Array) -> void:
	var i = 0
	for wa in [a, b]:
		for f in SAVE_FIELDS:
			wa.set(f, saves[i][f])
		i += 1
```

`_terrain_cn`：取目标所在格 `map.get_blockEN_by_CN(map.get_blockCN_by_position(pos))`，再 `StaticManager.BLOCKS_EN_CN` 转中文；`rice/hospital/equip/flame` 归 `land`（与 `clBattleFight.get_terrian` 同口径）。`_door_hp`：若目标是守方且在城内，读 `clCity.get_door_hp`；取不到写「无城门」。

**Step 6：把 `AttackProjection.gd` 加进静态引用测试**

`test/gdscript-refs.test.ts` 的 `NEW_FILES` 加 `"AttackProjection.gd"`。

**Step 7：跑测试与语法校验**

```bash
cd agent-service && node --test test/turn.test.ts test/gdscript-refs.test.ts
cd agent-service && npm test
godot --no-window --path bwdl --check-only -s res://packed/sgz_script/war/AI/AttackProjection.gd
```

**Step 8：提交**

```bash
git add bwdl/packed/sgz_script/war/AI/AttackProjection.gd \
  bwdl/packed/sgz_script/war/AI/War_AI_behavior_llm.gd \
  agent-service/src/types.ts agent-service/src/session.ts agent-service/src/tools.ts \
  agent-service/test/turn.test.ts agent-service/test/gdscript-refs.test.ts
git commit -m "feat(ai-agent): 新增 estimate_attack 白兵战预估（复用引擎战力公式，只读）"
```

---

### Task 7：战况简报 `briefing`

**为什么：** 城门耐久引擎可读（`clCity.gd:216 get_door_hp`），提示词却写「看不到，别猜」；粮草/日耗/威胁/可达都要模型自己算，算不对就犯低级错。

**Files:**
- Create: `bwdl/packed/sgz_script/war/AI/WarBriefing.gd`
- Modify: `bwdl/packed/sgz_script/war/AI/StateProjection.gd`
- Modify: `agent-service/src/types.ts`（`TurnRequest.briefing?`）
- Modify: `agent-service/src/validate.ts`
- Modify: `agent-service/src/agent.ts`（`buildUserMessage`）
- Test: `agent-service/test/validate.test.ts`、`agent-service/test/scenarios.test.ts`

**Step 1：写失败测试**

```ts
// validate.test.ts
test("briefing 可选，必须是对象", () => {
  const req = sampleRequest();
  assert.doesNotThrow(() => validateTurnRequest({ ...req, briefing: { forces: { mine: 100 } } }));
  assert.throws(() => validateTurnRequest({ ...req, briefing: "x" }), /briefing/);
});
```

**Step 2：跑测试确认失败**

```bash
cd agent-service && node --test test/validate.test.ts
```

**Step 3：类型与校验**

`types.ts`：

```ts
/** 引擎算好的战况简报（结构由 WarBriefing.gd 给出，服务端不解释内容）。 */
export interface WarBriefing {
  forces?: Record<string, unknown>;
  supply?: Record<string, unknown>;
  doors?: Array<Record<string, unknown>>;
  threats?: Array<Record<string, unknown>>;
  reach?: Array<Record<string, unknown>>;
}
```

`TurnRequest` 加 `briefing?: WarBriefing;`。

`validate.ts` 的 `validateTurnRequest` 里：

```ts
  if (body.briefing !== undefined) {
    if (typeof body.briefing !== "object" || body.briefing === null || Array.isArray(body.briefing)) {
      throw new ValidationError("bad_schema", "briefing must be an object");
    }
  }
```

**Step 4：`buildUserMessage` 渲染**

在 `dynamicPart` 的 `本轮次` 之前插入：

```ts
    req.briefing ? "战况简报（引擎真值）：\n" + JSON.stringify(req.briefing) : "",
```

（拼空串即可，不需要 filter。）

**Step 5：实现 `WarBriefing.gd`**

结构（全部引擎真值，不改状态）：

```gdscript
# 战况简报：双方兵力/粮草/城门/威胁/可达。只读，不改战局。
extends Resource

const OPENING_KEY = "AI.开场兵力.{0}"

func build(wv, wf, map) -> Dictionary:
	var mine = []
	var foes = []
	for wa in wf.get_war_actors(false, true):
		if wa == null or wa.disabled or not wa.has_position():
			continue
		if wa.wvId == wv.id:
			mine.append(wa)
		else:
			foes.append(wa)
	return {
		"forces": _forces(wv, wf, mine, foes),
		"supply": _supply(wv, wf, mine, foes),
		"doors": _doors(map),
		"threats": _threats(map, foes, mine),
		"reach": _reach(map, mine),
	}

func _forces(wv, wf, mine, foes) -> Dictionary:
	var m = _sum(mine)
	var f = _sum(foes)
	var key = OPENING_KEY.format([wv.id])
	var opening = wf.get_env_dict(key)
	if opening.empty():
		opening = {"mine": m, "enemy": f}
		wf.set_env(key, opening)
	return {"mine": m, "enemy": f, "opening_mine": int(opening["mine"]),
		"opening_enemy": int(opening["enemy"]), "ratio": float(m) / max(1.0, float(f))}

func _supply(wv, wf, mine, foes) -> Dictionary:
	# 每日消耗 = Σ兵力/250（与引擎一致），可支撑天数 = 粮草/日耗
	var mine_daily = max(1, int(_sum(mine) / 250.0))
	var enemy_daily = max(1, int(_sum(foes) / 250.0))
	return {"mine_rice": int(wv.rice), "mine_daily": mine_daily,
		"mine_days": int(wv.rice) / mine_daily, "enemy_rice": _enemy_rice(wv),
		"enemy_daily": enemy_daily, "days_left": 30 - int(wf.date)}
```

`_doors`：遍历 `map.idsByBlockCN` 的「城门」「太守府」，输出 `{pos:[x,y], kind, hp, occupant}`（`occupant` 用 `DataManager.get_war_actor_by_position`，无人写 `null`；城门 hp 用 `clCity.get_door_hp`）。

`_threats`：对每个敌将 `wa`，按 `wa.get_max_action_ap()` 估：
- 我方哪些武将在其 `get_attack_distance()` 内 → `{who, can_hit:[ids]}`；
- `map.aStar.update_map_for_actor(wa)` 后对每个城门格 `get_path`，按 `_step_ap` 累加 ≤ ap_max 则威胁该门。
- 单次投影预算 200ms；超时降级为「只算最近的 3 个目标」。

`_reach`：对每个我方武将，算到「每个城门格 + 太守府格」的 ap 与是否当天可达。

**性能注意：** `update_map_for_actor` 会改写全局 A* 的权重/阻挡状态，每个 wa 算完必须恢复（GDScript 无 try/finally，用「算完立刻把主将再 update 一次」的显式收尾）。

**Step 6：`StateProjection.build` 拼上**

```gdscript
	"briefing": _ensure_briefing().build(wv, wf, map),
```

加成员 `var _briefing = null` 与 `_ensure_briefing()`（`Global.load_script`）。

**Step 7：跑测试**

```bash
cd agent-service && node --test test/validate.test.ts test/scenarios.test.ts && npm test
godot --no-window --path bwdl --check-only -s res://packed/sgz_script/war/AI/WarBriefing.gd
```

**Step 8：提交**

```bash
git add bwdl/packed/sgz_script/war/AI/WarBriefing.gd bwdl/packed/sgz_script/war/AI/StateProjection.gd \
  agent-service/src/types.ts agent-service/src/validate.ts agent-service/src/agent.ts \
  agent-service/test/validate.test.ts
git commit -m "feat(ai-agent): 战况简报（兵力/粮草/城门/威胁/可达）由引擎生成"
```

---

### Task 8：提示词重写为打法手册

**为什么：** 现有提示词约 6000 字，规则字典占大半、互相打补丁；要求模型做它做不到的事（记第 1 天兵力、60% 触发推进）。简报与工具就位后，提示词只留「怎么打」。

**Files:**
- Modify: `agent-service/src/agent.ts`（`PROMPT_*` 五段 → 单一 `SYSTEM_PROMPT` 或保留分段但重写内容）
- Modify: `agent-service/test/turn.test.ts`、`agent-service/test/trace.test.ts`（提示词锚点）
- Modify: `agent-service/test/scenarios.test.ts`（若有长度断言）

**Step 1：先跑现有测试看锚点**

```bash
cd agent-service && grep -n "SYSTEM_PROMPT\|战场指挥官\|提示词" test/turn.test.ts test/trace.test.ts test/scenarios.test.ts | head -20
```

**Step 2：写新提示词**

结构（≤2500 汉字）：

1. **身份与胜负条件**（3 行）：你是攻/守方；杀敌主将、破城、粮尽三条判负条件；「你只做取舍，数字由工具给」。
2. **每回合流程**（编号 5 步）：读简报 → 定/改模式 → 给每个武将派任务 → 用 `move_to` / `estimate_attack` / `stratagem` 执行 → `end` 写 `campaign`。
3. **攻方手册**（6 条，量化触发全部来自简报字段）：
   - 主攻门 = `briefing.threats` 里我方可最快到达、且守军最少的门；
   - 开局 3 天内不冲门，先占门外 2 格射程带；
   - `supply.mine_days <= 3` 时必须决战或撤；
   - 敌主将 `hp <= 50` 且我方有 2 人相邻 → 斩首；
   - 城门 `hp <= 30` → 集火破门；
   - 破门后优先占太守府相邻格，不要追残兵。
4. **守方手册**（6 条）：
   - 主攻门 = `briefing.threats` 里敌方最早到的门；必须有人驻守；
   - 门耐久 < 40 时，派 1 人贴门、其余在门后 1 格；
   - 敌已破门 → 全部收缩到太守府，用弓待机；
   - 敌粮 `supply.enemy_days <= 2` → 不出战，拖；
   - 我方 `supply.mine_days <= 2` → 主动出击抢米屋；
   - 主将不单独出城。
5. **野战手册**（5 条）：射程带（弓 4/骑 3）、地形（山/水消耗）、绕后、`estimate_attack` 档位用法（<均势不打）、撤退条件。
6. **计策原则**（4 条）：只留「何时用哪类」，数值交给 `estimate_stratagem`；命中率 < 50% 不用；留 1/3 机动力做后手。
7. **禁忌清单**（8 条，逐条来自 trace 高频错误）：不要自己算 path、不要重复调 `list_legal_actions`、不要记数字、不要在动作结果已给最新状态时再 `inspect_unit`、不要隔着城墙用计（`estimate_stratagem` 已含阻挡）、不要把 `reasoning` 写成散文、不要在无人可动时继续尝试动作、不要输出纯文本。

**Step 3：删除自相矛盾的两句**

- 删除 `agent.ts` 里「城门耐久看不到，别猜」这类表述（简报已给 `doors[].hp`）；
- 统一「只输出工具调用」与 `reasoning` 的关系：`reasoning` 是工具参数，不是正文；正文一律不输出。

**Step 4：更新锚点断言**

`turn.test.ts` / `trace.test.ts` 里对提示词的 `assert.match` 改为新首段「战场指挥官」与「每回合流程」；若断言了具体旧句子，删除。

**Step 5：跑测试与长度检查**

```bash
cd agent-service && npm test
node -e "const s=require('fs').readFileSync('src/agent.ts','utf8');const m=s.match(/SYSTEM_PROMPT[\s\S]*?\]\.join/);console.log('prompt bytes', m?m[0].length:0)"
```

Expected: 测试 PASS；提示词源文本 ≤ 2500 汉字（约 7500 字节，含转义）。

**Step 6：跑一次 eval 对比**

```bash
cd agent-service && node --env-file=.env scripts/eval.ts --dir eval/war --runs 1
```

把通过率写进设计文档「调参记录」。**若通过率下降，先回滚提示词，不要继续 T9。**

**Step 7：提交**

```bash
git add agent-service/src/agent.ts agent-service/test/turn.test.ts agent-service/test/trace.test.ts
git commit -m "refactor(ai-agent): 战场提示词重写为打法手册（≤2500 字，量化触发来自简报）"
```

---

### Task 9：跨回合战役记忆

**为什么：** 每回合新会话，只回喂上回合最后一句 reasoning（`sessionStore`），等于失忆。改成模型自己写「战役计划」，下一回合原样回喂；客观数字仍由简报给。

**Files:**
- Create: `agent-service/src/campaign-store.ts`
- Modify: `agent-service/src/tools.ts`（`end` 参数）
- Modify: `agent-service/src/types.ts`（`TurnRequest.campaign_key`）
- Modify: `agent-service/src/validate.ts`
- Modify: `agent-service/src/agent.ts`（`buildUserMessage` + 读取/写入）
- Modify: `bwdl/packed/sgz_script/war/AI/StateProjection.gd`（`campaign_key`）
- Test: `agent-service/test/campaign-store.test.ts`、`agent-service/test/session.test.ts`

**Step 1：写失败测试**

```ts
// campaign-store.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { CampaignStore } from "../src/campaign-store.ts";

test("按 campaign_key + vstate 存取，超长截断，隔离另一势力", () => {
  const s = new CampaignStore(50);
  s.update("k1", 2, { mode: "强攻", plan: "x".repeat(700), assignments: {}, notes: "" });
  const got = s.get("k1", 2)!;
  assert.ok(got.plan.length <= 600);
  assert.equal(s.get("k1", 3), null);
});
```

**Step 2：跑测试确认失败**

```bash
cd agent-service && node --test test/campaign-store.test.ts
```

**Step 3：实现 `CampaignStore`**

```ts
export interface CampaignPlan {
  mode: string;
  plan: string;
  assignments: Record<string, string>;
  notes: string;
}

export class CampaignStore {
  private map = new Map<string, { value: CampaignPlan; at: number }>();
  constructor(private ttlMs = 30 * 60 * 1000) {}
  private key(k: string, v: number) { return k + "#" + v; }
  get(k: string | undefined, vstate: number): CampaignPlan | null {
    if (!k) return null;
    this.cleanup();
    return this.map.get(this.key(k, vstate))?.value ?? null;
  }
  update(k: string | undefined, vstate: number, plan: CampaignPlan): void {
    if (!k) return;
    this.map.set(this.key(k, vstate), { value: plan, at: Date.now() });
  }
  clear(): void { this.map.clear(); }
  private cleanup(): void {
    const now = Date.now();
    for (const [k, v] of this.map) if (now - v.at > this.ttlMs) this.map.delete(k);
  }
}
export const campaignStore = new CampaignStore();
```

截断 600 字放在 `end` 工具里做（按码点截断，用 `Array.from(s).slice(0,600).join("")`）。

**Step 4：`end` 工具加参数**

```ts
        campaign: {
          type: "object",
          description: "本回合定下的战役计划（下一回合你会看到它，总长≤600字）",
          properties: {
            mode: { type: "string", description: "强攻/稳守/斩首/保将/抢粮" },
            plan: { type: "string", description: "两三句话的作战计划" },
            assignments: { type: "object", description: "每个武将的任务，键是武将 id" },
            notes: { type: "string", description: "需要记住的坑" },
          },
          additionalProperties: false,
        },
```

`execute` 里 `state.ended` 之后调 `campaignStore.update(session.req.campaign_key, session.req.controlled_vstate_id, campaign)`。

**Step 5：`buildUserMessage` 回喂**

在 `dynamicPart` 前部加：

```ts
  const campaign = campaignStore.get(req.campaign_key, req.controlled_vstate_id);
  const campaignText = campaign
    ? "你上回合定下的战役计划：" + JSON.stringify(campaign)
    : "（这是一场新战役，还没有战役计划）";
```

并拼进 `dynamicPart`。

`runTurn` 里原来的 `sessionStore.get` 改为 `null`（战役记忆取代它），`sessionStore.update` 调用删除。`SessionStore` 类保留，等稳定后再删。

**Step 6：`StateProjection` 加 `campaign_key`**

```gdscript
	"campaign_key": "{0}-{1}-{2}".format([wv.id, wf.date, DataManager.war_control_sort_no]),
```

关键是同一场战争内稳定不变（已含攻方 id、日期、控制序号）。

**Step 7：校验 `campaign_key`**

`validate.ts`：

```ts
  if (body.campaign_key !== undefined && typeof body.campaign_key !== "string") {
    throw new ValidationError("bad_schema", "campaign_key must be a string");
  }
```

**Step 8：跑测试**

```bash
cd agent-service && node --test test/campaign-store.test.ts test/session.test.ts && npm test
```

**Step 9：提交**

```bash
git add agent-service/src/campaign-store.ts agent-service/src/tools.ts agent-service/src/types.ts \
  agent-service/src/validate.ts agent-service/src/agent.ts agent-service/test/campaign-store.test.ts \
  bwdl/packed/sgz_script/war/AI/StateProjection.gd
git commit -m "feat(ai-agent): 跨回合战役记忆（模型写计划，下回合回喂）"
```

---

## 4. P2：白兵战 Agent

### Task 10：快照 v3（障碍表 + 全单位坐标 + 己方属性）

**为什么：** 现状每个兵种只给「离敌主将最近的一个单位坐标」，看不到阵型与各单位血量；更没有障碍表，而引擎移动是严格三线规则、两个方向被挡就原地不动（`IUnitLogic.gd:483-506`）。模型看不见障碍时，意图必然落空。

**Files:**
- Modify: `bwdl/packed/sgz_script/battle/AI/BattleProjection.gd`
- Modify: `agent-service/src/types.ts`（`BattleSnapshotV3`）
- Modify: `agent-service/src/validate.ts`（接受 v2/v3）
- Test: `agent-service/test/battle-gdscript.test.ts`（标记断言）

**Step 1：写失败测试**

在 `test/battle-gdscript.test.ts` 的场景断言里加：

```ts
  const payload = JSON.parse(marker(out, "BATTLE_PAYLOAD"));
  assert.equal(payload.battle_version, 3);
  assert.equal(typeof payload.grid, "object");
  assert.equal(payload.grid.rows.length, 10);
  assert.equal(payload.grid.rows[0].length, 16);
  assert.ok(Array.isArray(payload.controlled.units_detail));
  assert.ok(payload.controlled.morale >= 0);
```

（`marker` 已存在，`BATTLE_PAYLOAD` 由 `gdharness/battle_ai/Main.gd:93` 打印。）

**Step 2：跑测试确认失败**

```bash
cd agent-service && node --test test/battle-gdscript.test.ts
```

Expected: FAIL（version 2 / grid undefined）。未装 Godot 时 skip，此时改用 `node --test test/battle-plan.test.ts` 的 v3 校验用例作为先行失败测试。

**Step 3：`BattleProjection` 升 v3**

```gdscript
		"battle_version": 3,
```

**Step 4：障碍表（紧凑行字符串）**

不采用「只在 /open 下发一次」：`/open` 请求本身不带快照，而客户端缓存会引入状态。改成每拍下发 10 行 × 16 字符，共 160 字节，代价可忽略：

```gdscript
# 每格一个字符：0=通行且可射，r=不能通行，a=不能射穿，b=两者都是。
func _grid(bf) -> Dictionary:
	var scene = SceneManager.current_scene()
	var rows = []
	for y in range(scene.cell_rows):
		var line = ""
		for x in range(scene.cell_columns):
			var pos = Vector2(x, y)
			var road = scene.get_position_is_roadblock(pos)
			var arrow = scene.get_position_is_arrowblock(pos)
			if road and arrow:
				line += "b"
			elif road:
				line += "r"
			elif arrow:
				line += "a"
			else:
				line += "0"
		rows.append(line)
	return {"rows": rows, "width": scene.cell_columns, "height": scene.cell_rows,
		"legend": "0=可走可射 r=不能走 a=不能射穿 b=都不可"}
```

`payload` 加 `"grid": _grid(bf)`。

**Step 5：全单位坐标 `units_detail`**

```gdscript
func _units_detail(bf, actorId: int) -> Array:
	var ret = []
	for bu in DataManager.battle_units:
		if bu == null or bu.disabled or bu.leaderId != actorId:
			continue
		ret.append({
			"type": bu.get_unit_type(),
			"x": int(bu.unit_position.x), "y": int(bu.unit_position.y),
			"hp": int(bu.get_hp()), "order": bu.get_state(),
			"range": int(bu.get_shoot_distance()),
		})
	return ret
```

`_side_state` 加 `"units_detail": _units_detail(bf, actorId)`，并补 `"morale": int(wa.battle_morale)`、`courage`、`lead`、`power`（`wa.battle_power`）、`hp`、`tactic_point`。

**Step 6：服务端类型与校验**

`types.ts`：

```ts
export interface BattleSnapshotV3 extends Omit<BattleSnapshotV2, "battle_version"> {
  battle_version: 3;
  grid?: { rows: string[]; width: number; height: number; legend?: string };
  controlled: BattleSideV2 & { units_detail?: Array<Record<string, unknown>> };
  enemy: BattleSideV2 & { units_detail?: Array<Record<string, unknown>> };
}
```

`validateBattleSnapshot` 接受 `2 | 3`：

```ts
  if (body.battle_version !== 2 && body.battle_version !== 3) {
    throw new ValidationError("bad_schema", "battle_version must be 2 or 3");
  }
```

返回类型改 `BattleSnapshotV2 | BattleSnapshotV3`；`validateBattlePlan` 的入参同步放宽。

**Step 7：跑测试**

```bash
cd agent-service && node --test test/battle-plan.test.ts test/battle-gdscript.test.ts && npm test
godot --no-window --path bwdl --check-only -s res://packed/sgz_script/battle/AI/BattleProjection.gd
```

**Step 8：提交**

```bash
git add bwdl/packed/sgz_script/battle/AI/BattleProjection.gd \
  agent-service/src/types.ts agent-service/src/validate.ts agent-service/test/battle-gdscript.test.ts
git commit -m "feat(battle-ai): 快照 v3（障碍表/全单位坐标/双方士气等）"
```

---

### Task 11：作战意图 DSL 校验

**为什么：** 把「每拍微操」换成「一次性作战意图 + 触发条件」，模型低频决策、引擎高频执行。先做服务端校验，Godot 执行层在 T12。

**Files:**
- Modify: `agent-service/src/types.ts`（`BattleIntent`）
- Modify: `agent-service/src/battle-plan.ts`
- Test: `agent-service/test/battle-plan.test.ts`

**Step 1：写失败测试**

```ts
test("v3 意图：合法 stance/triggers/tactics 通过，未知 kind 丢弃", () => {
  const snap = { ...baseV2(), battle_version: 3 as const };
  const raw = {
    stance: "斩首",
    base_orders: { 步: "前进", 弓: "待机" },
    triggers: [
      { when: { kind: "my_main_hp_below", value: 40 }, orders: { 将: "后退" } },
      { when: { kind: "unknown_kind" }, orders: { 将: "前进" } },
    ],
    tactics: [{ tactic: "强弩", when: { kind: "enemy_main_in_shoot_range" } }],
    memory: "压上",
    reasoning: "敌主将残血",
  };
  const { plan, rejected } = validateBattlePlan(raw, snap as any);
  assert.equal(plan.stance, "斩首");
  assert.equal(plan.triggers!.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason, /未知触发/);
});
```

**Step 2：跑测试确认失败**

```bash
cd agent-service && node --test test/battle-plan.test.ts
```

**Step 3：类型**

```ts
export type BattleStance = "强攻" | "稳守" | "斩首" | "保将";
export type BattleTriggerKind =
  | "my_main_hp_below" | "enemy_main_hp_below"
  | "soldier_ratio_below" | "soldier_ratio_above"
  | "enemy_main_order" | "enemy_main_in_shoot_range"
  | "enemy_adjacent_main" | "turn_at_least"
  | "my_status_chaos" | "my_status_allout";

export interface BattleTrigger {
  when: { kind: BattleTriggerKind; value?: string | number };
  orders?: Partial<Record<BattleUnitType, BattleOrder>>;
  tactic?: string;
}

export interface BattlePlan {
  orders: Partial<Record<BattleUnitType, BattleOrder>>;
  tactic: string | null;
  stance?: BattleStance;
  base_orders?: Partial<Record<BattleUnitType, BattleOrder>>;
  triggers?: BattleTrigger[];
  tactics?: Array<{ tactic: string; when: { kind: BattleTriggerKind; value?: string | number } }>;
  memory?: string;
  reasoning?: string;
}
```

**Step 4：校验**

`validateBattlePlan` 里：

- `stance`：不在枚举内 → `rejected.push({kind:"plan", value: stance, reason:"未知姿态"})`，忽略；
- `base_orders`：复用 orders 的兵种/命令/存活校验；合法项同时写进 `plan.orders`（兼容旧执行层）；
- `triggers`：≤6 条；`when.kind` 不在白名单 → `rejected.push({kind:"order", value: kind, reason:"未知触发 " + kind})` 并丢弃该条；`orders` 走同一套命令校验；`tactic` 必须在 `legal_tactics`；
- `tactics`：≤3 条，同上；
- `memory/reasoning`：沿用截断。

**Step 5：跑测试**

```bash
cd agent-service && node --test test/battle-plan.test.ts && npm test
```

**Step 6：提交**

```bash
git add agent-service/src/types.ts agent-service/src/battle-plan.ts agent-service/test/battle-plan.test.ts
git commit -m "feat(battle-ai): 作战意图 DSL（stance/base_orders/triggers/tactics）校验"
```

---

### Task 12：意图执行层

**为什么：** 模型给意图，引擎每个 AI 行动轮求值并落命令；计策与规则 AI 走同一 `before_AI_tactic` 路径，不再有异步队列。

**Files:**
- Create: `bwdl/packed/sgz_script/battle/AI/BattleIntentExecutor.gd`
- Modify: `bwdl/packed/sgz_script/battle/Battle_Auto_Run.gd`（step 7 managed 分支）
- Modify: `agent-service/test/battle-gdscript.test.ts`（复制清单）
- Test: 手工 + 契约 harness

**Step 1：实现执行层**

```gdscript
# 白兵战意图执行层：每个 AI 行动轮按意图求值，落命令；计策在 step 7 同步下发。
# 无意图 / 已回退时不接管，仍走 AI_Control。
extends Resource

const INTENT_KEY = "白兵.AI意图.{0}"

func has_intent(actorId: int) -> bool:
	return DataManager.get_env_dict(INTENT_KEY.format([actorId])).get("set", false)

# 求值并写回命令；返回被写入的命令字典（空表示不动）。
# 硬护栏优先于意图：太守府守方主将不后退；主将被贴脸且体力<25不前进。
func apply(actorId: int, bf) -> Dictionary:
	var intent = DataManager.get_env_dict(INTENT_KEY.format([actorId]))
	var wanted = {}
	for ut in intent.get("base_orders", {}).keys():
		wanted[ut] = str(intent["base_orders"][ut])
	for trig in intent.get("triggers", []):
		if _match(trig.get("when", {}), actorId, bf):
			for ut in trig.get("orders", {}).keys():
				wanted[ut] = str(trig["orders"][ut])
	var actor = ActorHelper.actor(actorId)
	var main_unit = _main_unit(actorId)
	for ut in wanted.keys():
		if DataManager.battle_unit_type_hp(actorId, ut) <= 0:
			wanted.erase(ut)
	if wanted.has("将"):
		if bf.get_terrian_cn() == "太守府" and actorId == bf.get_defender_id() and wanted["将"] == "后退":
			wanted["将"] = "待机"
		if main_unit != null and _adjacent_enemy_count(main_unit) > 0 \
			and actor.get_hp() < 25 and wanted["将"] == "前进":
			wanted["将"] = "待机"
	if not wanted.empty():
		bf.set_unit_state(actorId, wanted)
	return wanted

# 计策触发：返回 tactic 名或 ""。由 Battle_Auto_Run step 7 调用，
# 直接走 before_AI_tactic，与规则 AI 同一路径。
func due_tactic(actorId: int, bf) -> String:
	var intent = DataManager.get_env_dict(INTENT_KEY.format([actorId]))
	for t in intent.get("tactics", []):
		if _match(t.get("when", {}), actorId, bf):
			return str(t.get("tactic", ""))
	for trig in intent.get("triggers", []):
		if str(trig.get("tactic", "")) != "" and _match(trig.get("when", {}), actorId, bf):
			return str(trig["tactic"])
	return ""

func _match(when: Dictionary, actorId: int, bf) -> bool:
	var kind = str(when.get("kind", ""))
	var value = when.get("value", null)
	var me = ActorHelper.actor(actorId)
	var enemy = DataManager.get_war_actor(actorId).get_battle_enemy_war_actor()
	match kind:
		"my_main_hp_below":
			return me.get_hp() < int(value)
		"enemy_main_hp_below":
			return enemy.actor().get_hp() < int(value)
		"soldier_ratio_below":
			return _ratio(actorId, enemy.actorId, bf) < float(value)
		"soldier_ratio_above":
			return _ratio(actorId, enemy.actorId, bf) > float(value)
		"enemy_main_order":
			return bf.get_units_state(enemy.actorId, "将") == str(value)
		"enemy_main_in_shoot_range":
			return _in_shoot_range(actorId, enemy.actorId, bf)
		"enemy_adjacent_main":
			return _adjacent_enemy_count(_main_unit(actorId)) > 0
		"turn_at_least":
			return bf.turns() >= int(value)
		"my_status_chaos":
			return int(DataManager.get_war_actor(actorId).get_buff("混乱")["回合数"]) > 0
		"my_status_allout":
			return int(DataManager.get_war_actor(actorId).get_buff("全军死战")["回合数"]) > 0
	return false
```

`_main_unit` / `_adjacent_enemy_count` / `_in_shoot_range` / `_ratio` 照 `AI_Control.gd` 与 `BattleProjection._main_unit` 的写法补（都只读）。

**Step 2：接入 `Battle_Auto_Run`**

`battle_agent` 初始化处加 `intent_executor = Global.load_script(...BattleIntentExecutor.gd)`（仅 `ai_agent_mode`）。

step 7 的 managed 分支：

```gdscript
				if managed:
					if intent_executor != null and intent_executor.has_intent(wa.actorId):
						intent_executor.apply(wa.actorId, bf)
					else:
						var changed = ai_control.think_about_order(wa.actorId)
						bf.set_unit_state(wa.actorId, changed)
				else:
					var changed = ai_control.think_about_order(wa.actorId)
					bf.set_unit_state(wa.actorId, changed)
```

计策段：managed 且意图里有到期计策时：

```gdscript
				if managed and intent_executor != null:
					var tactic = intent_executor.due_tactic(wa.actorId, bf)
					if tactic != "":
						DataManager.common_variable["当前武将"] = wa.actorId
						DataManager.common_variable["值"] = tactic
						FlowManager.add_flow("before_AI_tactic")
						return
```

**Step 3：契约测试复制清单**

`test/battle-gdscript.test.ts` 的复制数组加 `"BattleIntentExecutor.gd"`，并在 `gdharness/battle_ai` 的 `DataManagerStub` 补 `get_env_dict/set_env`、`FakeBattleFight` 补 `get_units_states/get_unit_state/get_battle_sodiers/get_terrian_cn/set_unit_state/turns`（已有的复用）。

**Step 4：语法与测试**

```bash
godot --no-window --path bwdl --check-only -s res://packed/sgz_script/battle/AI/BattleIntentExecutor.gd
cd agent-service && npm test
```

**Step 5：提交**

```bash
git add bwdl/packed/sgz_script/battle/AI/BattleIntentExecutor.gd \
  bwdl/packed/sgz_script/battle/Battle_Auto_Run.gd agent-service/test/battle-gdscript.test.ts
git commit -m "feat(battle-ai): 意图执行层（triggers 求值+硬护栏+同步计策）"
```

---

### Task 13：事件驱动节奏 + 删除异步计策队列 + 提示词

**为什么：** 墙钟 3 秒一拍，命令落地时引擎已走过数个行动轮；计策要排到「安全点」，常过期/被拒。改成事件驱动 + 意图，BattleAgent 可以大幅瘦身。

**Files:**
- Modify: `bwdl/packed/sgz_script/battle/AI/BattleAgent.gd`
- Modify: `agent-service/src/battle-agent.ts`（提示词）
- Test: `agent-service/test/battle-gdscript.test.ts`（节奏断言）

**Step 1：客户端请求节奏**

删掉固定节拍判断，改为：

```gdscript
# 事件驱动：开场一次；之后仅在「有变化」且距上次 ≥ MIN_GAP 时请求。
const MIN_GAP_MS := 800

func _should_request(bf, now: int) -> bool:
	if _session_id == "":
		return true
	if now - _last_tick_at < MIN_GAP_MS:
		return false
	var digest = _digest(bf)
	if digest == _last_digest and now - _last_tick_at < 8000:
		return false
	return true

func _digest(bf) -> String:
	# 引擎回合、双方主将体力档、兵力档、命令、buff 数量
	var parts = [str(bf.turns())]
	for aid in [_actor_id, _enemy_id(bf)]:
		var wa = DataManager.get_war_actor(aid)
		if wa == null:
			continue
		parts.append(str(int(wa.actor().get_hp() / 25)))
		parts.append(str(int(bf.get_battle_sodiers(aid) / 500)))
		parts.append(to_json(bf.get_units_states(aid)))
		parts.append(str(wa.dic_buffs.keys().size()))
	return "|".join(PoolStringArray(parts))
```

暂停态（`_interval()` 已判）仍不请求：在 `tick()` 里把 `if now < _next_tick_at: return` 换成 `if not _should_request(bf, now): return`；成功回包后记 `_last_tick_at = OS.get_ticks_msec()`、`_last_digest = _digest(bf)`。成员变量加 `_last_tick_at / _last_digest`，并在 `_reset` 里初始化。

**Step 2：删除异步计策队列**

删除成员 `_tactic_queue/_tactic_busy/_tactic_sent_at/_tactic_sent_name/_tactic_points_before/_tactic_buff_before` 与函数 `_queue_tactic/_reject_tactic/_try_execute_tactic`；`tick()` 里的 `_try_execute_tactic(bf)` 调用删除；`_reset/_fallback/end_battle` 里相关清理删除。

`_apply_plan` 改为：

```gdscript
func _apply_plan(plan: Dictionary, rejected, plan_tick: int) -> void:
	var bf = DataManager.get_current_battle_fight()
	if bf == null:
		return
	# 意图整份存进 env，执行层每个 AI 行动轮求值；不再在这里直接落命令。
	var intent = {"set": true}
	for key in ["stance", "base_orders", "triggers", "tactics", "memory", "reasoning"]:
		if plan.has(key):
			intent[key] = plan[key]
	DataManager.set_env("白兵.AI意图.{0}".format([_actor_id]), intent)
	# 兼容旧 orders：仍先落一次，让模型看到立即反馈。
	var orders = plan.get("orders", {})
	if typeof(orders) == TYPE_DICTIONARY and not orders.empty():
		bf.set_unit_state(_actor_id, orders)
	_last_plan = {"tick": plan_tick, "orders": orders, "orders_applied": orders.keys(),
		"orders_rejected": [], "tactic": plan.get("tactic", null),
		"tactic_status": "intent" if plan.get("tactic", null) != null else "none",
		"reason": "", "age_ms": 0}
	_last_plan_at = OS.get_ticks_msec()
```

**Step 3：回退时清意图**

`_fallback` 里加 `DataManager.unset_env("白兵.AI意图.{0}".format([_actor_id]))`，避免回退本地后仍被旧意图覆盖。

**Step 4：重写白兵战提示词**

`battle-agent.ts` 的 `BATTLE_SYSTEM_PROMPT` 改为：

- 白兵战目标：击溃敌主将 / 迫使后退 / 消耗兵力；
- 三线规则：前进/待机/后退的真实含义，**前进只朝敌主将方向挪，模型无法指定绕行路径**；
- 障碍：`grid.rows` 的 `0/r/a/b` 含义；`r` 走不进、`a` 射不穿；
- 伤害与 C 值（保留原段落，精简）；
- 射程：弓 4/骑 3/枪 2，`enemy_main_in_shoot_range` 现已含障碍判定；
- 输出：意图 JSON（stance/base_orders/triggers/tactics/memory），triggers ≤6、tactics ≤3；
- 不要在意图里写具体坐标（引擎不按坐标执行）。

`BATTLE_MAX_TOKENS` 从 600 提到 900（意图 JSON 比单条 orders 长）。

**Step 5：跑测试**

```bash
cd agent-service && npm test
godot --no-window --path bwdl --check-only -s res://packed/sgz_script/battle/AI/BattleAgent.gd
```

`test/battle-gdscript.test.ts` 里对 `BATTLE_ORDER_CALLS` / `BATTLE_TACTIC_FLOW` 的断言按新语义调整：计策不再由 BattleAgent 触发，断言改为「意图 env 已写入」。

**Step 6：实机验证**

```bash
make run
```

打一场白兵战，确认：AI 命令在多个行动轮内保持不跳变；模型不再每 3 秒刷一次；计策在 AI 行动轮内同步生效（不出现「排队中/过期」）。

**Step 7：提交**

```bash
git add bwdl/packed/sgz_script/battle/AI/BattleAgent.gd agent-service/src/battle-agent.ts \
  agent-service/test/battle-gdscript.test.ts
git commit -m "refactor(battle-ai): 事件驱动节奏，删除异步计策队列，改用作战意图"
```

---

### Task 14：白兵战 eval（2 局面）

**Files:**
- Create: `agent-service/eval/battle/main-hp-low.json`
- Create: `agent-service/eval/battle/enemy-in-range.json`
- Modify: `agent-service/scripts/eval.ts`（支持 `--kind battle`）
- Test: `agent-service/test/eval-fixtures.test.ts`（校验 battle fixtures）

**Step 1：fixture 格式**

```json
{
  "name": "主将残血：必须保将",
  "snapshot": { "...": "完整 BattleSnapshotV3" },
  "assert": {
    "must_stance": ["保将"],
    "must_trigger_kinds": ["my_main_hp_below"],
    "forbid_orders": { "将": "前进" }
  }
}
```

**Step 2：`scripts/eval.ts` 加 battle 分支**

```ts
if (arg("--kind", "war") === "battle") {
  const session = battleStore.create({ /* 用 fixture 里的 battle_key/actors/side/diff */ });
  const res = await tickBattle(session, fx.snapshot, { mode: "pi", config });
  const plan = res.plan;
  // 断言 stance / triggers[].when.kind / orders
}
```

用 `battleStore.create` 与 `tickBattle` 直接驱动，不起 HTTP。

**Step 3：跑**

```bash
cd agent-service && node --env-file=.env scripts/eval.ts --dir eval/battle --kind battle --runs 3
```

记录通过率。

**Step 4：提交**

```bash
git add agent-service/eval/battle agent-service/scripts/eval.ts agent-service/test/eval-fixtures.test.ts
git commit -m "test(battle-ai): 白兵战固定局面 eval（保将/射程）"
```

---

## 5. 验证清单（全部完成后跑一遍）

```bash
# 1. 服务端全量测试
cd agent-service && npm test

# 2. 关键脚本语法
for f in \
  packed/sgz_script/war/AI/War_AI_behavior_llm.gd \
  packed/sgz_script/war/AI/AttackProjection.gd \
  packed/sgz_script/war/AI/WarBriefing.gd \
  packed/sgz_script/battle/AI/BattleProjection.gd \
  packed/sgz_script/battle/AI/BattleIntentExecutor.gd \
  packed/sgz_script/battle/AI/BattleAgent.gd ; do
  godot --no-window --path bwdl --check-only -s "res://$f" || echo "FAIL $f"
done

# 3. 游戏内两种难度各打一场（大模型 / 非大模型）
make run

# 4. eval 前后对比
cd agent-service && node --env-file=.env scripts/eval.ts --dir eval/war --runs 1
```

**验收标准：**

1. `npm test` 全绿；新增 4 个测试文件（metrics / eval-fixtures / campaign-store / battle-plan 增量）。
2. 非「大模型」难度：零网络请求、行为与改动前完全一致（`make run` 打一场普通难度确认）。
3. 战场 AI 不再出现「第 1 步不相邻」；`move_to` 结果含「约 K 天到」。
4. 白兵战 AI 命令在多个行动轮内稳定，不再每 3 秒刷；计策不再出现「排队中/过期」。
5. eval 通过率不低于改动前基线（记录进设计文档「调参记录」）。

---

## 6. 调参记录（实施后填写）

| 日期 | 改动 | eval 通过率 | 观测到的问题 |
|---|---|---|---|
| 2026-11-30 | 基线（改动前） | __/4 | |
| | T8 提示词 | __/4 | |
| | T13 白兵战意图 | __/2 | |
