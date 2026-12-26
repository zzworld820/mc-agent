const {spawn}=require('node:child_process')
const readline=require('node:readline')
const paper=spawn('bash',['paper.sh'],{stdio:['pipe','pipe','inherit']})
const cmd=s=>paper.stdin.write(s+'\n')
let bot, ready=false
const commands=[
 'fill -8 198 -8 8 211 8 air','fill -8 199 -8 8 199 stone',
 'setblock 0 199 0 dirt','fill 0 200 0 0 203 0 oak_log',
 'fill -1 204 -1 1 204 1 oak_leaves[persistent=true]',
 'setblock 5 199 1 water','setblock 5 199 0 farmland[moisture=7]',
 'setblock 5 200 0 wheat[age=7]','time set day','difficulty peaceful',
 'gamemode survival SkillBot','clear SkillBot','give SkillBot iron_axe',
 'give SkillBot wheat_seeds 8','give SkillBot oak_planks 32','tp SkillBot 0.5 200 2.5'
]
readline.createInterface({input:paper.stdout}).on('line',line=>{
 console.log(line)
 if(!ready && line.includes('Done (')){
  ready=true
  console.log('连接 127.0.0.1:25565，进入后在本终端输入 watch 游戏名，再输入 run。退出输入 stop。')
 }
})
const ui=readline.createInterface({input:process.stdin})
ui.on('line',line=>{
 if(line==='stop'){bot?.kill();cmd('stop');return}
 if(!ready)return
 if(/^watch [A-Za-z0-9_]{1,16}$/.test(line)){
  const player=line.slice(6)
  cmd('setblock 0 199 6 stone')
  cmd('gamemode creative '+player)
  cmd('tp '+player+' 0 200 6')
 }else if(line==='run'&&!bot){
  bot=spawn(process.execPath,['--import','tsx','bot.cjs'],{stdio:['ignore','inherit','inherit','ipc']})
  bot.on('message',m=>{
   if(m==='setup') commands.forEach(cmd)
   if(m==='farm')cmd('tp SkillBot 5.5 200 2.5')
   if(m==='build')cmd('tp SkillBot -4.5 200 2.5')
  })
  bot.on('exit',()=>{bot=null})
 }else if(line!=='run')cmd(line)
})
paper.on('exit',code=>{bot?.kill();ui.close();process.exitCode=code??1})
