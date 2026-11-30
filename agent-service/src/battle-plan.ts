import type {
  BattleOrder, BattlePlan, BattleSnapshotV2, BattleSnapshotV3, BattleStance, BattleTrigger,
  BattleTriggerKind, BattleUnitType, BattleValidationRejected, BattleWhen,
} from "./types.ts";

// Task 4 的 validate.ts 应 import 这里，不要再定义一份
export const BATTLE_UNIT_TYPES: BattleUnitType[] = ["将", "骑", "象", "弓", "步"];
// Task 4 的 validate.ts 应 import 这里，不要再定义一份
export const BATTLE_ORDERS: BattleOrder[] = ["前进", "待机", "后退"];
export const BATTLE_STANCES: BattleStance[] = ["强攻", "稳守", "斩首", "保将"];
export const BATTLE_TRIGGER_KINDS: BattleTriggerKind[] = [
  "my_main_hp_below", "enemy_main_hp_below",
  "soldier_ratio_below", "soldier_ratio_above",
  "enemy_main_order", "enemy_main_in_shoot_range",
  "enemy_adjacent_main", "turn_at_least",
  "my_status_chaos", "my_status_allout",
];

/** 计划里各类条件条目的条数上限（超出只取前若干条）。 */
const MAX_TRIGGERS = 6;
const MAX_TACTIC_RULES = 3;

export function emptyPlan(): BattlePlan {
  return { orders: {}, tactic: null, memory: "", reasoning: "" };
}

/** 取 s 中第一个花括号平衡的对象字面量文本（字符串内的括号不计）；没有或不平衡返回 null。 */
function balancedObjectText(s: string): string | null {
  const start = s.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

/** 平衡对象文本能 JSON.parse 就返回解析结果，否则返回 undefined（JSON.parse 不会产出 undefined）。 */
function tryParseObject(s: string): unknown {
  const text = balancedObjectText(s);
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * 从模型输出里取第一个可解析的 JSON 对象：逐个尝试全部代码围栏（可能先给非 JSON 围栏），
 * 都不成再退回整段文本的平衡花括号扫描；支持前后散文与字符串里的花括号。
 */
export function extractJson(text: string): unknown {
  const s = String(text ?? "").trim();
  for (const m of s.matchAll(/```[a-zA-Z]*\s*([\s\S]*?)```/g)) {
    const parsed = tryParseObject(m[1]);
    if (parsed !== undefined) return parsed;
  }
  const whole = tryParseObject(s);
  if (whole !== undefined) return whole;
  if (s.indexOf("{") < 0) throw new Error("no JSON object");
  throw new Error("unbalanced JSON object");
}

/** 按 Unicode 码点截断，避免把 emoji 的代理对切成半个。 */
function truncate(s: string, n: number): string {
  return Array.from(s).slice(0, n).join("");
}

/**
 * 校验一个条件条目（trigger / tactic 规则）的 when 部分并归一化。
 * 结构不对或 kind 不在白名单时返回 null（该条整条丢弃，已记 rejected）；
 * value 类型不符只当作缺失，不影响条目本身。
 */
function validateWhen(
  item: unknown, rejected: BattleValidationRejected[],
): BattleWhen | null {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
  const when = (item as Record<string, unknown>).when;
  if (typeof when !== "object" || when === null || Array.isArray(when)) return null;
  const w = when as Record<string, unknown>;
  if (typeof w.kind !== "string") return null;
  const kind = w.kind;
  if (!BATTLE_TRIGGER_KINDS.includes(kind as BattleTriggerKind)) {
    rejected.push({ kind: "order", value: truncate(kind, 20), reason: "未知触发 " + kind });
    return null;
  }
  const out: BattleWhen = { kind: kind as BattleTriggerKind };
  if (typeof w.value === "number") {
    if (Number.isFinite(w.value)) out.value = w.value;
  } else if (typeof w.value === "string") {
    out.value = truncate(w.value, 20);
  }
  return out;
}

/**
 * 校验模型给出的计划：非法条目丢弃并计入 rejected，合法条目保留，本函数不抛异常。
 */
export function validateBattlePlan(
  raw: unknown, snapshot: BattleSnapshotV2 | BattleSnapshotV3,
): { plan: BattlePlan; rejected: BattleValidationRejected[] } {
  const rejected: BattleValidationRejected[] = [];
  const plan = emptyPlan();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    rejected.push({ kind: "plan", value: "", reason: "计划不是 JSON 对象" });
    return { plan, rejected };
  }
  const o = raw as Record<string, unknown>;
  const alive = new Set(snapshot.controlled.units.filter((u) => u.hp > 0).map((u) => u.type));

  /** 校验一份 {兵种: 命令}：未知兵种/已灭兵种/未知命令计入 rejected，返回合法项。 */
  function validateOrders(
    obj: unknown, label: string,
  ): Partial<Record<BattleUnitType, BattleOrder>> {
    const out: Partial<Record<BattleUnitType, BattleOrder>> = {};
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
      rejected.push({ kind: "plan", value: String(obj), reason: label + " 不是对象" });
      return out;
    }
    for (const [unit, order] of Object.entries(obj as Record<string, unknown>)) {
      if (!BATTLE_UNIT_TYPES.includes(unit as BattleUnitType)) {
        rejected.push({ kind: "order", value: unit, reason: "未知兵种" });
        continue;
      }
      if (!alive.has(unit as BattleUnitType)) {
        rejected.push({ kind: "order", value: unit, reason: "该兵种已灭" });
        continue;
      }
      if (typeof order !== "string" || !BATTLE_ORDERS.includes(order as BattleOrder)) {
        rejected.push({ kind: "order", value: unit + ":" + String(order), reason: "未知命令" });
        continue;
      }
      out[unit as BattleUnitType] = order as BattleOrder;
    }
    return out;
  }

  /** 计策是否命中 legal_tactics 且战术值足够。 */
  function tacticUsable(tactic: string): boolean {
    const legal = snapshot.legal_tactics.find((t) => t.name === tactic);
    return !!legal && legal.cost <= snapshot.controlled.tactic_point;
  }

  if (o.orders !== undefined) Object.assign(plan.orders, validateOrders(o.orders, "orders"));

  // 作战姿态：白名单外丢弃并记 rejected。
  if (typeof o.stance === "string" && BATTLE_STANCES.includes(o.stance as BattleStance)) {
    plan.stance = o.stance as BattleStance;
  } else if (o.stance !== undefined) {
    rejected.push({ kind: "plan", value: truncate(String(o.stance), 20), reason: "未知姿态" });
  }

  // 常驻命令：新 DSL，优先级高于 orders，覆盖同名兵种。
  if (o.base_orders !== undefined) {
    const base = validateOrders(o.base_orders, "base_orders");
    Object.assign(plan.orders, base);
    plan.base_orders = base;
  }

  // 条件触发：形如 { when:{kind,value}, orders?, tactic? }。
  if (o.triggers !== undefined) {
    if (!Array.isArray(o.triggers)) {
      rejected.push({ kind: "plan", value: "", reason: "triggers 不是数组" });
    } else {
      let list = o.triggers;
      if (list.length > MAX_TRIGGERS) {
        rejected.push({ kind: "plan", value: "", reason: "triggers 超过 6 条，只取前 6 条" });
        list = list.slice(0, MAX_TRIGGERS);
      }
      const out: BattleTrigger[] = [];
      for (const item of list) {
        const t = validateWhen(item, rejected);
        if (!t) continue;
        const trig: BattleTrigger = { when: t };
        const src = item as Record<string, unknown>;
        if (src.orders !== undefined) {
          const orders = validateOrders(src.orders, "orders");
          if (Object.keys(orders).length > 0) trig.orders = orders;
        }
        if (typeof src.tactic === "string" && src.tactic.trim() !== "") {
          const name = src.tactic.trim();
          if (tacticUsable(name)) trig.tactic = name;
          else rejected.push({ kind: "tactic", value: truncate(name, 40), reason: "触发里的计策不可用" });
        }
        out.push(trig);
      }
      if (out.length > 0) plan.triggers = out;
    }
  }

  // 计策时机：形如 { tactic, when }。
  if (o.tactics !== undefined) {
    if (!Array.isArray(o.tactics)) {
      rejected.push({ kind: "plan", value: "", reason: "tactics 不是数组" });
    } else {
      let list = o.tactics;
      if (list.length > MAX_TACTIC_RULES) {
        rejected.push({ kind: "plan", value: "", reason: "tactics 超过 3 条，只取前 3 条" });
        list = list.slice(0, MAX_TACTIC_RULES);
      }
      const out: Array<{ tactic: string; when: BattleWhen }> = [];
      for (const item of list) {
        const t = validateWhen(item, rejected);
        if (!t) continue;
        const src = item as Record<string, unknown>;
        if (typeof src.tactic !== "string" || src.tactic.trim() === "") {
          rejected.push({
            kind: "tactic", value: truncate(String(src.tactic ?? ""), 40), reason: "计策不是字符串",
          });
          continue;
        }
        const name = src.tactic.trim();
        if (!tacticUsable(name)) {
          rejected.push({ kind: "tactic", value: truncate(name, 40), reason: "计策不可用" });
          continue;
        }
        out.push({ tactic: name, when: t });
      }
      if (out.length > 0) plan.tactics = out;
    }
  }

  if (o.tactic !== undefined && o.tactic !== null && typeof o.tactic !== "string") {
    // value 会被客户端写入 last_plan.tactic 回喂，长度必须受 last_plan 的 40 字上限约束，
    // 否则一条超长幻觉计策会让之后每一拍快照都 422、整场降级本地 AI。
    rejected.push({ kind: "tactic", value: truncate(String(o.tactic), 40), reason: "计策不是字符串" });
  } else if (typeof o.tactic === "string" && o.tactic.trim() !== "") {
    const tactic = o.tactic.trim();
    const legal = snapshot.legal_tactics.find((t) => t.name === tactic);
    if (!legal) {
      rejected.push({ kind: "tactic", value: truncate(tactic, 40), reason: "不在可用计策中" });
    } else if (legal.cost > snapshot.controlled.tactic_point) {
      rejected.push({ kind: "tactic", value: truncate(tactic, 40), reason: "战术值不足" });
    } else {
      plan.tactic = tactic;
    }
  }

  if (typeof o.memory === "string") plan.memory = truncate(o.memory, 120);
  if (typeof o.reasoning === "string") plan.reasoning = truncate(o.reasoning, 200);
  return { plan, rejected };
}
