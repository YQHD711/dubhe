/**
 * 飞行模式表与相关字段常量。
 *
 * **为什么放前端而不是后端**：模式编号的含义随**机架类型**变化——
 * ArduCopter 的 5 是 LOITER，ArduPlane 的 5 是 FBWA，Rover 又是别的。
 * 后端只发 custom_mode 数字（proto/frames.md 字段 37），由前端按机型翻译，
 * 这样换机型只改这一张表，不用动协议。
 *
 * 目前只实现 Copter（我们验证过的唯一机型）。Plane/Rover 的表留空并在
 * copterModeName 里退化成 'mode N'，不会显示错误的模式名。
 */

import { FIELDS_BY_NAME } from './fields';

function idOf(name: string): number {
  const f = FIELDS_BY_NAME.get(name);
  if (f === undefined) throw new Error('字段表里没有 ' + name + '（改字段名时这里要同步）');
  return f.id;
}

export const F_ARMED = idOf('armed');
export const F_CUSTOM_MODE = idOf('custom_mode');
export const F_SYS_STATUS = idOf('system_status');
export const F_LINK_QUALITY = idOf('link_quality');
export const F_BATT_VOLTAGE = idOf('battery_voltage');
export const F_BATT_CURRENT = idOf('battery_current');
export const F_BATT_REMAIN = idOf('battery_remaining');

/** ArduCopter 4.x 的模式编号（0..27）。来源：ArduCopter/mode.h 的 Mode::Number */
const COPTER_MODES: Record<number, string> = {
  0: 'STABILIZE',
  1: 'ACRO',
  2: 'ALT_HOLD',
  3: 'AUTO',
  4: 'GUIDED',
  5: 'LOITER',
  6: 'RTL',
  7: 'CIRCLE',
  9: 'LAND',
  11: 'DRIFT',
  13: 'SPORT',
  14: 'FLIP',
  15: 'AUTOTUNE',
  16: 'POSHOLD',
  17: 'BRAKE',
  18: 'THROW',
  19: 'AVOID_ADSB',
  20: 'GUIDED_NOGPS',
  21: 'SMART_RTL',
  22: 'FLOWHOLD',
  23: 'FOLLOW',
  24: 'ZIGZAG',
  25: 'SYSTEMID',
  26: 'AUTOROTATE',
  27: 'AUTO_RTL'
};

export function copterModeName(m: number): string {
  return COPTER_MODES[m] ?? 'mode ' + m;
}

/** 模式名的颜色：自动模式偏蓝、手动模式偏绿、降落/返航偏橙 —— 一眼分辨风险 */
export function modeColor(m: number): string {
  if (m === 6 || m === 9 || m === 21 || m === 27) return '#ffb020'; // RTL / LAND / SMART_RTL / AUTO_RTL
  if (m === 3 || m === 4 || m === 20 || m === 23) return '#4aa3ff'; // AUTO / GUIDED / GUIDED_NOGPS / FOLLOW
  if (m === 0 || m === 1 || m === 2 || m === 11 || m === 13) return '#35d07f'; // 手动类
  return '#cfe3f5';
}

/** MAV_STATE（HEARTBEAT.system_status）→ 人话 */
const SYS_STATUS_NAMES: Record<number, string> = {
  0: 'UNINIT',
  1: 'BOOT',
  2: 'CALIBRATING',
  3: 'STANDBY',
  4: 'ACTIVE',
  5: 'CRITICAL',
  6: 'EMERGENCY',
  7: 'POWEROFF',
  8: 'FLIGHT_TERMINATION'
};

export function sysStatusName(s: number): string {
  return SYS_STATUS_NAMES[s] ?? 'state ' + s;
}

/** 系统状态是否算健康（STANDBY / ACTIVE 正常，其余要显眼提示） */
export function sysStatusHealthy(s: number): boolean {
  return s === 3 || s === 4;
}

/**
 * 哪些模式下**不允许解锁**。
 *
 * 依据实测（2026-12-07）：在 LAND(9) 模式下点解锁，飞控回 `result=4`（FAILED）。
 * 这类模式分两种：
 *   * 自动类（AUTO / RTL / SMART_RTL / AUTO_RTL）—— 需要任务或 home，未解锁时没有意义
 *   * LAND —— 飞控要求已解锁才允许进入，反过来在 LAND 里也不允许解锁
 *
 * 手动类（STABILIZE / ALT_HOLD / LOITER / POSHOLD / GUIDED / ACRO）都可以直接解锁。
 *
 * **这不是飞控文档里的完整规则**（还有 AUTO_OPTIONS 之类会影响），
 * 但覆盖了实际会遇到的情况；不确定的模式一律按"允许"处理 ——
 * 宁可让飞控自己拒绝并回 result=4，也不要在 UI 上拦住一个其实能解锁的模式。
 */
const NO_ARM_MODES = new Set([3, 6, 9, 21, 27]);

export function canArmInMode(m: number): boolean {
  return !NO_ARM_MODES.has(m);
}

/** 给用户的解释；允许解锁时返回空串 */
export function armBlockReason(m: number): string {
  if (canArmInMode(m)) return '';
  return copterModeName(m) + ' 模式不允许解锁，先切到 GUIDED / STABILIZE / LOITER';
}
