const {createBot}=require('mineflayer')
const {Vec3}=require('vec3')
const {setTimeout:wait}=require('node:timers/promises')
const root=process.env.BARITONE_ROOT
const {pathfinder}=require(root+'/index.ts')
const {CollectWoodTask}=require(root+'/tasks/composite/CollectWoodTask.ts')
const {FarmProcess}=require(root+'/behavior/FarmProcess.ts')
const {BuildProcess}=require(root+'/behavior/BuildProcess.ts')
if([pathfinder,CollectWoodTask,FarmProcess,BuildProcess].some(f=>typeof f!=='function'))throw Error('baritone-ts 接口不匹配')
if(process.argv.includes('--check')){console.log('技能模块加载成功');process.exit(0)}
const bot=createBot({host:'127.0.0.1',port:25565,username:'SkillBot',auth:'offline',version:'1.21.6'})
const at=(x,y,z=0)=>bot.blockAt(new Vec3(x,y,z))
const count=name=>bot.inventory.items().filter(i=>i.name===name).reduce((a,i)=>a+i.count,0)
const wall=[0,1].flatMap(y=>[-6,-5,-4].map(x=>({pos:new Vec3(x,200+y,0),blockName:'oak_planks'})))
async function test(name,task,ok,stats){
 const end=Date.now()+45000
 let last=''
 try{
  task.onActivate?.()
  while(Date.now()<end){
   if(ok()){console.log('PASS',name,stats());return}
   const r=task.tick()
   if(r?.newGoal&&!bot.pathfinder.isMoving())bot.pathfinder.setGoal(r.newGoal)
   if(r?.status)last=r.status
   if(r?.keepActive===false||task.isFinished?.())break
   await wait(250)
  }
  await wait(1200)
  console.log(ok()?'PASS':'FAIL',name,stats(),last)
 }catch(e){console.error('ERROR',name,e)}
 finally{task.stop?.(null);task.onDeactivate?.();bot.pathfinder.stop();bot.clearControlStates()}
}
async function stage(id,x){
 process.send(id)
 for(let i=0;i<50;i++){
  await wait(200)
  if(bot.entity.position.distanceTo(new Vec3(x,200,2.5))<1&&at(0,199)?.name==='dirt'&&count('oak_planks')>=6)return
 }
 throw Error('测试场地未就绪 '+id)
}
async function run(){
 pathfinder(bot)
 await stage('setup',0.5)
 if(at(0,203)?.name!=='oak_log'||bot.game.gameMode!=='survival')throw Error('树或生存模式未就绪')
 await test('四格树干',new CollectWoodTask(bot,4),()=>count('oak_log')>=4&&[200,201,202,203].every(y=>at(0,y)?.name==='air'),()=>count('oak_log')+'/4 原木')
 await stage('farm',5.5)
 const age=()=>Number(at(5,200)?.getProperties().age)
 if(age()!==7)throw Error('小麦未成熟')
 await test('收割补种',new FarmProcess(bot,bot.pathfinder,{cropTypes:['wheat'],replant:true,searchRadius:5}),()=>at(5,200)?.name==='wheat'&&age()<7,()=> '小麦年龄 '+age())
 await stage('build',-4.5)
 const b=new BuildProcess(bot,bot.pathfinder,{correctMisplaced:false})
 b.setInstructions(wall)
 const placed=()=>wall.filter(i=>bot.blockAt(i.pos)?.name===i.blockName).length
 await test('3×2 木墙',b,()=>placed()===6,()=>placed()+'/6 块木板')
}
bot.once('spawn',()=>run().catch(console.error).finally(()=>bot.quit()))
bot.on('error',console.error)
bot.on('kicked',console.error)
bot.on('end',()=>process.exit())
setTimeout(()=>process.exit(1),180000)
