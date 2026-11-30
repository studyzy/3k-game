import test from "node:test";
import assert from "node:assert/strict";
import { emptyPlan, extractJson, validateBattlePlan } from "../src/battle-plan.ts";
import type { BattleSnapshotV2, BattleSnapshotV3 } from "../src/types.ts";
import { validateBattleSnapshot } from "../src/validate.ts";

function snapshot(over: Partial<BattleSnapshotV2> = {}): BattleSnapshotV2 {
  return {
    battle_version: 2,
    battle_key: "b12-b31",
    tick: 1,
    elapsed_ms: 1200,
    diffculities: 4,
    side: "attacker",
    controlled_actor_id: 12,
    enemy_actor_id: 31,
    turn: 1,
    terrain: { name: "plain", is_city: false },
    controlled: {
      name: "张辽", hp: 90, soldiers: 1200, tactic_point: 10,
      buffs: [],
      units: [
        { type: "将", hp: 400, count: 1, order: "待机", x: 6, y: 5, shoot_range: 0, attack_range: 1, dist_to_other_main: 6, other_main_in_shoot_range: false },
        { type: "弓", hp: 250, count: 2, order: "待机", x: 8, y: 3, shoot_range: 4, attack_range: 1, dist_to_other_main: 3, other_main_in_shoot_range: true },
      ],
    },
    enemy: {
      name: "高顺", hp: 88, soldiers: 900, tactic_point: 8,
      buffs: [],
      units: [
        { type: "将", hp: 350, count: 1, order: "待机", x: 12, y: 5, shoot_range: 0, attack_range: 1, dist_to_other_main: 6, other_main_in_shoot_range: false },
      ],
    },
    legal_tactics: [{ name: "强弩", cost: 7, rate: 100, summary: "射程 +2" }],
    last_plan: null,
    ...over,
  };
}

/** v2 fixture 升到 v3：加 grid 与双方 units_detail/morale 等真实字段。 */
function snapshotV3(): Record<string, unknown> {
  const v2 = snapshot();
  return {
    ...v2,
    battle_version: 3,
    grid: {
      rows: Array.from({ length: 10 }, () => "0".repeat(16)),
      width: 16,
      height: 10,
      legend: "0=可走可射 r=不能走 a=不能射穿 b=都不可",
    },
    controlled: {
      ...v2.controlled,
      morale: 82, courage: 71, lead: 88, power: 90,
      units_detail: [
        { type: "将", x: 6, y: 5, hp: 400, order: "待机", shoot_range: 0, attack_range: 1 },
        { type: "弓", x: 8, y: 3, hp: 120, order: "前进", shoot_range: 4, attack_range: 1 },
        { type: "弓", x: 8, y: 4, hp: 130, order: "前进", shoot_range: 4, attack_range: 1 },
      ],
    },
    enemy: { ...v2.enemy, morale: 60, courage: 55, lead: 70, power: 80, units_detail: [] },
  };
}

test("v3 快照通过 validateBattleSnapshot，且 validateBattlePlan 接受 v3", () => {
  const snap = snapshotV3();
  assert.doesNotThrow(() => validateBattleSnapshot(snap));
  const r = validateBattlePlan({ orders: { 弓: "前进" } }, snap as unknown as BattleSnapshotV3);
  assert.deepEqual(r.plan.orders, { 弓: "前进" });
  assert.equal(r.rejected.length, 0);
});

test("battle_version: 4 被拒", () => {
  assert.throws(() => validateBattleSnapshot({ ...snapshotV3(), battle_version: 4 }), /battle_version/);
});

test("v3 grid.rows 不是字符串数组时被拒", () => {
  const snap = snapshotV3();
  (snap.grid as Record<string, unknown>).rows = [1, 2];
  assert.throws(() => validateBattleSnapshot(snap), /grid/);
});

test("extractJson 支持纯 JSON、代码围栏、前后散文与字符串里的花括号", () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson("好的：\n```json\n{\"a\":2}\n```\n"), { a: 2 });
  assert.deepEqual(extractJson('前言 {"a":"}"} 后语'), { a: "}" });
  assert.throws(() => extractJson("not json"));
});

test("extractJson 跳过非 JSON 围栏，取后面 json 围栏里的对象", () => {
  const text = "```text\nhello }\n```\n```json\n{\"a\":1}\n```\n";
  assert.deepEqual(extractJson(text), { a: 1 });
});

test("合法计划：orders 差分 + 一个可用计策 + 按码点截断 memory/reasoning", () => {
  const r = validateBattlePlan({ orders: { 弓: "待机" }, tactic: "强弩", memory: "x".repeat(200) }, snapshot());
  assert.deepEqual(r.plan.orders, { 弓: "待机" });
  assert.equal(r.plan.tactic, "强弩");
  assert.equal(r.plan.memory?.length, 120);
  assert.equal(r.rejected.length, 0);

  const emoji = validateBattlePlan({ memory: "😀".repeat(200), reasoning: "🚩".repeat(250) }, snapshot());
  assert.equal(Array.from(emoji.plan.memory ?? "").length, 120);
  assert.equal(emoji.plan.memory, "😀".repeat(120));
  assert.equal(Array.from(emoji.plan.reasoning ?? "").length, 200);
  assert.equal(emoji.plan.reasoning, "🚩".repeat(200));
});

test("非法兵种、已灭兵种、非法命令、非法计策、战术值不足全部被拒", () => {
  const snap = snapshot({ controlled: { ...snapshot().controlled, tactic_point: 3 } });
  const r = validateBattlePlan({
    orders: { 船: "前进", 骑: "前进", 弓: "冲锋" },
    tactic: "火矢",
  }, snap);
  assert.deepEqual(r.plan.orders, {});
  assert.equal(r.plan.tactic, null);
  assert.equal(r.rejected.length, 4);
  assert.deepEqual(r.plan, emptyPlan());
});

test("空字符串 tactic 视为 null；非对象计划与非法 orders 归入 plan 类拒绝", () => {
  assert.equal(validateBattlePlan({ orders: {}, tactic: "" }, snapshot()).plan.tactic, null);

  const nonObject = validateBattlePlan("x", snapshot());
  assert.deepEqual(nonObject.plan, emptyPlan());
  assert.equal(nonObject.rejected[0].kind, "plan");
  assert.match(nonObject.rejected[0].reason, /不是 JSON 对象/);

  const badOrders = validateBattlePlan({ orders: [1, 2] }, snapshot());
  assert.deepEqual(badOrders.plan, emptyPlan());
  assert.equal(badOrders.rejected[0].kind, "plan");
  assert.match(badOrders.rejected[0].reason, /orders 不是对象/);
});

test("tactic 不是字符串被拒，空字符串仍视为 null", () => {
  const r = validateBattlePlan({ tactic: 5 }, snapshot());
  assert.equal(r.plan.tactic, null);
  assert.deepEqual(r.rejected, [{ kind: "tactic", value: "5", reason: "计策不是字符串" }]);
  assert.equal(r.rejected[0].value, "5");
});

test("超长幻觉计策名在 rejected 里截到 40 字（避免回喂 last_plan 时整场 422）", () => {
  const long = "计".repeat(60);
  const r = validateBattlePlan({ orders: {}, tactic: long }, snapshot());
  assert.equal(r.plan.tactic, null);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].kind, "tactic");
  assert.equal(r.rejected[0].value.length, 40);
});

test("作战意图 DSL：已知 kind 的 trigger 保留，未知 kind 整条丢弃并记「未知触发」", () => {
  const r = validateBattlePlan({
    orders: {},
    stance: "斩首",
    triggers: [
      { when: { kind: "enemy_main_hp_below", value: 50 }, orders: { 弓: "前进" }, tactic: "强弩" },
      { when: { kind: "made_up_kind" }, orders: { 将: "前进" } },
    ],
  }, snapshot());
  assert.equal(r.plan.stance, "斩首");
  assert.equal(r.plan.triggers?.length, 1);
  assert.deepEqual(r.plan.triggers?.[0].when, { kind: "enemy_main_hp_below", value: 50 });
  assert.deepEqual(r.plan.triggers?.[0].orders, { 弓: "前进" });
  assert.equal(r.plan.triggers?.[0].tactic, "强弩");
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].kind, "order");
  assert.match(r.rejected[0].reason, /未知触发/);
  assert.equal(r.rejected[0].value, "made_up_kind");
});

test("base_orders 合并进 plan.orders，并覆盖 orders 里的同名兵种", () => {
  const r = validateBattlePlan({
    orders: { 将: "后退", 弓: "前进" },
    base_orders: { 弓: "待机", 骑: "前进" },
  }, snapshot({ controlled: { ...snapshot().controlled, units: [
    ...snapshot().controlled.units,
    { type: "骑", hp: 200, count: 2, order: "待机", x: 7, y: 5, shoot_range: 0, attack_range: 1, dist_to_other_main: 5, other_main_in_shoot_range: false },
  ] } }));
  assert.deepEqual(r.plan.orders, { 将: "后退", 弓: "待机", 骑: "前进" });
  assert.deepEqual(r.plan.base_orders, { 弓: "待机", 骑: "前进" });
  assert.equal(r.rejected.length, 0);
});

test("base_orders 里的已灭兵种被拒，不进 base_orders", () => {
  const snap = snapshot({ controlled: { ...snapshot().controlled, units: [
    ...snapshot().controlled.units,
    { type: "象", hp: 0, count: 0, order: "待机", x: 6, y: 6, shoot_range: 0, attack_range: 1, dist_to_other_main: 6, other_main_in_shoot_range: false },
  ] } });
  const r = validateBattlePlan({ orders: {}, base_orders: { 象: "前进", 弓: "后退" } }, snap);
  assert.deepEqual(r.plan.base_orders, { 弓: "后退" });
  assert.deepEqual(r.plan.orders, { 弓: "后退" });
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].kind, "order");
  assert.match(r.rejected[0].reason, /该兵种已灭/);
});

test("triggers 超过 6 条只保留前 6 条并有 rejected", () => {
  const triggers = Array.from({ length: 8 }, (_, i) => ({
    when: { kind: "turn_at_least", value: i + 1 }, orders: { 弓: "前进" as const },
  }));
  const r = validateBattlePlan({ orders: {}, triggers }, snapshot());
  assert.equal(r.plan.triggers?.length, 6);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].kind, "plan");
  assert.match(r.rejected[0].reason, /超过 6 条/);
});

test("tactics 里不在 legal_tactics 的计策丢弃该条，合法条保留", () => {
  const r = validateBattlePlan({
    orders: {},
    tactics: [
      { tactic: "火矢", when: { kind: "enemy_adjacent_main" } },
      { tactic: "强弩", when: { kind: "my_main_hp_below", value: 30 } },
    ],
  }, snapshot());
  assert.equal(r.plan.tactics?.length, 1);
  assert.equal(r.plan.tactics?.[0].tactic, "强弩");
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].kind, "tactic");
  assert.equal(r.rejected[0].value, "火矢");
});

test("stance 非法 → plan.stance 为 undefined 且记 rejected", () => {
  const r = validateBattlePlan({ orders: {}, stance: "逃跑" }, snapshot());
  assert.equal(r.plan.stance, undefined);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].kind, "plan");
  assert.equal(r.rejected[0].reason, "未知姿态");
  assert.equal(r.rejected[0].value, "逃跑");
});

test("计策合法但战术值不足：丢弃 tactic 并给出战术值不足原因", () => {
  const snap = snapshot({
    controlled: { ...snapshot().controlled, tactic_point: 3 },
    legal_tactics: [{ name: "强弩", cost: 7, rate: 100, summary: "x" }],
  });
  const r = validateBattlePlan({ orders: {}, tactic: "强弩" }, snap);
  assert.equal(r.plan.tactic, null);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].kind, "tactic");
  assert.ok(r.rejected[0].reason.includes("战术值不足"), r.rejected[0].reason);
});

test("last_plan.tactic_status 接受 intent（意图已下发，等执行层施放）", () => {
  const lp = {
    tick: 1, orders: { 弓: "待机" }, orders_applied: ["弓"], orders_rejected: [],
    tactic: "强弩", tactic_status: "intent", reason: "", age_ms: 0,
  };
  assert.doesNotThrow(() => validateBattleSnapshot({ ...snapshot(), last_plan: lp }));
  assert.throws(
    () => validateBattleSnapshot({ ...snapshot(), last_plan: { ...lp, tactic_status: "queued" } }),
    /tactic_status/,
  );
});
