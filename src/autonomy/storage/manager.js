import { countItem, inventorySnapshot, throwIfAborted } from '../../actions/helpers.js';
import { fail } from '../../actions/result.js';
import { key, vec } from '../mining/survey.js';
import { ContainerAccess } from './containers.js';
import { add, availableStage, categoryOf, emptyLedger, matches, profiles, storageFile, summarize, usable } from './ledger.js';
import { boxParts, inside, room } from './layout.js';
import { expand, plan, upgrade } from './build.js';
import { migrate } from './migration.js';
import { getActiveV2 } from '../../v2/scheduler.js';

const locks=new WeakSet();
const notAvailable=['CHEST_BLOCKED','CHEST_MISSING','CHEST_UNREACHABLE','NO_BASEMENT','UNLOADED','STOCK_MISMATCH'];
const noStock=map=>Object.keys(map).length===0;
const shortage=(items,stock)=>Object.fromEntries(Object.entries(items)
  .filter(([name,n])=>n>(stock[name]??0)).map(([name,n])=>[name,n-(stock[name]??0)]));

export class StorageManager {
  constructor(ctx,home) {
    if (!home) fail('NO_HOME','没有登记基地，请先建造安全屋');
    this.ctx=ctx;
    this.bot=ctx.bot;
    this.home=home;
    this.store=ctx.storageStore ?? storageFile(home);
    this.book=this.store.read() ?? emptyLedger();
    this.io=new ContainerAccess(ctx,home);
  }

  save() {
    this.book.updated_at=Date.now();
    this.store.write(this.book);
    if (!this.ctx.storageStore) {
      try { getActiveV2()?.syncStorageBook(this.home, this.book); } catch {}
    }
  }

  progress(message) {
    throwIfAborted(this.ctx.signal);
    this.ctx.log(message);
  }

  category(name) { return categoryOf(name,this.bot.registry); }
  byId(id) { return this.book.boxes.find(b=>b.id===id); }
  get active() { return this.book.migration && !this.book.migration.completed; }

  register(parts,location,category) {
    const {book}=this;
    const ids=parts.map(key);
    const existing=book.boxes.filter(b=>ids.includes(key(b.position)));
    if (existing.length>1 && (this.active || existing.some(b=>b.category!==existing[0].category)))
      fail('STOCK_MISMATCH','两个独立登记的箱子发生合并，请检查箱子结构');
    const wasMissing=existing[0]?.status==='missing';
    const box=existing[0] ?? {id:'chest_'+String(book.next++).padStart(3,'0'),category,location};
    if (wasMissing && book.placing) box.category=category;
    if (!existing.length) book.boxes.push(box);
    if (existing.length>1) book.boxes=book.boxes.filter(b=>b===box || !existing.includes(b));
    if (wasMissing || box.positions?.map(key).join('/')!==ids.join('/')) {
      // 炸毁/丢失后重建的空箱必须清空旧库存并强制重新开盖盘点，绝不沿用炸前缓存
      Object.assign(box,{position:parts[0],positions:parts,type:parts.length===2?'double_chest':this.bot.blockAt(parts[0]).name,
        capacity:27*parts.length,used:0,items:{},space:{},updated_at:null,status:'unknown',reason:wasMissing?'REBUILT_NEEDS_SCAN':'NOT_SCANNED'});
    }
    return box;
  }

  // 只接管蓝图预留位和本系统施工登记的箱子，不搜索附近玩家的容器。
  discover() {
    const pending=this.book.placing;
    if (pending && this.bot.blockAt(vec(pending.position))) {
      const parts=boxParts(this.bot,vec(pending.position));
      if (parts.length && parts.every(q=>inside(room(this.home,pending.location),q))) {
        this.register(parts,pending.location,pending.category);
      }
      this.book.placing=null;
      this.save();
    }
    const area=room(this.home,'ground');
    const slots=this.home.slots.chest ?? [];
    for (const p of slots.map(vec)) {
      if (!this.bot.blockAt(p)) continue;
      const parts=boxParts(this.bot,p);
      if (parts.length && parts.every(q=>inside(area,q) && slots.some(s=>key(s)===key(q)))) {
        this.register(parts,'ground','mixed');
      }
    }
    if (this.home.granary?.bounds && Array.isArray(this.home.granary.chestSlots)) {
      const gArea=room(this.home,'granary');
      const gSlots=this.home.granary.chestSlots;
      for (const slot of gSlots) {
        const p=vec(slot.pos ?? slot);
        if (!this.bot.blockAt(p)) continue;
        const parts=boxParts(this.bot,p);
        if (parts.length && parts.every(q=>inside(gArea,q))) {
          this.register(parts,'granary',slot.category ?? 'food');
        }
      }
    }
  }

  async inspect(box) {
    this.progress('核实 '+box.id+' '+key(box.position));
    try { await this.io.visit(box); }
    catch(e) {
      throwIfAborted(this.ctx.signal);
      if (!notAvailable.includes(e.reason)) throw e;
    } finally { this.save(); }
  }

  async scan(scope='all') {
    if (scope==='all' || scope==='ground' || this.book.placing) {
      if (!this.bot.blockAt(vec(this.home.insidePos))) await this.io.enter('ground');
      this.discover();
    }
    if ((scope==='all' || scope==='granary') && this.home.granary?.bounds) {
      if (!this.bot.blockAt(vec(this.home.granary.entry))) await this.io.enter('granary');
      this.discover();
    }
    const boxes=this.book.boxes.filter(b=>scope==='all'||scope===b.location||scope===b.id);
    if (!boxes.length && scope.startsWith('chest_')) fail('CHEST_MISSING','未登记 '+scope);
    for (const b of boxes) await this.inspect(b);
    const actual=availableStage(this.book.boxes);
    this.book.stage=this.book.upgrade ? Math.min(this.book.stage,actual) : actual;
    this.save();
    return {stage:this.book.stage,scope,...summarize(boxes),boxes:boxes.map(b=>({id:b.id,location:b.location,
      category:b.category,status:b.status,position:b.position,capacity:b.capacity,used:b.used}))};
  }

  async check(scope) {
    const report=await this.scan(scope);
    const recommendations=[];
    for (const category of new Set(report.boxes.map(b=>b.category))) {
      const group=report.boxes.filter(b=>b.category===category && usable(b));
      const total=group.reduce((n,b)=>n+b.capacity,0);
      const usage=group.reduce((n,b)=>n+b.used,0)/total;
      if (usage>=0.9) recommendations.push({category,usage,additional_chests:1});
    }
    return {...report,healthy:!!report.chest_count && !report.unavailable.length,
      need_expand:!!recommendations.length || !report.chest_count,recommendations};
  }

  query(item,count=1) {
    const {boxes,stage,updated_at}=this.book;
    const inventory=countItem(this.bot,item);
    const locations=boxes.filter(b=>usable(b) && b.items[item]).map(b=>({chest_id:b.id,count:b.items[item],updated_at:b.updated_at}));
    const storage=locations.reduce((n,b)=>n+b.count,0);
    const total=storage+inventory;
    return {item,stage,inventory,storage,total,scanned:boxes.some(usable),cached:true,
      enough:total>=count,shortage:Math.max(0,count-total),
      locations,updated_at,unavailable:summarize(boxes).unavailable};
  }

  targets(name,{exclude,strict=false,preferLocation=null}={}) {
    const category=this.category(name);
    const boxes=this.book.boxes.filter(b=>usable(b) && b.id!==exclude);
    const sortPref=list=>[...list].sort((a,b)=>{
      const wantLoc=preferLocation ?? (category==='food' ? 'granary' : null);
      if (!wantLoc) return 0;
      return (b.location===wantLoc?1:0)-(a.location===wantLoc?1:0);
    });
    const exact=sortPref(boxes.filter(b=>b.category===category));
    const mixed=sortPref(boxes.filter(b=>b.category==='mixed'));
    return exact.length || strict ? exact : mixed;
  }

  async move(box,op,name,n,checkpoint) {
    this.progress((op==='deposit'?'存入 ':'取出 ')+box.id+' · '+name+' ×'+n);
    try { return await this.io.transfer(box,op,name,n,checkpoint); }
    finally { this.save(); }
  }

  async route(items,op) {
    const moved={}, remaining={...items}, used_chests=new Set();
    const field=op==='deposit'?'deposited':'withdrawn';
    this.ctx.details.data={ [field]:moved,remaining };
    for (const name of Object.keys(items)) {
      const targets=op==='deposit'?this.targets(name):this.book.boxes.filter(b=>usable(b)&&b.items[name]);
      for (const box of targets) {
        const count=await this.move(box,op,name,remaining[name]);
        if (count) {
          this.ctx.details.partial=true;
          used_chests.add(box.id);
          add(moved,name,count);
          add(remaining,name,-count);
        }
        if (!remaining[name]) break;
      }
    }
    return {[field]:moved,remaining,used_chests:[...used_chests]};
  }

  async deposit(items) {
    const inventory=inventorySnapshot(this.bot);
    const missing=shortage(items,inventory);
    if (!noStock(missing)) fail('INSUFFICIENT_STOCK','背包数量不足，未入库',{missing});
    const data=await this.route(items,'deposit');
    if (!noStock(data.remaining)) {
      const recommendations=[...new Set(Object.keys(data.remaining).map(n=>this.category(n)))];
      fail('STORAGE_FULL','没有足够的可用箱位，未存物资保留在背包',{data,missing:data.remaining,
        recommendations,partial:!noStock(data.deposited)});
    }
    return data;
  }

  async withdraw({items,allow_partial=false}) {
    const stockMap = summarize(this.book.boxes).items;
    const v2 = !this.ctx.storageStore ? getActiveV2() : null;
    if (v2) {
      const activeNode = v2.activeTaskNodeId != null ? v2.tree.getTask(v2.activeTaskNodeId) : null;
      const floorCheck = v2.tree.checkWithdrawalAgainstFloor(v2.worldId, {
        excludeRootId: activeNode?.rootId ?? null,
        storageItems: stockMap,
        requestedItems: items,
      });
      if (!floorCheck.ok) {
        const desc = floorCheck.conflicts
          .map((c) => `${c.item}(需${c.requested}，扣除其他挂起任务预留${c.reservedByOthers}后仅剩${c.availableAfterReserve})`)
          .join('、');
        fail('RESERVED_STOCK', `触发挂起任务物资底线保护，禁止超额取用：${desc}`, { conflicts: floorCheck.conflicts });
      }
    }
    const missing=shortage(items,stockMap);
    if (!allow_partial) {
      if (!noStock(missing)) fail('INSUFFICIENT_STOCK','库存不足，未取出物品',{missing});
      const need=Object.entries(items).reduce((s,[name,n])=>s+Math.ceil(n/this.bot.registry.itemsByName[name].stackSize),0);
      if (need>this.bot.inventory.emptySlotCount()) fail('INVENTORY_FULL','请先清理背包，预留 '+need+' 个空格',{required:{slots:need}});
    }
    const data=await this.route(items,'withdraw');
    data.shortage=data.remaining;
    if (!noStock(data.shortage)) {
      const reason=!this.bot.inventory.emptySlotCount()?'INVENTORY_FULL':'INSUFFICIENT_STOCK';
      fail(reason,'没有取齐指定物品',{data,missing:data.shortage,partial:!noStock(data.withdrawn)});
    }
    return data;
  }

  // 先分配指定的具体物品，再补齐工具、食物等组，避免同一物品既存又取。
  supplies(profile='daily',keep={}) {
    const inventory=inventorySnapshot(this.bot);
    const surplus={...inventory};
    const stock=summarize(this.book.boxes).items;
    const demand={},missing={};
    const policy={...profiles[profile],...keep};
    const concrete=k=>Object.hasOwn(this.bot.registry.itemsByName,k);
    for(const group of Object.keys(policy).sort((a,b)=>Number(concrete(b))-Number(concrete(a)))) {
      const matchesGroup=name=>matches(name,group,this.bot.registry);
      // 具体物品已经预留或即将取出时，只补模板仍缺少的部分。
      const reserved=Object.keys(inventory).filter(matchesGroup)
        .reduce((n,k)=>n+inventory[k]-(surplus[k]??0),0);
      const ordered=Object.keys(demand).filter(matchesGroup).reduce((n,k)=>n+demand[k],0);
      let left=Math.max(0,policy[group]-reserved-ordered);
      for (const name of Object.keys(surplus).filter(matchesGroup)) {
        const n=Math.min(left,surplus[name]);
        left-=n;
        if (n) add(surplus,name,-n);
      }
      for (const name of Object.keys(stock).filter(matchesGroup)) {
        if (!left) break;
        const n=Math.min(left,stock[name]-(demand[name] ?? 0));
        left-=n;
        if (n) add(demand,name,n);
      }
      if (left) missing[group]=left;
    }
    return {surplus,demand,missing};
  }

  async organize(args) {
    const {surplus,demand,missing}=this.supplies(args.profile,args.keep);
    const {deposited}=await this.deposit(surplus);
    const {withdrawn,remaining}=await this.route(demand,'withdraw');
    for(const [name,n] of Object.entries(remaining)) add(missing,name,n);
    const data={deposited,withdrawn,missing,free_slots:this.bot.inventory.emptySlotCount(),ready:noStock(missing)};
    if (!data.ready) fail(noStock(remaining)?'INSUFFICIENT_STOCK':'INVENTORY_FULL','整理完成，出行物资仍有缺口',
      {missing,data,partial:!!this.ctx.details.partial});
    return data;
  }

  async execute(name,args={}) {
    if (name==='storage_plan') return plan(this,args);
    if (name==='storage_query' && !args.refresh) return this.query(args.item,args.count);
    if (name==='storage_check') return this.check(args.scope);
    if (name==='storage_scan') return this.scan(args.scope);
    if (name==='storage_query') {
      await this.scan();
      return {...this.query(args.item,args.count),cached:false};
    }
    if (this.book.upgrade && name==='storage_migrate') fail('UPGRADE_PENDING','请通过恢复升级继续搬运，避免重复登记',{can_resume:true});
    if (this.active && !['storage_upgrade','storage_migrate','storage_expand'].includes(name))
      fail('MIGRATION_INTERRUPTED','存在未完成的物资迁移，请先续做',{can_resume:true,data:this.book.migration});
    if (name==='storage_upgrade') return upgrade(this,args);
    if (name==='storage_expand') return expand(this,args);
    const report=await this.scan();
    if (!report.chest_count) fail(report.unavailable[0]?.reason ?? 'NO_STORAGE','没有可用仓库，请检查箱子或升级仓储',{data:report});
    if (name==='storage_migrate') return migrate(this,args);
    if (name==='storage_deposit') {
      const items=args.mode==='all'?inventorySnapshot(this.bot):args.mode==='surplus'?this.supplies(args.profile,args.keep).surplus:args.items;
      return this.deposit(items);
    }
    if (name==='storage_withdraw') return this.withdraw(args);
    if (name==='organize_inventory') return this.organize(args);
    fail('UNKNOWN_SKILL','未识别仓储操作');
  }

  async run(name,args) {
    const readOnly=name==='storage_plan'||(name==='storage_query'&&!args?.refresh);
    if (readOnly && name==='storage_query') return this.execute(name,args);
    if (locks.has(this.bot)) fail('BUSY','前一次仓储操作尚未结束');
    locks.add(this.bot);
    let result,error;
    try { result=await this.execute(name,args); }
    catch (e) { error=e; }
    finally {
      try {
        if (!readOnly && !this.ctx.signal?.aborted && this.home.basement?.ready &&
          inside(room(this.home,'basement'),this.bot.entity.position.floored())) await this.io.enter('ground');
      } catch (e) {
        this.ctx.details.safe=false;
        this.ctx.details.retreat_error=e.message;
        if (!error) {
          this.ctx.details.data=result;
          error=e;
        }
      } finally { locks.delete(this.bot); }
    }
    if (error) throw error;
    return result;
  }
}
