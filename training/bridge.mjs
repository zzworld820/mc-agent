import { Socket } from 'node:net';
import { endianness } from 'node:os';
import { createRequire } from 'node:module';
import { styles } from './rivals.mjs';
import { courses } from './loadout.mjs';
import { createInterface } from 'node:readline';
import { legacyBuild, formats, choose, observe } from '../src/combat/tactics.js';
import { loadActor } from '../src/combat/model.js';
import { Arena, allowed, scenarios } from './arena.mjs';

// Private pipe to the parent Gym environment. No HTTP listener or runtime credentials.
console.log = console.error;
async function serve(arena, input, output) {
  // Negotiate on the text spec reply. Only the private PvE sim opts in.
  // uint32 LE payload length, then float32 LE obs, byte mask, JSON metadata.
  // Errors use a zero-length numeric section (flag in the high length bit).
  let binary = false;
  let slot;
  const ready = Buffer.from([1]);
  function reply(frame) {
    if (!slot) return output.write(frame);
    if (frame.length > slot.length) throw Error('PvE shared frame too large');
    if (frame.buffer !== slot.buffer) slot.set(frame);
    return output.write(ready);
  }
  function send(data) {
    if (!binary) return output.write(JSON.stringify(data) + '\n');
    const {obs, mask, ...meta} = data;
    const tail = Buffer.from(JSON.stringify(meta));
    if (!obs) {
      const header = Buffer.alloc(4);
      header.writeUInt32LE(0x80000000 + tail.length);
      return reply(Buffer.concat([header, tail]));
    }
    if (obs.length !== ABI.features.length || mask.length !== ACTIONS.length)
      throw Error('Bad PvE frame dimensions');
    const offset = 4 + obs.length * 4;
    const length = offset + mask.length + tail.length;
    const frame = slot || Buffer.allocUnsafe(length);
    if (length > frame.length) throw Error('PvE shared frame too large');
    frame.writeUInt32LE(length - 4);
    new Float32Array(frame.buffer, frame.byteOffset + 4, obs.length).set(obs);
    frame.set(mask, offset);
    tail.copy(frame, offset + mask.length);
    return reply(frame);
  }
  let actor, ABI=formats[4], ACTIONS=ABI.actions;
  let opponents=[];
  function sample(action) {
    const obs = observe(arena.state,ABI);
    if (!obs.every(Number.isFinite)) throw Error('non-finite observation');
    const s = arena.state;
    const practiceSafe=s.goal!=='escape' && s.hp>8 && !s.committed && s.projectile==null &&
      !s.foes.some(e=>e.visible && e.d<5);
    return { obs, action, practiceSafe, cleanup:arena.cleanup, rescue:(arena.rescue??arena.arena?.rescue)?.stats, terrain:arena.terrainType, seed:arena.seed, survival:arena.stats?.(), waveSeconds:s.waveSeconds, food:s.food, meals:s.supplies?.count, gold:s.supplies?.gold,
      height:s.fall?.height, mask: allowed(s,ABI), held: s.held, targets: s.foes.map((e) =>
      [e.entity.name, +e.r.toFixed(1), +e.f.toFixed(1), e.hp]) };
  }
  async function request(m) {
    if(m.op==='spec') {
      ABI=formats[m.version??4];
      ACTIONS=ABI.actions;
      arena.version=ABI.version;
      return { abi: ABI, formats:{...formats,...legacyBuild}, scenarios: arena.wild ? [...scenarios,'survival'] : scenarios, courses };
    }
    if (m.op==='league') {
      if(ABI.version!==6 || fabric || m.files.length>32) throw Error('Invalid league');
      opponents=m.files.map(file=>loadActor(file));
      return {ok:true};
    }
    if (m.op === 'load') {
      actor = loadActor(m.file);
      return { ok: true };
    }
    if (m.op === 'predict') {
      const ms=[];
      const picks=m.cases.map(c=>{
        if(c.reset) actor.reset?.();
        const t=performance.now();
        const pick=ACTIONS.indexOf(actor(c.obs,c.mask));
        ms.push(performance.now()-t);
        return pick;
      });
      return {picks,ms,logits:actor.logits && Array.from(actor.logits)};
    }
    if (m.op === 'reset') {
      if (!(arena.wild ? m.scenario==='survival' : scenarios.includes(m.scenario)) || !Number.isInteger(m.seed) || m.seed < 0) throw Error('invalid reset');
      if(ABI.version===6 && m.scenario==='duel') {
        const slot=Math.floor(m.seed/2);
        m.swap=!!(m.seed%2);
        m.seed=slot*2;
        m.grade=12;
        if(!process.argv[3]) {
          const i=slot%(styles.length+opponents.length);
          arena.opponent=opponents[i-styles.length];
          m.style=styles[i];
        }
      }
      actor?.reset?.();
      arena.opponent?.reset?.();
      await arena.reset(m);
      return sample();
    }
    if (m.op !== 'step') throw Error('unknown op');
    let action = ACTIONS[m.action];
    if (m.policy === 'legacy') {
      // Reference only: old chase / swing, no shield, dodging or food.
      action = arena.state.foes[0]?.d > 3 ? 'forward' : arena.state.charge >= 1 ? 'strike' : 'wait';
      if (arena.state.kit && !allowed(arena.state,ABI)[ACTIONS.indexOf(action)]) action = 'wait';
    } else if (m.policy) {
      const d = choose(arena.state, m.policy, actor);
      if (d.fallback) throw Error(d.fallback);
      action = d.action;
    } else if (!allowed(arena.state,ABI)[m.action]) throw Error('masked action');
    const result = await arena.step(action);
    return { ...sample(action), ...result };
  }
  const lines = createInterface({ input });
  try {
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.op === 'close') break;
      try {
        const result = await request(msg);
        if (msg.op === 'spec' && msg.pipe === 'pve-f32-v1' && !fabric && endianness() === 'LE') {
          if (msg.shared && process.env.PVE_MAP_FD) {
            try {
              slot = createRequire(import.meta.url)('./runs/pve-20261228/pve_map.node');
            } catch (error) {
              console.error('PvE shared memory unavailable, using pipe:', error.message);
            }
          }
          send({...result, pipe: msg.pipe, shared: !!slot});
          binary = true;
        } else send(result);
      } catch (error) {
        send({ error: error.message });
      }
    }
  } finally {
    lines.close();
    await arena.close?.();
  }
}

const fabric = process.argv[2] === 'fabric';
const fds = process.env.MG_ARENA_FDS?.split(',').map(Number);
if (fabric && fds) {
  // A dedicated inherited socket per MG. Java is shared, inventories and rounds are not.
  const { FabricArena, FabricServer } = await import('./fabric.mjs');
  const wild = process.env.MG_RANDOM_WORLD === '1';
  if (wild && fds.length!==1) throw Error('Random world needs one worker');
  const server = new FabricServer(fds.length);
  const Wild = wild && (await import('./wilderness.mjs')).Wilderness;
  try {
    await Promise.all(fds.map(async (fd, index) => {
      const stream = new Socket({ fd, readable: true, writable: true });
      try {
        await serve(wild ? new Wild() : new FabricArena(server, index), stream, stream);
      } finally {
        stream.end();
      }
    }));
  } finally {
    await server.close();
  }
} else {
  const arena = fabric ? new (await import('./fabric.mjs')).FabricArena()
    : new Arena(process.argv[3] ? loadActor(process.argv[3]) : null);
  await serve(arena, process.stdin, process.stdout);
}
