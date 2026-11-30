// 回合会话驱动（服务端驱动逐步交互）。
//
// startTurn() 创建一个 TurnSession 并在后台跑 agent loop：
//   LLM 思考 → 调用动作工具 → session.emitAction 挂起等 Godot
//            → Godot 长轮询取走并执行，回传最新 units/legal_actions
//            → 工具返回，loop 继续 → … → LLM 调 end → 会话结束
// Godot 只负责：开会话、取动作、执行、回传结果。决策完全在服务端循环里。
import { Agent } from "@earendil-works/pi-agent-core";
import { createModels } from "@earendil-works/pi-ai/models";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Budget, LegalAction, TurnRequest } from "./types.ts";
import { budgetFor, type ServiceConfig } from "./config.ts";
import { buildTools, ACT_TOOL_NAMES, READ_TOOL_NAMES, type LiveState } from "./tools.ts";
import { turnStore, type TurnSession } from "./session.ts";
import { campaignStore, type CampaignPlan } from "./campaign-store.ts";
import { createCustomRuntime } from "./llm.ts";
import { traceStore, traceTools, type DecisionTrace } from "./trace.ts";
import { apLeftOf, apTotalOf, metricsFromTrace } from "./metrics.ts";

export class ServiceError extends Error {
  public status: number;
  public code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ServiceError";
    this.status = status;
    this.code = code;
  }
}

// 系统提示词 = 敌将的「兵书」：只写怎么打，不写怎么算。
// 数字一律来自开场简报与只读工具（引擎真值），模型不再自己累加/估算。
// 结构：身份与胜负 → 回合流程 → 攻方手册 → 守方手册 → 交战站位 → 计策 → 粮草撤退 → 字段速查 → 禁忌。
export const SYSTEM_PROMPT = [
  "你是战场指挥官，指挥 controlled_vstate_id 这一方，对手是玩家方。",
  "你只做取舍。兵力、机动力、战力、命中、城门耐久、粮草天数全部以开场简报和只读工具给的数字为准，不要自己心算。",
  "",
  "## 胜负条件",
  "- 攻方输：主将阵亡/被俘、粮草归零、到天数上限仍未破城。",
  "- 守方输：主将阵亡/被俘/撤退、敌军站上太守府（即时判定）、粮草归零。",
  "- 一回合由你连续指挥：每次动作立即在战场执行，最新状态随工具结果返回，然后继续指挥下一个武将。end 结束的是整个回合。",
  "",
  "## 每回合流程",
  "1. 读开场简报（引擎真值）：兵力对比、粮草天数、城门耐久、我方可达、敌方威胁。不要记上回合的旧值。",
  "2. 定模式：斩首 / 强攻 / 磨盘 / 守府。整回合按同一模式行动。",
  "3. 给每个能动的武将派任务：守门、抢门、贴将、用计、补位。",
  "4. 用 move_to 移动：只给终点，引擎 A* 自动绕开城墙与其他单位，按当天剩余机动力走到能走的最远处，并回报「全程需多少机、今天到哪、约几天到」。不要自己规划 path。",
  "5. 打不打先 estimate_attack（战力比与档位），用不用计先 estimate_stratagem（命中率与后果）。",
  "6. 所有武将都安排完、或确实没有能改变结局的动作时，调用 end。",
  "",
  "## 攻方手册",
  "- 主攻门 = 简报「可达」里我方「需天」最小的门；同天数时选「城门」守将最少的。每回合重算，不沿用上回合结论。",
  "- 开局 3 天内不主动站上城门格：先在门外 4~6 格用计削兵，等条件触发。",
  "- 推进条件（满足其一才逼近破门）：敌总兵力 ≤ 开场兵力 × 60%；目标城门耐久 ≤ 30；剩余天数 ≤ 5。",
  "- 斩首优先：敌主将 hp ≤ 50，且我方有 2 人本回合能贴到他 → 先杀主将，再谈破门。",
  "- 破门后先占城门内侧与太守府相邻格，不要追残兵。",
  "- 「粮·我可撑天」≤ 3 → 要么决战，要么撤。",
  "",
  "## 守方手册",
  "- 太守府是即时判负点，优先级高于守门、高于用计：回合结束前必须有人站在府格上，或贴在相邻格卡位。",
  "- 主攻门 = 简报「威胁」里「到最近门需天」最小的那个敌将的「最近门」。对照「可达」里我方到该门的「需天」：我方 ≤ 敌方就去，晚 1 天也必须去。",
  "- 我方到门天数 ≤ 敌方 → 去；晚 1 天也必须去（敌人到门后还要打赢白兵战才进得来）；晚 2 天以上才放弃该门、改守府。",
  "- 已经站在非主攻门的城门格上 → 立刻改走主攻门。守在错误的门等于没守。",
  "- 「本回合到不了」不是不出发的理由：本回合就走能走的那一段，分两天走完全正常。",
  "- 城门耐久 < 40：1 人贴门格，其余站门后 1 格。",
  "- 敌已破门进城（城墙圈内侧、距太守府 ≤2 格）：留 1 个有兵的武将堵住那扇门，其余全部收缩到太守府相邻格。",
  "- 「粮·敌可撑天」≤ 2 → 不出战，拖；「我可撑天」≤ 2 → 主动出击抢米屋。",
  "- 主将不单独出城。",
  "",
  "## 交战与站位",
  "- estimate_attack 给双方战力比与档位：碾压（≥2）/优势（≥1.3）/均势/劣势（≤0.77）/危险（≤0.5）。劣势及以下不打，优势以上打，均势看主将 hp 与能否形成 2 打 1。",
  "- 普通攻击距离默认 1，弓/骑与技能会加；看 units[].atk_range。超出距离只能靠计策。",
  "- 用计的射程因计而异（多数 ≤6，个别只有 0~2）：拿不准先 estimate_stratagem，不可用它会说明。",
  "- 站位本身就是收益，不是「移动铺垫」。宁可少放一次计，也要先站到该站的格子上。",
  "- 城门格：站上去开白兵战会多出 3 个城门单位（耐久等于城门 hp），但你的步/骑/象会被强制当弓箭手、阵型锁死为「守城门」。只让肉盾或残兵站。",
  "- 城墙格免远程、也免隔墙计策，但站上去自己也失去远程；城墙格之间不连通，不要指望「沿城墙横移」。",
  "- 守门必须是 terrain_at 为「城门」的那一格：斜着相邻、隔一格、站在门前平地上开战，都不会生成城门单位，等于白站。",
  "- 主将站在太守府本格会堵住同排/同列的通道，可以临时让开一格，让守将穿过后再挪回来。",
  "",
  "## 计策",
  "- 先 estimate_stratagem：它给命中率与中计后的伤兵/伤体/扣米/状态。命中率低且 AP 有更好用途时不用；余力没处花时另说。",
  "- 余力用计铁律：本回合确实没有更好的用途时，把剩余 AP 花在任意合法计策上。AP 每天重置、不结转，空放也强过作废。唯一例外是用计会给对方送好处。",
  "- 定止与用计互耗：任何计策命中都会让目标的定止回合数 -1。所以先打伤害计，最后再上定止/虚兵/连环。",
  "- 地形是硬门槛（火计要平原/树林、水攻要河流、落石要自己站山地/城墙等），estimate_stratagem 会按规则判定。",
  "- 关键克制：八阵/乱石阵禁移动禁攻击且每日损兵；疲兵让敌方士气战术减半（白刃前铺垫）；十面埋伏围困后收割；神佑目标别上负面状态；潜行/借露目标锁不住，别浪费计。",
  "",
  "## 粮草与撤退",
  "- 粮草每日按全军兵力扣除（简报已给日耗与可撑天数），任一方粮尽即判负。",
  "- 可撑天数低于 8 天时派 1 人去米屋买米（米屋坐标见 terrain），路程用 move_to 的「约几天到」判断。",
  "- 撤退条件：兵力 ≤200，或体力 ≤15 且已受伤；被围困不可撤。主将撤退＝直接判负。",
  "",
  "## 字段速查",
  "- 简报：兵力{我,敌,我兵数,敌兵数,比}；粮{我粮,我日耗,我可撑天,剩余天,敌粮,敌日耗,敌可撑天}；城门[{格,耐久,守将}]；可达[{将,剩机,门:[{格,需机,需天}]}]（需天=全程机动力÷每日上限，0=已在该门，-1=无路）；威胁[{将,可打我[],下轮机,最近门,到最近门需机,到最近门需天}]。",
  "- units[]：id,name,vstate,pos,main,ap,ap_max,poker,soldiers,troops,hp,hp_max,power,wisdom,attrs,level,equips,status,terrain_at,disabled,skills[{name,ap_cost}],atk_range。",
  "- 本轮次：day、max_days（攻方超时判负）、main_city_pos（太守府坐标）、controlled_vstate_id、diffculities。",
  "- terrain 只列非平原格 [x,y,地形名]；没列出的都是平原；「不可进入」永远不能走。",
  "",
  "## 禁忌",
  "- 不要自己规划 path、不要自己算战力/命中/耐久/粮草天数——工具和简报已经算好。",
  "- 不要重复调 list_legal_actions 或 inspect_unit：动作结果已经带回最新状态与合法动作。",
  "- 不要隔着城墙用计或远程：城墙阻断射线与隔墙计策。",
  "- 不要在无人可动时硬试动作；拿不准就先调 list_legal_actions 看该武将当前可选什么。",
  "- reasoning 写成「【模式:斩首|强攻|磨盘|守府】一句理由」；除工具参数里的 reasoning 外，不要输出任何正文。",
].join("\n");

export interface TurnOptions {
  mode: "mock" | "stub" | "pi";
  config: ServiceConfig;
  mockCase?: string;
  /** 注入 pi 模式的模型运行时（集成测试用来脚本化模型行为）。 */
  runtime?: PiRuntime;
}

export interface PiRuntime {
  model: unknown;
  streamFn: unknown;
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  modelId: string;
}

type Runtime = PiRuntime;

/** 开启一个 AI 回合会话，后台跑 agent loop。立即返回会话 id。 */
export function startTurn(req: TurnRequest, opts: TurnOptions): { session: TurnSession; budget: Budget } {
  const budget = budgetFor(req.diffculities, req.budget);
  const session = turnStore.create(req, budget.idle_timeout_ms);

  const tr = traceStore.create({
    mode: opts.mode,
    model: opts.mode === "stub" ? "faux-1" : (opts.config.llmBaseUrl ? opts.config.llmModelId : opts.config.modelId),
    turn_key: req.turn_key,
    diffculities: req.diffculities,
    controlled_vstate_id: req.controlled_vstate_id,
    legal_actions_count: req.legal_actions.length,
    ai_agent_mode: req.ai_agent_mode,
    system_prompt: SYSTEM_PROMPT,
    user_message: "",
    tools: [],
  });
  traceStore.add(tr, "system", { text: SYSTEM_PROMPT });
  (session as unknown as { trace: DecisionTrace }).trace = tr;

  // 后台跑：不 await，Godot 立刻拿到 session.id 去长轮询
  void runTurn(session, budget, opts, tr).catch(() => { /* 错误已写入 session/trace */ });
  return { session, budget };
}

async function runTurn(
  session: TurnSession, budget: Budget, opts: TurnOptions, tr: DecisionTrace,
): Promise<void> {
  const req = session.req;
  const t0 = Date.now();
  const memory = null;
  const campaign = campaignStore.get(req.campaign_key, req.controlled_vstate_id);
  const userMessage = opts.mode === "mock" ? "" : buildUserMessage(req, memory, campaign);
  tr.user_message = userMessage;
  if (userMessage) traceStore.add(tr, "user", { text: userMessage });

  try {
    if (opts.mode === "mock") {
      const mockCase = opts.mockCase ?? opts.config.mockCase;
      traceStore.add(tr, "mock", { text: `mock case=${mockCase}（无 LLM 对话）` });
      await mockTurn(session, req, mockCase, opts.config);
      return;
    }
    await piTurn(session, budget, opts, tr);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    traceStore.add(tr, "error", { text: message, ok: false });
    traceStore.finish(tr, { status: "error", error: message, elapsed_ms: Date.now() - t0 });
    session.fail(err instanceof Error ? err : new Error(message));
  }
}

// ---------------------------------------------------------------------------
// mock：P0′ 确定性响应，验证 Godot 会话驱动与回退链路
// ---------------------------------------------------------------------------
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pickAction(req: TurnRequest, live: LiveState): LegalAction {
  const controlled = new Set(
    req.units.filter((u) => u.vstate === req.controlled_vstate_id && u.disabled !== true).map((u) => u.id),
  );
  const alive = live.legal_actions.filter((a) => a.tool !== "end");
  return alive.find((a) => controlled.has(a.actor)) ?? live.legal_actions[0];
}

async function mockTurn(session: TurnSession, req: TurnRequest, caseName: string, config: ServiceConfig): Promise<void> {
  const live: LiveState = {
    units: req.units, terrain: req.terrain, economy: req.economy, legal_actions: req.legal_actions,
  };
  switch (caseName) {
    case "slow":
      await sleep(config.mockSlowMs);
      break;
    case "timeout":
      // 模拟 LLM 卡死：不产出任何动作，让 Godot 的空闲超时触发回退
      return;
    case "error":
      throw new ServiceError(500, "mock_error", "mock 服务错误");
    case "invalid": {
      const bad = { ...pickAction(req, live), id: "__invalid__" };
      await session.emitAction({ tool: bad.tool, actor: bad.actor, id: bad.id, action: bad, reasoning: "mock-invalid" });
      session.finish("mock invalid");
      return;
    }
    case "budget_exhausted":
      throw new ServiceError(422, "agent_budget_exhausted", "agent loop 预算耗尽，未选出动作");
    case "ok":
    default:
      break;
  }
  // 正常：执行一个动作，然后结束
  const action = pickAction(req, live);
  await session.emitAction({
    tool: action.tool, actor: action.actor, id: action.id, action, reasoning: "mock 决策",
  });
  session.finish("mock 回合结束");
}

// ---------------------------------------------------------------------------
// Pi agent loop
// ---------------------------------------------------------------------------
function createStubRuntime(req: TurnRequest): Runtime {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  // move 已不再由 Godot 出候选：stub 与真实 Agent 一样自己规划路径。
  // 先规划一次移动（往上一步），再执行候选里的动作，最后 end。
  const controlled = req.units.find(
    (u) => u.vstate === req.controlled_vstate_id && u.disabled !== true,
  );
  const responses: any[] = [fauxAssistantMessage(fauxToolCall("list_legal_actions", {}), { stopReason: "toolUse" })];
  if (controlled && Array.isArray(controlled.pos)) {
    const pos = controlled.pos as number[];
    responses.push(fauxAssistantMessage(
      fauxToolCall("move", { actor: controlled.id, path: [[pos[0], pos[1] - 1]], reasoning: "stub 移动" }),
      { stopReason: "toolUse" },
    ));
  }
  const candidates = req.legal_actions.filter((a) => a.tool !== "end");
  const pick = candidates[0];
  if (pick) {
    const params: Record<string, unknown> = { actor: pick.actor, reasoning: "stub 脚本动作" };
    if (pick.target !== undefined) params.target = pick.target;
    if (pick.tool === "stratagem" && pick.skill !== undefined) params.skill = pick.skill;
    responses.push(fauxAssistantMessage(fauxToolCall(pick.tool, params), { stopReason: "toolUse" }));
  }
  responses.push(fauxAssistantMessage(fauxToolCall("end", { reason: "stub 结束" }), { stopReason: "toolUse" }));
  faux.setResponses(responses);
  return { model: faux.getModel(), streamFn: models.streamSimple.bind(models), modelId: "faux-1" };
}

function createRealRuntime(config: ServiceConfig, env: Record<string, string | undefined>): Runtime {
  // 优先：用户自定义的 OpenAI 兼容端点（CCR / hai 等）。
  // 密钥只在进程环境里，不进 ServiceConfig、不进日志、不进 /ai/health。
  if (config.llmBaseUrl) {
    const key = env.LLM_API_KEY ?? env.PI_API_KEY;
    if (!key) throw new ServiceError(503, "api_key_missing", "缺少 LLM_API_KEY / PI_API_KEY");
    return createCustomRuntime({
      baseUrl: config.llmBaseUrl,
      modelId: config.llmModelId,
      apiKey: key,
      providerId: config.llmProviderId,
      contextWindow: config.llmContextWindow,
      maxTokens: config.llmMaxTokens,
    });
  }
  // 回退：pi-ai 内置 provider 目录
  const models = builtinModels();
  const model = models.getModel(config.provider, config.modelId) ?? models.getModels(config.provider)[0];
  if (!model) throw new ServiceError(503, "model_unavailable", `无法解析模型 ${config.provider}/${config.modelId}`);
  const keyFor = (provider: string) =>
    env[`${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`] ?? env.PI_API_KEY;
  if (!keyFor(config.provider)) {
    throw new ServiceError(503, "api_key_missing", `缺少 ${config.provider.toUpperCase()}_API_KEY / PI_API_KEY`);
  }
  return {
    model,
    streamFn: models.streamSimple.bind(models),
    getApiKey: (provider: string) => keyFor(provider),
    modelId: model.id,
  };
}

// 开场消息分两段：── 之前是静态段（身份 + 地图），一场战斗内逐字节不变，
// 顶在 prompt 最前面命中 DeepSeek 自动前缀缓存；之后的所有内容逐轮变化。
// 任何动态字段漏进静态段都会让缓存整段失效，改动时务必保持这条分界。
export function buildUserMessage(
  req: TurnRequest, memory: Record<string, unknown> | null, campaign: CampaignPlan | null = null,
): string {
  const eco = (req.economy ?? {}) as Record<string, unknown>;
  const enemyRaw = eco.enemy;
  const enemy = typeof enemyRaw === "object" && enemyRaw !== null && !Array.isArray(enemyRaw)
    ? enemyRaw as Record<string, unknown>
    : null;
  const sideText = req.side === "attacker" ? "攻方" : req.side === "defender" ? "守方" : "身份未知";
  const controlled = req.controlled_vstate_id;
  const valueOrUnknown = (v: unknown) => typeof v === "number" ? v : "未知";

  const staticPart = [
    `你是${sideText}。`,
    "战场地图：",
    JSON.stringify({ terrain: req.terrain }),
  ].join("\n");

  const briefingText = req.briefing && Object.keys(req.briefing).length > 0
    ? "战况简报（引擎真值）：\n" + JSON.stringify(req.briefing)
    : "";

  const campaignText = campaign
    ? "你上回合定下的战役计划：" + JSON.stringify(campaign)
    : "（这是一场新战役，还没有战役计划）";

  const dynamicPart = [briefingText, campaignText, "本轮次：",
    JSON.stringify({
      turn_key: req.turn_key,
      controlled_vstate_id: controlled,
      day: eco.day,
      max_days: eco.max_days,
      main_city_pos: eco.main_city_pos,
      diffculities: req.diffculities,
      memory: { ...(req.memory ?? {}), ...(memory ?? {}) },
    }),
    "敌方：",
    JSON.stringify({
      units: req.units.filter((u) => u.vstate !== controlled),
      rice: enemy ? valueOrUnknown(enemy.rice) : "未知",
      money: enemy ? valueOrUnknown(enemy.money) : "未知",
    }),
    "我方：",
    JSON.stringify({
      units: req.units.filter((u) => u.vstate === controlled),
      rice: valueOrUnknown(eco.rice),
      money: valueOrUnknown(eco.money),
    }),
    "请你进行行动。",
  ].filter(Boolean).join("\n");

  return [staticPart, "──", dynamicPart].join("\n");
}

/** 只读工具在界面上的进度文案（不参与决策，只给玩家看 AI 到哪一步）。 */
function readToolProgress(tool: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  switch (tool) {
    case "inspect_economy": return "查看粮草与经济";
    case "list_legal_actions": return "查看合法动作";
    case "estimate_stratagem": return `预估用计 ${a.skill ?? "?"}：武将 #${a.actor ?? "?"} → #${a.target ?? "?"}`;
    case "estimate_moves": return `批量预估算路：${Array.isArray(a.actors) ? a.actors.length : 0} 名武将`;
    case "estimate_attack": return `预估白兵战 #${a.actor ?? "?"} → #${a.target ?? "?"}`;
    case "estimate_move": {
      const to = Array.isArray(a.to) && Array.isArray(a.to[0]) ? a.to[0] : [];
      return `预估算路 #${a.actor ?? "?"} → [${to.join(",")}]`;
    }
    case "inspect_unit": return `查看武将 #${a.id ?? "?"}`;
    default: return `查看 ${tool}`;
  }
}

async function piTurn(
  session: TurnSession, budget: Budget, opts: TurnOptions, tr: DecisionTrace,
): Promise<void> {
  const req = session.req;
  const runtime: Runtime = opts.mode === "stub"
    ? createStubRuntime(req)
    : opts.runtime ?? createRealRuntime(opts.config, process.env as Record<string, string | undefined>);

  // 回合内的实时状态：每次 Godot 回传结果后由工具刷新
  const live: LiveState = {
    units: req.units, terrain: req.terrain, economy: req.economy, legal_actions: req.legal_actions,
  };
  const { tools, state } = buildTools(live, session, budget);
  // 工具定义也是请求上下文的一部分，随轨迹一起展示（mock 模式没有工具）。
  tr.tools = traceTools(tools);
  const counters = { turns: 0, toolCalls: 0, tokens: 0, cacheRead: 0, cacheWrite: 0 };
  const t0 = Date.now();

  const agent = new Agent({
    initialState: { systemPrompt: SYSTEM_PROMPT, model: runtime.model as never, tools: tools as never },
    streamFn: runtime.streamFn as never,
    getApiKey: runtime.getApiKey,
    toolExecution: "sequential",
    beforeToolCall: async ({ toolCall }) => {
      // 任何工具调用都说明 Agent 还活着：重置 30s 空闲计时（只读侦察同样算）。
      session.touch();
      // 只读侦察是决策前提（看清全部单位往往要十几次），不占工具预算；
      // 只有动作工具（move/attack/stratagem/retreat/end）计入 max_tool_calls。
      if (!(READ_TOOL_NAMES as readonly string[]).includes(toolCall.name)) {
        counters.toolCalls++;
        if (counters.toolCalls > budget.max_tool_calls) {
          return { block: true, reason: "max_tool_calls exceeded", terminate: true };
        }
      }
      // end 不是动作，不该被动作额度拦下：拦住它反而拿不到模型自己的收尾理由。
      if (toolCall.name !== "end" && state.executed >= budget.max_actions) {
        return { block: true, reason: "max_actions exceeded", terminate: true };
      }
      return undefined;
    },
    // 只有 end 终止整个 loop；动作工具执行完继续让 LLM 决策下一个动作
    afterToolCall: async ({ toolCall, isError }) => {
      if (!isError && toolCall.name === "end") {
        session.finish(state.ended?.reason ?? "agent 调用 end");
        return { terminate: true };
      }
      return undefined;
    },
    finishTurn: async () => {
      if (state.ended) return { action: "end" };
      // 额度用尽属于「正常收尾」而不是失败：已执行的动作都是合法的，
      // 若在这里不 finish，prompt() 返回后会走 422，整回合剩余全部回退 hard。
      if (state.executed >= budget.max_actions) {
        session.finish("动作额度用尽，自动结束本回合");
        return { action: "end" };
      }
      if (counters.turns >= budget.max_turns) {
        session.finish("轮次额度用尽，自动结束本回合");
        return { action: "end" };
      }
      return undefined;
    },
  });

  agent.subscribe((event: any) => {
    if (event.type === "turn_start") {
      counters.turns++;
      traceStore.add(tr, "turn", { turn: counters.turns, text: `第 ${counters.turns} 轮开始` });
    }
    if (event.type === "message_end" && event.message?.role === "assistant") {
      counters.tokens += Number(event.message?.usage?.totalTokens ?? 0);
      counters.cacheRead += Number(event.message?.usage?.cacheRead ?? 0);
      counters.cacheWrite += Number(event.message?.usage?.cacheWrite ?? 0);
      const blocks: any[] = event.message.content ?? [];
      const text = blocks.filter((c) => c.type === "text").map((c) => c.text).join("").trim();
      const calls = blocks.filter((c) => c.type === "toolCall");
      // 中间进度：模型这轮的思考文本，随长轮询下发到游戏界面。
      if (text) session.emitProgress(text);
      traceStore.add(tr, "assistant", {
        turn: counters.turns,
        text: text || (calls.length ? `（调用 ${calls.map((c) => c.name).join(", ")}）` : ""),
        args: calls.length ? calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })) : undefined,
      });
    }
    if (event.type === "tool_execution_start") {
      const tool = String(event.toolName ?? event.toolCall?.name ?? "unknown");
      // 只读侦察也向玩家展示进度；动作工具的理由随 action 一起下发。
      if ((READ_TOOL_NAMES as readonly string[]).includes(tool)) {
        session.emitProgress(readToolProgress(tool, event.args));
      }
      traceStore.add(tr, "tool_call", { turn: counters.turns, tool, args: event.args });
    }
    if (event.type === "tool_execution_end") {
      const tool = String(event.toolName ?? event.toolCall?.name ?? "unknown");
      const r = event.result ?? {};
      const txt = (r.content ?? []).map((c: any) => c.text ?? "").join("");
      traceStore.add(tr, "tool_result", {
        turn: counters.turns, tool, text: txt, result: r.details, ok: !event.isError,
      });
    }
    if (event.type === "agent_end") {
      traceStore.add(tr, "turn", { turn: counters.turns, text: "agent loop 结束" });
    }
  });

  // 机动力上限在回合开始前取快照：回合末再算会漏掉中途阵亡/禁用的单位，ap_total 偏小。
  const apBudget = apTotalOf(live.units, req.controlled_vstate_id);

  await agent.prompt(tr.user_message);

  // 回合级指标：动作/只读/失败/移动停滞从 trace 推导，ap_left 取回合末、ap_total 取回合初快照。
  // ap_total 为 0 说明字段读坏了或全军没有上限，写进 trace 只会误导排查。
  tr.metrics = metricsFromTrace(tr);
  if (apBudget > 0) {
    tr.metrics.ap_left = apLeftOf(live.units, req.controlled_vstate_id);
    tr.metrics.ap_total = apBudget;
  }

  // loop 自然结束但没调 end：这是失败路径（模型既没动作也没 end），
  // 必须让 Godot 走回退，而不是假装回合正常结束。
  if (!session.finished) {
    const why = state.ended?.reason ?? "agent loop 结束但未调用 end";
    const err = new ServiceError(422, "agent_no_action", why);
    traceStore.finish(tr, {
      status: "error",
      error: why,
      model: runtime.modelId,
      elapsed_ms: Date.now() - t0,
      budget_used: { tokens: counters.tokens, turns: counters.turns, tool_calls: counters.toolCalls, cache_read: counters.cacheRead, cache_write: counters.cacheWrite },
      actions: session.actions,
      intent: session.actions[session.actions.length - 1]?.reasoning ?? "",
    });
    session.fail(err);
    return;
  }
  const last = session.actions[session.actions.length - 1];
  traceStore.add(tr, "final", {
    text: `end: ${session.reason}\n本回合动作数: ${session.actions.length}`,
    result: { actions: session.actions, reason: session.reason },
  });
  traceStore.finish(tr, {
    status: "ok",
    model: runtime.modelId,
    elapsed_ms: Date.now() - t0,
    budget_used: { tokens: counters.tokens, turns: counters.turns, tool_calls: counters.toolCalls, cache_read: counters.cacheRead, cache_write: counters.cacheWrite },
    actions: session.actions,
    intent: last?.reasoning ?? "",
  });
}

/** 供测试直接驱动：手动回传一个工具结果。 */
export { ACT_TOOL_NAMES };
