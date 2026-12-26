// 模块化小麦农场（1/2/3/N 水源，单模块 9×9 = 80 格麦田，98.8% 利用率）与
// 全围栏石顶避雷粮仓（2→4→6→8 大箱两段式无损扩容）几何与光照生成器。
import { Vec3 } from 'vec3';
import { rotateBlockState, rotateDirectionName } from '../blueprints.js';

/** 计算局部未旋转麦田 (W = 9*bays + 2, D = 11) 的全部照明光源（默认中心 15 级灯笼消除多模块接缝暗格） */
export function getFarmLocalLights(bays = 2, centerLightLevel = 15) {
  const W = 9 * bays + 2;
  const D = 11;
  const lights = [];
  for (let b = 0; b < bays; b++) {
    lights.push({ lx: 1 + b * 9 + 4, lz: 5, level: centerLightLevel, dy: 1, center: true });
  }
  for (let b = 0; b < bays; b++) {
    const bx = 1 + b * 9;
    lights.push({ lx: bx - 1, lz: 0, level: 14, dy: 1, center: false });
    lights.push({ lx: bx + 4, lz: 0, level: 14, dy: 1, center: false });
    if (b === bays - 1) lights.push({ lx: W - 1, lz: 0, level: 14, dy: 1, center: false });

    lights.push({ lx: bx - 1, lz: D - 1, level: 14, dy: 1, center: false });
    if (b === 0) {
      lights.push({ lx: 4, lz: D - 1, level: 14, dy: 1, center: false });
      lights.push({ lx: 7, lz: D - 1, level: 14, dy: 1, center: false });
    } else {
      lights.push({ lx: bx + 4, lz: D - 1, level: 14, dy: 1, center: false });
    }
    if (b === bays - 1) lights.push({ lx: W - 1, lz: D - 1, level: 14, dy: 1, center: false });
  }
  lights.push({ lx: 0, lz: 5, level: 14, dy: 1, center: false });
  lights.push({ lx: W - 1, lz: 5, level: 14, dy: 1, center: false });
  return lights;
}

export function predictCropLightAt(lx, lz, lights) {
  let best = 0;
  for (const s of lights) {
    const dist = Math.abs(lx - s.lx) + Math.abs(lz - s.lz) + (s.dy ?? 1);
    const val = s.level - dist;
    if (val > best) best = val;
  }
  return best;
}

function makeRotator(W, D, rotation = 0) {
  const norm = Math.abs(rotation) >= 90 ? Math.round(rotation / 90) : rotation;
  const rot = ((norm % 4) + 4) % 4;
  const mapXZ = (lx, lz) => {
    if (rot === 0) return [lx, lz];
    if (rot === 1) return [D - 1 - lz, lx];
    if (rot === 2) return [W - 1 - lx, D - 1 - lz];
    return [lz, W - 1 - lx];
  };
  const footprintW = rot % 2 === 0 ? W : D;
  const footprintD = rot % 2 === 0 ? D : W;
  return { rot, mapXZ, footprintW, footprintD };
}

/**
 * 生成 N 水源模块化小麦农场的世界坐标平面与方块规划：
 * - origin.y 为地面作物/围栏层（与主屋 origin.y 约定一致），origin.y - 1 为湿润耕地/含水半砖层。
 */
export function planFarmGeometry(origin, {
  bays = 2,
  rotation = 0,
  fenceBlock = 'oak_fence',
  gateBlock = 'oak_fence_gate',
  slabBlock = 'cobblestone_slab',
  centerLightBlock = 'lantern',
  centerLightLevel = centerLightBlock === 'torch' ? 14 : 15,
} = {}) {
  const countBays = Math.max(1, Math.floor(Number(bays) || 2));
  const W = 9 * countBays + 2;
  const D = 11;
  const { rot, mapXZ, footprintW, footprintD } = makeRotator(W, D, rotation);
  const base = new Vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z));

  const toWorld = (lx, dy, lz) => {
    const [rx, rz] = mapXZ(lx, lz);
    return base.offset(rx, dy, rz);
  };

  const waterLocals = new Set();
  const waterPositions = [];
  for (let b = 0; b < countBays; b++) {
    const lx = 1 + b * 9 + 4;
    const lz = 5;
    waterLocals.add(`${lx},${lz}`);
    waterPositions.push({
      bay: b,
      soilPos: toWorld(lx, -1, lz),
      coverPos: toWorld(lx, -1, lz),
      postPos: toWorld(lx, 0, lz),
      lightPos: toWorld(lx, 1, lz),
    });
  }

  const lights = getFarmLocalLights(countBays, centerLightLevel);
  const cropPositions = [];
  const lowLightCells = [];
  let minLight = 15;

  for (let lz = 1; lz <= D - 2; lz++) {
    for (let lx = 1; lx <= W - 2; lx++) {
      if (waterLocals.has(`${lx},${lz}`)) continue;
      const soilPos = toWorld(lx, -1, lz);
      const cropPos = toWorld(lx, 0, lz);
      const predictedLight = predictCropLightAt(lx, lz, lights);
      if (predictedLight < minLight) minLight = predictedLight;
      if (predictedLight < 9) lowLightCells.push({ local: [lx, lz], pos: cropPos, light: predictedLight });
      cropPositions.push({
        bay: Math.floor((lx - 1) / 9),
        local: { x: lx, z: lz },
        soilPos,
        cropPos,
        predictedLight,
      });
    }
  }

  const gateFacing = rotateDirectionName('south', rot);
  const gatePos = toWorld(5, 0, D - 1);
  const outName = rotateDirectionName('south', rot);
  const outVec = {
    north: new Vec3(0, 0, -1),
    east: new Vec3(1, 0, 0),
    south: new Vec3(0, 0, 1),
    west: new Vec3(-1, 0, 0),
  }[outName];
  const outsidePos = gatePos.plus(outVec);
  const insidePos = gatePos.minus(outVec);
  // 指示牌立在栅栏 (6, 10) 正上方或外侧，保证围栏全闭合零缺口
  const signFencePos = toWorld(6, 0, D - 1);
  const signPos = signFencePos.plus(outVec);

  const fencePositions = [];
  const eastSeamFencePositions = [];
  for (let lz = 0; lz < D; lz++) {
    for (let lx = 0; lx < W; lx++) {
      const isEdge = lx === 0 || lx === W - 1 || lz === 0 || lz === D - 1;
      if (!isEdge) continue;
      if (lx === 5 && lz === D - 1) continue; // 南门格
      const pos = toWorld(lx, 0, lz);
      const isEastWallInner = lx === W - 1 && lz >= 1 && lz <= D - 2;
      fencePositions.push({ pos, floorPos: toWorld(lx, -1, lz), isEastWallInner, local: { x: lx, z: lz } });
      if (isEastWallInner) eastSeamFencePositions.push(pos);
    }
  }

  const torchPositions = [];
  const centerLightPositions = [];
  for (const s of lights) {
    const pos = toWorld(s.lx, 1, s.lz);
    if (s.center) {
      centerLightPositions.push({ pos, postPos: toWorld(s.lx, 0, s.lz), block: centerLightBlock, level: s.level });
    } else {
      torchPositions.push({ pos, supportPos: toWorld(s.lx, 0, s.lz), block: 'torch', level: 14 });
    }
  }

  // 农场横向扩展轴方向（局部 +X 东向旋转后的世界单位向量）
  const [e0x, e0z] = mapXZ(0, 0);
  const [e1x, e1z] = mapXZ(1, 0);
  const expandDir = new Vec3(e1x - e0x, 0, e1z - e0z);

  const outerBounds = {
    min: { x: base.x, y: base.y - 1, z: base.z },
    max: { x: base.x + footprintW - 1, y: base.y + 2, z: base.z + footprintD - 1 },
  };

  return {
    origin: { x: base.x, y: base.y, z: base.z },
    rotation: rot,
    rotationDeg: rot * 90,
    bays: countBays,
    capacity: 80 * countBays,
    footprint: { width: footprintW, depth: footprintD, height: 3 },
    outerBounds,
    expandDir,
    fenceBlock,
    gateBlock,
    gateState: rotateBlockState({ facing: 'south', open: false }, rot) ?? { facing: gateFacing, open: false },
    slabBlock,
    centerLightBlock,
    gatePos,
    outsidePos,
    insidePos,
    signPos,
    signFencePos,
    signState: rotateBlockState({ facing: 'south' }, rot),
    signText: `麦田 ${countBays}水源\n容量 ${80 * countBays}格`,
    waterPositions,
    cropPositions,
    fencePositions,
    eastSeamFencePositions,
    torchPositions,
    centerLightPositions,
    lightReport: {
      centerLightLevel,
      minPredictedLight: minLight,
      belowNineCount: lowLightCells.length,
      lowLightCells,
    },
  };
}

/**
 * 生成全围栏石顶避雷粮食存储室（2 → 4 → 6 → 8 大箱）的世界坐标与方块规划：
 * - 2 或 4 大箱：7×5；6 大箱：10×5；8 大箱：13×5（每加 2 个大箱沿局部 +X 延 3 格）；
 * - 全部大箱单层平铺，Y+1 纯空气零遮挡，100% 兼容 StorageManager 开盖检查。
 */
export function planGranaryGeometry(origin, {
  doubleChests = 2,
  rotation = 0,
  wallBlock = 'cobblestone_wall',
  gateBlock = 'oak_fence_gate',
  includeLightningRod = true,
} = {}) {
  const targetChests = Math.max(2, Math.min(8, Math.ceil(Number(doubleChests) / 2) * 2));
  const extraSpans = Math.max(0, (targetChests - 4) / 2);
  const W = 7 + extraSpans * 3;
  const D = 5;
  const H = 5;
  const { rot, mapXZ, footprintW, footprintD } = makeRotator(W, D, rotation);
  const base = new Vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z));

  const toWorld = (lx, dy, lz) => {
    const [rx, rz] = mapXZ(lx, lz);
    return base.offset(rx, dy, rz);
  };

  const outName = rotateDirectionName('south', rot);
  const outVec = {
    north: new Vec3(0, 0, -1),
    east: new Vec3(1, 0, 0),
    south: new Vec3(0, 0, 1),
    west: new Vec3(-1, 0, 0),
  }[outName];

  const gatePos = toWorld(3, 0, 4);
  const outsidePos = gatePos.plus(outVec);
  const entry = toWorld(3, 0, 3);
  const signWallPos = toWorld(4, 0, 4);
  const signPos = signWallPos.plus(outVec);
  const workbenchPos = toWorld(3, 0, 1);

  // 组装大箱双坐标与朝向（北排面向南 z=2 走道，南排面向北 z=2 走道）
  const rawPairs = [
    { lx1: 1, lx2: 2, lz: 1, facing: 'south', category: 'food' }, // 大箱 1：主存小麦/面包
    { lx1: 4, lx2: 5, lz: 1, facing: 'south', category: 'food' }, // 大箱 2：种子/口粮/备用锄
  ];
  if (targetChests >= 4) {
    rawPairs.push(
      { lx1: 1, lx2: 2, lz: 3, facing: 'north', category: 'food' },
      { lx1: 4, lx2: 5, lz: 3, facing: 'north', category: 'food' },
    );
  }
  for (let s = 1; s <= extraSpans; s++) {
    const xStart = 4 + s * 3;
    rawPairs.push(
      { lx1: xStart, lx2: xStart + 1, lz: 1, facing: 'south', category: 'food' },
      { lx1: xStart, lx2: xStart + 1, lz: 3, facing: 'north', category: 'food' },
    );
  }

  const chestPairs = rawPairs.slice(0, targetChests).map((pair, idx) => {
    const p1 = toWorld(pair.lx1, 0, pair.lz);
    const p2 = toWorld(pair.lx2, 0, pair.lz);
    // 在未旋转局部坐标下：面向 south 时，西侧 (lx1) 是玩家面对箱子时的右侧 (type='right')，东侧 (lx2) 是左侧 (type='left')
    const type1 = pair.facing === 'south' ? 'right' : 'left';
    const type2 = pair.facing === 'south' ? 'left' : 'right';
    return {
      index: idx,
      category: pair.category,
      positions: [p1, p2],
      states: [
        rotateBlockState({ facing: pair.facing, type: type1 }, rot),
        rotateBlockState({ facing: pair.facing, type: type2 }, rot),
      ],
      airAbove: [p1.offset(0, 1, 0), p2.offset(0, 1, 0)],
    };
  });

  const chestSlots = chestPairs.flatMap((pair) =>
    pair.positions.map((pos) => ({ pos: { x: pos.x, y: pos.y, z: pos.z }, category: pair.category })),
  );

  // 立柱 X 位置：0, 6, 9, 12...
  const pillarXs = new Set([0, 6]);
  for (let s = 1; s <= extraSpans; s++) pillarXs.add(6 + s * 3);

  const voxels = [];
  // 地基层 Y=-1：全铺圆石防潮防炸
  for (let lz = 0; lz < D; lz++) {
    for (let lx = 0; lx < W; lx++) {
      voxels.push({ pos: toWorld(lx, -1, lz), block: 'cobblestone', role: 'foundation' });
    }
  }

  // Y=0：角柱 + 四周全封闭围栏 + 南向栅栏门 + 工作台 + 大箱子
  for (let lz = 0; lz < D; lz++) {
    for (let lx = 0; lx < W; lx++) {
      const isCornerPillar = (lz === 0 || lz === D - 1) && pillarXs.has(lx);
      const isEdge = lx === 0 || lx === W - 1 || lz === 0 || lz === D - 1;
      if (isCornerPillar) {
        voxels.push({ pos: toWorld(lx, 0, lz), block: 'cobblestone', role: 'pillar' });
        voxels.push({ pos: toWorld(lx, 1, lz), block: 'cobblestone', role: 'pillar' });
      } else if (lx === 3 && lz === D - 1) {
        voxels.push({
          pos: gatePos,
          block: gateBlock,
          state: rotateBlockState({ facing: 'south', open: false }, rot),
          role: 'gate',
        });
      } else if (isEdge) {
        voxels.push({ pos: toWorld(lx, 0, lz), block: wallBlock, role: 'fence' });
      }
    }
  }

  voxels.push({ pos: workbenchPos, block: 'crafting_table', role: 'furniture' });
  for (const pair of chestPairs) {
    voxels.push({ pos: pair.positions[0], block: 'chest', state: pair.states[0], role: 'chest' });
    voxels.push({ pos: pair.positions[1], block: 'chest', state: pair.states[1], role: 'chest' });
  }

  // Y=1 照明火把（挂在东西端中轴围栏顶上，不挡任何箱盖）
  const torchPositions = [toWorld(0, 1, 2), toWorld(W - 1, 1, 2)];
  for (const tp of torchPositions) {
    voxels.push({ pos: tp, block: 'torch', role: 'lighting' });
  }

  // Y=2 全石顶 + Y=3 半砖防刷怪顶盖 + 中心顶座 + Y=4 铜避雷针
  const centerLx = Math.floor(W / 2);
  const centerLz = 2;
  for (let lz = 0; lz < D; lz++) {
    for (let lx = 0; lx < W; lx++) {
      voxels.push({ pos: toWorld(lx, 2, lz), block: 'cobblestone', role: 'roof' });
      if (lx === centerLx && lz === centerLz) {
        voxels.push({ pos: toWorld(lx, 3, lz), block: 'cobblestone', role: 'roof' });
      } else {
        voxels.push({ pos: toWorld(lx, 3, lz), block: 'cobblestone_slab', state: { type: 'bottom' }, role: 'roof' });
      }
    }
  }

  const lightningRodPos = toWorld(centerLx, 4, centerLz);
  if (includeLightningRod) {
    voxels.push({ pos: lightningRodPos, block: 'lightning_rod', role: 'lightning_rod', optional: true });
  }

  // 内部可供 StorageManager 通行与摆箱的包围盒（含走道与箱位）
  const interiorCorners = [toWorld(1, 0, 1), toWorld(W - 2, 1, D - 2)];
  const bounds = {
    min: {
      x: Math.min(interiorCorners[0].x, interiorCorners[1].x),
      y: base.y,
      z: Math.min(interiorCorners[0].z, interiorCorners[1].z),
    },
    max: {
      x: Math.max(interiorCorners[0].x, interiorCorners[1].x),
      y: base.y + 1,
      z: Math.max(interiorCorners[0].z, interiorCorners[1].z),
    },
  };

  const outerBounds = {
    min: { x: base.x, y: base.y - 1, z: base.z },
    max: { x: base.x + footprintW - 1, y: base.y + H - 1, z: base.z + footprintD - 1 },
  };

  const [e0x, e0z] = mapXZ(0, 0);
  const [e1x, e1z] = mapXZ(1, 0);
  const expandDir = new Vec3(e1x - e0x, 0, e1z - e0z);

  return {
    origin: { x: base.x, y: base.y, z: base.z },
    rotation: rot,
    rotationDeg: rot * 90,
    doubleChests: targetChests,
    footprint: { width: footprintW, depth: footprintD, height: H },
    bounds,
    outerBounds,
    expandDir,
    entry,
    gatePos,
    outsidePos,
    signPos,
    signWallPos,
    signText: `庄园粮仓\n${targetChests}大箱(${targetChests * 54}格)`,
    workbenchPos,
    lightningRodPos,
    torchPositions,
    chestPairs,
    chestSlots,
    voxels,
  };
}
