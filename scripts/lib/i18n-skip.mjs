/**
 * 「不该译」的判定，供 extract（切待译清单）与 check（算覆盖率）共用。
 *
 * 两边规则必须完全一致：否则切分片时剔除的条目，会在覆盖率统计里重新变成
 * "未覆盖"，把真实覆盖率压低，也会让人误以为漏译。
 *
 * 不该译的三类：
 *   1. 波特率 + 串口帧格式：115200 8N1
 *   2. 纯数字
 *   3. 全大写键名（固件作者直接把参数名当 human_name）：ALTITUDE_X、ACRVOLT_EN
 */

export const BAUD_FRAME = /^\d+ [0-9][A-Z][0-9]$/;
export const KEYNAME = /^[A-Z][A-Z0-9_ ]{2,}$/;

/**
 * 枚举里的**硬件型号 / 协议名 / 分辨率 / 频率**：这些是产品名，译成中文只会更难认。
 *
 * 2026-12 换用 PX4 1.18 参数表后，枚举条目里这类占比明显上升（Benewake、RPLidarA2、
 * TeraRangerTower、MAVLink2、30x16、10Hz…），旧白名单只认全大写键名，于是它们被算成
 * "漏译"把覆盖率压到 95.3%，触发了 96% 的阈值。这里按**形态**认领，而不是逐个列品牌：
 *   * 频率：`10Hz` / `50Hz`
 *   * 分辨率：`30x16` / `640x480`
 *   * 驼峰型号（字母开头 + 含数字）：RPLidarA2 / CygbotD1 / MAVLink2 / LightwareSF40c
 *   * 纯品牌单词（≥3 字母、首字母大写、无空格）：Benewake / UBlox
 */
export const FREQ = /^\d+(?:\.\d+)?\s?Hz$/;
export const RESOLUTION = /^\d+\s?[x×]\s?\d+$/;
export const MODEL_WITH_DIGIT = /^[A-Za-z][A-Za-z-]*\d+[A-Za-z0-9-]*$/;
export const BRAND_WORD = /^[A-Z][a-z]{2,}$/;

/** 这几个词看着像品牌，其实是普通词（要译），显式排除 */
const BRAND_FALSE_POSITIVE = new Set([
  'Automatic',
  'Disabled',
  'Enabled',
  'Normal',
  'Manual',
  'Default',
  'Advanced',
  'Standard',
  'Simple',
  'Super',
  'Linear',
  'Angle',
  'Heave',
]);

/** 枚举值是否属于「硬件/协议专名」，不该译 */
export function isHardwareName(text) {
  const s = text.trim();
  if (s === '') return false;
  if (FREQ.test(s) || RESOLUTION.test(s) || MODEL_WITH_DIGIT.test(s)) return true;
  return BRAND_WORD.test(s) && !BRAND_FALSE_POSITIVE.has(s) && s.length >= 4;
}

export function isNoTranslate(text) {
  const s = text.trim();
  return s === '' || BAUD_FRAME.test(s) || /^\d+$/.test(s) || KEYNAME.test(s);
}

/** 枚举侧的额外豁免：波特率与纯数字（键名一般不会出现在枚举里，但一并挡掉） */
export function isNoTranslateEnum(text) {
  return isNoTranslate(text) || isHardwareName(text);
}

/** 参数名侧：键名同样豁免 */
export function isNoTranslateName(text) {
  return isNoTranslate(text);
}
