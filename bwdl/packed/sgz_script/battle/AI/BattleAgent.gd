# 白兵战 AI：事件驱动的快照进、计划出。
# 有会话时每拍到来先判「值不值得问模型」（最小间隔 + 态势指纹），只在战局真的变了才请求。
# 计划只落一次兵种命令，计策不在本脚本执行：写进「白兵.AI意图」由 BattleIntentExecutor 在
# 每个 AI 行动轮按条件求值并走 before_AI_tactic 同步施放。
extends Resource

const TICK_INTERVAL_MS := 3000
const PAUSED_TICK_INTERVAL_MS := 10000
# 两拍之间的最小间隔：避免同一态势下被连续请求。
const MIN_GAP_MS := 800
const MAX_ERRORS := 3
const REQUEST_TIMEOUT_SEC := 25
const CURRENT_STEP_KEY := "白兵战-当前步骤"
# 作战意图：BattleIntentExecutor 同款键，值形如 {set, stance, base_orders, triggers, tactics, ...}。
const INTENT_ENV_KEY := "白兵.AI意图.{0}"
# 放在 Global 的 meta 上：绕过 battle_over 的结束路径（如斧手强制退出单挑）据此收会话。
const AGENT_META := "白兵战.Agent"

var _projection = null
var _http = null

var _session_id := ""
var _actor_id := -1
# 绑定的 BattleFight 实例 id：用来识别「上一场没走 end_battle」的残留会话。
var _bf_id := -1
var _tick := 0
var _in_flight := false
var _opening := false
var _local := false
# 本场已收尾：结束后引擎侧还会继续跑 _process（结算对话/切场景），
# 此时不能再 attach + /open，否则会给已分胜负的战斗开第二个会话。
var _closed := false
var _errors := 0
var _next_tick_at := 0
var _started_ms := 0
var _last_plan = null
var _last_plan_at := 0
var _reopens := 0
# 事件驱动判定：上次成功应用计划的时刻与当时的态势指纹。
var _last_tick_at := 0
var _last_digest := ""
var _request_kind := ""
var _request_started_at := 0

# 注意：Global.load_script 命中缓存会重放成员初始化并再次调用 _init()，
# 所以这里保不住会话；tick() 发现 _actor_id < 0 会自动 attach 当前战斗并重新开会话。
func _init() -> void:
	_reset()
	Global.set_meta(AGENT_META, self)
	return

func _reset() -> void:
	_session_id = ""
	_actor_id = -1
	_bf_id = -1
	_tick = 0
	_in_flight = false
	_opening = false
	_local = false
	_errors = 0
	_next_tick_at = 0
	_started_ms = 0
	_last_plan = null
	_last_plan_at = 0
	_reopens = 0
	_last_tick_at = 0
	_last_digest = ""
	_request_kind = ""
	_request_started_at = 0
	return

func _ensure() -> void:
	if _projection == null:
		_projection = Global.load_script(DataManager.mod_path + "sgz_script/battle/AI/BattleProjection.gd")
	if _http == null:
		_http = Global.load_script(DataManager.mod_path + "sgz_script/battle/AI/BattleHttpClient.gd")
	return

func _base() -> String:
	return DataManager.resolve_ai_agent_url("/ai/battle")

func attach(bf) -> void:
	if bf == null:
		return
	var bf_id = bf.get_instance_id()
	if _actor_id >= 0:
		if _bf_id == bf_id:
			return
		# 上一场没走 end_battle（异常结束/读档）：先收尾，别把旧会话带进新战斗。
		end_battle()
	for wa in [bf.get_attacker(), bf.get_defender()]:
		if wa == null or wa.disabled:
			continue
		if wa.get_controlNo() < 0:
			_actor_id = wa.actorId
			_bf_id = bf_id
			_closed = false
			_started_ms = OS.get_ticks_msec()
			DataManager.ai_debug_log("B_ATTACH actor={0}".format([_actor_id]), true)
			return
	_local = true
	return

func get_actor_id() -> int:
	return _actor_id

func get_session_id() -> String:
	return _session_id

func is_local() -> bool:
	return _local

func is_managed(actorId: int) -> bool:
	return _actor_id >= 0 and actorId == _actor_id

func is_busy() -> bool:
	return _in_flight or _opening

func tick() -> void:
	if _closed:
		return
	var bf = DataManager.get_current_battle_fight()
	if bf == null or not DataManager.battle_run:
		end_battle()
		return
	# 布阵完成前没有单位数据：快照会显示「全灭」，既不能发给模型，也不该开会话。
	if DataManager.battle_units.empty():
		return
	# 兜底：有绕过 battle_over 的结束路径（如斧手强制退出单挑），tick 看到胜负已分就收尾。
	var lost = bf.get("lostType")
	if lost != null and int(lost) != 0:
		end_battle()
		return
	if _actor_id < 0:
		attach(bf)
	if _local or _actor_id < 0:
		return
	_ensure()
	var now = OS.get_ticks_msec()
	# 看门狗：HTTPRequest 卡死时也要把战场让回本地规则，不能整场停在等待。
	if (_in_flight or _opening) and now - _request_started_at > (REQUEST_TIMEOUT_SEC + 5) * 1000:
		_http.cancel()
		_in_flight = false
		_opening = false
		_request_kind = ""
		_fail("http_watchdog")
	if _in_flight or _opening:
		return
	if not _should_request(bf, now):
		return
	if _session_id == "":
		_open(bf)
		return
	_send_tick(bf)
	return

# 事件驱动：没有会话必须开；有会话时至少隔 MIN_GAP_MS，且同一态势指纹最多 8 秒重问一次。
# 8 秒兜底是为了战局「看起来没变」但已经拖住时仍能重新评估。
func _should_request(bf, now: int) -> bool:
	if _session_id == "":
		return true
	if now - _last_tick_at < MIN_GAP_MS:
		return false
	var digest = _digest(bf)
	if digest == _last_digest and now - _last_tick_at < 8000:
		return false
	return true

# 态势指纹：双方主将血量档/兵力档/各兵种命令/生效 buff 数。
# 只用于「值不值得重问」，不做结算。回合号每轮都变，不能进指纹，否则等于每拍必问。
func _digest(bf) -> String:
	var parts = []
	for aid in [_actor_id, _enemy_id(bf)]:
		var wa = DataManager.get_war_actor(aid)
		if wa == null:
			continue
		parts.append(str(int(wa.actor().get_hp() / 25)))
		parts.append(str(int(bf.get_battle_sodiers(aid) / 500)))
		parts.append(to_json(bf.get_units_states(aid)))
		parts.append(str(wa.dic_buffs.keys().size()))
	return "|".join(PoolStringArray(parts))

func _enemy_id(bf) -> int:
	var wa = DataManager.get_war_actor(_actor_id)
	if wa == null:
		return -1
	var enemy = wa.get_battle_enemy_war_actor()
	return enemy.actorId if enemy != null else -1

func _open(bf) -> void:
	if _http.is_pending():
		# post() 对「忙」和「启动失败」都返回 false：忙不是失败，清标记、下帧再试。
		_opening = false
		_in_flight = false
		_request_kind = ""
		return
	var payload = {
		"battle_key": "b{0}-b{1}".format([bf.get_attacker_id(), bf.get_defender_id()]),
		"controlled_actor_id": _actor_id,
		"enemy_actor_id": _enemy_id(bf),
		"side": "attacker" if _actor_id == bf.get_attacker_id() else "defender",
		"diffculities": DataManager.diffculities,
	}
	_opening = true
	_request_kind = "open"
	_request_started_at = OS.get_ticks_msec()
	var ok = _http.post(_base(), to_json(payload), self, "_on_open", REQUEST_TIMEOUT_SEC)
	if not ok:
		_opening = false
		_request_kind = ""
		_fail("open_post")
	return

func _on_open(result: int, code: int, body: PoolByteArray) -> void:
	if _request_kind != "open":
		return
	_opening = false
	_request_kind = ""
	if result != 0 or code != 200:
		_fail("open_http_{0}".format([code]))
		return
	var reply = parse_json(body.get_string_from_utf8())
	if typeof(reply) != TYPE_DICTIONARY or not reply.has("battle_session_id"):
		_fail("open_bad_json")
		return
	_session_id = str(reply["battle_session_id"])
	# 不在这里清 _errors：410 → 重开 → 410 会被无限刷成零，永远到不了 fallback。
	_next_tick_at = OS.get_ticks_msec()
	DataManager.ai_debug_log("B_OPEN sid=" + _session_id, true)
	DataManager.game_trace("[BattleAI] session " + _session_id)
	return

func _send_tick(bf) -> void:
	if _http.is_pending():
		_in_flight = false
		_opening = false
		_request_kind = ""
		return
	_tick += 1
	if _last_plan != null:
		_last_plan["age_ms"] = OS.get_ticks_msec() - _last_plan_at
	var snapshot = _projection.build(bf, _actor_id, _tick, _last_plan, OS.get_ticks_msec() - _started_ms)
	if snapshot.empty():
		end_battle()
		return
	_in_flight = true
	_request_kind = "tick"
	_request_started_at = OS.get_ticks_msec()
	var url = "{0}/{1}/tick".format([_base(), _session_id])
	var ok = _http.post(url, to_json(snapshot), self, "_on_tick", REQUEST_TIMEOUT_SEC)
	if not ok:
		_in_flight = false
		_request_kind = ""
		_fail("tick_post")
	return

func _on_tick(result: int, code: int, body: PoolByteArray) -> void:
	if _request_kind != "tick":
		return
	_in_flight = false
	_request_kind = ""
	if not DataManager.battle_run:
		# 单挑/切场景期间回包：丢弃这一拍（不写单位状态、不计数失败），回到白兵战再继续。
		return
	if result != 0 or code == 0:
		_fail("tick_transport")
		return
	if code == 409:
		# 串行客户端不该撞上（上一拍未结束）；持续 409 说明会话卡死，计入错误走 3 次兜底。
		_errors += 1
		_next_tick_at = OS.get_ticks_msec() + _interval()
		if _errors >= MAX_ERRORS:
			_fallback("tick_conflict")
		return
	if code == 410:
		_session_id = ""
		_reopens += 1
		_errors += 1
		_next_tick_at = OS.get_ticks_msec()
		if _reopens > 2:
			_fallback("session_reopen_limit")
			return
		if _errors >= MAX_ERRORS:
			_fallback("session_ended")
		return
	if code != 200:
		_fail("tick_http_{0}".format([code]))
		return
	var reply = parse_json(body.get_string_from_utf8())
	if typeof(reply) != TYPE_DICTIONARY or typeof(reply.get("plan")) != TYPE_DICTIONARY:
		_errors = 0
		_next_tick_at = OS.get_ticks_msec() + _interval()
		return
	# timeout:true 是服务端等模型超时后返回的兜底计划，同样算一次模型失败。
	if bool(reply.get("timeout", false)):
		_errors += 1
	else:
		_errors = 0
		_reopens = 0
	_tick = int(reply.get("tick", _tick))
	_apply_plan(reply["plan"], reply.get("rejected", []), _tick)
	_last_tick_at = OS.get_ticks_msec()
	_last_digest = _digest(DataManager.get_current_battle_fight())
	_next_tick_at = OS.get_ticks_msec() + _interval()
	if _errors >= MAX_ERRORS:
		_fallback("tick_timeout")
	return

func _apply_plan(plan: Dictionary, rejected, plan_tick: int) -> void:
	var bf = DataManager.get_current_battle_fight()
	if bf == null:
		return
	var orders = plan.get("orders", {})
	if typeof(orders) != TYPE_DICTIONARY:
		orders = {}
	var diff = {}
	var applied = []
	var local_rejected = []
	for unit in orders.keys():
		var order = str(orders[unit])
		if not str(unit) in ["将", "骑", "象", "弓", "步"] or not order in ["前进", "待机", "后退"]:
			local_rejected.append({"unit": str(unit), "reason": "非法兵种或命令"})
			continue
		if DataManager.battle_unit_type_hp(_actor_id, str(unit)) <= 0:
			local_rejected.append({"unit": str(unit), "reason": "该兵种已灭"})
			continue
		if bf.get_units_state(_actor_id, str(unit)) != order:
			diff[unit] = order
			applied.append(str(unit))
	var server_tactic = null
	if typeof(rejected) == TYPE_ARRAY:
		for r in rejected:
			if typeof(r) != TYPE_DICTIONARY:
				continue
			var kind = str(r.get("kind", ""))
			if kind == "tactic":
				# 计策不是兵种命令，不能混进 orders_rejected。
				server_tactic = r
				continue
			if not kind in ["order", "tactic"]:
				# plan/stance 等整条计划级拒绝不是某个兵种的命令，不映射成 orders_rejected。
				continue
			local_rejected.append({
				"unit": str(r.get("value", r.get("unit", ""))),
				"reason": str(r.get("reason", "")),
			})
	_write_intent(plan)
	if not diff.empty():
		bf.set_unit_state(_actor_id, diff)
	var tactic = ""
	if plan.get("tactic") != null:
		tactic = str(plan.get("tactic", "")).strip_edges()
	_last_plan = {
		"tick": plan_tick,
		"orders": orders,
		"orders_applied": applied,
		"orders_rejected": local_rejected,
		"tactic": tactic if tactic != "" else null,
		"tactic_status": "intent" if tactic != "" else "none",
		"reason": "",
		"age_ms": 0,
	}
	if tactic == "" and server_tactic != null:
		_last_plan["tactic"] = str(server_tactic.get("value", ""))
		_last_plan["tactic_status"] = "rejected"
		_last_plan["reason"] = str(server_tactic.get("reason", ""))
	_last_plan_at = OS.get_ticks_msec()
	DataManager.ai_debug_log("B_PLAN tick={0} orders={1} tactic={2}".format([
		plan_tick, to_json(orders), tactic,
	]), true)
	return

# 把计划里的作战意图写进 env，交给 BattleIntentExecutor 在每个 AI 行动轮求值：
# base_orders 落常态命令、triggers 满足条件时覆盖、tactics 满足条件时同步施放。
# 兼容旧字段 tactic：改写成一条 turn_at_least:0 的立即条件，下一轮行动就能施放。
func _write_intent(plan: Dictionary) -> void:
	var intent = {"set": true}
	for key in ["stance", "base_orders", "triggers", "tactics", "memory", "reasoning"]:
		if plan.get(key) != null:
			intent[key] = plan[key]
	var tactics = intent.get("tactics", [])
	if typeof(tactics) != TYPE_ARRAY:
		tactics = []
	var tactic = ""
	if plan.get("tactic") != null:
		tactic = str(plan.get("tactic", "")).strip_edges()
	if tactic != "":
		tactics.append({"tactic": tactic, "when": {"kind": "turn_at_least", "value": 0}})
	if not tactics.empty():
		intent["tactics"] = tactics
	DataManager.set_env(INTENT_ENV_KEY.format([_actor_id]), intent)
	return

func _interval() -> int:
	var scene = SceneManager.current_scene()
	if scene != null:
		# 单挑场景没有 battle_state，不能直接取属性。
		var battle_state = scene.get("battle_state")
		if battle_state != null and battle_state.visible:
			return PAUSED_TICK_INTERVAL_MS
	if SceneManager.actor_dialog != null and SceneManager.actor_dialog.visible:
		return PAUSED_TICK_INTERVAL_MS
	if LoadControl.get_view_model() >= 0:
		return PAUSED_TICK_INTERVAL_MS
	return TICK_INTERVAL_MS

func _fail(reason: String) -> void:
	_errors += 1
	_next_tick_at = OS.get_ticks_msec() + _interval()
	DataManager.ai_debug_log("B_TICK FAIL {0} errors={1}".format([reason, _errors]), true)
	if _errors >= MAX_ERRORS:
		_fallback(reason)
	return

func _fallback(reason: String) -> void:
	# 回退后服务端会话已无意义：发一次 /end，避免僵尸会话占满 MAX_SESSIONS。
	_close_session()
	# 回退本地后意图不再由 LLM 维护：清掉，避免引擎继续按旧意图落命令。
	DataManager.unset_env(INTENT_ENV_KEY.format([_actor_id]))
	_local = true
	_in_flight = false
	_opening = false
	DataManager.ai_debug_log("B_FALLBACK reason=" + reason, true)
	DataManager.game_trace("[BattleAI] fallback to local: " + reason)
	return

func _on_ended(_result: int, _code: int, _body: PoolByteArray) -> void:
	return

# 主动收掉服务端会话但不重置本地状态（_fallback 用；end_battle 会顺带 _reset）。
func _close_session() -> void:
	if _session_id == "":
		return
	if _http != null and not _http.is_pending():
		var url = "{0}/{1}/end".format([_base(), _session_id])
		_http.post(url, "{}", self, "_on_ended", REQUEST_TIMEOUT_SEC)
	_session_id = ""
	return

func end_battle() -> void:
	_closed = true
	# 正式收场（含换场/读档）把意图一并清掉：下一场从本地规则开始。
	DataManager.unset_env(INTENT_ENV_KEY.format([_actor_id]))
	# 重复调用（tick 里 bf 为空会再次进来）不得取消首个 /end 请求。
	if _session_id == "" and not _in_flight and not _opening:
		_reset()
		return
	if _http != null:
		_http.cancel()
	if _session_id != "" and _http != null:
		var url = "{0}/{1}/end".format([_base(), _session_id])
		_http.post(url, "{}", self, "_on_ended", REQUEST_TIMEOUT_SEC)
	_reset()
	return