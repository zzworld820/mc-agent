import { Vec3 } from 'vec3';
import { instantiateBlueprint } from '../blueprints.js';
import { air, hazard, scanGround } from '../mining/survey.js';
import { describeSite } from './blueprintSite.js';
import { plant, terrainBlock, terrainFor } from './manager.js';

function blocked(bot, p, phase, fallback) {
  const block = bot.blockAt(p);
  const code = hazard(block) ?? fallback;
  return {
    ok:false, code, obstacle:p, block:block?.name,
    reason:`${phase}未通过 ${p}，方块 ${block?.name ?? '未加载'}，${code}`,
  };
}

// 预选时范围内会整平，施工验收时门外两格都按实际地面与两格通行高度复查。
export function entranceRisk(t, plan, pendingArea) {
  if (!plan.doorPos) return {ok:false,code:'INVALID_BLUEPRINT',reason:'蓝图缺少门口'};
  for (const step of [0,1]) {
    const p=plan.outsidePos.plus(plan.outDir.scaled(step));
    const a=pendingArea;
    if (a && p.x>=a.x && p.x<a.x+a.width && p.z>=a.z && p.z<a.z+a.length) continue;
    const cell=t.column(p.x,p.z);
    if (!cell) return blocked(t.bot,p,'门前地面','UNLOADED');
    const floor=new Vec3(p.x,cell[2],p.z);
    const b=t.bot.blockAt(floor);
    if (hazard(b) || !terrainBlock(b) || Math.abs(floor.y+1-p.y)>step) {
      return blocked(t.bot,floor,'门前地面','DOOR_BLOCKED');
    }
    for (let h=1;h<=2;h++) {
      const q=floor.offset(0,h,0);
      const above=t.bot.blockAt(q);
      if (hazard(above) || (!air(above) && !plant(above.name))) {
        return blocked(t.bot,q,'门前通道','DOOR_BLOCKED');
      }
    }
  }
  return null;
}

// 锁定的地块已整平。只验证预定地基和蓝图净空，不从树冠往下重新推算地面。
export function verifyBuildSite(bot, blueprint, origin, rotation, checkGround) {
  const plan=instantiateBlueprint(blueprint,origin,rotation);
  const {clearance,offsets}=describeSite(blueprint,rotation*90);
  for (let x=offsets.minX;x<=offsets.maxX;x++) {
    for (let z=offsets.minZ;z<=offsets.maxZ;z++) {
      const floor=origin.offset(x,-1,z);
      const b=bot.blockAt(floor);
      if (hazard(b) || !terrainBlock(b)) {
        return blocked(bot,floor,'地基',air(b)?'CAVITY':'PROTECTED_BLOCK');
      }
      for (let h=1;h<=clearance;h++) {
        const p=floor.offset(0,h,0);
        if (!air(bot.blockAt(p))) return blocked(bot,p,'施工净空','SITE_OBSTRUCTED');
      }
    }
  }
  const door=entranceRisk(terrainFor(bot),plan);
  if (door) return door;
  if (checkGround) {
    const {first}=scanGround(bot,plan,{strict:true});
    if (first) return blocked(bot,first.position,'地下检查',first.reason);
  }
  return {ok:true,plan,groundY:origin.y-1,floorY:origin.y,fillCount:0,shaveCount:0};
}
