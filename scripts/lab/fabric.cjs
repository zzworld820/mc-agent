const {createBot}=require('mineflayer')
const {Vec3}=require('vec3')
const {setTimeout:wait}=require('node:timers/promises')
const root=process.env.BARITONE_ROOT
const {pathfinder}=require(root+'/index.ts')
const {CollectWoodTask}=require(root+'/tasks/composite/CollectWoodTask.ts')
const {FarmProcess}=require(root+'/behavior/FarmProcess.ts')
const {BuildProcess}=require(root+'/behavior/BuildProcess.ts')
const bot=createBot({host:'127.0.0.1',port:25565,username:'SkillBot',auth:'offline',version:'1.21.11'})
const count=name=>bot.inventory.items().filter(i=>i.name===name).reduce((a,i)=>a+i.count,0)
bot.on('kicked',reason=>console.error('KICK',reason))
bot.on('error',e=>console.error('ERROR',e.message))
bot.on('end',r=>{console.log('END',r);process.exit()})
const timer=setTimeout(()=>{console.error('连接超时');process.exit(1)},30000)
let active
function stop(reason){
 if(!active)return
 active.abort(reason)
 bot.pathfinder.stop()
 bot.stopDigging()
 bot.clearControlStates()
}
bot.on('death',()=>stop('死亡'))
function wrapDig(){
 // baritone-ts MineBlockTask does not await dig; cancellation rejects its promise.
 const dig=bot.dig.bind(bot)
 bot.dig=(...args)=>{
  const job=active
  const promise=dig(...args)
  promise.catch(e=>{if(job && !job.signal.aborted)console.warn('挖掘中断',e.message)})
  return promise
 }
}
bot.once('spawn',async()=>{
 clearTimeout(timer)
 if(typeof bot.dig==='function')wrapDig()
 else console.warn('挖掘插件未就绪，暂不能砍树')
 await bot.waitForChunksToLoad()
 console.log('已进服',bot.version,bot.game.gameMode,bot.entity.position)
 pathfinder(bot)
 console.log('tree 采4个橡木 | farm 收割补种 | wall 建墙 | status 状态 | stop 停止 | quit 下线')
 const ui=require('node:readline').createInterface({input:process.stdin,terminal:!!process.stdin.isTTY})
 ui.on('line',line=>{
  const id=line.trim().toLowerCase()
  if(!id)return
  if(id==='quit'){stop('退出');return bot.quit()}
  if(id==='stop')return stop('手动停止')
  if(id==='status')return console.log(bot.game.gameMode,bot.entity.position,active?'运行中':'空闲',count('oak_log'),'个橡木')
  if(!['tree','farm','wall'].includes(id))return console.log('未知命令',id)
  if(active)return console.log('任务运行中，输入 stop 停止')
  if(bot.game.gameMode!=='survival')return console.log('请先在游戏中执行 /gamemode survival SkillBot')
  active=new AbortController()
  run(id,active.signal).catch(e=>console.error(id,'停止',e.message)).finally(()=>{
   active=null
   console.log('已就绪，可继续输入 tree / farm / wall')
  })
 })
})
// Limit the external task to nearby oak bases. Its default scan skips every other column.
class LocalWood extends CollectWoodTask{
 isLog(name){return name==='oak_log'}
 findNearestTree(){
  const pos=bot.entity.position
  const roots=bot.findBlocks({matching:bot.registry.blocksByName.oak_log.id,maxDistance:7,count:128})
   .filter(v=>v.distanceTo(this.origin)<=7 && ['dirt','grass_block','podzol','rooted_dirt','mycelium'].includes(bot.blockAt(v.offset(0,-1,0))?.name))
   .sort((a,b)=>a.distanceTo(pos)-b.distanceTo(pos))
  if(!roots.length)throw Error('起点附近7格内没有可用橡树，请移到树根旁重试')
  console.log('目标树根',roots[0].toString())
  return bot.blockAt(roots[0])
 }
 handleMiningLog(){
  // Keep mining the same block until the child finishes.
  if(this.sub && !this.sub.isFinished())return this.sub
  return super.handleMiningLog()
 }
}
async function run(id,signal){
 const origin=bot.entity.position.clone()
 const p=origin.floored()
 const radius=id==='tree'?12:8
 console.log(id,'起点',origin.toString(),'半径',radius)
 let task,check
 if(id==='tree'){
  if(typeof bot.dig!=='function')throw Error('挖掘插件未加载')
  const before=count('oak_log')
  task=new LocalWood(bot,before+4,['oak_log'])
  task.origin=origin
  check=()=>count('oak_log')>=before+4
 }else if(id==='farm'){
  if(!count('wheat_seeds'))throw Error('需要小麦种子')
  const crop=bot.findBlock({matching:b=>b.name==='wheat'&&Number(b.getProperties().age)===7,maxDistance:4})
  if(!crop)throw Error('4格内没有成熟小麦')
  task=new FarmProcess(bot,bot.pathfinder,{cropTypes:['wheat'],replant:true,searchRadius:4})
  check=()=>{const b=bot.blockAt(crop.position);return b?.name==='wheat'&&Number(b.getProperties().age)<7}
 }else{
  const wall=[0,1].flatMap(y=>[-1,0,1].map(z=>({pos:p.offset(2,y,z),blockName:'oak_planks'})))
  if(count('oak_planks')<6||wall.some(i=>bot.blockAt(i.pos)?.name!=='air'||bot.blockAt(i.pos.offset(0,p.y-i.pos.y-1,0))?.boundingBox!=='block'))throw Error('需要6块橡木板和东侧两格处的平坦空地')
  task=new BuildProcess(bot,bot.pathfinder,{correctMisplaced:false})
  task.setInstructions(wall)
  check=()=>wall.every(i=>bot.blockAt(i.pos)?.name===i.blockName)
 }
 task.onActivate?.()
 const deadline=Date.now()+60000
 let nextLog=0
 try{
  while(Date.now()<deadline&&!check()){
   if(signal.aborted)throw Error(signal.reason)
   const distance=bot.entity.position.distanceTo(origin)
   if(distance>radius)throw Error('离起点 '+distance.toFixed(1)+' 格，超过 '+radius+' 格，当前位置 '+bot.entity.position)
   if(Date.now()>=nextLog){
    nextLog=Date.now()+3000
    console.log(id,bot.entity.position.floored().toString(),'距起点',distance.toFixed(1),task.displayName??'',task.sub?.displayName??'')
   }
   const r=task.tick()
   if(r?.newGoal&&!bot.pathfinder.isMoving())bot.pathfinder.setGoal(r.newGoal)
   if(r?.keepActive===false||task.isFinished?.())break
   await wait(250)
  }
  await wait(800)
  if(signal.aborted)throw Error(signal.reason)
  if(Date.now()>=deadline)console.log('60秒超时')
  console.log(id,check()?'PASS':'FAIL',bot.inventory.items().map(i=>[i.name,i.count]))
 }finally{task.stop?.(null);task.onDeactivate?.();bot.pathfinder.stop();bot.clearControlStates()}
}
