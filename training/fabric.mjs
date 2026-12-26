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
import { loadout } from './loadout.mjs';

const dir = fileURLToPath(new URL('./server/', import.meta.url));


export function planRound(scenario, seed) {
  const types = {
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

export function station(index) {
  if (!Number.isInteger(index) || index < 0 || index >= 4) throw Error('Invalid Fabric station');
  return { x: index * 160, username: 'MGTrainer' + (index || '') };
}

export function serverProperties(count = 1, host = '127.0.0.1', challenge = false) {
  station(count - 1);
  return [
    'server-ip=' + endpoint(host).host,
    'server-port=' + port,
    challenge ? 'level-name=mg_challenge' : 'level-name=mg_training',
    ...(challenge ? ['pvp=false'] : []),
    'level-type=minecraft:flat',
    'gamemode=spectator',
    'force-gamemode=true',
    'max-players=' + (count + spectatorSlots),
    'difficulty=normal',
    'view-distance=4',
    'simulation-distance=4',
    'online-mode=false',
    'enforce-secure-profile=false',
    'enable-rcon=false',
    'enable-query=false',
    'enable-command-block=false',
    'spawn-protection=0',
    'pause-when-empty-seconds=-1',
    'generate-structures=false',
    'level-seed=25017',
    challenge ? 'motd=McAgent | Survival Challenge' : 'motd=McAgent Combat Training | Spectator',
    '',
  ].join('\n');
}

export class FabricServer {
  constructor(count = 1, challenge = false) {
    this.challenge = challenge;
    station(count - 1);
    this.count = count;
    this.host = process.env.MG_TRAIN_HOST || '127.0.0.1';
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
    if (
      !fs.existsSync(dir + '.mg-arena') ||
      !fs.existsSync(dir + 'fabric.jar') ||
      !fs.existsSync(dir + 'eula.txt') ||
      !/^eula=true\s*$/m.test(fs.readFileSync(dir + 'eula.txt', 'utf8'))
    )
      throw Error('请先运行 bash training/setup-fabric.sh，在本人同意 Minecraft EULA 后再启动');
    fs.writeFileSync(dir + 'server.properties', serverProperties(this.count, this.host, this.challenge));
    this.child = spawn('java', ['-Xms512M', '-Xmx3G', '-jar', 'fabric.jar', 'nogui'], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const child = this.child;
    this.exited = new Promise((resolve) =>
      child.once('close', () => {
        this.error = Error('Isolated Fabric server exited. Check Java 21, port 25576 and logs.');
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
      if (!this.ready || /ERROR|Unknown or incomplete|Incorrect argument/.test(line)) console.error(line);
      if (/Done \(.+\)!/.test(line)) this.ready = true;
    });
    await this.until(() => this.ready, 'Fabric startup timed out', 240000);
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
      port,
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
    setupPathfinder(b);
    this.commands('spawnpoint ' + username + ' ' + x + ' 100 0');
  }

  async reset({ scenario, seed, course = 'classic', level = 0 }) {
    const { username, x } = this;
    const gear = loadout(course, scenario, level, seed);
    const main = gear.items[0] === 'fist' ? 'air' : gear.items[0];
    const plan = planRound(scenario, seed);
    if (!this.bot) await this.start();
    const b = this.bot;
    this.session?.close();
    await this.until(() => b.isAlive && b.health > 0, 'Respawn timed out');
    b.clearControlStates();
    this.commands(
      'gamemode creative ' + username,
      'kill @e[type=!minecraft:player,distance=0..48,x=' + x + ',y=100,z=0]',
      'tp ' + username + ' ' + (x + 0.5) + ' 100 0.5 0 0',
      'clear ' + username,
      'effect clear ' + username,
      'effect give ' + username + ' minecraft:instant_health 1 5 true',
      'effect give ' + username + ' minecraft:saturation 1 8 true',
      'item replace entity ' + username + ' weapon.mainhand with minecraft:' + main,
      'item replace entity ' + username + ' weapon.offhand with minecraft:shield',
    );
    for (const name of gear.items.slice(1)) this.commands('give ' + username + ' minecraft:' + name);
    if (gear.arrows) this.commands('give ' + username + ' minecraft:arrow ' + gear.arrows);
    if (gear.meals) this.commands('give ' + username + ' minecraft:bread ' + gear.meals);
    if (gear.gold) this.commands('give ' + username + ' minecraft:golden_apple 1');
    this.commands('fill ' + (x - 12) + ' 99 -12 ' + (x + 12) + ' 99 12 minecraft:stone');
    await sleep(450);
    const inside = (e) =>
      e.isValid &&
      isFightable(e) &&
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
      'Arena reset not confirmed',
    );
    this.died = false;
    this.elapsed = 0;
    this.wave = 1;
    this.waves = gear.waves;
    this.mobs = mobs;
    this.session = new CombatSession(b, {
      signal: new AbortController().signal,
      modern: true,
      allowClutch: false,
      adaptive: course !== 'classic',
      goal: scenario === 'escape' ? 'escape' : 'kill',
    });
    await this.session.prepare();
    this.commands(
      ...plan.map(
        (e) => 'summon minecraft:' + e.name + ' ' + (x + e.x) + ' 100 ' + e.z + ' {PersistenceRequired:1b}',
      ),
      'gamemode survival ' + username,
    );
    await this.until(
      () => mobs().length === plan.length && b.game.gameMode === 'survival',
      'Spawn count mismatch',
    );
    this.targets = mobs();
    this.session.beginWave();
    this.state = this.session.state();
    this.damage = new Map(this.targets.map((e) => [e, hpOf(b, e) ?? 20]));
  }

  async step(action) {
    if (this.error || this.server.error) throw this.error ?? this.server.error;
    const b = this.bot,
      ses = this.session,
      prev = this.state;
    const started = Date.now();
    if (!this.died) await ses.apply(prev, action);
    // Hold one decision for four ticks, reevaluating emergency conditions between them.
    for (let i = 1; i <= 4 && !this.died; i++) {
      await sleep(Math.max(0, started + 50 * i - Date.now()));
      if (this.died || this.error) break;
      const s = ses.state();
      if (
        s.projectile != null ||
        s.hp <= 6 ||
        s.foes.some((e) => e.explosive && e.d < 5) ||
        (s.motion?.ground && ses.keys.some(k => s.safe[k] === false)) ||
        (ses.move && !s.safe[ses.move])
      )
        await ses.apply(s, ses.decide(s).action);
    }
    if (this.error || this.server.error) throw this.error ?? this.server.error;
    const cur = (this.state = this.died ? { ...prev, hp: 0 } : ses.state());
    this.elapsed++;
    let dealt = 0,
      lostTarget = false;
    for (const e of this.targets) {
      const old = this.damage.get(e);
      if (!old) continue;
      if (!confirmed(b, ses, e) && !e.isValid) lostTarget = true;
      const hp = confirmed(b, ses, e) ? 0 : (hpOf(b, e) ?? old);
      dealt += Math.max(0, old - hp);
      this.damage.set(e, hp);
    }
    const escape = ses.goal === 'escape';
    const dist = (s) => Math.min(12, ...s.foes.map((e) => e.d));
    const failure = this.died || cur.hp <= 0 || lostTarget;
    let success = !failure && (escape ? dist(cur) >= 9 : [...this.damage.values()].every((n) => n === 0));
    const cleared = success;
    if (success && this.wave < this.waves) {
      // Spawn the next zombie opposite MG. No healing, clearing, repairs or resupply.
      this.wave++;
      const nextX = this.x + (b.entity.position.x > this.x ? -7 : 7);
      this.commands('summon minecraft:zombie ' + nextX + ' 100 0 {PersistenceRequired:1b}');
      await this.until(() => this.mobs().some((e) => !this.damage.has(e)), 'Wave failed to spawn');
      this.targets = this.mobs().filter((e) => !this.damage.has(e));
      this.damage = new Map(this.targets.map((e) => [e, hpOf(b, e) ?? 20]));
      ses.beginWave();
      this.state = ses.state();
      success = false;
    }
    const reward = rewardFor({
      cleared, waveSeconds: cur.waveSeconds,
      success,
      failure,
      escape,
      lost: prev.hp - cur.hp,
      dealt,
      fired: prev.arrows - cur.arrows,
      progress: dist(cur) - dist(prev),
    });
    const terminated = success || failure;
    const truncated = !terminated && this.elapsed >= 150 * this.waves;
    if (terminated || truncated) {
      ses.close();
      if (!this.died) this.commands('gamemode creative ' + this.username);
    }
    return {
      reward: reward - (action.startsWith('equip_') ? 0.04 : 0),
      terminated,
      truncated,
      info: { success, hp: cur.hp, steps: this.elapsed, arrows: cur.arrows, switches: ses.stats.switches, wave: this.wave },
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
