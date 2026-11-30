import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateTurnRequest } from "../src/validate.ts";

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
