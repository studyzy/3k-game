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

type Unit = Record<string, unknown>;

function mineOf(units: Unit[], controlledId: number): Unit[] {
  return units.filter((u) => u.vstate === controlledId && u.disabled !== true);
}

/** 我方当前剩余机动力合计（排除 disabled）。 */
export function apLeftOf(units: Unit[], controlledId: number): number {
  return mineOf(units, controlledId).reduce((s, u) => s + Number(u.ap ?? 0), 0);
}

/** 我方机动力上限合计（排除 disabled）。 */
export function apTotalOf(units: Unit[], controlledId: number): number {
  return mineOf(units, controlledId).reduce((s, u) => s + Number(u.ap_max ?? 0), 0);
}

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
