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
  return autopilot === 12;
}
