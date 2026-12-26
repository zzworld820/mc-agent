// 仅在模型支持时发送档位。合并 low/high 统一使用 high 并始终开启深度思考，复杂规划或遇挫时升档至 max。
export function classifyEffort(text) {
  const input=String(text).trim();
  if (/做大做强|越来越牛|长远|长期规划|自行发展|自由发展|自主发育|你自己决定|自己想办法|发展壮大|选址|选.{0,8}(地方|位置|地址).{0,6}(建|盖)|哪里.{0,6}(盖房|建家)/.test(input)) return 'max';
  return 'high';
}

export function nextEffort(previous,feedback) {
  if(feedback.status==='cancelled') return 'high';
  if(feedback.status==='success') {
    if(['scan_terrain','analyze_terrain','query_terrain'].includes(feedback.skill)) return 'max';
    return 'high';
  }
  // 常规缺料（缺梯子/缺镐/缺武器/缺填补方块）和单矿区无路直接换矿，保持 high 深度思考即可，避免升到 max 浪费 token
  if (['INSUFFICIENT_LADDER','INSUFFICIENT_TOOL','INSUFFICIENT_FILL','NO_WEAPON','INSUFFICIENT_FOOD','NO_SAFE_PATH'].includes(feedback.reason)) {
    return 'high';
  }
  return 'max';
}

export function gameClock(tick) {
  if(!Number.isFinite(tick)) return null;
  const dayTick=((tick%24000)+24000)%24000;
  const minutes=Math.floor((dayTick+6000)%24000*60/1000);
  return {time:[Math.floor(minutes/60),minutes%60].map(v=>String(v).padStart(2,'0')).join(':'),
    daylight:dayTick<12000,secondsToDusk:Math.max(0,Math.floor((12000-dayTick)/20))};
}

export function feedbackHint(skill,feedback) {
  if (feedback.status==='cancelled') return '玩家已取消，停止续做。';
  if (feedback.reason==='EXIT_BLOCKED') {
    return '安全屋门口被方块堵住了。不要擅自拆掉玩家可能故意放的方块，直接自然告诉玩家门外被什么方块挡住了，问他要不要清掉；如果玩家本轮已经明确让你敲掉或清开门口，直接调用 clear_doorway（需要出门可传 exit_after=true）。';
  }
  if (['CHEST_UNREACHABLE','CHEST_BLOCKED'].includes(feedback.reason)) {
    return '仓库箱子被屋内方块挡住或开盖受阻，禁止重复调用 storage_scan 或 storage_query 死磕；优先用背包现成材料合成，或调用 repair_home 清理屋内障碍并把摆歪的家具归位。';
  }
  if (feedback.reason==='HOSTILE_NEARBY' && feedback.returned) {
    return '人已经自动沿原矿道安全撤回地面基地，无需再调用 return_to_base！若当前装备一般，直接避开该有怪方向，从扫描列表换一个 near_cave=false 的安全矿区继续挖；若以后穿齐铁甲和盾牌，也可先清怪再继续。';
  }
  if (feedback.reason==='NO_SAFE_PATH') {
    return '该矿区已自动标记无安全路线，禁止再重复 scan_ore 并重选同一个失败的 box_id！直接省略 box_id 调用 mine_resource({ resource }) 让算法自动挑选最近可达的安全矿区（或直接换列表里的下一个不同矿区）。';
  }
  if (feedback.reason==='INSUFFICIENT_TOOL') {
    return '镐子等级或剩余耐久不足！注意 smart_craft 的 count 是背包目标总数（不是新增数）：若背包已有 1 把快坏的石镐，传 count=1 不会新做，必须传 count=2（或用 craft_item 直接新做 1 把石镐/铁镐）补够耐久；缺圆石/木头先用 storage_withdraw 从基地仓库取。';
  }
  if (['INSUFFICIENT_LADDER','INSUFFICIENT_FILL','NO_WEAPON','INSUFFICIENT_FOOD'].includes(feedback.reason)) {
    return '下矿缺物资属于常规备料：直接先用 storage_withdraw 从基地仓库一次性取够现成原木、圆石或工具（storage_withdraw 会自动刷新待核实箱子，不必先反复 storage_query），再用 smart_craft 依次补齐石镐、剑/斧和梯子，准备妥当后再调 mine_resource。';
  }
  if (feedback.safe===false || ['LOW_HEALTH','LOW_FOOD','HOSTILE_NEARBY','LAVA_DETECTED'].includes(feedback.reason))
    return '优先脱险和补给，危险未解除时禁止重复施工。';
  if (['smart_craft','craft_item'].includes(skill)) return '按 available 和实际入包数核对目标，已经足量不要重复合成。';
  if (['build_basement','expand_basement','ensure_cobblestone','mine_resource'].includes(skill))
    return '区分本次实收、背包和仓库数量。扩建一排后停下，只有明确库存目标才能继续。';
  if (skill==='scan_ore' && feedback.status==='success') {
    return '已拿到候选矿区列表（含 count 矿量、horizontal_distance 水平距离、y_range 高度范围、delta_y 相对地下室高差、estimated_ladders 预估梯子数、near_cave 是否挨着地洞、risk 风险）。装备较弱（无铁甲/盾牌）时，优先挑选 risk 为 null 且 near_cave 为 false 的纯实心安全矿区。注意：若当前背包缺少石镐/铁镐、武器、对应数量的梯子或填补方块，先用 storage_withdraw 取仓库现成圆石/原木并 smart_craft 补齐装备，不要空手直接调 mine_resource！备齐后再把选定的 box_id 传给 mine_resource。';
  }
  if (skill==='hunt_food') return '先核对是否回到家、熟肉是否入包，再根据缺口提出建议。';
  return '';
}
