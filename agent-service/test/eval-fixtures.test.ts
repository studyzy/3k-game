import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateBattleSnapshot, validateTurnRequest } from "../src/validate.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, "../eval/war");

/** eval 局面文件：request 是完整 TurnRequest，assert 是判定规则。 */
interface Fixture {
  name: string;
  request: Record<string, unknown>;
  assert: Record<string, unknown>;
}

const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort() : [];
const fixtures: Array<{ file: string; fx: Fixture }> = files.map((file) => ({
  file,
  fx: JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as Fixture,
}));

test("eval/war 下至少有 4 个局面", () => {
  assert.ok(fixtures.length >= 4, "实际 " + fixtures.length);
});

for (const { file, fx } of fixtures) {
  test("eval 局面合法：" + file, () => {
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

test("四个局面互不相同：turn_key / controlled_vstate_id / 主将 id 不重复", () => {
  const keys = new Set<string>();
  const vstates = new Set<number>();
  const mains = new Set<number>();
  for (const { file, fx } of fixtures) {
    const req = validateTurnRequest(fx.request);
    keys.add(req.turn_key);
    vstates.add(req.controlled_vstate_id);
    const enemyMain = req.units.find((u) => u.main === true && u.vstate !== req.controlled_vstate_id);
    assert.ok(enemyMain, file + " 必须有一名 main:true 的敌将");
    mains.add(Number(enemyMain.id));
  }
  assert.equal(keys.size, fixtures.length, "turn_key 不得重复");
  assert.equal(vstates.size, fixtures.length, "controlled_vstate_id 不得重复");
  assert.equal(mains.size, fixtures.length, "敌主将 id 不得重复");
});

test("每个局面我方至少 2 人、economy 含 rice/day/max_days/main_city_pos/enemy.rice", () => {
  for (const { file, fx } of fixtures) {
    const req = validateTurnRequest(fx.request);
    const mine = req.units.filter((u) => u.vstate === req.controlled_vstate_id);
    assert.ok(mine.length >= 2, file + " 我方不足 2 人");
    const eco = req.economy as Record<string, unknown>;
    for (const k of ["rice", "day", "max_days", "main_city_pos"]) {
      assert.ok(eco[k] !== undefined, file + " economy 缺 " + k);
    }
    assert.equal(typeof (eco.enemy as Record<string, unknown> | undefined)?.rice, "number", file + " 缺 economy.enemy.rice");
  }
});

test("斩首局必须有一条指向敌主将的 attack", () => {
  const { fx } = fixtures.find((f) => f.file === "decaptitate.json")!;
  const req = validateTurnRequest(fx.request);
  const enemyMain = req.units.find((u) => u.main === true && u.vstate !== req.controlled_vstate_id)!;
  assert.ok(
    req.legal_actions.some((a) => a.tool === "attack" && a.target === enemyMain.id),
    "decaptitate 局必须提供 attack 指向敌主将",
  );
});

/** 断言谓词：字符串按 tool 匹配；对象按 tool + 可选 actor + 可选 target 全部匹配。 */
type Predicate = string | { tool: string; actor?: number; target?: number };

/** must_tools 里所有带 target 的 attack 对象，都必须指向敌主将且在 legal_actions 里有对应动作。 */
test("断言里的 attack 目标必须是敌主将且可执行", () => {
  for (const { file, fx } of fixtures) {
    const req = validateTurnRequest(fx.request);
    const enemyMain = req.units.find((u) => u.main === true && u.vstate !== req.controlled_vstate_id);
    const must = ((fx.assert as { must_tools?: Predicate[] }).must_tools ?? []);
    for (const p of must) {
      if (typeof p === "string" || p.tool !== "attack" || p.target === undefined) continue;
      assert.ok(enemyMain, file + " 没有敌主将");
      assert.equal(p.target, enemyMain.id, file + " 的 must_tools attack 目标不是敌主将");
      assert.ok(
        req.legal_actions.some((a) => a.tool === "attack" && a.target === p.target && (p.actor === undefined || a.actor === p.actor)),
        file + " 的 legal_actions 里没有对应的 attack 动作",
      );
    }
  }
});

test("所有 unit 数值自洽：hp ≤ hp_max、ap ≤ ap_max、attrs.体 == hp", () => {
  for (const { file, fx } of fixtures) {
    const req = validateTurnRequest(fx.request);
    for (const u of req.units as Array<Record<string, unknown>>) {
      const id = String(u.id);
      assert.ok(Number(u.hp) <= Number(u.hp_max), file + " " + id + " hp > hp_max");
      assert.ok(Number(u.ap) <= Number(u.ap_max), file + " " + id + " ap > ap_max");
      const attrs = u.attrs as Record<string, unknown> | undefined;
      assert.equal(Number(attrs?.体), Number(u.hp), file + " " + id + " attrs.体 与 hp 不一致");
    }
  }
});

test("每个受控单位至少有一条 legal_action", () => {
  for (const { file, fx } of fixtures) {
    const req = validateTurnRequest(fx.request);
    const mine = req.units.filter((u) => u.vstate === req.controlled_vstate_id);
    for (const u of mine) {
      assert.ok(
        req.legal_actions.some((a) => a.actor === u.id),
        file + " 我方单位 " + String(u.id) + " 没有任何可用动作（模型无法指挥）",
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 白兵战局面（eval/battle）：快照必须是合法 v3，assert 字段白名单 + 取值合法
// ---------------------------------------------------------------------------
const battleDir = path.resolve(here, "../eval/battle");

/** 白兵战断言允许的字段，与 scripts/eval.ts 的 BattleAssertion 保持一致。 */
const BATTLE_ASSERT_KEYS = new Set([
  "must_stance", "must_trigger_kinds", "must_orders", "forbid_orders", "max_triggers", "max_tactics",
]);

const battleFiles = fs.existsSync(battleDir)
  ? fs.readdirSync(battleDir).filter((f) => f.endsWith(".json")).sort() : [];
const battleFixtures: Array<{ file: string; fx: { name: string; snapshot: Record<string, unknown>; assert: Record<string, unknown> } }> =
  battleFiles.map((file) => ({ file, fx: JSON.parse(fs.readFileSync(path.join(battleDir, file), "utf8")) }));

type Snapshot = ReturnType<typeof validateBattleSnapshot> & Record<string, any>;

function battleSnapshot(fx: { snapshot: Record<string, unknown> }): Snapshot {
  return validateBattleSnapshot(fx.snapshot) as Snapshot;
}

test("eval/battle 下至少有 2 个局面且名字正确", () => {
  assert.ok(battleFixtures.length >= 2, "实际 " + battleFixtures.length);
  const names = new Set(battleFiles);
  for (const n of ["main-hp-low.json", "enemy-in-range.json"]) assert.ok(names.has(n), "缺少 " + n);
});

for (const { file, fx } of battleFixtures) {
  test("白兵战局面合法：" + file, () => {
    assert.equal(typeof fx.name, "string");
    assert.doesNotThrow(() => validateBattleSnapshot(fx.snapshot), file + " 快照不合法");
    const snap = battleSnapshot(fx);

    // grid：10 行 x 16 列，字符只在 0/r/a/b。
    assert.ok(snap.grid, file + " 必须带 grid");
    assert.equal(snap.grid.height, 10, file + " grid 高度");
    assert.equal(snap.grid.width, 16, file + " grid 宽度");
    assert.equal(snap.grid.rows.length, 10, file + " grid 行数");
    for (const row of snap.grid.rows) {
      assert.equal(row.length, 16, file + " grid 行宽：" + row);
      assert.match(row, /^[0rab]{16}$/, file + " grid 字符越界：" + row);
    }

    const mainTypes = (side: Snapshot["controlled"]) => side.units.filter((u: any) => u.type === "将").length;
    for (const side of [snap.controlled, snap.enemy] as Snapshot["controlled"][]) {
      assert.equal(mainTypes(side), 1, file + " 每方必须恰好一个「将」");
      for (const u of side.units) {
        assert.ok((["将", "骑", "象", "弓", "步"] as string[]).includes(u.type), file + " 未知兵种 " + u.type);
        assert.ok(["前进", "待机", "后退"].includes(u.order), file + " order 非法 " + u.order);
        assert.ok(u.x >= 0 && u.x < 16 && u.y >= 0 && u.y < 10, file + " 单位坐标越界 " + u.type);
        // other_main_in_shoot_range 是 Godot 的派生量：必须等于 shoot_range>0 && dist<=shoot_range。
        assert.equal(
          u.other_main_in_shoot_range,
          u.shoot_range > 0 && u.dist_to_other_main <= u.shoot_range,
          file + " " + u.type + " other_main_in_shoot_range 与 dist/shoot_range 不自洽",
        );
      }
      assert.ok(Array.isArray(side.units_detail) && side.units_detail.length > 0, file + " 缺 units_detail");
      for (const d of side.units_detail) {
        assert.ok((["将", "骑", "象", "弓", "步"] as string[]).includes(d.type), file + " units_detail 未知兵种 " + d.type);
        assert.ok(["前进", "待机", "后退"].includes(d.order), file + " units_detail order 非法 " + d.order);
        assert.ok(d.x >= 0 && d.x < 16 && d.y >= 0 && d.y < 10, file + " units_detail 坐标越界");
        assert.equal(typeof d.hp, "number");
        assert.equal(typeof d.shoot_range, "number");
        assert.equal(typeof d.attack_range, "number");
        assert.ok(d.hp > 0, file + " units_detail 血量必须为正");
      }
      for (const k of ["morale", "courage", "lead", "power"]) {
        assert.equal(typeof side[k], "number", file + " " + k + " 必须是数字");
        assert.ok(side[k] >= 0 && side[k] <= 100, file + " " + k + " 越界");
      }
      assert.ok(side.hp > 0 && side.hp <= 100, file + " 主将 hp 不在 1..100");
      assert.ok(side.soldiers > 0, file + " soldiers 必须为正");
    }

    // units_detail 覆盖 units：每个单位的 hp 之和 == units[].hp、个数 == units[].count。
    for (const side of [snap.controlled, snap.enemy] as Snapshot["controlled"][]) {
      for (const u of side.units) {
        const ds = side.units_detail!.filter((d: any) => d.type === u.type);
        assert.equal(ds.length, u.count, file + " " + u.type + " count 与 units_detail 个数不符");
        assert.equal(ds.reduce((s: number, d: any) => s + d.hp, 0), u.hp, file + " " + u.type + " hp 与 units_detail 之和不符");
      }
    }

    // legal_tactics：cost 必须不高于 tactic_point（否则模型一选就被判 rejected）。
    assert.ok(snap.legal_tactics.length > 0, file + " 至少给一个可用计策");
    for (const t of snap.legal_tactics) {
      assert.ok(t.cost <= (snap.controlled as Snapshot["controlled"]).tactic_point,
        file + " 计策 " + t.name + " cost " + t.cost + " > 战术值 " + (snap.controlled as Snapshot["controlled"]).tactic_point);
    }
  });
}

for (const { file, fx } of battleFixtures) {
  test("白兵战 assert 字段合法：" + file, () => {
    const a = fx.assert;
    assert.ok(a && typeof a === "object", "assert 必须是对象");
    for (const k of Object.keys(a)) assert.ok(BATTLE_ASSERT_KEYS.has(k), file + " assert 未知字段 " + k);
    const snap = battleSnapshot(fx);
    const alive = new Set<string>(snap.controlled.units.map((u: any) => u.type));
    const stanceSet = ["强攻", "稳守", "斩首", "保将"];
    const kindSet = [
      "my_main_hp_below", "enemy_main_hp_below", "soldier_ratio_below", "soldier_ratio_above",
      "enemy_main_order", "enemy_main_in_shoot_range", "enemy_adjacent_main", "turn_at_least",
      "my_status_chaos", "my_status_allout",
    ];
    const orders = ["前进", "待机", "后退"];

    for (const k of ["must_stance", "must_trigger_kinds"]) {
      if (a[k] === undefined) continue;
      assert.ok(Array.isArray(a[k]) && (a[k] as unknown[]).length > 0, k + " 必须是非空数组");
    }
    for (const s of (a.must_stance as string[] | undefined) ?? []) assert.ok(stanceSet.includes(s), file + " 未知姿态 " + s);
    for (const s of (a.must_trigger_kinds as string[] | undefined) ?? []) assert.ok(kindSet.includes(s), file + " 未知触发 " + s);

    // must_orders 的值可以是单个命令或非空命令数组；forbid_orders 只接受单个命令。
    const orderList = (k: string, unit: string, v: unknown): string[] => {
      const list = Array.isArray(v) ? v : [v];
      assert.ok(list.length > 0, file + " " + k + "[" + unit + "] 不能是空数组");
      for (const o of list) {
        assert.ok(typeof o === "string" && orders.includes(o), file + " " + k + "[" + unit + "] 命令非法 " + String(o));
      }
      return list as string[];
    };
    for (const k of ["must_orders", "forbid_orders"]) {
      const obj = a[k] as Record<string, unknown> | undefined;
      if (obj === undefined) continue;
      assert.equal(typeof obj, "object", k + " 必须是对象");
      for (const [unit, v] of Object.entries(obj)) {
        assert.ok(alive.has(unit), file + " " + k + " 里的兵种 " + unit + " 我方没有（计划会被判「该兵种已灭」）");
        if (k === "forbid_orders") assert.ok(!Array.isArray(v), file + " forbid_orders[" + unit + "] 不接受数组");
        orderList(k, unit, v);
      }
    }
    for (const k of ["max_triggers", "max_tactics"]) {
      if (a[k] === undefined) continue;
      assert.equal(typeof a[k], "number", k + " 必须是数字");
      assert.ok((a[k] as number) > 0, k + " 必须为正");
    }
    // 同一兵种不得既要求又禁止同一命令。
    const must = (a.must_orders as Record<string, unknown> | undefined) ?? {};
    const forbid = (a.forbid_orders as Record<string, string> | undefined) ?? {};
    for (const [unit, want] of Object.entries(must)) {
      const accept = Array.isArray(want) ? (want as string[]) : [want as string];
      assert.ok(forbid[unit] === undefined || !accept.includes(forbid[unit]),
        file + " " + unit + "=" + forbid[unit] + " 同时出现在 must_orders 与 forbid_orders");
    }
  });
}

test("两个白兵战局面互不相同：battle_key / 主将 id / 敌主将 id 不重复", () => {
  const keys = new Set<string>();
  const mine = new Set<number>();
  const theirs = new Set<number>();
  for (const { file, fx } of battleFixtures) {
    const snap = battleSnapshot(fx);
    keys.add(snap.battle_key);
    mine.add(snap.controlled_actor_id);
    theirs.add(snap.enemy_actor_id);
    assert.notEqual(snap.controlled_actor_id, snap.enemy_actor_id, file + " 双方主将 id 不得相同");
  }
  assert.equal(keys.size, battleFixtures.length, "battle_key 不得重复");
  assert.equal(mine.size, battleFixtures.length, "controlled_actor_id 不得重复");
  assert.equal(theirs.size, battleFixtures.length, "enemy_actor_id 不得重复");
});

