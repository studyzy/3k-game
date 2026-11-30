# 新增：AI Agent 接入（战争场景）
# 白兵战预估（只读）。
# 不调 War_Actor.battle_init（会改写 battle_* 字段、写 battle_log、消耗随机数），
# 也不调 IWar_Attack.get_can_attack_actors / get_attack_ap（会触发技能 20030 / 20014）。
# 战力公式与 War_AI_Battle.gd 同源：(士气+战术)*兵力/1000 + 武*体*4/100。
extends Resource

# 与 War_Actor.calculate_battle_morale 的统率档位表一致；随机项取 0，保证预估可复现。
const MORALE_THRESHOLDS = [115, 105, 97, 92, 87, 80, 65]
const MORALE_VALUES = [80, 75, 70, 65, 60, 55, 50]
const ATTACK_AP = 4

func estimate(fromId: int, targetId: int) -> Dictionary:
	var fromWA = DataManager.get_war_actor(fromId)
	var targetWA = DataManager.get_war_actor(targetId)
	if fromWA == null or targetWA == null:
		return {}
	if fromWA.disabled or targetWA.disabled:
		return {"ok": false, "summary": "有一方已无法行动"}
	if not fromWA.has_position() or not targetWA.has_position():
		return {"ok": false, "summary": "有一方不在场上"}
	var dist = Global.get_distance(fromWA.position, targetWA.position)
	var reach = int(fromWA.get_attack_distance())
	var ap_left = int(fromWA.action_point)
	var can_attack = dist <= reach and ap_left >= ATTACK_AP
	var mine = _power(fromWA)
	var theirs = _power(targetWA)
	var ratio = mine / max(1.0, theirs)
	var tier = _tier(ratio)
	var terrain_cn = _battle_terrain_cn(targetWA)
	var lines = []
	lines.append("{0}打{1}：{2}（距离{3}，攻击距离{4}，剩{5}机）".format([
		fromWA.get_name(), targetWA.get_name(),
		"可攻击" if can_attack else "不可攻击", dist, reach, ap_left
	]))
	lines.append("开战地形{0}；攻击基础消耗{1}机（技能可能增减）".format([terrain_cn, ATTACK_AP]))
	lines.append("战力 我{0} : 敌{1}（比 {2}，{3}）".format([int(mine), int(theirs), "%.2f" % ratio, tier]))
	lines.append("我方 士气{0} 战术{1} 兵{2} 武{3} 体{4}".format([
		_morale(fromWA), _tactic_point(fromWA), int(fromWA.actor().get_soldiers()),
		int(fromWA.actor().get_power()), int(fromWA.actor().get_hp())
	]))
	lines.append("敌方 士气{0} 战术{1} 兵{2} 武{3} 体{4}".format([
		_morale(targetWA), _tactic_point(targetWA), int(targetWA.actor().get_soldiers()),
		int(targetWA.actor().get_power()), int(targetWA.actor().get_hp())
	]))
	return {
		"ok": true, "can_attack": can_attack, "ratio": ratio, "tier": tier,
		"terrain": terrain_cn, "summary": PoolStringArray(lines).join("；"),
	}

func _morale(wa) -> int:
	var lead = int(wa.actor().get_leadership())
	var x = 45
	for i in MORALE_THRESHOLDS.size():
		if lead >= MORALE_THRESHOLDS[i]:
			x = MORALE_VALUES[i]
			break
	return int(int(wa.actor().get_power()) * x / 100)

func _tactic_point(wa) -> int:
	return int(int(wa.actor().get_wisdom()) * 13 / 100)

func _power(wa) -> float:
	var actor = wa.actor()
	return float(_morale(wa) + _tactic_point(wa)) * float(actor.get_soldiers()) / 1000.0 \
		+ float(actor.get_hp()) * float(actor.get_power()) * 4.0 / 100.0

func _tier(ratio: float) -> String:
	if ratio >= 2.0:
		return "碾压"
	if ratio >= 1.3:
		return "优势"
	if ratio <= 0.5:
		return "危险"
	if ratio <= 0.77:
		return "劣势"
	return "均势"

# 与 clBattleFight.get_terrian 同口径：守方所在格的 EN 地形，非战斗地形归 land。
func _battle_terrain_cn(wa) -> String:
	var map = SceneManager.current_scene().war_map
	var block_cn = map.get_blockCN_by_position(wa.position)
	var en = map.get_blockEN_by_CN(block_cn)
	if not en in StaticManager.BLOCKS_EN_CN:
		en = "land"
	elif en in ["rice", "hospital", "equip", "flame"]:
		en = "land"
	return str(StaticManager.BLOCKS_EN_CN[en])
