/**
 * ?mock=1 的合成数据源。
 *
 * 为什么要把 mock 做成「造二进制帧 → 走 ingestBinary」而不是直接写 Float32Array：
 * 离线验收要验的是**解码路径**（字节序、偏移、长度校验、脏标记），
 * 直接写数组等于把被测代码整段绕过去，iPad 上看到的绿线也就毫无说服力。
 */

import { encodeTelemetryFrame, type FieldEntry } from './decode';
import { ingestBinary } from '../state/telemetry';

export interface MockHandle {
  stop(): void;
}

const TWO_PI = Math.PI * 2;

/**
 * 以固定周期产出一帧「脏字段」数据帧。
 * 数值全部是正弦叠加，便于肉眼判断地平仪/航向带是否跟手。
 * @param hz 产出频率，默认 30 Hz（与真实链路量级一致，也用来验 HUD 能不能跑满 30+）
 */
export function startMockSource(hz = 30): MockHandle {
  const periodMs = 1000 / hz;
  let seq = 0;
  let t = 0;
  let last = performance.now();

  // 预分配 entry 数组，每帧只改 value，不再 new 对象
  const entries: FieldEntry[] = [
    { id: 1, value: 0 }, //  roll
    { id: 2, value: 0 }, //  pitch
    { id: 3, value: 0 }, //  yaw
    { id: 4, value: 0 }, //  rollspeed
    { id: 6, value: 0 }, //  yawspeed
    { id: 10, value: 0 }, // alt_rel
    { id: 13, value: 0 }, // vz
    { id: 15, value: 0 }, // groundspeed
    { id: 16, value: 0 }, // airspeed
    { id: 17, value: 0 }, // throttle
    { id: 18, value: 0 }, // climb
    { id: 19, value: 0 }, // heading
    { id: 21, value: 0 }, // battery_voltage
    { id: 23, value: 0 }, // battery_remaining
    { id: 28, value: 0 }, // gps_sats
    { id: 36, value: 0 } //  armed
  ];

  const timer = setInterval(() => {
    const now = performance.now();
    const dt = (now - last) / 1000;
    last = now;
    t += dt;

    const roll = 0.35 * Math.sin(t * 0.9);
    const pitch = 0.18 * Math.sin(t * 0.37 + 1.2);
    const yaw = (t * 0.22) % TWO_PI;
    const altRel = 120 + 25 * Math.sin(t * 0.21);
    const gs = 14 + 6 * Math.sin(t * 0.45);

    entries[0]!.value = roll;
    entries[1]!.value = pitch;
    entries[2]!.value = yaw;
    entries[3]!.value = 0.35 * 0.9 * Math.cos(t * 0.9);
    entries[4]!.value = 0.22;
    entries[5]!.value = altRel;
    entries[6]!.value = 25 * 0.21 * Math.cos(t * 0.21) * -1;
    entries[7]!.value = gs;
    entries[8]!.value = gs + 0.8;
    entries[9]!.value = 55 + 10 * Math.sin(t * 0.3);
    entries[10]!.value = 25 * 0.21 * Math.cos(t * 0.21) * -1;
    // heading 是度（VFR_HUD 语义），yaw 是弧度，转换只在这里做（前端唯一允许的角度换算）
    entries[11]!.value = ((yaw * 180) / Math.PI + 360) % 360;
    entries[12]!.value = 12.4 + 0.3 * Math.sin(t * 0.2);
    entries[13]!.value = 78 - ((t * 0.5) % 40);
    entries[14]!.value = 14;
    entries[15]!.value = 1;

    const buf = encodeTelemetryFrame(seq++, t, entries);
    ingestBinary(new Uint8Array(buf));
  }, periodMs);

  return {
    stop() {
      clearInterval(timer);
    }
  };
}
