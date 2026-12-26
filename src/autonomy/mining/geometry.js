import { vec, key } from './survey.js';

// 地面蓝图永远不变，扩建只移动地下室的四条边。旧存档从蓝图推算。
export function basementArea(home) {
  const s = home.basement;
  const y = home.origin.y - (s?.depth ?? 0);
  const rect = s?.bounds;
  const min = rect ? vec(rect.min) : vec(home.origin);
  min.y = y;
  const max = rect ? vec(rect.max) : min.offset(home.footprint.width-1,0,home.footprint.depth-1);
  max.y = y;
  return {min,max,width:max.x-min.x+1,depth:max.z-min.z+1,top:y+Math.max(1,s?.layers || 3)-1};
}

export function inRoomXZ(home,p,margin=0) {
  const {min,max} = basementArea(home);
  return p.x>=min.x-margin && p.x<=max.x+margin && p.z>=min.z-margin && p.z<=max.z+margin;
}

export function exits(home) {
  return [...(home.basement?.doors ?? []), ...(home.basement?.exits ?? [])];
}

export function exitCells(home) {
  return new Set(exits(home).flatMap(p=>[key(p),key(vec(p).offset(0,1,0))]));
}

// 取消时人可能还在未验收的新一排。只让返程认这排，布箱和采矿仍用已验收边界。
export function onBasementFloor(home,p) {
  const {min}=basementArea(home);
  if (p.y!==min.y) return false;
  if (inRoomXZ(home,p)) return true;
  const dir=home.basement.expanding?.direction;
  if (!dir) return false;
  const [dx,,dz]=dir.split(',').map(Number);
  return inRoomXZ(home,p.offset(-dx,0,-dz));
}
