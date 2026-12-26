import { listBlueprints, loadBlueprint, getBlueprintSize } from '../blueprints.js';
import { fail } from '../../actions/result.js';

// 同一份目录供模型和 Web 选择房型。尺寸只从蓝图图层读取。
export const blueprints = listBlueprints();
export const defaultBlueprint = blueprints.find(b => b.id === 'shelter_basic')?.id ?? blueprints[0]?.id;
export const blueprintField = {
  type: 'string', enum: blueprints.map(b => b.id), default: defaultBlueprint,
  description: '房型蓝图 ID，选址与施工保持一致',
};
export const optionalBlueprint = {
  type: 'string', enum: ['', ...blueprintField.enum], default: '',
  description: '房型蓝图，选定后自动计算占地和预留范围，留空为自定义区域',
};

export function footprint(a) {
  const swap = a.rotation % 180 !== 0;
  return {
    x: a.x - a.margin, z: a.z - a.margin,
    width: (swap ? a.length : a.width) + 2 * a.margin,
    length: (swap ? a.width : a.length) + 2 * a.margin,
  };
}

export function describeSite(bp, rotation = 0) {
  const { width, depth: length, height } = getBlueprintSize(bp);
  const margin = bp.site?.margin ?? 1;
  const clearance = Math.max(4, height, bp.site?.clearance ?? 0);
  if (![0,90,180,270].includes(rotation) ||
      !Number.isInteger(margin) || margin < 0 || margin > 6 ||
      !Number.isInteger(clearance) || clearance > 24 ||
      width < 1 || width > 32 || length < 1 || length > 32 ||
      (Array.isArray(bp.layers) && bp.layers.some(layer => layer.length !== length || layer.some(row => row.length !== width)))) {
    fail('INVALID_ARGUMENT', '请检查蓝图各层尺寸、预留范围、净空和旋转角度');
  }
  const base = { x:0, z:0, width, length, rotation };
  const house = footprint({...base, margin:0});
  const area = footprint({...base, margin});
  return {
    blueprint:bp.id, rotation, width, length, height, margin, clearance,
    house:{ width:house.width, length:house.length },
    site:{ width:area.width, length:area.length, columns:area.width*area.length },
    // 坐标以旋转后的房屋西北角为原点，含两端。
    offsets:{ minX:area.x, maxX:area.x+area.width-1, minZ:area.z, maxZ:area.z+area.length-1 },
  };
}

export function blueprintSite(id, rotation = 0) {
  if (!blueprintField.enum.includes(id)) fail('INVALID_ARGUMENT', '未找到房型蓝图 '+id);
  return describeSite({...loadBlueprint(id), id}, rotation);
}
