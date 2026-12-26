import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { config } from '../src/config.js';
import { getRecentLogs } from '../src/logger.js';
import { placeBlockAt, constructionOrder, findUnfinishedShelter } from '../src/autonomy/skills/shelter.js';
import { instantiateBlueprint, loadBlueprint } from '../src/autonomy/blueprints.js';

test('屋顶缺少参考面时记录邻格、站位和目标，关闭后无详细日志', async t => {
  const original = config.shelterDebug;
  t.after(() => { config.shelterDebug = original; });
  const plan = instantiateBlueprint(loadBlueprint(), new Vec3(-583, 65, 22), 2);
  const walls = new Set(plan.blocks.filter(b => b.role === 'wall').map(b => b.pos.toString()));
  const bot = {
    entity: { position: plan.insidePos.offset(0.5, 0, 0.5), onGround: true },
    blockAt: p => walls.has(p.toString()) ? { name: 'birch_planks', boundingBox: 'block', position: p }
      : { name: 'air', boundingBox: 'empty', position: p },
  };
  const target = plan.blocks.find(b => b.role === 'roof').pos.offset(0, 1, 0);
  const place = () => placeBlockAt({ bot }, target, { name: 'birch_planks' }, '第1轮 屋顶');
  config.shelterDebug = true;
  assert.equal(await place(), false);
  const last = getRecentLogs(1)[0];
  assert.match(last.message, /屋顶 六面无可用支撑.*目标=.*站位=.*air\/air\/air\/air\/air\/air/);
  config.shelterDebug = false;
  assert.equal(await place(), false);
  assert.equal(getRecentLogs(1)[0].id, last.id);
});

test('四个朝向均能识别空壳、逐格封顶、接续半截屋顶且不误认完整房屋', async t => {
  const original = config.shelterDebug;
  t.after(() => { config.shelterDebug = original; });
  config.shelterDebug = false;
  const blueprint = loadBlueprint();
  for (let rot = 0; rot < 4; rot++) {
    const plan = instantiateBlueprint(blueprint, new Vec3(-578, 67, 10), rot);
    const order = constructionOrder(plan);
    const blocks = new Set(order.slice(0,52).map(b => b.pos.toString()));
    const item = { name: 'birch_planks', count: 12 };
    const bot = {
      entity: { position: plan.insidePos.offset(0.5, 0, 0.5) },
      inventory: { items: () => [item] },
      blockAt(position) {
        const solid = position.y === 66 || blocks.has(position.toString());
        return { position, name: solid ? item.name : 'air', boundingBox: solid ? 'block' : 'empty' };
      },
      async equip() {}, async lookAt() {},
      async placeBlock(ref, face) {
        assert.ok(blocks.has(ref.position.toString()));
        const target = ref.position.plus(face);
        assert.equal(target.y, 69);
        assert.equal(face.y + 0, 0);
        blocks.add(target.toString());
        item.count--;
      },
    };
    const site = findUnfinishedShelter(bot, blueprint);
    assert.equal(site.remaining, 12);
    assert.equal(site.plan.rotation, rot);
    const { min, max } = plan.bounds;
    bot.entity.position = new Vec3(Math.floor((min.x+max.x)/2)+0.5, min.y, Math.floor((min.z+max.z)/2)+0.5);
    for (const target of order.slice(52)) {
      assert.equal(target.role, 'roof');
      assert.ok(await placeBlockAt({bot}, target.pos, item));
      if (item.count === 6) assert.equal(findUnfinishedShelter(bot, blueprint).remaining, 6);
    }
    assert.equal(blocks.size, 64);
    assert.equal(item.count, 0);
    assert.equal(findUnfinishedShelter(bot, blueprint), null);
  }
});
