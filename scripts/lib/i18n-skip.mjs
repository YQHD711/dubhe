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

export function isNoTranslate(text) {
  const s = text.trim();
  return s === '' || BAUD_FRAME.test(s) || /^\d+$/.test(s) || KEYNAME.test(s);
}

/** 枚举侧的额外豁免：波特率与纯数字（键名一般不会出现在枚举里，但一并挡掉） */
export function isNoTranslateEnum(text) {
  return isNoTranslate(text);
}

/** 参数名侧：键名同样豁免 */
export function isNoTranslateName(text) {
  return isNoTranslate(text);
}
