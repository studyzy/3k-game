// 跨回合战役记忆：模型在 end 里写下计划，下一回合开场原样回喂。
import test from "node:test";
import assert from "node:assert/strict";
import { CampaignStore } from "../src/campaign-store.ts";
import { clampCampaign } from "../src/tools.ts";

const plan = (planText = "明天抢东门") => ({
  mode: "强攻",
  plan: planText,
  assignments: { "12": "守东门" },
  notes: "敌将张辽在东",
});

test("按 key+vstate 存取", () => {
  const store = new CampaignStore();
  store.update("c1-v2-c3-v4", 2, plan());
  assert.deepEqual(store.get("c1-v2-c3-v4", 2), plan());
});

test("不同势力互不干扰，缺 key 返回 null", () => {
  const store = new CampaignStore();
  store.update("c1-v2-c3-v4", 2, plan());
  assert.equal(store.get("c1-v2-c3-v4", 3), null);
  assert.equal(store.get("c9-v9-c9-v9", 2), null);
  assert.equal(store.get(undefined, 2), null);
  store.update(undefined, 2, plan());
  assert.equal(store.get(undefined, 2), null);
});

test("TTL 过期后取不到", async () => {
  const store = new CampaignStore(1);
  store.update("c1-v2-c3-v4", 2, plan());
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(store.get("c1-v2-c3-v4", 2), null);
});

test("clear 清空", () => {
  const store = new CampaignStore();
  store.update("c1-v2-c3-v4", 2, plan());
  store.clear();
  assert.equal(store.get("c1-v2-c3-v4", 2), null);
});

test("clampCampaign 限长：plan 700 字 → 600，assignments 最多 8 项", () => {
  const assignments: Record<string, string> = {};
  for (let i = 0; i < 12; i++) assignments[String(i)] = "x".repeat(200);
  const c = clampCampaign({ mode: "强攻", plan: "字".repeat(700), assignments, notes: "注".repeat(300) });
  assert.equal(c.plan.length, 600);
  assert.equal(c.notes.length, 200);
  assert.equal(Object.keys(c.assignments).length, 8);
  assert.ok(Object.values(c.assignments).every((v) => v.length === 80));
});

test("clampCampaign 非对象入参得到空计划", () => {
  const empty = { mode: "", plan: "", assignments: {}, notes: "" };
  assert.deepEqual(clampCampaign(undefined), empty);
  assert.deepEqual(clampCampaign(null), empty);
  assert.deepEqual(clampCampaign("oops"), empty);
  assert.deepEqual(clampCampaign(42), empty);
});
