import test from "node:test";
import assert from "node:assert/strict";
import { apLeftOf, apTotalOf, metricsFromTrace } from "../src/metrics.ts";
import type { DecisionTrace } from "../src/trace.ts";
import { READ_TOOL_NAMES } from "../src/tools.ts";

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

test("机动力合计只算我方且排除 disabled", () => {
  const units: Array<Record<string, unknown>> = [
    { vstate: 1, ap: 3, ap_max: 10 },
    { vstate: 1, ap: 0, ap_max: 8 },
    { vstate: 2, ap: 9, ap_max: 9 },
  ];
  assert.equal(apLeftOf(units, 1), 3);
  assert.equal(apTotalOf(units, 1), 18);

  const withDisabled: Array<Record<string, unknown>> = [
    ...units,
    { vstate: 1, ap: 5, ap_max: 12, disabled: true },
  ];
  assert.equal(apLeftOf(withDisabled, 1), 3);
  assert.equal(apTotalOf(withDisabled, 1), 18);
});

test("机动力字段是脏值时跳过该字段，不污染合计", () => {
  const units: Array<Record<string, unknown>> = [
    { vstate: 1, ap: 3, ap_max: 10 },
    { vstate: 1, ap: "abc", ap_max: 8 },
    // ap 字段改名成 apMax：读不到就不能凭空多算
    { vstate: 1, ap: 4, apMax: 99 },
  ];
  assert.equal(apLeftOf(units, 1), 7);
  assert.equal(apTotalOf(units, 1), 18);
});

test("只读工具清单与 tools.ts 单一来源一致（不含不存在的工具）", () => {
  assert.ok((READ_TOOL_NAMES as readonly string[]).includes("estimate_stratagem"));
  assert.ok(!(READ_TOOL_NAMES as readonly string[]).includes("estimate_attack"));
  const m = metricsFromTrace(fakeTrace([
    { seq: 1, at_ms: 0, type: "tool_call", tool: "estimate_moves" },
    { seq: 2, at_ms: 0, type: "tool_call", tool: "estimate_attack" },
  ]));
  assert.equal(m.reads, 1);
});

test("未移动也算停滞；非移动工具不计", () => {
  const m = metricsFromTrace(fakeTrace([
    { seq: 1, at_ms: 0, type: "tool_result", tool: "move", ok: true, text: "未移动（(5,5)）；原因：路径为空" },
    { seq: 2, at_ms: 0, type: "tool_result", tool: "stratagem", ok: true, text: "命中" },
  ]));
  assert.equal(m.move_stalls, 1);
  assert.equal(m.tool_errors, 0);
});
