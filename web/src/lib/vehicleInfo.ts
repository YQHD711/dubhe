/**
 * 飞控身份（`vehicle.info`）的共享落点。
 *
 * 为什么单独开一个模块：这条帧在 `App.svelte` 的 ws 回调里被消费（它持有 `ui` 那份 $state），
 * 而参数面板（`studio/panels/ParamsPanel.svelte`）是个独立面板，拿不到 `ui`。
 * 参数面板需要 `fw_name` / `fw_version` 才能把「pdef 与固件不匹配」这句话说到具体版本上，
 * 所以这里存最近一次身份，App 解析到就写一次。
 *
 * 形态与 `studio/paramsFeed.ts` / `studio/replay.ts` 一致：普通对象 + 面板自己轮询。
 * 只有 20–50 Hz 的遥测才值得走 Float32Array，这条帧每条链路才来一次。
 */
import type { VehicleInfoFrame } from './decode.ts';

let last: VehicleInfoFrame | null = null;

/** App 收到 `vehicle.info` 或 `hello.vehicle` 时调用 */
export function noteVehicleInfo(v: VehicleInfoFrame): void {
  last = v;
}

/** 最近一次飞控身份；还没收到时是 null（要如实说「未知」，不要编版本号） */
export function currentVehicleInfo(): VehicleInfoFrame | null {
  return last;
}
