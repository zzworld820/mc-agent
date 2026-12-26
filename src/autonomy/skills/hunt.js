import pathfinder from 'mineflayer-pathfinder';
import { config } from '../../config.js';
import { gameClock } from '../../chat/effort.js';
import { chatCompletion } from '../../chat/llm.js';
import { countItem, goTo, inventorySnapshot, sleep, throwIfAborted } from '../../actions/helpers.js';
import { fail } from '../../actions/result.js';
import { isInsideHome, loadHome, toVec3 } from '../homeStore.js';
import { guard, hasLineOfSight } from '../mining/work.js';
import { MEAT } from '../knowledge.js';
import { closeHatchIfOpen, goHome, verifyHome, furnishHome, tryCraftWithExisting } from './shelter.js';
import { leaveHomeIfInside } from './homeDoor.js';
import { collectDrops } from './world.js';
import { smelt } from './smelt.js';
import { createFarmFoodProvider } from '../farm/manager.js';
import { harvestWheat, processFood } from '../farm/skills.js';

const animals=['cow','sheep','chicken','pig','rabbit'];
const SAFETY_STOPS=new Set([
  'DUSK','LOW_HEALTH','LOW_FOOD','HOSTILE_NEARBY','INVENTORY_FULL',
  'LAVA_DETECTED','WATER_DETECTED','WEAPON_WORN','DIMENSION_CHANGED','OFFLINE',
]);
const MAX_TARGET_SWITCHES=3;
const meats=animals.map(name=>MEAT[name]);
const drops=['sweet_berries',...meats.flatMap(({raw,cooked})=>[raw,cooked])];
const distance=(a,b)=>Math.hypot(a.x-b.x,a.z-b.z);
const weaponLife=(bot,item)=>(bot.registry.itemsByName[item?.name]?.maxDurability??0)-(item?.durabilityUsed??0);
const weapons=bot=>bot.inventory.items().filter(i=>/_(axe|sword)$/.test(i.name)&&weaponLife(bot,i)>2);
const gameTime=bot=>gameClock(bot.time?.timeOfDay);

const defaultFarmProvider = createFarmFoodProvider({
  processFoodFn: processFood,
  harvestWheatFn: harvestWheat,
});

// 农场有稳定面包/小麦储备时优先从粮仓取粮搓面包，不足时无缝回退野外狩猎。
export function foodSource(home, farmProvider = defaultFarmProvider) {
  const provider = farmProvider ?? defaultFarmProvider;
  return provider?.available(home) ? provider : { name: 'wild', run: huntFood };
}

export function checkOuting(ctx,home,radius,departing=false) {
  const {bot}=ctx;
  guard(ctx);
  const time=gameTime(bot);
  const away=distance(bot.entity.position,home.doorPos);
  if (!time?.daylight || time.secondsToDusk<(departing?90:30+away))
    fail('DUSK','日照时间不足，白天再出门');
  if (away>radius+2) fail('HUNT_RANGE','已到采猎范围边缘，停止追赶');
  if (!bot.inventory.emptySlotCount()) fail('INVENTORY_FULL','背包已满，先整理');
  const danger=Object.values(bot.entities??{}).find(e=>e.position &&
    (e.name==='creeper'||e.kind==='Hostile mobs'||e.type==='hostile') &&
    e.position.distanceTo(bot.entity.position)<(e.name==='creeper'?10:7) && hasLineOfSight(bot,e));
  if(danger) fail('HOSTILE_NEARBY','附近有 '+danger.name+'，停止采猎',{safe:false,obstacle:danger.position});
}

function candidates(bot,home,radius) {
  const near=p=>distance(home.doorPos,p)<=radius && Math.abs(home.doorPos.y-p.y)<=16;
  const list=Object.values(bot.entities??{}).filter(e=>animals.includes(e.name) && e.isValid &&
    !e.username && !e.customName && !e.metadata?.[2] && !e.isBaby && near(e.position));
  const bush=bot.registry.blocksByName.sweet_berry_bush;
  if(bush && bot.findBlocks) {
    const positions=bot.findBlocks({point:toVec3(home.doorPos),matching:bush.id,maxDistance:radius,count:64});
    for(const p of positions) if(near(p) && Number(bot.blockAt(p)?.getProperties().age)>=2)
      list.push({name:'sweet_berries',position:p});
  }
  return list.sort((a,b)=>a.position.distanceTo(bot.entity.position)-b.position.distanceTo(bot.entity.position));
}

async function advise(ctx,phase,facts) {
  const llm=config.llm;
  if(!llm.apiKey) return {source:'local'};
  const instruction=phase==='before'
    ? '你是 Minecraft 采猎顾问。注意：Minecraft 一个完整白天总共 600 秒（10 分钟），剩余日照 ≥ 120 秒就非常充裕。玩家已明确要求外出采猎，默认 go=true，不要因为背包里已有少量食物而拒绝出发；仅在即将天黑或极度危险时才设 go=false。只输出 JSON {"go":true,"weapon":"可用剑或斧的英文ID","prefer":"cow/sheep/chicken/pig/rabbit/sweet_berries 中一项","note":"简短建议"}。'
    : '按已回家的库存、熔炉与燃料判断如何加工食物。只输出 JSON {"cook":true,"fuel":"优先燃料的英文ID","note":"简短建议"}。';
  try {
    const answer=await chatCompletion({...llm,signal:ctx.signal,effort:'high',json:true},[
      {role:'system',content:instruction},{role:'user',content:JSON.stringify(facts)}]);
    const r=JSON.parse(answer.text);
    if(typeof r?.[phase==='before'?'go':'cook']!=='boolean') throw Error('无效建议');
    return {source:'model',go:r.go,weapon:r.weapon,prefer:r.prefer,cook:r.cook,fuel:r.fuel,note:String(r.note??'').slice(0,120)};
  } catch(e) {
    throwIfAborted(ctx.signal);
    ctx.log('未获得有效模型建议，按本地规则判断');
    return {source:'local'};
  }
}

function facts(bot,home) {
  return {time:gameTime(bot),health:bot.health,food:bot.food,inventory:inventorySnapshot(bot),
    furnace:home.slots.furnace.some(p=>bot.blockAt(toVec3(p))?.name==='furnace'),weapons:weapons(bot).map(i=>i.name)};
}

async function arm(ctx,preference) {
  const {bot}=ctx;
  if(!weapons(bot).length) {
    const wood=bot.inventory.items().find(i=>i.name.endsWith('_log'));
    if(wood && !bot.inventory.items().some(i=>i.name.endsWith('_planks') && i.count>=4))
      await tryCraftWithExisting(ctx,wood.name.replace(/_log$/,'_planks'),4,false);
    if(!countItem(bot,'stick')) await tryCraftWithExisting(ctx,'stick',1,false);
    if(!await tryCraftWithExisting(ctx,'stone_sword',1,true)) await tryCraftWithExisting(ctx,'wooden_sword',1,true);
  }
  throwIfAborted(ctx.signal);
  const choices=weapons(bot);
  const weapon=choices.find(i=>i.name===preference)??choices[0];
  if(!weapon) fail('NO_WEAPON','缺可用剑或斧，准备木板和木棍或石剑后再出发');
  await bot.equip(weapon,'hand');
  return weapon.name;
}

async function collectOne(ctx,home,target,radius,weapon) {
  const {bot,signal}=ctx;
  const berry=target.name==='sweet_berries';
  const limit=Date.now()+20000;
  while(Date.now()<limit) {
    checkOuting(ctx,home,radius);
    if(!berry && (!target.isValid || !bot.entities[target.id])) break;
    const pos=target.position.clone();
    if(distance(pos,home.doorPos)>radius) fail('HUNT_RANGE','猎物跑出了采猎范围');
    if(pos.distanceTo(bot.entity.position)>2.8) {
      await goTo(bot,new pathfinder.goals.GoalNear(pos.x,pos.y,pos.z,2),{signal,timeoutMs:10000});
      continue;
    }
    if(berry) {
      const bush=bot.blockAt(pos);
      if(bush?.name==='sweet_berry_bush' && Number(bush.getProperties().age)>=2) await bot.activateBlock(bush);
      break;
    }
    if(!hasLineOfSight(bot,target) || target.customName || target.metadata?.[2]) fail('UNREACHABLE','无法直接接近猎物');
    if(bot.heldItem?.name!==weapon || weaponLife(bot,bot.heldItem)<=1) fail('WEAPON_WORN','武器耐久不足，停止打猎');
    await bot.lookAt(pos.offset(0,target.height*0.6,0),true);
    checkOuting(ctx,home,radius);
    if(target.isValid && bot.entities[target.id]===target && bot.entity.position.distanceTo(target.position)<=3) await bot.attack(target);
    await sleep(900,signal);
  }
  checkOuting(ctx,home,radius);
  await collectDrops(ctx,target.position,4);
}

export async function cookAtHome(ctx,home,advice) {
  const {bot}=ctx;
  const batches=meats.filter(m=>countItem(bot,m.raw));
  if(!batches.length || advice.cook===false) return 0;
  guard(ctx);
  const find=()=>home.slots.furnace.map(p=>bot.blockAt(toVec3(p))).find(b=>b?.name==='furnace');
  if(!find() && (countItem(bot,'furnace') || countItem(bot,'cobblestone')>=8))
    await furnishHome(ctx,{item:'furnace',autoGather:false});
  const furnace=find();
  if(!furnace) fail('NO_FURNACE','生肉已带回，家中缺熔炉，请准备 8 个圆石和工作台');
  let cooked=0;
  for(const {raw,cooked:output} of batches) {
    guard(ctx);
    const n=countItem(bot,raw);
    const fuels=bot.inventory.items().filter(i=>['coal','charcoal'].includes(i.name)||/_(planks|log)$/.test(i.name))
      .map(i=>({name:i.name,count:Math.ceil(n/(['coal','charcoal'].includes(i.name)?8:1.5)),have:i.count}))
      .filter(i=>i.have>=i.count);
    const fuel=fuels.find(i=>i.name===advice.fuel)??fuels.find(i=>['coal','charcoal'].includes(i.name))??fuels[0];
    if(!fuel) fail('NO_FUEL','生肉已带回，缺煤、木炭、木板或原木');
    const {x,y,z}=furnace.position;
    if(bot.entity.position.distanceTo(furnace.position)>3.5)
      await goTo(bot,new pathfinder.goals.GoalNear(x,y,z,2),{signal:ctx.signal});
    await smelt(ctx,output,countItem(bot,output)+n,{fuel,furnace});
    cooked+=n;
  }
  return cooked;
}

export async function huntFood(ctx,{radius=32,count=6,dry_run=false}={},services={}) {
  const {bot,signal,details}=ctx;
  const home=services.home??loadHome(bot);
  if(!home) fail('NO_HOME','先建好安全屋，再外出采猎');
  if(!['survival','creative'].includes(bot.game.gameMode)) fail('WRONG_MODE','采猎需要生存或创造模式');
  ctx.dimension=bot.game.dimension;
  const ask=services.advise??advise;
  if(!isInsideHome(bot,home)) {
    if(dry_run) fail('NOT_HOME','请先回到地面安全屋再预检');
    if(bot.entity.position.y<home.origin.y && home.basement?.depth) fail('NOT_HOME','请先沿梯井回到地面');
    await goHome(ctx);
  }
  verifyHome(bot,home);
  if (!dry_run) await closeHatchIfOpen(ctx, home);
  checkOuting(ctx,home,radius,true);
  const initial=candidates(bot,home,radius);
  const info=facts(bot,home);
  // 范围内无任何可采猎目标时直接短路返回，避免白白调用高思考模型
  if (!initial.length) {
    if (dry_run) {
      return {
        message: `没有可采猎目标（家门 ${radius} 格内未发现牛/羊/鸡/猪/兔子或可采浆果），距黄昏约 ${info.time.secondsToDusk} 秒，${info.furnace ? '已有熔炉' : '家中尚缺熔炉'}。`,
        allowed: false,
        info,
      };
    }
    fail('NO_PREY', `家门 ${radius} 格内没有可采猎目标（牛/羊/鸡/猪/兔子或甜浆果），请扩大搜索半径或先外出探索，勿原地重试`);
  }
  const before=details.beforeHunt=await ask(ctx,'before',{...info,radius,count,targets:initial.map(t=>t.name)});
  checkOuting(ctx,home,radius,true);
  const allowed=before.go!==false && initial.length>0;
  const berries=initial.some(t=>t.name==='sweet_berries');
  if(dry_run) {
    const ready=allowed && (berries||!!info.weapons.length);
    const suggestion=!initial.length?'没有可采猎目标':before.go===false?'建议暂缓':ready?'可以出发':'先备剑或斧';
    return {message:suggestion+'，附近目标 '+initial.length+'，距黄昏约 '+info.time.secondsToDusk+' 秒，'+
      (info.furnace?'已有熔炉':'家中尚缺熔炉')+'。'+(before.note??''),allowed:ready,info};
  }
  if(!allowed) fail(initial.length?'HUNT_DEFERRED':'NO_PREY',initial.length?'建议暂缓出发 '+before.note:'范围内没有可采猎目标');
  let weapon;
  if(initial.some(t=>t.name!=='sweet_berries')) {
    try {weapon=await arm(ctx,before.weapon);}
    catch(e) { if(!berries || e.reason!=='NO_WEAPON') throw e; }
  }
  checkOuting(ctx,home,radius,true);
  const gained=()=>drops.reduce((sum,name)=>sum+Math.max(0,countItem(bot,name)-(info.inventory[name]??0)),0);
  const tried=new Set();
  let stop;
  let lastSkipErr;
  let switches=0;
  const controller=new AbortController();
  const outing={...ctx,signal:AbortSignal.any([signal,controller.signal])};
  const monitor=()=>{
    try {checkOuting(outing,home,radius);}
    catch(e) {stop??=e;controller.abort();}
  };
  try {
    await (services.leave??leaveHomeIfInside)(ctx,home);
    bot.on('physicsTick',monitor);
    while(gained()<count && tried.size<12) {
      checkOuting(outing,home,radius);
      const choices=candidates(bot,home,radius).filter(t=>(weapon || t.name==='sweet_berries') && !tried.has(t.id??t.position.toString()));
      const target=choices.find(t=>t.name===before.prefer)??choices[0];
      if(!target) break;
      tried.add(target.id??target.position.toString());
      ctx.log('采猎 '+target.name+'，已入包 '+gained()+'/'+count);
      try {
        await (services.collect??collectOne)(outing,home,target,radius,weapon);
        details.progress={gained:gained(),target:count};
      } catch(e) {
        // 真正遇到安全风险、用户取消或实时监控叫停：立刻结束整趟采猎返家
        if (stop || signal.aborted || controller.signal.aborted || e?.name==='AbortError' || SAFETY_STOPS.has(e?.reason)) {
          throw e;
        }
        // 单只猎物超时 / 找不到路 / 不可达 / 跑出范围：跳过并换下一只，最多换 3 次
        lastSkipErr=e;
        if (switches>=MAX_TARGET_SWITCHES) {
          ctx.log(`已连续换目标 ${MAX_TARGET_SWITCHES} 次仍无法追到 ${target.name}（${e.message}），提前返家`);
          stop??=e;
          break;
        }
        switches+=1;
        ctx.log(`跳过无法追到的 ${target.name}（换目标 ${switches}/${MAX_TARGET_SWITCHES}）：${e.message}`);
      }
    }
  } catch(e) {stop??=e;}
  finally {bot.removeListener('physicsTick',monitor);}
  throwIfAborted(signal);
  const received=gained();
  if(!received && !stop && lastSkipErr) stop=lastSkipErr;
  details.received=received;
  details.partial=received>0;
  details.returned=false;
  try {
    await (services.returnHome??goHome)(ctx);
    verifyHome(bot,home);
    details.returned=true;
  } catch(e) {fail('RETURN_FAILED','采猎返程失败 '+e.message,{safe:false,stop:stop?.reason});}
  if(!received && stop) throw stop;
  if(!received) fail('PICKUP_SHORTFALL','已回家，未捡到食物');
  ctx.log('已回家，实收食物 '+received+'，检查熔炉及燃料');
  const after=details.afterHunt=await ask(ctx,'after',{...facts(bot,home),received,stop:stop?.reason});
  const cooked=await cookAtHome(ctx,home,after);
  details.cooked=cooked;
  const reason=stop?.reason??(stop?'HUNT_INTERRUPTED':received<count?'FOOD_SHORTFALL':null);
  return {message:'已安全回家，采获 '+received+'/'+count+'，烤熟 '+cooked+'。'+(stop?.message??after.note??''),
    status:reason?'partial':'success',reason,partial:!!reason,received,cooked,returned:true};
}
