/**
 * PX4 SERIAL_CONTROL ESC 通道（设备 20..27 / ESC0..7）与输出通道、电机映射的展示辅助（纯函数）。
 *
 * PX4 `serialpassthrough` 驱动把 ESC 通道号当作 `DIRECT_PWM_OUTPUT_CHANNELS` 的 0 起下标：
 * 通道 0 = 第 1 路 FMU 输出 … 通道 7 = 第 8 路 FMU 输出。它不是电机号：例如执行器里
 * AUX1→电机 2 / AUX2→电机 3 / AUX3→电机 4 / AUX4→电机 1 时，电机 1 对应通道 3（设备 23）。
 * 带 IO 板的 FMU 输出为 AUX1..AUX8（参数 PWM_AUX_FUNCn），无 IO 板的 FMU 输出为 MAIN1..MAIN8。
 * 输出必须已在「执行器」里分配给某个电机，否则 PX4 拒绝该通道。
 */

export interface Px4EscChannelHint {
  /** 输出口名，如 AUX1 / MAIN2；参数未加载时为「第 1 路输出」 */
  output: string;
  /** 该输出当前分配的电机号（1..8）；未分配或功能不是电机时为 null */
  motor: number | null;
}

/** PX4 输出功能参数值：101..108 = 电机 1..8（PWM_x_FUNCn） */
const PX4_MOTOR_FN_BASE = 101;

export function px4MotorNoOfFunction(fn: number | null): number | null {
  if (fn === null || !Number.isFinite(fn)) return null;
  const v = Math.round(fn);
  if (v < PX4_MOTOR_FN_BASE || v > PX4_MOTOR_FN_BASE + 7) return null;
  return v - PX4_MOTOR_FN_BASE + 1;
}

/** 解析一个 ESC 通道（0..7）当前对应的输出口与电机 */
export function describePx4EscChannel(channel: number, read: (name: string) => number | null): Px4EscChannelHint {
  const idx = Math.max(0, Math.min(7, Math.trunc(channel))) + 1;
  const auxFn = read(`PWM_AUX_FUNC${idx}`);
  const mainFn = read(`PWM_MAIN_FUNC${idx}`);
  // 有 AUX 参数时 AUX 就是 FMU 直出（带 IO 板的板子）；否则看 MAIN（无 IO 板）
  if (auxFn !== null) return { output: `AUX${idx}`, motor: px4MotorNoOfFunction(auxFn) };
  if (mainFn !== null) return { output: `MAIN${idx}`, motor: px4MotorNoOfFunction(mainFn) };
  return { output: `第 ${idx} 路输出`, motor: null };
}

/** 下拉框/提示用的一行文字：通道 0（设备 20 · AUX1 → 电机 2） */
export function px4EscChannelOption(channel: number, hint: Px4EscChannelHint): string {
  const ch = Math.max(0, Math.min(7, Math.trunc(channel)));
  const out = hint.motor !== null ? `${hint.output} → 电机 ${hint.motor}` : hint.output;
  return `通道 ${ch}（设备 ${20 + ch} · ${out}）`;
}

/** 状态徽标用的一行文字：通道 0 · AUX1 → 电机 2 */
export function px4EscChannelShort(channel: number, hint: Px4EscChannelHint): string {
  const ch = Math.max(0, Math.min(7, Math.trunc(channel)));
  const out = hint.motor !== null ? `${hint.output} → 电机 ${hint.motor}` : hint.output;
  return `通道 ${ch} · ${out}`;
}
