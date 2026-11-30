// 固定局面评测：真实 LLM 决策，stub 执行器推进状态。
//
// opt-in，不进 npm test（test glob 只匹配 test/*.test.ts）。
// 用法：npm run eval -- --runs 1                          # 默认 --kind war
//      npm run eval -- --kind battle --runs 3             # 白兵战（读 eval/battle）
// 需要 .env 里的 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL（npm run eval 用 --env-file-if-exists 自动加载）。
//
// 战争侧判定只看动作序列（tool + actor + target），状态推进由 stub 模拟：只更新行动者的位置与机动力，
// 不结算伤害/计策/白兵，也不重新计算合法动作。因此它适合回答
// 「模型在这个局面里是否做了该做的动作」，不能用来验证战果。
//
// 白兵战侧只有一拍：快照进、作战意图（stance/base_orders/triggers/tactics）出，没有执行器可推进，
// 判定直接看这份意图。两套判定互不相干，按 --kind 分流。
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { startTurn } from "../src/agent.ts";
import { tickBattle } from "../src/battle-agent.ts";
import { battleStore } from "../src/battle-session.ts";
import { BATTLE_ORDERS, BATTLE_STANCES, BATTLE_TRIGGER_KINDS, BATTLE_UNIT_TYPES } from "../src/battle-plan.ts";
import { parseConfig } from "../src/config.ts";
import { validateBattleSnapshot } from "../src/validate.ts";
import type {
  BattleOrder, BattlePlan, BattleSnapshotV3, BattleUnitType, LegalAction, ToolName, ToolResultPayload, TurnRequest,
} from "../src/types.ts";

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

/**
 * 白兵战断言：全部是「命中其一即过」的宽松条件 + 若干禁止项。
 * 模型可能只给 triggers 不给 stance，也可能只给 base_orders 不给 triggers，
 * 所以 must_* 一律按「任一命中」判定，避免把表达同一意图的不同写法判成失败。
 */
interface BattleAssertion {
  must_stance?: string[];
  must_trigger_kinds?: string[];
  /** 单个命令，或「可接受命令集合」（数组表示命中其一即通过）。 */
  must_orders?: Partial<Record<string, string | string[]>>;
  forbid_orders?: Partial<Record<string, string>>;
  max_triggers?: number;
  max_tactics?: number;
}

interface BattleFixture {
  name: string;
  snapshot: BattleSnapshotV3;
  assert: BattleAssertion;
}

/** 一个 fixture 整体驱动的兜底超时：任何路径卡住都按 FAIL 收尾，不让进程挂死。 */
const FIXTURE_TIMEOUT_MS = 5 * 60 * 1000;
/** 单次长轮询的挂起上限（与服务端空闲超时一致）。 */
const POLL_WAIT_MS = 120_000;

function arg(name: string, fallback: string): string {
  // name 自带 "--" 前缀：早期用 "--" + name 拼接在某些环境下会得到 "----kind"，
  // 导致 --kind battle 永远落回默认值（已实测复现）。
  const i = process.argv.indexOf(name);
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

/**
 * 白兵战判定：只看这一拍的作战意图。
 * must_* 都是「任一命中即过」；forbid_orders 看的是合并后的常态命令（base_orders 已覆盖 orders，
 * 与 validateBattlePlan 的合并语义一致），trigger 里的条件命令也算。
 */
function judgeBattle(assertion: BattleAssertion, plan: BattlePlan): string[] {
  const fail: string[] = [];
  const stance = plan.stance ? "stance=" + plan.stance : "stance=(未给)";
  const baseOrders = plan.orders ?? {};
  const triggers = plan.triggers ?? [];
  const tactics = plan.tactics ?? [];
  const summary = stance
    + " orders=" + JSON.stringify(baseOrders)
    + " triggers=" + JSON.stringify(triggers.map((t) => t.when.kind))
    + " tactics=" + JSON.stringify(tactics.map((t) => t.tactic + "@" + t.when.kind));

  if (assertion.must_stance?.length) {
    if (!plan.stance || !assertion.must_stance.includes(plan.stance)) {
      fail.push("姿态不在 " + JSON.stringify(assertion.must_stance) + "  [实际: " + summary + "]");
    }
  }

  if (assertion.must_trigger_kinds?.length) {
    // tactics 的 when 也是触发条件，一并算命中。
    const kinds = new Set<string>([
      ...triggers.map((t) => t.when.kind as string),
      ...tactics.map((t) => t.when.kind as string),
    ]);
    if (!assertion.must_trigger_kinds.some((k) => kinds.has(k))) {
      fail.push("触发条件里没有 " + JSON.stringify(assertion.must_trigger_kinds) + " 之一  [实际: " + summary + "]");
    }
  }

  for (const [unit, want] of Object.entries(assertion.must_orders ?? {})) {
    // want 是数组时表示「命中其一即通过」，单个字符串等价于只有一个候选。
    const accept = Array.isArray(want) ? want : [want];
    const actual = baseOrders[unit as BattleUnitType];
    // undefined 不算命中：模型没给这个兵种的命令，等于没表达该意图。
    if (actual === undefined || !accept.includes(actual)) {
      const label = accept.length === 1 ? accept[0] : JSON.stringify(accept) + " 之一";
      fail.push("命令不符 " + unit + "=" + label + "  [实际: " + summary + "]");
    }
  }

  for (const [unit, order] of Object.entries(assertion.forbid_orders ?? {})) {
    // 允许用 trigger 把主将改回别的命令，只要确实给了不同的值：那说明模型有条件地不前进。
    const overridden = triggers.some((t) => t.orders?.[unit as BattleUnitType] !== undefined
      && t.orders[unit as BattleUnitType] !== order);
    if (baseOrders[unit as BattleUnitType] === order && !overridden) {
      fail.push("常态命令出现禁止组合 " + unit + "=" + order + "  [实际: " + summary + "]");
    }
  }

  if (assertion.max_triggers !== undefined && triggers.length > assertion.max_triggers) {
    fail.push("trigger 过多 " + triggers.length + " > " + assertion.max_triggers);
  }
  if (assertion.max_tactics !== undefined && tactics.length > assertion.max_tactics) {
    fail.push("tactic 过多 " + tactics.length + " > " + assertion.max_tactics);
  }
  return fail;
}

/** 一场白兵战一拍：建会话 → 推快照 → 拿计划 → 判定。返回 null 表示跑通了，失败原因放 fail。 */
async function runBattleOnce(
  fx: BattleFixture, config: ReturnType<typeof parseConfig>,
): Promise<{ plan: BattlePlan | null; note: string; fail: string[] }> {
  const snap = fx.snapshot;
  const session = battleStore.create({
    battleKey: snap.battle_key,
    controlledActorId: snap.controlled_actor_id,
    enemyActorId: snap.enemy_actor_id,
    side: snap.side,
    diffculities: snap.diffculities,
  });
  if (!session) return { plan: null, note: "too_many_sessions", fail: ["建会话失败：too_many_sessions"] };
  try {
    const r = await tickBattle(session, snap, { mode: "pi", config });
    if (r.timeout) return { plan: null, note: "timeout", fail: ["单拍超时（服务端 20s 内未返回）"] };
    const fail = judgeBattle(fx.assert, r.plan);
    if (r.rejected.length > 0) fail.push("被校验拒绝 " + r.rejected.length + " 条：" + r.rejected.map((x) => x.reason).join("; "));
    return { plan: r.plan, note: r.rejected.length > 0 ? "ok(rejected)" : "ok", fail };
  } catch (err) {
    // 模型报错 / 缺 key 等一律按 FAIL，不中断其余局面。
    return { plan: null, note: "error", fail: ["tick 失败：" + (err as Error).message] };
  } finally {
    session.finish("eval");
    battleStore.delete(session.id);
  }
}

async function runWar(dir: string, runs: number, config: ReturnType<typeof parseConfig>): Promise<void> {
  let passed = 0;
  let total = 0;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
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

/** 白兵战：每个 fixture 一拍，判定其作战意图。/ --kind battle 入口。 */
async function runBattle(dir: string, runs: number, config: ReturnType<typeof parseConfig>): Promise<void> {
  let passed = 0;
  let total = 0;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  for (const file of files) {
    const fx = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as BattleFixture;
    // 与 test/eval-fixtures.test.ts 同一口径：快照不合法直接判整局失败，不把坏数据喂给模型。
    try {
      validateBattleSnapshot(fx.snapshot);
    } catch (err) {
      total += runs;
      console.log("FAIL " + fx.name + "  [" + file + "] 快照不合法：" + (err as Error).message);
      continue;
    }
    let fixturePassed = 0;
    for (let run = 0; run < runs; run++) {
      total++;
      const timer = new Promise<{ plan: BattlePlan | null; note: string; fail: string[] }>((resolve) => {
        const t = setTimeout(() => resolve({ plan: null, note: "timeout", fail: ["整体超时 " + FIXTURE_TIMEOUT_MS + "ms"] }), FIXTURE_TIMEOUT_MS);
        (t as any).unref?.();
      });
      const { plan, note, fail } = await Promise.race([runBattleOnce(fx, config), timer]);
      const ok = fail.length === 0;
      if (ok) {
        passed++;
        fixturePassed++;
      }
      console.log((ok ? "PASS " : "FAIL ") + fx.name + "  [" + file + "]");
      if (plan) {
        console.log("      stance=" + (plan.stance ?? "(未给)") + "  orders=" + JSON.stringify(plan.orders)
          + "  triggers=" + JSON.stringify((plan.triggers ?? []).map((t) => t.when))
          + "  tactics=" + JSON.stringify(plan.tactics ?? []));
      }
      console.log("      结束=" + note);
      for (const m of fail) console.log("      - " + m);
    }
    console.log("      => " + fx.name + " " + fixturePassed + "/" + runs);
  }
  console.log("\n通过 " + passed + "/" + total);
  if (passed < total) process.exitCode = 1;
}

async function main(): Promise<void> {
  const kind = arg("--kind", "war");
  const runs = Number(arg("--runs", "1"));
  const config = parseConfig([], process.env as Record<string, string | undefined>);
  if (kind === "battle") {
    await runBattle(path.resolve(arg("--dir", "eval/battle")), runs, config);
    return;
  }
  if (kind !== "war") {
    console.error("未知 --kind：" + kind + "（只支持 war / battle）");
    process.exitCode = 2;
    return;
  }
  await runWar(path.resolve(arg("--dir", "eval/war")), runs, config);
}

void main();
