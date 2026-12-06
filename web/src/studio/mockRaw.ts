/**
 * Raw Messages 的合成源（?mock=1 时用）。
 *
 * 为什么要在前端造这个：后端 raw 通道还在 Lead 那边实现（proto/raw.md 已定稿），
 * 面板不能等到后端上线才能验收。
 *
 * **字段名与单位必须和真实方言一致**（proto/frames.md §3 的 source 列就是依据）：
 *   - ATTITUDE 的角度是 rad（不是度）
 *   - GPS_RAW_INT.lat/lon 是 deg × 1e7 的整数
 *   - GPS_RAW_INT.alt 是**毫米**、eph/epv 是**厘米**、vel 是**厘米/秒**、cog 是**厘度**
 *   - SYS_STATUS.voltage_battery 是**毫伏**、current_battery 是**厘安**
 * 如果这里图省事直接填归一化后的值，raw 面板就失去了"看原始单位"的意义，
 * 验收会把一个假象固化下来。
 */

import type { RawFrame } from '../lib/decode';
import type { RawSource } from './rawFeed';

interface Emit {
  (frame: RawFrame): void;
}

/** 各消息的"真实"发送频率（Hz）。ATTITUDE 故意 50 Hz，好让 20 Hz 限流真的丢东西 */
const RATES: Record<string, number> = {
  ATTITUDE: 50,
  GPS_RAW_INT: 5,
  SYS_STATUS: 2,
  HEARTBEAT: 1
};

export const MOCK_RAW_NAMES = Object.keys(RATES);

let seqCounter = 0;

function buildAttitude(t: number): Record<string, unknown> {
  const roll = 0.35 * Math.sin(t * 0.9);
  const pitch = 0.18 * Math.sin(t * 0.37 + 1.2);
  const yaw = ((t * 0.22) % (Math.PI * 2)) - Math.PI;
  return {
    time_boot_ms: Math.floor(t * 1000) % 4294967296,
    roll,
    pitch,
    yaw,
    rollspeed: 0.35 * 0.9 * Math.cos(t * 0.9),
    pitchspeed: 0.18 * 0.37 * Math.cos(t * 0.37 + 1.2),
    yawspeed: 0.22
  };
}

function buildGps(t: number): Record<string, unknown> {
  // lat/lon 是 deg×1e7 的 int32；alt 是毫米；eph/epv 厘米；vel 厘米/秒；cog 厘度
  return {
    time_usec: Math.floor(t * 1e6) % 4294967296,
    fix_type: 3,
    lat: Math.round((39.9087 + 0.0022 * Math.sin(t * 0.14)) * 1e7),
    lon: Math.round((116.3975 + 0.0031 * Math.cos(t * 0.1)) * 1e7),
    alt: Math.round((488 + 25 * Math.sin(t * 0.21)) * 1000),
    eph: 121,
    epv: 203,
    vel: Math.round((14 + 6 * Math.sin(t * 0.45)) * 100),
    cog: 7440,
    satellites_visible: 14
  };
}

function buildSysStatus(t: number): Record<string, unknown> {
  return {
    time_boot_ms: Math.floor(t * 1000) % 4294967296,
    onboard_control_sensors_present: 4415,
    onboard_control_sensors_enabled: 4247,
    onboard_control_sensors_health: 4243,
    load: 248,
    voltage_battery: Math.round((12.4 + 0.3 * Math.sin(t * 0.2)) * 1000),
    current_battery: 1500,
    battery_remaining: 76,
    drop_rate_comm: 0,
    errors_comm: 0
  };
}

function buildHeartbeat(): Record<string, unknown> {
  return {
    type: 2,
    autopilot: 3,
    base_mode: 81,
    custom_mode: 0,
    system_status: 4,
    mavlink_version: 3
  };
}

const BUILDERS: Record<string, (t: number) => Record<string, unknown>> = {
  ATTITUDE: buildAttitude,
  GPS_RAW_INT: buildGps,
  SYS_STATUS: buildSysStatus,
  HEARTBEAT: buildHeartbeat
};

/**
 * 建一个 mock raw 源。行为对齐服务端契约：
 *   - names 为空 = 全部消息；
 *   - 超过 max_hz 的直接丢弃并计入 raw.dropped（不排队）。
 */
export function createMockRawSource(emit: Emit, emitDropped: (n: number) => void): RawSource {
  let names: string[] = [];
  let maxHz = 20;
  let timers: number[] = [];

  // 1 秒窗口限流，与 proto/raw.md 的 window_s 一致
  let windowSec = -1;
  let sentInWindow = 0;
  let droppedInWindow = 0;

  function emitOne(msg: string): void {
    const t = Date.now() / 1000;
    const sec = Math.floor(t);
    if (sec !== windowSec) {
      if (droppedInWindow > 0) {
        emitDropped(droppedInWindow);
        droppedInWindow = 0;
      }
      windowSec = sec;
      sentInWindow = 0;
    }
    if (names.length > 0 && !names.includes(msg)) return;
    if (maxHz > 0 && sentInWindow >= maxHz) {
      droppedInWindow++;
      return;
    }
    if (maxHz <= 0) return;
    sentInWindow++;
    const build = BUILDERS[msg];
    if (build === undefined) return;
    emit({
      type: 'raw',
      msg,
      sysid: 1,
      compid: 1,
      seq: seqCounter++,
      t,
      fields: build(t)
    });
  }

  function restart(): void {
    for (const id of timers) window.clearInterval(id);
    timers = [];
    if (maxHz <= 0) return;
    for (const [msg, hz] of Object.entries(RATES)) {
      timers.push(window.setInterval(() => emitOne(msg), Math.round(1000 / hz)));
    }
  }

  restart();

  return {
    configure(nextNames: string[], nextMaxHz: number) {
      names = nextNames.slice();
      maxHz = nextMaxHz;
      restart();
    },
    stop() {
      for (const id of timers) window.clearInterval(id);
      timers = [];
    }
  };
}

/** 供面板做"全选/多选"用：知道 mock 能造哪些消息 */
export function mockRawNames(): string[] {
  return MOCK_RAW_NAMES.slice();
}
