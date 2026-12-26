import { fail } from './result.js';
import { createLogger } from '../logger.js';
import { loadHome } from '../autonomy/homeStore.js';
import { hasActiveExpedition } from '../autonomy/mining/expedition.js';
import { StorageManager } from '../autonomy/storage/manager.js';
import { categories, profiles } from '../autonomy/storage/ledger.js';

const log=createLogger('storage');
const choice=(description,values)=>({type:'string',enum:values,description});
const flag=(description,value)=>({type:'boolean',default:value,description:description+'，默认 '+value});
const number=(description,min,max,def)=>({type:'number',minimum:min,maximum:max,description,default:def});
const scope={type:'string',description:'all 全部 / ground 地面 / basement 地下 / 箱子 ID',default:'all'};
const items={type:'object',additionalProperties:{type:'integer',minimum:1},description:'物品数量，如 {"coal":16,"raw_iron":8}'};
const keep={type:'object',additionalProperties:{type:'integer',minimum:0},description:'保留数量，可填物品 ID 或 pickaxe、axe、sword、food、log'};
const profile=choice('随身物资模板',Object.keys(profiles));
const blueprint={
  category:choice('分类',categories),location:choice('摆放位置',['auto','ground','basement']),
  count:number('实体箱子数，两个可组成一个大箱',1,2,1),prefer_double:flag('优先合并大箱',true),
};
const craft=flag('使用背包木材自动合成',true);
const specs=[
  ['storage_scan','扫描仓库','逐箱开盖核对并更新账本，自动识别地面预留位的箱子。',{scope}],
  ['storage_query','查询物资','汇总背包与各箱库存。默认读缓存，勾选刷新后才会移动。',{
    item:{type:'string',description:'物品英文 ID，如 raw_iron'},count:number('需要数量',1,65536,1),refresh:flag('现场刷新',false)
  },['item']],
  ['storage_check','仓储健康检查','检查丢失、堵塞、容量和扩容需求。',{scope}],
  ['storage_deposit','物资入库','指定物资、存入超出随身模板的部分，或存入背包全部可转移物品。',{
    mode:choice('入库方式',['specified','surplus','all']),items,profile,keep
  }],
  ['storage_withdraw','物资出库','现场核实后跨箱提取指定数量，默认缺货不取。',{items,allow_partial:flag('允许部分提取',false)},['items']],
  ['organize_inventory','整理背包','按模板存入多余物资，取出缺少的物资。自定义模式请填写保留数量。',{profile,keep}],
  ['storage_plan','规划箱位','预览箱子位置、数量和材料，保存最近一份方案，不放置。',blueprint],
  ['storage_expand','扩充仓储','用计划编号执行最近方案，留空则按参数现场规划。放置后开箱验收。',{
    plan_id:{type:'string',description:'可选，已有计划编号优先于选址参数'},...blueprint,auto_craft:craft
  }],
  ['storage_migrate','迁移物资','按类别从源箱搬运，默认将地面混放箱分流到专用箱。续做时可留空。',{
    source:{type:'string',description:'源箱 ID，默认地面混放箱'},
    destination:{type:'string',description:'目标箱 ID，默认 auto 自动分类'},
    categories:{type:'array',items:{type:'string',enum:categories.slice(1)},description:'物资分类，如 ["stone","ore"]'},
    resume:flag('有断点时继续迁移',true)
  }],
  ['storage_upgrade','升级仓储','一级地面混放，二级增加建材和矿产，三级增加木材、食物和装备箱。',{
    target_stage:number('目标阶段',1,3,2),auto_craft:craft,auto_migrate:flag('自动迁移地面物资',true)
  }]
];

function parse(bot,name,schema,input) {
  const invalid=k=>fail('INVALID_ARGUMENT','参数不正确 '+k);
  if (!input || typeof input!=='object' || Array.isArray(input)) invalid(name);
  const args={};
  for (const key of Object.keys(input)) if (!Object.hasOwn(schema.properties,key)) invalid(key);
  for (const [k,rule] of Object.entries(schema.properties)) {
    const v=input[k] ?? rule.default ?? rule.enum?.[0];
    if (v===undefined || v==='') {
      if (schema.required.includes(k)) invalid(k);
      continue;
    }
    if (rule.type==='array') {
      if (!Array.isArray(v) || !v.length || v.some(x=>!rule.items.enum.includes(x))) invalid(k);
    } else if (typeof v!==rule.type || (rule.enum && !rule.enum.includes(v))) invalid(k);
    if (rule.type==='number' && (!Number.isInteger(v)||v<rule.minimum||v>rule.maximum)) invalid(k);
    if (rule.type==='string' && v.length>128) invalid(k);
    if (k==='scope' && !/^(all|ground|basement|chest_\d+)$/.test(v)) invalid(k);
    if (k==='item' && !Object.hasOwn(bot.registry.itemsByName,v)) invalid(k);
    if (rule.type==='object') {
      if (Array.isArray(v) || !Object.keys(v).length) invalid(k);
      for(const [id,n] of Object.entries(v)) {
        const group=k==='keep' && ['pickaxe','axe','sword','food','log'].includes(id);
        if ((!group && !Object.hasOwn(bot.registry.itemsByName,id)) ||
            !Number.isInteger(n) || n<rule.additionalProperties.minimum || n>65536) invalid(k+'.'+id);
      }
    }
    args[k]=v;
  }
  if (args.mode==='specified' && !args.items) invalid('items');
  if (args.profile==='custom' && !args.keep && (name==='organize_inventory'||args.mode==='surplus')) invalid('keep');
  return args;
}

function result(name,label,data) {
  const sum=map=>Object.values(map).reduce((a,b)=>a+b,0);
  let message=label+'完成';
  if (name==='storage_query') {
    message=data.item+' 背包 '+data.inventory+'，仓库 '+data.storage+'，还缺 '+data.shortage;
    if (data.unavailable.length) {
      const reason=data.unavailable[0].reason;
      const tip=['CHEST_UNREACHABLE','CHEST_BLOCKED'].includes(reason)
        ? '。箱子被屋内障碍挡住或开盖受阻（不要重复扫描，可先用背包材料或调 repair_home 清理归位屋内家具）'
        : '，有未核实的箱子';
      return {data,message:message+tip,status:'partial',reason};
    }
    if (!data.scanned) message+='。尚无可用库存记录，请先扫描';
    else if (data.cached) message+='（上次盘点）';
  }
  if (name==='storage_plan') message='可增加 '+data.added_slots+' 格，方案 '+data.plan_id;
  if (name==='storage_deposit') message='已入库 '+sum(data.deposited)+' 件物品';
  if (name==='storage_withdraw') message='已取出 '+sum(data.withdrawn)+' 件物品';
  if (name==='storage_upgrade') message='已验收阶段 '+data.current_stage+'，可用 '+data.total_slots+' 格';
  if (name==='storage_scan'||name==='storage_check') {
    message='可用 '+data.chest_count+' 箱，已占用 '+data.used_slots+'/'+data.total_slots+' 格';
    if (!data.chest_count || data.unavailable.length) return {data,message:message+'，请检查或新建仓库',
      status:data.chest_count?'partial':'failed',reason:data.unavailable[0]?.reason ?? 'NO_STORAGE'};
  }
  return {data,message};
}

export const storageActions=specs.map(([name,label,description,properties,required=[]])=>{
  const parameters={type:'object',properties,required,additionalProperties:false};
  return {
    name,label,description,parameters,category:'storage',isAsync:name!=='storage_plan',
    run({bot,tasks,player,isWhisper},input={}) {
      const args=parse(bot,name,parameters,input);
      const cached=name==='storage_query'&&!args.refresh;
      if (!cached && tasks.current) fail('BUSY','请等待当前任务完成，或先停止任务');
      const execute=async task=>{
        const ctx={...task,bot,dimension:bot.game.dimension,log(text){log.info(text);task.setProgress(text);}};
        const home=loadHome(bot);
        if (!cached && name!=='storage_plan' && hasActiveExpedition(home,ctx))
          fail('EXPEDITION_ACTIVE','矿道任务尚未结束，请先沿原路撤回基地');
        const manager=new StorageManager(ctx,home);
        return result(name,label,await manager.run(name,args));
      };
      if (cached || name==='storage_plan') return execute({details:{},setProgress(){}});
      tasks.start({label,kind:'storage',owner:player,isWhisper},execute);
      return '已启动'+label;
    },
  };
});
