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
		"粮": _supply(wv, wf),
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

func _supply(wv, wf) -> Dictionary:
	var mine_daily = abs(int(wv.daily_rice_cost()[1]))
	var mine_rice = int(wv.rice)
	# 天数上限可由剧本/巡野用 env「天数上限」覆盖，缺省才是 30（与 war_auto_run 的判负口径一致）。
	var limit = int(wf.get_env_int("天数上限"))
	if limit <= 0:
		limit = 30
	var ret = {"我粮": mine_rice, "我日耗": mine_daily,
		"我可撑天": _days(mine_rice, mine_daily), "剩余天": max(0, limit - int(wf.date))}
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

# 每个我方武将到每扇门的全程机动力与天数（需机 -1 表示无路）。
# 需天 = 全程机动力 / 每日机动力上限，向上取整：0 表示已经在该门，模型直接比天数即可。
func _reach(map, mine, doors) -> Array:
	var ret = []
	if doors.empty():
		return ret
	for wa in mine:
		map.aStar.update_map_for_actor(wa)
		var per_day = max(1, int(wa.get_max_action_ap()))
		var cells = []
		for d in doors:
			var ap = _path_ap(map, wa.position, d["格"])
			cells.append({"格": d["格"], "需机": ap, "需天": _days_from_ap(ap, per_day)})
		ret.append({"将": wa.actorId, "剩机": int(wa.action_point), "门": cells})
	_restore(map, mine)
	return ret

func _days_from_ap(ap: int, per_day: int) -> int:
	if ap < 0:
		return -1
	if ap == 0:
		return 0
	return int(ceil(float(ap) / float(max(1, per_day))))

# 每个敌将：下轮能打到哪些我方武将、最近的是哪扇门、几天能到。
# 守方据此判主攻门：到最近门需天最小的那个敌将，其「最近门」就是主攻门。
func _threats(map, mine, foes, doors) -> Array:
	var ret = []
	for wa in foes:
		var can_hit = []
		var reach = int(wa.get_attack_distance())
		for my in mine:
			if Global.get_distance(wa.position, my.position) <= reach:
				can_hit.append(my.actorId)
		var per_day = max(1, int(wa.get_max_action_ap()))
		var row = {"将": wa.actorId, "可打我": can_hit, "下轮机": per_day}
		if not doors.empty():
			map.aStar.update_map_for_actor(wa)
			var best = -1
			var best_cell = []
			for d in doors:
				var ap = _path_ap(map, wa.position, d["格"])
				if ap >= 0 and (best < 0 or ap < best):
					best = ap
					best_cell = d["格"]
			if best >= 0:
				row["最近门"] = best_cell
				row["到最近门需机"] = best
				row["到最近门需天"] = _days_from_ap(best, per_day)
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
