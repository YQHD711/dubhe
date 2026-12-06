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
    // 7/8 是 GLOBAL_POSITION_INT 的 lat/lon（deg，已归一成度）。
    // 加进 mock 是为了让地图页在没有后端时也能验收：飞机在中心、轨迹线在长、图标按 yaw 转。
    { id: 7, value: 0 }, //  lat
    { id: 8, value: 0 }, //  lon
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
    { id: 36, value: 0 }, //  armed
    // 追加在末尾，不打乱上面的下标：曲线面板的默认验收组合是 roll/pitch/yaw + alt_msl，
    // 而 alt_msl(9) 原来不在 mock 里，右轴会永远空着。
    { id: 9, value: 0 }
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

    // 绕北京天安门小范围漂移：半径约 300 m，肉眼能看出飞机在动、轨迹线在长
    const lat = 39.9087 + 0.0022 * Math.sin(t * 0.14);
    const lon = 116.3975 + 0.0031 * Math.cos(t * 0.1);

    // 下标与上面的 entries 声明顺序一一对应，行尾注明 field_id 方便对照 frames.md §3
    entries[0]!.value = roll; // 1
    entries[1]!.value = pitch; // 2
    entries[2]!.value = yaw; // 3
    entries[3]!.value = 0.35 * 0.9 * Math.cos(t * 0.9); // 4  rollspeed
    entries[4]!.value = 0.22; // 6  yawspeed
    entries[5]!.value = lat; // 7  lat
    entries[6]!.value = lon; // 8  lon
    entries[7]!.value = altRel; // 10 alt_rel
    entries[8]!.value = 25 * 0.21 * Math.cos(t * 0.21) * -1; // 13 vz
    entries[9]!.value = gs; // 15 groundspeed
    entries[10]!.value = gs + 0.8; // 16 airspeed
    entries[11]!.value = 55 + 10 * Math.sin(t * 0.3); // 17 throttle
    entries[12]!.value = 25 * 0.21 * Math.cos(t * 0.21) * -1; // 18 climb
    // heading 是度（VFR_HUD 语义），yaw 是弧度，转换只在这里做（前端唯一允许的角度换算）
    entries[13]!.value = ((yaw * 180) / Math.PI + 360) % 360; // 19 heading
    entries[14]!.value = 12.4 + 0.3 * Math.sin(t * 0.2); // 21 battery_voltage
    entries[15]!.value = 78 - ((t * 0.5) % 40); // 23 battery_remaining
    entries[16]!.value = 14; // 28 gps_sats
    entries[17]!.value = 1; // 36 armed
    // 海拔（m）：比 alt_rel 高 300 m，这样双轴图上两条曲线不会贴在一起
    entries[18]!.value = 300 + altRel * 0.4; // 9 alt_msl

    const buf = encodeTelemetryFrame(seq++, t, entries);
    ingestBinary(new Uint8Array(buf));
  }, periodMs);

  return {
    stop() {
      clearInterval(timer);
    }
  };
}
