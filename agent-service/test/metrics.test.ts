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
