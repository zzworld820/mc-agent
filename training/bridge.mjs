import { createInterface } from 'node:readline';
import { ABI, ACTIONS, choose, observe } from '../src/combat/tactics.js';
import { loadActor } from '../src/combat/model.js';
import { Arena, allowed, scenarios } from './arena.mjs';

// Private pipe to the parent Gym environment. No HTTP listener or runtime credentials.
console.log = console.error;
const send = (data) => process.stdout.write(JSON.stringify(data) + '\n');
const arena =
  process.argv[2] === 'fabric'
    ? new (await import('./fabric.mjs')).FabricArena()
    : new Arena(process.argv[3] ? loadActor(process.argv[3]) : null);
let actor;
function sample() {
  const obs = observe(arena.state);
  if (!obs.every(Number.isFinite)) throw Error('non-finite observation');
  return { obs, mask: allowed(arena.state) };
}
async function request(m) {
  if (m.op === 'spec') return { abi: ABI, scenarios };
  if (m.op === 'load') {
    actor = loadActor(m.file);
    return { ok: true };
  }
  if (m.op === 'predict') return { picks: m.cases.map((c) => ACTIONS.indexOf(actor(c.obs, c.mask))) };
  if (m.op === 'reset') {
    if (!scenarios.includes(m.scenario) || !Number.isInteger(m.seed)) throw Error('invalid reset');
    await arena.reset(m);
    return sample();
  }
  if (m.op !== 'step') throw Error('unknown op');
  let action = ACTIONS[m.action];
  if (m.policy === 'legacy') {
    // Reference only: old chase / swing, no shield, dodging or food.
    action = arena.state.foes[0]?.d > 3 ? 'forward' : arena.state.charge >= 1 ? 'strike' : 'wait';
  } else if (m.policy) {
    const d = choose(arena.state, m.policy, actor);
    if (d.fallback) throw Error(d.fallback);
    action = d.action;
  } else if (!allowed(arena.state)[m.action]) throw Error('masked action');
  const result = await arena.step(action);
  return { ...sample(), ...result };
}
const lines = createInterface({ input: process.stdin });
try {
  for await (const line of lines) {
    const msg = JSON.parse(line);
    if (msg.op === 'close') break;
    try {
      send(await request(msg));
    } catch (error) {
      send({ error: error.message });
    }
  }
} finally {
  lines.close();
  await arena.close?.();
}
