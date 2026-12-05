import { ApiError } from './errors.mjs';

export const LEGACY_PANELS = Object.freeze([8, 11, 12, 16, 17, 18, 19, 20, 21, 22, 23]);

// 构建时将此纯函数与面板列表一起复制到浏览器。
export function validateLegacyRequest(query) {
  const fields = {};
  const seen = new Set();
  for (const name of query.keys()) {
    if (!['device', 'panel', 'embed'].includes(name) || seen.has(name)) {
      fields.query = '高级控制台只接受 device、panel 和 embed，且每项只能出现一次。';
    }
    seen.add(name);
  }

  const deviceId = query.get('device');
  const panelValue = query.get('panel');
  const embedValue = query.get('embed');
  const panel = panelValue === null ? null : Number(panelValue);
  const embed = embedValue === '1';

  if (deviceId === null ? panel !== null || embed : !/^[A-Za-z0-9_-]{1,128}$/.test(deviceId)) {
    fields.device = '请选择已登记的设备。';
  }
  if (panel === null ? embed : String(panel) !== panelValue || !LEGACY_PANELS.includes(panel)) {
    fields.panel = '请选择可用的高级面板。';
  }
  if (embedValue !== null && embedValue !== '0' && embedValue !== '1') {
    fields.embed = 'embed 只能为 0 或 1。';
  }
  return { fields, value: { deviceId, panel, embed } };
}

export function parseLegacyRequest(query) {
  const { fields, value } = validateLegacyRequest(query);
  if (Object.keys(fields).length) {
    throw new ApiError(422, 'validation', '高级控制台参数无效。', { fields });
  }
  return value;
}
