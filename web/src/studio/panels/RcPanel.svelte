<script lang="ts">
  /**
   * 遥控通道面板（对应 MP 的 Radio Calibration 页的实时条）。
   *
   * **为什么不加进 60 字段的遥测契约**：RC 通道只在调试/校准时看，
   * 为它扩契约（frames.md 加 8 个字段、protocol.rs、decode.ts 全要动）代价太大。
   * raw 通道本来就能订阅任意消息，直接订 RC_CHANNELS 即可，
   * 而且 raw 的限流（≤50 Hz）对看摇杆绰绰有余。
   */
  import { onMount } from 'svelte';
  import { acquireRaw, rawAt, requestSubscription, rawStats, type RawEntry } from '../rawFeed';
  import { acquireParams, getParamValue } from '../paramsFeed';
  import { isPx4Now } from '../autopilotStore.svelte';
  import { PX4_RC_AXES, PX4_RC_CALIB } from '../../lib/paramNames';

  const REFRESH_MS = 100;

  /** 当前是不是 PX4：只影响「从哪几个参数取 PWM 范围」与轴标签的参数名 */
  const px4 = $derived(isPx4Now());

  /**
   * PWM 范围的兜底值（1000..1500..2000）。
   *
   * 实际范围从参数读：RC1_MIN / RC1_MAX / RC1_TRIM —— 这组名字**两个固件都有**
   * （ArduPilot 与 PX4 的 RC1_* 是同一个含义的量，PX4 的那几个名字同样在
   * data/px4-params-1.18.txt 里），所以这里不需要按固件分支。
   * 读不到时才退回默认值（例如还没连飞控）。
   */
  const PWM_FALLBACK = { min: 1000, mid: 1500, max: 2000 } as const;

  /**
   * 摇杆轴标签：通道号 → 轴名。
   *
   * 两边的**映射参数名不同**（ArduPilot 是 RCMAP_ROLL，PX4 是 RC_MAP_ROLL），
   * 但值都是「通道号」。把参数名差异收在这一张表里，界面逻辑不用分支。
   */
  function axisMap(): { chan: number; text: string }[] {
    // PX4 的四个轴名**不在这里重抄**：PX4_RC_AXES 与 PX4_RC_MAP 共用同一份参数名，
    // 并由 scripts/check-px4-params.mjs 校验它们存在于 data/px4-params-1.18.txt。
    const pairs: { param: string; text: string }[] = px4
      ? PX4_RC_AXES.map((a) => ({ param: a.param, text: a.text }))
      : [
          { param: 'RCMAP_ROLL', text: '横滚' },
          { param: 'RCMAP_PITCH', text: '俯仰' },
          { param: 'RCMAP_THROTTLE', text: '油门' },
          { param: 'RCMAP_YAW', text: '偏航' }
        ];
    const out: { chan: number; text: string }[] = [];
    for (const p of pairs) {
      const v = getParamValue(p.param);
      if (v !== null && v > 0) out.push({ chan: v, text: p.text });
    }
    return out;
  }

  interface Chan {
    index: number;
    raw: number;
    /** 归一化 -1..1（摇杆），或 0..1（开关/油门由调用方决定） */
    pct: number;
  }

  let chans = $state<Chan[]>([]);
  let lastSeenMs = $state(0);
  let now = $state(0);
  let rssi = $state<number | null>(null);
  /** 通道号 → 轴名（横滚/俯仰/油门/偏航），来自 RCMAP_* 或 RC_MAP_* */
  let axes = $state<{ chan: number; text: string }[]>([]);

  function axisOf(i: number): string {
    return axes.find((a) => a.chan === i)?.text ?? '';
  }

  /** 从最新一条 RC_CHANNELS 里取 chanN_raw */
  function findLatest(): RawEntry | null {
    const n = rawStats.buffered;
    for (let i = n - 1; i >= 0; i--) {
      const e = rawAt(i);
      if (e !== null && e.msg === 'RC_CHANNELS') return e;
    }
    return null;
  }

  function readChannels(e: RawEntry): void {
    const out: Chan[] = [];
    // 范围取自飞控参数（读不到就用兜底值）：中位不一定正好落在端点之间的一半
    // 名字来自 PX4_RC_CALIB（这组名字 ArduPilot 也有，所以两个固件共用）
    const hi = getParamValue(PX4_RC_CALIB.max.name) ?? PWM_FALLBACK.max;
    const mid = getParamValue(PX4_RC_CALIB.trim.name) ?? PWM_FALLBACK.mid;
    const span = Math.max(1, hi - mid);
    for (let i = 1; i <= 8; i++) {
      const v = e.fields['chan' + i + '_raw'];
      if (typeof v !== 'number') continue;
      // 归一化：中位 → 0，两端 ±1（开关量会贴在 ±1 上）
      const pct = Math.max(-1, Math.min(1, (v - mid) / span));
      out.push({ index: i, raw: v, pct });
    }
    chans = out;
    const r = e.fields['rssi'];
    rssi = typeof r === 'number' ? r : null;
    lastSeenMs = performance.now();
    axes = axisMap();
  }

  onMount(() => {
    const release = acquireRaw();
    // 参数也要拉：PWM 范围与轴映射都在参数里（RC1_* / RCMAP_* / RC_MAP_*）
    const releaseParams = acquireParams();
    // 只要这一种消息：订阅列表越窄，同样的带宽下刷新越快
    requestSubscription(['RC_CHANNELS'], 20);
    const timer = window.setInterval(() => {
      now = performance.now();
      const e = findLatest();
      if (e !== null) readChannels(e);
    }, REFRESH_MS);
    return () => {
      window.clearInterval(timer);
      release();
      releaseParams();
    };
  });

  /** 超过 2 秒没更新就算断开（飞控停止发 RC_CHANNELS 通常意味着遥控丢了） */
  const stale = $derived(lastSeenMs > 0 && now - lastSeenMs > 2000);
</script>

<div class="rc">
  <div class="hdr">
    <b>遥控通道</b>
    {#if lastSeenMs === 0}
      <span class="dim">还没有 RC_CHANNELS 数据</span>
    {:else if stale}
      <span class="warn">超过 2 秒没有遥控数据（遥控丢失？）</span>
    {:else}
      <span class="dim">{chans.length} 个通道{rssi !== null ? ' · RSSI ' + rssi + '%' : ''}</span>
    {/if}
  </div>

  {#if px4}
    <!-- PX4 也发 RC_CHANNELS，这条面板在 PX4 上照常工作；只是 PWM 范围与轴映射取 PX4 的参数名 -->
    <div class="pnote">
      当前飞控是 <strong>PX4</strong>：PWM 范围取自 RC1_MIN / RC1_MAX / RC1_TRIM，轴标签取自 RC_MAP_ROLL / RC_MAP_PITCH
      / RC_MAP_THROTTLE / RC_MAP_YAW（名字来自 data/px4-params-1.18.txt）。
    </div>
  {/if}

  {#if chans.length === 0}
    <div class="empty">
      没有通道数据。可能原因：<br />
      ① 飞控没有连接遥控接收机（SITL 默认就没有）；<br />
      ② RC_CHANNELS 消息被飞控的流速率关掉了（{px4 ? 'MAV_x_CONFIG 里的流速率' : 'SERIALx_OPTIONS / SRx_EXTRA1'}）。
    </div>
  {:else}
    {#each chans as c (c.index)}
      <div class="row">
        <span class="idx">CH{c.index}</span>
        <span class="ax">{axisOf(c.index)}</span>
        <div class="bar">
          <div
            class="fill"
            style:left={c.pct < 0 ? 50 + c.pct * 50 + '%' : '50%'}
            style:width={Math.abs(c.pct) * 50 + '%'}
          ></div>
          <div class="mid"></div>
        </div>
        <span class="pwm">{c.raw}</span>
      </div>
    {/each}
  {/if}
</div>

<style>
  .rc {
    height: 100%;
    overflow: auto;
    padding: 8px;
    font-size: 12px;
  }
  .hdr {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin-bottom: 8px;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .warn {
    color: #ffb020;
    font-size: 11px;
  }
  .empty {
    color: #5d7486;
    font-size: 11px;
    line-height: 1.8;
  }
  .pnote {
    font-size: 10px;
    color: #9fb4c7;
    background: #0d1a22;
    border-left: 3px solid #4aa3ff;
    border-radius: 3px;
    padding: 4px 7px;
    margin-bottom: 6px;
    line-height: 1.6;
  }
  .ax {
    width: 2.4rem;
    color: #4aa3ff;
    font-size: 10px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 5px;
  }
  .idx {
    width: 2.4rem;
    color: #8aa4bb;
    font-family: ui-monospace, monospace;
    font-size: 11px;
  }
  .bar {
    flex: 1;
    height: 14px;
    position: relative;
    background: #0a1218;
    border: 1px solid #1b2733;
    border-radius: 2px;
    overflow: hidden;
  }
  .fill {
    position: absolute;
    top: 0;
    bottom: 0;
    background: #35d07f;
    opacity: 0.75;
  }
  .mid {
    position: absolute;
    left: 50%;
    top: 0;
    bottom: 0;
    width: 1px;
    background: #24303d;
  }
  .pwm {
    width: 3.2rem;
    text-align: right;
    color: #c9d7e2;
    font-family: ui-monospace, monospace;
    font-size: 11px;
  }
</style>
