# 新增：AI Agent 接入（战争场景）
# 文件：packed/sgz_script/war/AI/WarBriefing.gd
# 说明：战况简报：双方兵力/粮草/城门/可达/威胁。全部引擎真值，只读，不改战局。
#       只在开场请求里生成一次（StateProjection.build(wv, true)），
#       动作结果（build_tool_result → build(wv)）不生成，避免每次动作白算 A*。
# ==============================================================================
extends Resource

func build(wv, wf, map) -> Dictionary:
	var mine = []
	var foes = []
	for wa in wf.get_war_actors(false, true):
		if wa == null or wa.disabled or not wa.has_position():
			continue
		if wa.wvId == wv.id:
			mine.append(wa)
		else:
			foes.append(wa)
	var doors = _doors(wf)
	var ret = {
		"兵力": _forces(mine, foes),
		"粮": _supply(wv, wf, foes),
		"城门": doors,
		"可达": _reach(map, mine, doors),
		"威胁": _threats(map, mine, foes, doors),
	}
	return ret

func _sum_soldiers(list) -> int:
	var s = 0
	for wa in list:
		s += int(wa.get_soldiers())
	return s

func _forces(mine, foes) -> Dictionary:
	var m = _sum_soldiers(mine)
	var f = _sum_soldiers(foes)
	return {"我": m, "敌": f, "我兵数": mine.size(), "敌兵数": foes.size(),
		"比": "%.2f" % (float(m) / max(1.0, float(f)))}

func _supply(wv, wf, foes) -> Dictionary:
	var mine_daily = abs(int(wv.daily_rice_cost()[1]))
	var mine_rice = int(wv.rice)
	var ret = {"我粮": mine_rice, "我日耗": mine_daily,
		"我可撑天": _days(mine_rice, mine_daily), "剩余天": max(0, 30 - int(wf.date))}
	var enemy = wv.get_enemy_vstate()
	if enemy != null:
		var ed = abs(int(enemy.daily_rice_cost()[1]))
		var er = int(enemy.rice)
		ret["敌粮"] = er
		ret["敌日耗"] = ed
		ret["敌可撑天"] = _days(er, ed)
	return ret

func _days(rice: int, daily: int) -> int:
	if daily <= 0:
		return 99
	return int(rice / daily)

func _doors(wf) -> Array:
	var ret = []
	var city = wf.target_city()
	if city == null:
		return ret
	for pos in city.get_all_door_position():
		var item = {"格": [int(pos.x), int(pos.y)], "耐久": int(city.get_door_hp(pos))}
		var wa = DataManager.get_war_actor_by_position(pos)
		if wa != null and not wa.disabled:
			item["守将"] = wa.actorId
		ret.append(item)
	return ret

# 每个我方武将到每个城门的全程机动力（-1 表示无路），带当前剩余机动力。
func _reach(map, mine, doors) -> Array:
	var ret = []
	if doors.empty():
		return ret
	for wa in mine:
		map.aStar.update_map_for_actor(wa)
		var aps = []
		for d in doors:
			aps.append(_path_ap(map, wa.position, d["格"]))
		ret.append({"将": wa.actorId, "剩机": int(wa.action_point), "门需机": aps})
	_restore(map, mine)
	return ret

# 每个敌将：下轮能打到哪些我方武将、到最近城门要多少机。
func _threats(map, mine, foes, doors) -> Array:
	var ret = []
	for wa in foes:
		var can_hit = []
		var reach = int(wa.get_attack_distance())
		for my in mine:
			if Global.get_distance(wa.position, my.position) <= reach:
				can_hit.append(my.actorId)
		var row = {"将": wa.actorId, "可打我": can_hit, "下轮机": int(wa.get_max_action_ap())}
		if not doors.empty():
			map.aStar.update_map_for_actor(wa)
			var best = -1
			for d in doors:
				var ap = _path_ap(map, wa.position, d["格"])
				if ap >= 0 and (best < 0 or ap < best):
					best = ap
			if best >= 0:
				row["到最近门需机"] = best
		ret.append(row)
	_restore(map, mine)
	return ret

func _path_ap(map, from_pos: Vector2, to_cell) -> int:
	var to_pos = Vector2(int(to_cell[0]), int(to_cell[1]))
	var route = map.aStar.get_path_with_weight(from_pos, to_pos)
	if route.empty():
		return -1
	var ap = 0
	for i in range(1, route.size()):
		ap += int(route[i][1])
	return ap

func _restore(map, mine) -> void:
	if mine.empty():
		return
	map.aStar.update_map_for_actor(mine[0])
	return
