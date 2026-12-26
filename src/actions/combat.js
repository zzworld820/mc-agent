import fs from 'node:fs';
import { fail } from './result.js';
import { isEating } from './food.js';
import { createLogger } from '../logger.js';
import { MODES, GOALS, observe, danger } from '../combat/tactics.js';
import { rescuing } from '../combat/rescue.js';
import { loadActor,pvpFile } from '../combat/model.js';
import { BOSSES, isFightable, scan, visible, bestWeapon, incoming } from '../combat/sense.js';
import { CombatSession, runFight, activeSession } from '../combat/session.js';
export { isFightable, equipBestWeapon } from '../combat/sense.js';

const log = createLogger('combat');
const latest = new WeakMap();
const settings = {
  strategy: ['default', ...MODES],
  objective: GOALS,
  weapon: ['auto', 'sword', 'axe', 'bow'],
  offhand: ['auto', 'shield', 'totem', 'keep'],
};
const configured = () => (MODES.includes(process.env.MG_COMBAT_MODE) ? process.env.MG_COMBAT_MODE : 'rule');

function save(record) {
  if (process.env.MG_COMBAT_RECORD !== 'true' || process.env.NODE_TEST_CONTEXT) return;
  try {
    const dir = new URL('../../data/combat/', import.meta.url);
    fs.mkdirSync(dir, { recursive: true });
    const file = new URL('fights.jsonl', dir);
    if (fs.existsSync(file) && fs.statSync(file).size > 8 * 1024 * 1024)
      fs.renameSync(file, new URL('previous.jsonl', dir));
    fs.appendFileSync(file, JSON.stringify(record) + '\n');
  } catch (e) {
    log.warn('战斗记录写入失败', e.message);
  }
}

export function hostilePlayer(bot,e) {
  return e?.type==='player' && e!==bot.entity && e.username && e.isValid!==false &&
    bot.entities[e.id]===e && ![1,3].includes(bot.players?.[e.username]?.gamemode);
}

export async function executeFight(bot, args, task) {
  const { signal, details = {}, setProgress } = task;
  const requested = args.mode;
  const pvp=!!args.retaliate && hostilePlayer(bot,args.focus);
  details.domain=pvp?'PvP':'PvE';
  let actor;
  if (requested !== 'rule') {
    try {
      const candidate=loadActor(pvp?pvpFile:undefined);
      if((candidate.version===6)!==!!pvp) throw Error('模型分支不匹配');
      actor=candidate;
    } catch (e) {
      details.fallback = e.code === 'ENOENT' ? '尚未部署模型' : e.message;
    }
  }
  if(pvp && !actor) args={...args,goal:'escape'};
  const session = new CombatSession(bot, { ...args,pvp, mode: actor ? requested : 'rule', actor, signal });
  const samples = [];
  let last = 0;
  Object.assign(details, { requested, objective: args.goal, target: args.focus?.name, mode: session.mode });
  if (details.fallback) log.warn('模型不可用，回退规则', details.fallback);
  const trace = (s, d) => {
    if (d.fallback) log.warn('模型推理失败，回退规则', d.fallback);
    if (process.env.MG_COMBAT_RECORD !== 'true' || Date.now() - last < 200) return;
    last = Date.now();
    samples.push({ at: last, obs: observe(s,session.format), ...d });
  };
  let result;
  try {
    result = await runFight(session, { setProgress, trace, timeout: args.passive ? 20000 : 60000 });
    return (
      result +
      '，' +
      session.mode +
      '，挥击 ' +
      session.stats.swings +
      ' 次，射箭 ' +
      session.stats.shots +
      ' 次' +
      (details.fallback || session.stats.fallback ? '（模型不可用，已回退规则）' : '')
    );
  } catch (e) {
    result = e.reason ?? e.name;
    throw e;
  } finally {
    Object.assign(details, session.stats, { mode: session.mode });
    const record = { at: Date.now(), result, ...details };
    latest.set(bot, record);
    save({ ...record, samples });
  }
}

export const combatActions = [
  {
    name: 'combat_status',
    label: '评估战场与装备',
    category: 'combat',
    isAsync: false,
    description: '只读。查看战斗模式、附近威胁、可用武器、副手、补给与上一战回退原因。',
    parameters: { type: 'object', properties: {} },
    run({ bot }) {
      const { foes, missile } = scan(bot);
      const enemies = foes.map((e) => ({
        mob: e.entity.name,
        distance: +e.d.toFixed(1),
        hp: e.hp,
        ranged: e.ranged,
        flying: e.flying,
        visible: e.visible,
        threat: Math.round(danger(e)),
      }));
      const gear = bot.inventory
        .items()
        .filter(
          (i) =>
            /(_sword|_axe|_spear|mace|bow|arrow|shield|totem_of_undying|elytra)$/.test(i.name) ||
            bot.registry.foodsByName?.[i.name]?.foodPoints,
        )
        .map((i) => i.name + '×' + i.count);
      const mode = activeSession(bot)?.mode ?? configured();
      const offhand = bot.inventory.slots[45]?.name ?? '空';
      return {
        message:
          mode +
          '，生命 ' +
          bot.health +
          '，附近威胁 ' +
          enemies.length +
          '，副手 ' +
          offhand +
          '，可用 ' +
          (gear.join('、') || '无') +
          (latest.get(bot)?.fallback ? '，上次回退 ' + latest.get(bot).fallback : ''),
        enemies,
        gear,
        mode,
        offhand,
        projectile_seconds: missile?.time,
        previous: latest.get(bot),
      };
    },
  },
  {
    name: 'attack_mob',
    description:
      '主动战斗。kill/xp 需确认指定或最近一只敌怪死亡，不能保证经验入账。boss 需指定种类。defend 防守，escape 优先脱险。只用已有装备，不攻击玩家。默认按本机策略。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mob: {
          type: 'string',
          description: '怪物英文 ID，boss 需指定 wither、elder_guardian 或 ender_dragon',
        },
        max_distance: { type: 'number', minimum: 1, maximum: 32, default: 16 },
        objective: { type: 'string', enum: GOALS, default: 'kill' },
        strategy: {
          type: 'string',
          enum: settings.strategy,
          default: 'default',
          description: 'default 使用本地配置；shadow 只记录模型建议',
        },
        weapon: {
          type: 'string',
          enum: settings.weapon,
          default: 'auto',
          description: '主手偏好，缺少时自动选现有装备',
        },
        offhand: {
          type: 'string',
          enum: settings.offhand,
          default: 'auto',
          description: '副手偏好，keep 保留当前副手',
        },
      },
    },
    run({ bot, tasks, player, isWhisper }, args = {}) {
      for (const [k, values] of Object.entries(settings))
        if (args[k] != null && !values.includes(args[k])) fail('INVALID_ARGUMENT', '未知参数 ' + k);
      const goal = args.objective ?? 'kill';
      const mode = !args.strategy || args.strategy === 'default' ? configured() : args.strategy;
      const range = Math.max(1, Math.min(32, Number(args.max_distance) || 16));
      const wanted = String(args.mob ?? '')
        .trim()
        .toLowerCase()
        .replace(/^minecraft:/, '');
      const boss = goal === 'boss';
      if (boss && !BOSSES.includes(wanted)) fail('INVALID_ARGUMENT', 'boss 需要明确指定目标');
      const eligible = (e) =>
        boss ? e.name === wanted && e.type !== 'player' && !e.username : isFightable(e);
      const type = bot.registry.entitiesByName[wanted]?.type;
      if (wanted && !eligible({ name: wanted, type })) fail('DISABLED', '不允许攻击该目标');
      const focus = bot.nearestEntity(
        (e) =>
          eligible(e) &&
          e.isValid !== false &&
          (!wanted || e.name === wanted) &&
          e.position.distanceTo(bot.entity.position) <= range,
      );
      if (!focus && !['defend', 'escape'].includes(goal)) fail('NOT_FOUND', '附近没有可攻击的目标');
      const label = '战斗 ' + goal + ' ' + (focus?.name ?? '附近威胁');
      tasks.start({ label, kind: 'combat', owner: player, isWhisper, report: 'always' }, (task) =>
        executeFight(bot, { focus, mode, goal, weapon: args.weapon, offhand: args.offhand }, task),
      );
      return '已开始：' + label;
    },
  },
];

// Passive detection does not require LLM round trips. Interrupt busy work only on
// a confirmed hostile hit or an imminent creeper, never for a player or a mob behind a wall.
export function setupDefense(bot, { tasks, v2, isCombatAllowed }) {
  let attacker,
    hurtUntil = 0,
    next = 0;
  bot.on('entityHurt', (victim, source) => {
    if (victim === bot.entity && (isFightable(source) || hostilePlayer(bot,source))) {
      attacker = source;
      hurtUntil = Date.now() + 1500;
    }
  });
  bot.on('physicsTick', () => {
    const now = Date.now();
    if (
      rescuing(bot) || now < next ||
      !isCombatAllowed() ||
      tasks.current?.kind === 'combat' ||
      activeSession(bot) ||
      !bot.entity ||
      !(bot.health > 0) ||
      isEating(bot) ||
      v2?.emergencyPaused ||
      ['creative', 'spectator'].includes(bot.game?.gameMode) ||
      bot.entity.isInLava ||
      bot.currentWindow ||
      bot.usingHeldItem ||
      bot.ownOxygen <= 12
    )
      return;
    next = now + 150;
    const nether = String(bot.game?.dimension).includes('nether');
    if (nether && !tasks.current) {
      const ball = bot.nearestEntity(
        (e) => e.name === 'fireball' && e.position.distanceTo(bot.entity.position) < 4,
      );
      if (ball) {
        next = now + 450;
        bot
          .lookAt(ball.position, true)
          .then(() => {
            if (ball.isValid && !tasks.current && isCombatAllowed()) bot.attack(ball);
          })
          .catch(() => {});
        return;
      }
    }
    const hit = now < hurtUntil && attacker?.isValid && bot.entities[attacker.id] === attacker;
    const enemy = hit
      ? attacker
      : bot.nearestEntity(
          (e) =>
            isFightable(e) &&
            e.isValid &&
            e.position.distanceTo(bot.entity.position) <= (e.name === 'creeper' ? 5 : 3.5) &&
            visible(bot, e),
        );
    if (!enemy && (tasks.current || !incoming(bot, Object.values(bot.entities)))) return;
    if (tasks.current && !hit && enemy?.name !== 'creeper') return;
    const name = enemy?.name ?? '来袭弹道';
    hurtUntil = 0;
    next = now + 1300;
    if (tasks.current) {
      const why = '遇袭自保 ' + name;
      if (v2) v2.preemptForSafety(why);
      else tasks.cancel(why);
    }
    const goal =
      bot.health <= 6 || name === 'creeper' || (!bestWeapon(bot) && bot.health < 12) ? 'escape' : 'defend';
    tasks.start(
      { bot, skill: 'attack_mob', label: '自动自保 ' + name, kind: 'combat', report: 'never' },
      (task) => executeFight(bot, { focus: enemy, retaliate:hit && enemy?.type==='player', mode: configured(), goal, passive: true }, task),
    );
  });
}
