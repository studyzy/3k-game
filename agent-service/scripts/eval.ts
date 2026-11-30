// 固定局面评测：真实 LLM 决策，stub 执行器推进状态。
//
// opt-in，不进 npm test（test glob 只匹配 test/*.test.ts）。
// 用法：npm run eval -- --dir eval/war --runs 1
// 需要 .env 里的 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL。
//
// 判定只看动作序列（工具名），状态推进由 stub 模拟：只更新行动者的位置与机动力，
// 不结算伤害/计策/白兵，也不重新计算合法动作。因此它适合回答
// 「模型在这个局面里是否做了该做的动作」，不能用来验证战果。
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { startTurn } from "../src/agent.ts";
import { parseConfig } from "../src/config.ts";
import type { LegalAction, ToolName, TurnRequest } from "../src/types.ts";
import type { ToolResultPayload } from "../src/types.ts";

interface Assertion {
  must_tools?: string[];
  forbid_tools?: string[];
  max_actions?: number;
  min_actions?: number;
}

interface Fixture {
  name: string;
  request: TurnRequest;
  assert: Assertion;
}

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

/** stub 执行：只更新行动者的位置与机动力，不结算伤害/计策。 */
function stubResult(action: LegalAction, req: TurnRequest, seq: number): ToolResultPayload {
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
    ok: true,
    outcome: action.tool + " 执行完毕（stub：未结算战果）",
    units,
    legal_actions: req.legal_actions,
    economy: req.economy,
  };
}

function judge(assertion: Assertion, tools: string[]): string[] {
  const fail: string[] = [];
  for (const t of assertion.must_tools ?? []) if (!tools.includes(t)) fail.push("缺少必须动作 " + t);
  for (const t of assertion.forbid_tools ?? []) if (tools.includes(t)) fail.push("出现禁止动作 " + t);
  if (assertion.max_actions !== undefined && tools.length > assertion.max_actions) {
    fail.push("动作过多 " + tools.length + " > " + assertion.max_actions);
  }
  if (assertion.min_actions !== undefined && tools.length < assertion.min_actions) {
    fail.push("动作过少 " + tools.length + " < " + assertion.min_actions);
  }
  return fail;
}

/** 跑一个局面一个回合：驱动会话直到 end / 超时 / 错误，返回执行的工具序列。 */
async function runOnce(fx: Fixture, config: ReturnType<typeof parseConfig>): Promise<{ tools: string[]; note: string }> {
  const { session } = startTurn(fx.request, { mode: "pi", config });
  const tools: ToolName[] = [];
  const req = fx.request;
  for (let step = 0; step < 60; step++) {
    const r = await session.nextAction(120_000);
    if (r.type === "progress") continue;
    if (r.type === "ask") {
      // stub 没有引擎：只查将到不了、用计命中率未知，如实回答「无法预估」。
      session.submitAnswers(r.asks.map((a) => ({ id: a.id, data: { ok: false, summary: "stub 执行器无法预估" } })));
      continue;
    }
    if (r.type === "end") return { tools, note: "end" };
    if (r.type === "idle_timeout") return { tools, note: "idle_timeout" };
    if (r.type === "error") return { tools, note: "error: " + r.message };
    if (r.type !== "action") return { tools, note: r.type };
    const act = r.action.action;
    tools.push(act.tool);
    session.submitResult(r.action.seq, stubResult(act, req, r.action.seq));
  }
  return { tools, note: "step_limit" };
}

async function main(): Promise<void> {
  const dir = path.resolve(arg("--dir", "eval/war"));
  const runs = Number(arg("--runs", "1"));
  const config = parseConfig([], process.env as Record<string, string | undefined>);
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  let passed = 0;
  let total = 0;
  for (const file of files) {
    const fx = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as Fixture;
    for (let run = 0; run < runs; run++) {
      total++;
      const { tools, note } = await runOnce(fx, config);
      const fail = judge(fx.assert, tools);
      if (note !== "end" && note !== "step_limit") fail.push("回合未正常结束：" + note);
      const ok = fail.length === 0;
      if (ok) passed++;
      console.log((ok ? "PASS " : "FAIL ") + fx.name + "  [" + file + "]");
      console.log("      actions=" + (tools.join(",") || "(无)") + "  结束=" + note);
      for (const f of fail) console.log("      - " + f);
    }
  }
  console.log("\n通过 " + passed + "/" + total);
  if (passed < total) process.exitCode = 1;
}

void main();
