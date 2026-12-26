const fs=require('node:fs'),{stripTypeScriptTypes}=require('node:module')
class Vec3{
 constructor(x,y,z){Object.assign(this,{x,y,z})}
 offset(a,b,c){return new Vec3(this.x+a,this.y+b,this.z+c)}
 clone(){return this.offset(0,0,0)}
 floored(){return this.clone()}
 distanceTo(v){return Math.hypot(this.x-v.x,this.y-v.y,this.z-v.z)}
 distanceSquared(v){return this.distanceTo(v)**2}
}
class Task{}
function load(p,n){
 const s=fs.readFileSync('review/src/'+p+'.ts','utf8').replace(/^import .*;$/gm,'').replace(/^export /gm,'')
 return stripTypeScriptTypes(s.replaceAll('DEFAULT_CONFIG','DEFAULT_CONFIG_'+n),{mode:'transform'})+'\n'
}
const code=['behavior/Process','behavior/FarmProcess','behavior/BuildProcess','tasks/composite/CollectWoodTask'].map(load).join('\n')
const [Farm,Build,Wood]=new Function('Vec3','Task',code+';return [FarmProcess,BuildProcess,CollectWoodTask]')(Vec3,Task)
const origin=new Vec3(0,0,0)
const bot={entity:{position:origin},blockAt:p=>({name:'wheat',position:p,getProperties:()=>({age:p.x===1?7:2})})}
const farm=new Farm(bot,{}, {cropTypes:['wheat'],searchRadius:1})
farm.findTargetCrops()
console.log('ripe targets',farm.targetCrops.length, 'expected 63')
const b=new Build(bot,{})
b.createWall(origin,new Vec3(2,0,0),2,'oak_planks')
console.log('wall',b.instructions.length)
const w=Object.assign(Object.create(Wood.prototype),{bot,preferredTypes:['oak_log']})
bot.blockAt=p=>({name:p.x===0&&p.z===0&&p.y>=0&&p.y<4?'oak_log':'air'})
console.log('tree',w.findTreeLogs(origin).length,'birch accepted',w.isLog('birch_log'),'wheat stem',w.isLog('pumpkin_stem'))
