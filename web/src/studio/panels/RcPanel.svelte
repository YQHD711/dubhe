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

  const REFRESH_MS = 100;
  /**
   * ArduPilot 的 PWM 范围（RC1_MIN..MAX 默认 1000..2000，中位 1500）。
   * 归一化只用 MID 与 MAX：低于中位时 pct 为负，条形图从中心往左画。
   * MIN 不参与计算但写在这里是为了让后来者一眼看到完整范围，不用去翻飞控文档。
   */
  const PWM_RANGE = { min: 1000, mid: 1500, max: 2000 } as const;
  const PWM_MID = PWM_RANGE.mid;
  const PWM_MAX = PWM_RANGE.max;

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
    for (let i = 1; i <= 8; i++) {
      const v = e.fields['chan' + i + '_raw'];
      if (typeof v !== 'number') continue;
      // 归一化：中位 1500 → 0，两端 ±1（开关量会贴在 ±1 上）
      const pct = Math.max(-1, Math.min(1, (v - PWM_MID) / (PWM_MAX - PWM_MID)));
      out.push({ index: i, raw: v, pct });
    }
    chans = out;
    const r = e.fields['rssi'];
    rssi = typeof r === 'number' ? r : null;
    lastSeenMs = performance.now();
  }

  onMount(() => {
    const release = acquireRaw();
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
    };
  });

  /** 超过 2 秒没更新就算断开（飞控停止发 RC_CHANNELS 通常意味着遥控丢了） */
  const stale = $derived(lastSeenMs > 0 && now - lastSeenMs > 2000);
  import ArduPilotOnly from './ArduPilotOnly.svelte';
  import { isPx4Now } from '../autopilotStore.svelte';
  // 固件号不是 $state，读一次不会跟随变化——用响应式 store
  const px4 = $derived(isPx4Now());
</script>

{#if px4}
  <ArduPilotOnly what="RC*_* 参数与 ArduPilot 的 PWM 范围" alt="PX4 的遥控配置在 QGC 的 Radio 页。" />
{:else}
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

    {#if chans.length === 0}
      <div class="empty">
        没有通道数据。可能原因：<br />
        ① 飞控没有连接遥控接收机（SITL 默认就没有）；<br />
        ② RC_CHANNELS 消息被飞控的流速率关掉了（SERIALx_OPTIONS / SRx_EXTRA1）。
      </div>
    {:else}
      {#each chans as c (c.index)}
        <div class="row">
          <span class="idx">CH{c.index}</span>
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
{/if}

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
