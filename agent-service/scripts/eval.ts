// 固定局面评测：真实 LLM 决策，stub 执行器推进状态。
//
// opt-in，不进 npm test（test glob 只匹配 test/*.test.ts）。
// 用法：npm run eval -- --dir eval/war --runs 1
// 需要 .env 里的 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL（npm run eval 用 --env-file-if-exists 自动加载）。
//
// 判定只看动作序列（tool + actor + target），状态推进由 stub 模拟：只更新行动者的位置与机动力，
// 不结算伤害/计策/白兵，也不重新计算合法动作。因此它适合回答
// 「模型在这个局面里是否做了该做的动作」，不能用来验证战果。
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { startTurn } from "../src/agent.ts";
import { parseConfig } from "../src/config.ts";
import type { LegalAction, ToolName, ToolResultPayload, TurnRequest } from "../src/types.ts";

/** 断言谓词：字符串按工具名匹配；对象按 tool + 可选 actor + 可选 target 全部匹配。 */
type Predicate = string | { tool: string; actor?: number; target?: number };

interface Assertion {
  must_tools?: Predicate[];
  forbid_tools?: Predicate[];
  max_actions?: number;
  min_actions?: number;
}

interface Fixture {
  name: string;
  request: TurnRequest;
  assert: Assertion;
}

/** 一个 fixture 整体驱动的兜底超时：任何路径卡住都按 FAIL 收尾，不让进程挂死。 */
const FIXTURE_TIMEOUT_MS = 5 * 60 * 1000;
/** 单次长轮询的挂起上限（与服务端空闲超时一致）。 */
const POLL_WAIT_MS = 120_000;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

/** stub 执行：只更新行动者的位置与机动力，不结算伤害/计策。 */
function stubResult(action: LegalAction, req: TurnRequest): ToolResultPayload {
  const units = req.units.map((u) => {
    if (u.id !== action.actor) return u;
    const next = { ...u };
    if (action.path && action.path.length > 0) {
      next.pos = action.path[action.path.length - 1];
      next.ap = Math.max(0, Number(u.ap ?? 0) - 4 * action.path.length);
    }
    if (action.pos) next.pos = action.pos;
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

/** tool:actor:target，用于失败文案与动作序列展示。 */
function fmt(a: LegalAction): string {
  return a.tool + ":" + String(a.actor) + ":" + (a.target === undefined ? "-" : String(a.target));
}

function matches(p: Predicate, a: LegalAction): boolean {
  if (typeof p === "string") return a.tool === p;
  if (a.tool !== p.tool) return false;
  if (p.actor !== undefined && a.actor !== p.actor) return false;
  if (p.target !== undefined && (a.target === undefined || a.target !== p.target)) return false;
  return true;
}

function describe(p: Predicate): string {
  if (typeof p === "string") return p;
  return p.tool
    + (p.actor === undefined ? "" : ":actor=" + p.actor)
    + (p.target === undefined ? "" : ":target=" + p.target);
}

function judge(assertion: Assertion, actions: LegalAction[]): string[] {
  const fail: string[] = [];
  const seq = actions.map(fmt).join(", ") || "(无)";
  for (const p of assertion.must_tools ?? []) {
    if (!actions.some((a) => matches(p, a))) fail.push("缺少必须动作 " + describe(p) + "  [实际: " + seq + "]");
  }
  for (const p of assertion.forbid_tools ?? []) {
    if (actions.some((a) => matches(p, a))) fail.push("出现禁止动作 " + describe(p) + "  [实际: " + seq + "]");
  }
  if (assertion.max_actions !== undefined && actions.length > assertion.max_actions) {
    fail.push("动作过多 " + actions.length + " > " + assertion.max_actions + "  [实际: " + seq + "]");
  }
  if (assertion.min_actions !== undefined && actions.length < assertion.min_actions) {
    fail.push("动作过少 " + actions.length + " < " + assertion.min_actions + "  [实际: " + seq + "]");
  }
  return fail;
}

/**
 * 跑一个局面一个回合：驱动会话直到 end / 非预期响应 / 错误 / 步数上限，返回执行的完整动作序列。
 * note 语义：end=正常结束；step_limit=步数用尽；idle_timeout/error/其它=异常（一律 FAIL）。
 */
async function drive(fx: Fixture, config: ReturnType<typeof parseConfig>): Promise<{ actions: LegalAction[]; note: string }> {
  const { session, budget } = startTurn(fx.request, { mode: "pi", config });
  const actions: LegalAction[] = [];
  const req = fx.request;
  const maxSteps = budget.max_actions + 4;
  for (let step = 0; step < maxSteps; step++) {
    const r = await session.nextAction(POLL_WAIT_MS);
    if (r.type === "progress") continue;
    if (r.type === "ask") {
      // stub 没有引擎：只查将到不了、用计命中率未知，如实回答「无法预估」。
      session.submitAnswers(r.asks.map((a) => ({ id: a.id, data: { ok: false, summary: "stub 执行器无法预估" } })));
      continue;
    }
    if (r.type === "end") return { actions, note: "end" };
    if (r.type === "idle_timeout") return { actions, note: "idle_timeout" };
    if (r.type === "error") return { actions, note: "error: " + r.message };
    if (r.type !== "action") {
      // end_battle 及任何非预期响应：服务端可能还在等 Godot 回传，直接中止会话，避免挂死。
      session.fail(new Error("eval: unexpected " + r.type));
      return { actions, note: r.type };
    }
    const act = r.action.action;
    actions.push(act);
    session.submitResult(r.action.seq, stubResult(act, req));
  }
  return { actions, note: "step_limit" };
}

/** 给 drive 加兜底超时：超时同样中止会话并按 FAIL 收尾。 */
async function runOnce(fx: Fixture, config: ReturnType<typeof parseConfig>): Promise<{ actions: LegalAction[]; note: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ actions: LegalAction[]; note: string }>((resolve) => {
    timer = setTimeout(() => resolve({ actions: [], note: "timeout" }), FIXTURE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([drive(fx, config), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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
    let fixturePassed = 0;
    for (let run = 0; run < runs; run++) {
      total++;
      const { actions, note } = await runOnce(fx, config);
      // step_limit / 超时 / 空闲超时 / 报错 / 非预期响应 一律 FAIL：只接受 end。
      const fail = note === "end" ? judge(fx.assert, actions) : ["回合未正常结束：" + note, ...judge(fx.assert, actions)];
      const ok = fail.length === 0;
      if (ok) {
        passed++;
        fixturePassed++;
      }
      console.log((ok ? "PASS " : "FAIL ") + fx.name + "  [" + file + "]");
      console.log("      actions=" + (actions.map(fmt).join(", ") || "(无)") + "  结束=" + note);
      for (const f of fail) console.log("      - " + f);
    }
    console.log("      => " + fx.name + " " + fixturePassed + "/" + runs);
  }
  console.log("\n通过 " + passed + "/" + total);
  if (passed < total) process.exitCode = 1;
}

void main();
