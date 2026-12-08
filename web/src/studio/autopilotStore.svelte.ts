/**
 * 固件的**响应式**落点。
 *
 * ## 为什么需要它
 *
 * `readAutopilot()` 读的是 `getWriteBuffer()`——一个**普通 Float32Array**，
 * 不是 `$state`。所以 `$derived(readAutopilot() === 12)` **依赖不到它**：
 * 首次求值时遥测还没进来（值 0），之后永远返回同一个结果。
 *
 * 实测表现：PX4 真机连上、`field39 === 12` 都对，但面板的「ArduPilot 专用」
 * 提示一个都不出现——因为 `px4` 这个派生量停在了 false。
 *
 * ## 做法
 * 模块级 `$state` 存固件号，由定时器每 500 ms 从遥测镜像一次。
 * 500 ms 够快（用户不会在半秒内切飞控），又不会让每个面板都自己起定时器。
 */
import { readAutopilot } from '../lib/vehicleMode';
import { paramsState } from './paramsFeed';

let autopilot = $state(-1);

if (typeof window !== 'undefined') {
  window.setInterval(() => {
    const v = readAutopilot();
    if (v !== autopilot) autopilot = v;
  }, 500);
}

export function currentAutopilot(): number {
  return autopilot;
}

export function isPx4Now(): boolean {
  if (autopilot === 12) return true;
  // 兜底：遥测字段里不一定带 autopilot（Android 壳 / 某些固件组合下实测恒为 -1），
  // 那样所有「按固件分叉」的面板都会走 ArduPilot 分支 —— PID 面板就是这样
  // 在 PX4 上显示 ATC_RAT_*（参数不存在 → 滑块全 0）。
  // 参数通道的 `params.meta-source` 帧是服务端**按固件**选的，比遥测更可信，
  // 所以这里也认它。
  const label = paramsState.metaSource?.label ?? '';
  return label.includes('PX4');
}
