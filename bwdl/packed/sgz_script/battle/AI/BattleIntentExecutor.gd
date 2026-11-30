# 新增：AI Agent 接入（白兵战）
# 意图执行层：把模型写下的「作战意图」（base_orders / triggers / tactics）落到每轮的实际命令与计策。
# 与 BattleAgent 的分工：BattleAgent 负责每拍开单（tick/orders/tactic），本脚本负责在 AI 行动轮
# 按条件求值——命令一律硬护栏优先，计策必须走 before_AI_tactic 同一条路径（由它扣战术值、触发 30008/30018）。
extends Resource

const INTENT_KEY = "白兵.AI意图.{0}"

func has_intent(actorId: int) -> bool:
	return bool(DataManager.get_env_dict(INTENT_KEY.format([actorId])).get("set", false))

# 每个 AI 行动轮求值并落命令，返回实际写入的命令（空字典表示不改）。
# 硬护栏优先于意图：守方主将在太守府不后退；主将被贴脸且体力 <25 不前进。
func apply(actorId: int, bf) -> Dictionary:
	var intent = DataManager.get_env_dict(INTENT_KEY.format([actorId]))
	if not intent.get("set", false):
		return {}
	var wanted = {}
	var base = intent.get("base_orders", {})
	if typeof(base) == TYPE_DICTIONARY:
		for ut in base.keys():
			wanted[str(ut)] = str(base[ut])
	var triggers = intent.get("triggers", [])
	if typeof(triggers) == TYPE_ARRAY:
		for trig in triggers:
			if typeof(trig) != TYPE_DICTIONARY:
				continue
			if not _match(trig.get("when", {}), actorId, bf):
				continue
			var orders = trig.get("orders", {})
			if typeof(orders) != TYPE_DICTIONARY:
				continue
			for ut in orders.keys():
				wanted[str(ut)] = str(orders[ut])
	for ut in wanted.keys():
		if int(DataManager.battle_unit_type_hp(actorId, ut)) <= 0:
			wanted.erase(ut)
	var wa = DataManager.get_war_actor(actorId)
	var main_unit = _main_unit(actorId)
	if wanted.has("将"):
		if bf.get_terrian_cn() == "太守府" and actorId == bf.get_defender_id() and wanted["将"] == "后退":
			wanted["将"] = "待机"
		if wa != null and main_unit != null and _adjacent_enemy_count(main_unit) > 0 \
			and int(wa.actor().get_hp()) < 25 and wanted["将"] == "前进":
			wanted["将"] = "待机"
	if wanted.empty():
		return {}
	bf.set_unit_state(actorId, wanted)
	return wanted

# 找出本行动轮到期的计策名（"" 表示没有）。战术值不足/同名已生效的跳过。
func due_tactic(actorId: int, bf) -> String:
	var intent = DataManager.get_env_dict(INTENT_KEY.format([actorId]))
	if not intent.get("set", false):
		return ""
	var wa = DataManager.get_war_actor(actorId)
	if wa == null or wa.disabled or not wa.can_use_tactic():
		return ""
	var candidates = []
	var tactics = intent.get("tactics", [])
	if typeof(tactics) == TYPE_ARRAY:
		for t in tactics:
			if typeof(t) == TYPE_DICTIONARY:
				candidates.append(t)
	var triggers = intent.get("triggers", [])
	if typeof(triggers) == TYPE_ARRAY:
		for trig in triggers:
			if typeof(trig) == TYPE_DICTIONARY and str(trig.get("tactic", "")) != "":
				candidates.append(trig)
	var iTactic = Global.load_script(DataManager.mod_path + "sgz_script/battle/ITactic.gd")
	for c in candidates:
		var name = str(c.get("tactic", ""))
		if name == "" or not _match(c.get("when", {}), actorId, bf):
			continue
		if int(wa.get_buff(name)["回合数"]) > 0:
			continue
		if int(iTactic.get_tactic_cost(wa, name)) > int(wa.battle_tactic_point):
			continue
		return name
	return ""

# 与规则 AI 同一条路径：写 env 后交给 before_AI_tactic 结算（它自己扣战术值并触发 30008/30018）。
func fire_tactic(actorId: int, tactic: String) -> bool:
	DataManager.set_env("AI战术武将", actorId)
	DataManager.set_env("AI战术名称", tactic)
	DataManager.set_env("当前武将", actorId)
	DataManager.set_env("值", tactic)
	var added = FlowManager.add_flow("before_AI_tactic")
	if not added:
		# 一并清 当前武将/值，避免污染玩家或 AI 的当前行动武将。
		DataManager.unset_env("AI战术武将")
		DataManager.unset_env("AI战术名称")
		DataManager.unset_env("当前武将")
		DataManager.unset_env("值")
	return added

func _match(when, actorId: int, bf) -> bool:
	if typeof(when) != TYPE_DICTIONARY:
		return false
	var kind = str(when.get("kind", ""))
	var value = when.get("value", null)
	var wa = DataManager.get_war_actor(actorId)
	if wa == null:
		return false
	var me = wa.actor()
	var enemy = wa.get_battle_enemy_war_actor()
	match kind:
		"my_main_hp_below":
			return int(me.get_hp()) < int(value)
		"enemy_main_hp_below":
			return enemy != null and int(enemy.actor().get_hp()) < int(value)
		"soldier_ratio_below":
			return enemy != null and _ratio(actorId, enemy.actorId, bf) < float(value)
		"soldier_ratio_above":
			return enemy != null and _ratio(actorId, enemy.actorId, bf) > float(value)
		"enemy_main_order":
			return enemy != null and str(bf.get_units_state(enemy.actorId, "将")) == str(value)
		"enemy_main_in_shoot_range":
			return enemy != null and _in_shoot_range(actorId, enemy.actorId, bf)
		"enemy_adjacent_main":
			return _adjacent_enemy_count(_main_unit(actorId)) > 0
		"turn_at_least":
			return int(bf.turns()) >= int(value)
		"my_status_chaos":
			return int(wa.get_buff("混乱")["回合数"]) > 0
		"my_status_allout":
			return int(wa.get_buff("全军死战")["回合数"]) > 0
	return false

func _main_unit(actorId: int):
	for bu in DataManager.battle_units:
		if bu == null or bu.disabled or bu.leaderId != actorId:
			continue
		if bu.get_unit_type() == "将":
			return bu
	return null

func _adjacent_enemy_count(main_unit) -> int:
	if main_unit == null:
		return 0
	var n = 0
	for bu in DataManager.battle_units:
		if bu == null or bu.disabled or bu.leaderId == main_unit.leaderId:
			continue
		if Global.get_distance(bu.unit_position, main_unit.unit_position) <= 1:
			n += 1
	return n

# 只按射程与距离判定（不含射线遮挡）；射程 0 的单位不算。
func _in_shoot_range(actorId: int, enemyId: int, bf) -> bool:
	var enemy_main = _main_unit(enemyId)
	if enemy_main == null:
		return false
	for bu in DataManager.battle_units:
		if bu == null or bu.disabled or bu.leaderId != actorId:
			continue
		var shoot = int(bu.get_shoot_distance())
		if shoot <= 0:
			continue
		if Global.get_distance(bu.unit_position, enemy_main.unit_position) <= shoot:
			return true
	return false

func _ratio(actorId: int, enemyId: int, bf) -> float:
	return float(bf.get_battle_sodiers(actorId)) / max(1.0, float(bf.get_battle_sodiers(enemyId)))
