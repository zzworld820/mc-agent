// Only a child process started by this arena can receive the console commands.
// No remote server, operator credentials, RCON, production .env, or player targets.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import mineflayer from 'mineflayer';
import { CombatSession, confirmed } from '../src/combat/session.js';
import { hpOf, isFightable } from '../src/combat/sense.js';
import { setupPathfinder } from '../src/actions/helpers.js';
import { rewardFor } from './arena.mjs';

import { endpoint, port, spectatorSlots } from './endpoint.mjs';
import { setupRescue } from '../src/combat/rescue.js';
import { practice } from '../src/combat/build.js';
import { landscape, pveMap } from './ground.mjs';
import { loadout } from './loadout.mjs';

const dir = fileURLToPath(new URL('./server/', import.meta.url));


import { enemiesFor } from './encounters.mjs';

export function planRound(scenario, seed, wave=1) {
  const types = enemiesFor(scenario, seed, wave) ?? {
    zombie: ['zombie'],
    skeleton: ['skeleton'],
    pack: ['zombie', 'zombie', 'zombie'],
    mixed: ['skeleton', 'zombie', 'creeper'],
    escape: ['zombie', 'zombie'],
  }[scenario];
  if (!Array.isArray(types)) throw Error('Unsupported training scenario');
  // Spawns always within the enclosed arena, outside melee range.
  return types.map((name, i) => {
    const a = ((seed % 360) * Math.PI) / 180 + (i * Math.PI * 2) / types.length;
    const d = scenario === 'escape' ? 4 : 6 + (seed % 4);
    return { name, x: Math.round(d * Math.cos(a)) + 0.5, z: Math.round(d * Math.sin(a)) + 0.5 };
  });
}

// Explicit summon NBT bypasses vanilla equipment initialization. Without
// a bow a skeleton walks straight into melee, invalidating ranged lessons.
export function summonWave(plan,x) {
  return plan.map(e=>{
    const gear=e.name==='skeleton'?',equipment:{mainhand:{id:"minecraft:bow",count:1}}':'';
    return 'summon minecraft:'+e.name+' '+(x+e.x)+' 100 '+e.z+' {PersistenceRequired:1b'+gear+'}';
  });
}

const armed=e=>e.name!=='skeleton'||e.equipment?.[0]?.name==='bow';

export function station(index) {
  if (!Number.isInteger(index) || index < 0 || index >= 4) throw Error('Invalid Fabric station');
  return { x: index * 160, username: 'MGTrainer' + (index || '') };
}

// /give fills an empty hotbar first, equipping bread in a bare-handed lesson.
// Place provisions outside the hotbar regardless of the selected hand slot.
export function provisionCommands(username, { meals, gold }) {
  const commands = [];
  if (meals) commands.push('item replace entity ' + username + ' inventory.0 with minecraft:bread ' + meals);
  if (gold) commands.push('item replace entity ' + username + ' inventory.1 with minecraft:golden_apple 1');
  return commands;
}

const template = fs.readFileSync(new URL('./arena.properties', import.meta.url), 'utf8');

export function serverProperties(count = 1, host = '127.0.0.1', challenge = false) {
  station(count - 1);
  const fields = {
    host:endpoint(host).host, port, world:challenge ? 'mg_challenge' : 'mg_training',
    challenge:challenge ? 'pvp=false\n' : '', terrain:'flat', players:count+spectatorSlots,
    structures:false, seed:25017, title:challenge ? 'Survival Challenge' : 'Combat Training | Spectator',
  };
  return template.replace(/\{(\w+)\}/g, (_, key) => fields[key]);
}

// Only the trainer chooses an SSH host. Never accept a command or host from a browser.
export function arenaSSH(alias, path, count, seed) {
  station(count - 1);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(alias) ||
      !/^\/?[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(path) || path.split('/').includes('..') ||
      (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0 || count !== 1)))
    throw Error('Invalid remote arena configuration');
  return ['-T', '-S', 'none', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
    '-oExitOnForwardFailure=yes', '-oConnectTimeout=8', '-oServerAliveInterval=10',
    '-oServerAliveCountMax=3', '-L', '127.0.0.1:'+port+':127.0.0.1:'+port, alias,
    'cd '+path+' && exec python3 -u training/arena_host.py '+count+(seed===undefined?'':' '+seed)];
}

export class FabricServer {
  constructor(count = 1, challenge = false) {
    this.challenge = challenge;
    station(count - 1);
    this.count = count;
    this.remote = !challenge && process.env.MG_ARENA_SSH;
    this.host = this.remote ? '127.0.0.1' : process.env.MG_TRAIN_HOST || '127.0.0.1';
  }

  ensureStarted() {
    return this.starting ??= this.start();
  }

  commands(...lines) {
    if (this.error || !this.ready || this.child.exitCode != null)
      throw this.error ?? Error('Training server unavailable');
    this.child.stdin.write(lines.join('\n') + '\n');
  }

  async until(check, message, ms = 10000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (this.cancelled?.()) throw Error('已关闭挑战场');
      if (this.error) throw this.error;
      if (Date.now() > end) throw Error(message + ' — see training/server/logs/latest.log');
      await sleep(50);
    }
  }

  async start() {
    const home=this.privateHome ?? dir;
    if (!this.remote && (
      !fs.existsSync(home + '.mg-arena') ||
      !fs.existsSync(home + 'fabric.jar') ||
      !fs.existsSync(home + 'eula.txt') ||
      !/^eula=true\s*$/m.test(fs.readFileSync(home + 'eula.txt', 'utf8'))
    ))
      throw Error('请先运行 bash training/setup-fabric.sh，在本人同意 Minecraft EULA 后再启动');
    let properties = serverProperties(this.count, this.host, this.challenge);
    if (this.world) {
      if (!/^mg_wild_[a-zA-Z0-9]{6}$/.test(this.world) || !Number.isSafeInteger(this.seed))
        throw Error('Invalid temporary training world');
      properties = properties.replace('level-name=mg_training','level-name='+this.world)
        .replace('minecraft:flat','minecraft:normal').replace('level-seed=25017','level-seed='+this.seed)
        .replace('generate-structures=false','generate-structures=true');
    }
    const stdio = ['pipe', 'pipe', 'inherit'];
    if (this.remote) {
      const args = arenaSSH(this.remote, process.env.MG_ARENA_DIR || 'mcagent', this.count,
        this.world ? this.seed : undefined);
      this.child = spawn('ssh', args, {stdio});
      const heartbeat = setInterval(() => {
        if (this.child.stdin.writable) this.child.stdin.write('\n');
      }, 10000);
      this.child.once('close', () => clearInterval(heartbeat));
    } else {
      if(this.privateHome) {
        if(this.host!=='127.0.0.1' || this.remote || ![25579,25580].includes(this.privatePort))
          throw Error('Invalid isolated Fabric address');
        properties=properties.replace('server-port='+port,'server-port='+this.privatePort)+'\npvp=false\n';
      }
      fs.writeFileSync(home + 'server.properties', properties);
      const limits=this.privateHome?['-XX:ActiveProcessorCount=2','-Xms384M','-Xmx1800M']:['-Xms512M','-Xmx3G'];
      this.child = spawn('java', [...limits,'-jar', 'fabric.jar', 'nogui'], { cwd:home, stdio });
    }
    const child = this.child;
    this.exited = new Promise((resolve) =>
      child.once('close', () => {
        this.error = Error(this.ready ? 'JVM exited unexpectedly' : this.remote ? 'Remote Fabric failed. Check SSH, arena lock and logs.' : 'Fabric startup failed. Check Java 21, port 25576 and logs.');
        resolve();
      }),
    );
    child.on('error', (e) => {
      this.error = e;
    });
    child.stdin.on('error', (e) => {
      this.error = e;
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      this.onLine?.(line);
      if (!this.ready || /ERROR|Unknown or incomplete|Incorrect argument/.test(line)) console.error(line);
      if (/Done \(.+\)!/.test(line)) this.ready = true;
    });
    await this.until(() => this.ready, 'Fabric startup timed out', 240000);
    if (this.world) {
      this.commands('gamerule minecraft:spawn_mobs false','gamerule minecraft:mob_griefing false',
        'time set midnight','gamerule minecraft:advance_time false','difficulty hard');
      return;
    }
    this.commands(
      'gamerule minecraft:spawn_mobs false',
      'gamerule minecraft:advance_time false',
      'gamerule minecraft:mob_griefing false',
      'gamerule minecraft:mob_drops false',
      'time set midnight',
      ...Array.from({ length: this.count }, (_, i) => {
        const { x } = station(i);
        return 'forceload add ' + (x - 16) + ' -16 ' + (x + 15) + ' 15';
      }),
    );
    await sleep(1000);
    for (let i = 0; i < this.count; i++) {
      const { x } = station(i);
      this.commands('fill ' + (x - 13) + ' 99 -13 ' + (x + 13) + ' 104 13 minecraft:barrier hollow');
    }
    this.commands('setworldspawn 0 100 0');
  }

  async close() {
    if (!this.child || this.child.exitCode != null) return;
    if (this.ready) this.child.stdin.end('stop\n');
    else this.child.kill();
    const timer = setTimeout(() => this.child.kill(), 15000);
    await this.exited;
    clearTimeout(timer);
  }
}

export class FabricArena {
  constructor(server, index = 0) {
    this.ownsServer = !server;
    this.server = server ?? new FabricServer();
    Object.assign(this, station(index));
  }

  commands(...lines) {
    this.server.commands(...lines);
  }

  async until(check, message, ms) {
    return this.server.until(() => {
      if (this.error) throw this.error;
      return check();
    }, message, ms);
  }

  async start() {
    await this.server.ensureStarted();
    const { username, x } = this;
    const b = (this.bot = mineflayer.createBot({
      host: this.server.host,
      port:this.server.privatePort??port,
      username,
      auth: 'offline',
      version: '1.21.11',
    }));
    b.on('error', (err) => {
      this.error = err;
    });
    b.on('kicked', (reason) => {
      this.error = Error('Training login: ' + JSON.stringify(reason));
    });
    b.on('end', () => {
      this.error ??= Error('Disconnected from training server');
    });
    b.on('death', () => {
      this.died = true;
    });
    b.once('spawn', () => {
      this.spawned = true;
    });
    await this.until(() => this.spawned, 'MGTrainer cannot spawn', 30000);
    b.trainingArena=true;
    setupPathfinder(b);
    this.rescue=setupRescue(b,()=>{ this.session?.release(); this.session?.stopMoving(); });
    if (!this.server.world) this.commands('spawnpoint ' + username + ' ' + x + ' 100 0');
  }

  async reset({ scenario, seed, course = 'classic', level = 0, grade=0, flat=false, field, fieldSeed, build=true }) {
    const { username, x } = this;
    const gear = loadout(course, scenario, level, seed);
    const main = gear.items[0] === 'fist' ? 'air' : gear.items[0];
    this.scenario = scenario;
    this.seed = seed;
    const plan = planRound(scenario, seed);
    if (!this.bot) await this.start();
    const b = this.bot;
    this.session?.close();
    await this.until(() => b.isAlive && b.health > 0, 'Respawn timed out');
    b.clearControlStates();
    // On respawn the server selects slot zero while Mineflayer can retain the old slot.
    // Set both sides explicitly; console commands can arrive before the held-slot packet.
    b.setQuickBarSlot(0);
    this.commands(
      'gamemode creative ' + username,
      'kill @e[type=!minecraft:player,distance=0..48,x=' + x + ',y=100,z=0]',
      'tp ' + username + ' ' + (x + 0.5) + ' 100 0.5 0 0',
      'clear ' + username,
      'effect clear ' + username,
      'effect give ' + username + ' minecraft:instant_health 1 5 true',
      'effect give ' + username + ' minecraft:saturation 1 8 true',
      'item replace entity ' + username + ' hotbar.0 with minecraft:' + main,
      'item replace entity ' + username + ' weapon.offhand with minecraft:shield',
    );
    for (const name of gear.items.slice(1)) this.commands('give ' + username + ' minecraft:' + name);
    if (gear.arrows) this.commands('give ' + username + ' minecraft:arrow ' + gear.arrows);
    for (const command of provisionCommands(username, gear)) this.commands(command);
    if(this.session?.field) {
      this.session.field.entries=[];
      this.session.field.error=null;
    }
    this.build=this.version>=5 && build;
    const lesson=this.build?practice(seed):{};
    if(lesson.blocks) this.commands('item replace entity '+username+' inventory.2 with minecraft:dirt '+lesson.blocks);
    if(this.build) this.commands('item replace entity '+username+' inventory.3 with minecraft:water_bucket');
    if(lesson.dig) this.commands('item replace entity '+username+' inventory.4 with minecraft:iron_pickaxe',
      'item replace entity '+username+' inventory.5 with minecraft:iron_shovel');
    const spawns=[...plan,{x:7,z:0},{x:-7,z:0}];
    if(scenario==='siege') for(let w=2;w<=3;w++) spawns.push(...planRound(scenario,seed,w));
    const map=field?pveMap(fieldSeed,field,spawns):landscape(seed,grade,flat);
    map.reserve([...plan, {x:7,z:0}, {x:-7,z:0}]);
    if (scenario==='siege') for(let w=2;w<=3;w++) map.reserve(planRound(scenario,seed,w));
    this.terrainType=map.type;
    this.commands(...map.commands(x,lesson.dig));
    if(lesson.roof) this.commands('fill '+x+' 102 0 '+x+' 103 0 minecraft:cobblestone');
    await sleep(450);
    const inside = (e) =>
      e.isValid &&
      (isFightable(e) || (scenario==='nether' && e.name==='piglin_brute')) &&
      e.position.y >= 99 &&
      Math.abs(e.position.x - x) < 13 &&
      Math.abs(e.position.z) < 13;
    const mobs = () => Object.values(b.entities).filter(inside);
    await this.until(
      () =>
        b.health === 20 &&
        b.food === 20 &&
        (b.heldItem?.name ?? 'air') === main &&
        gear.items.slice(1).every((name) => b.inventory.items().some((v) => v.name === name)) &&
        Math.abs(b.entity.position.x - x) < 1 &&
        b.inventory.slots[45]?.name === 'shield' &&
        Math.abs(b.entity.position.y - 100) < 0.1 &&
        !mobs().length,
      'Arena reset not confirmed for ' + username + ' (' + scenario + ', ' + main + ')',
    );
    this.died = false;
    this.elapsed = 0;
    this.wave = 1;
    this.waves = gear.waves;
    this.mobs = mobs;
    this.session = new CombatSession(b, {
      signal: new AbortController().signal,
      mode: 'ml', // The training bridge supplies actions directly.
      modern: true,version:this.build?this.version:4,
      allowClutch: false,
      adaptive: course !== 'classic',
      goal: scenario === 'escape' ? 'escape' : 'kill',
    });
    if(lesson.dig) {
      this.session.arenaKit=gear.kinds;
      // Only generated columns inside this worker's station, never the base,
      // walls, adjacent stations, challenge players or wilderness.
      this.session.field.arenaSite=({name,position:p})=>name==='cobblestone' &&
        Math.abs(p.x-x)<=11 && Math.abs(p.z)<=11 && p.y>=99 &&
        (p.y<100+map.surface(p.x-x,p.z).height || (lesson.roof && p.x===x && !p.z && p.y===102));
    } else if(this.session.field) this.session.field.arenaSite=null;
    await this.session.prepare();
    this.commands(
      ...summonWave(plan,x),
      'gamemode survival ' + username,
    );
    await this.until(
      () => plan.every(item => mobs().filter(e=>e.name===item.name && armed(e)).length >= plan.filter(t=>t.name===item.name).length)
        && b.game.gameMode === 'survival',
      'Spawn count or skeleton equipment mismatch',
    );
    this.targets = mobs().filter(e=>plan.some(t=>t.name===e.name));
    this.session.arenaTargets = new WeakSet(this.targets);
    this.session.beginWave();
    this.state = this.session.state();
    this.lastShot=null;
    this.ranged={damageEvents:0,damage:0,guardSteps:0,closeSteps:0};
    this.damage = new Map(this.targets.map((e) => [e, hpOf(b, e) ?? 20]));
  }

  get cleanup() {
    const field=this.session?.field;
    return field?.stats(field.round);
  }

  async play(action) {
    if (this.error || this.server.error) throw this.error ?? this.server.error;
    const b = this.bot,
      ses = this.session,
      prev = this.state;
    const started = Date.now();
    const apply = async (state, pick) => {
      try { await ses.apply(state, pick); }
      catch (err) { if (!this.died && b.health > 0) throw err; this.died=true; }
    };
    if (!this.died) await apply(prev, action);
    // Hold one decision for four ticks, stopping unsafe movement between them.
    for (let i = 1; i <= 4 && !this.died; i++) {
      await sleep(Math.max(0, started + 50 * i - Date.now()));
      if (this.died || this.error) break;
      const s = ses.state();
      if (
        (s.motion?.ground && ses.keys.some(k => s.safe[k] === false)) ||
        (ses.move && !s.safe[ses.move])
      )
        ses.stopMoving();
    }
    if (this.error || this.server.error) throw this.error ?? this.server.error;
    const cur = (this.state = this.died ? { ...prev, hp: 0 } : ses.state());
    this.elapsed++;
    return cur;
  }

  async step(action) {
    const b=this.bot, ses=this.session, prev=this.state;
    const beforeShots=ses.stats.shots;
    const cur=await this.play(action);
    if(ses.stats.shots>beforeShots) this.lastShot={step:this.elapsed,target:prev.foes[0]?.entity};
    if(action==='guard') this.ranged.guardSteps++;
    if(prev.foes[0]?.d<3) this.ranged.closeSteps++;
    let dealt = 0,
      lostTarget = false;
    for (const e of this.targets) {
      const old = this.damage.get(e);
      if (!old) continue;
      if (!confirmed(b, ses, e) && !e.isValid) lostTarget = true;
      const hp = confirmed(b, ses, e) ? 0 : (hpOf(b, e) ?? old);
      // Approximation only: the server doesn't attribute every hit to a shooter.
      if(hp<old && this.lastShot?.target===e && this.elapsed-this.lastShot.step<=4) {
        this.ranged.damageEvents++;
        this.ranged.damage+=old-hp;
        this.lastShot=null;
      }
      dealt += Math.max(0, old - hp);
      this.damage.set(e, hp);
    }
    const escape = ses.goal === 'escape';
    const dist = (s) => Math.min(12, ...s.foes.map((e) => e.d));
    const failure = this.died || cur.hp <= 0 || lostTarget;
    let success = !failure && (escape ? dist(cur) >= 9 : [...this.damage.values()].every((n) => n === 0));
    const cleared = success;
    if (success && this.wave < this.waves) {
      this.wave++;
      const next = this.scenario === 'siege' ? planRound('siege',this.seed,this.wave) :
        [{name:'zombie',x:b.entity.position.x > this.x ? -7 : 7,z:0}];
      this.commands(...summonWave(next,this.x));
      const fresh = () => this.mobs().filter(e=>!this.damage.has(e) && armed(e) && next.some(t=>e.name===t.name));
      await this.until(() => fresh().length >= next.length, 'Wave failed to spawn');
      this.targets = fresh();
      ses.arenaTargets = new WeakSet(this.targets);
      this.lastShot=null;
      this.damage = new Map(this.targets.map((e) => [e, hpOf(b, e) ?? 20]));
      ses.beginWave();
      this.state = ses.state();
      success = false;
    }
    const terminated = success || failure;
    const truncated = !terminated && this.elapsed >= 150 * this.waves;
    const reward = rewardFor({
      timeout: truncated,
      cleared, waveSeconds: cur.waveSeconds,
      success,
      failure,
      escape,
      lost: prev.hp - cur.hp,
      dealt,
      fired: prev.arrows - cur.arrows,
      progress: dist(cur) - dist(prev),
    });
    if (terminated || truncated) {
      if(success && !escape && ses.field) {
        ses.stopMoving();
        ses.release();
        await ses.field.cleanup(()=>this.died);
      }
      ses.close();
      if (!this.died) this.commands('gamemode creative ' + this.username);
    }
    return {
      reward,
      terminated,
      truncated,
      info: { success, hp: cur.hp, steps: this.elapsed, arrows: cur.arrows, switches: ses.stats.switches, wave: this.wave,
        ranged:{...this.ranged,...ses.ranged,shots:ses.stats.shots} },
    };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.session?.close();
    this.bot?.quit();
    if (this.ownsServer) await this.server.close();
  }
}
