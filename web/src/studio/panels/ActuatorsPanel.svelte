<script lang="ts">
  /**
   * 执行器配置 / 测试（对应 QGC 的 Actuators、MP 的「舵机」页）。
   *
   * **舵机与电机放在一起**：它们本质上是同一件事——"让某个输出通道动一下"，
   * 只是 PWM 的去向不同（舵机 vs 电调）。分两个面板会让装机的人来回切。
   *
   * 三块：
   *   1. 输出通道（SERVO1..N）：读 SERVOn_FUNCTION / MIN / MAX，可发 DO_SET_SERVO 测试
   *   2. Relay：读 RELAY_PIN*，可发 DO_SET_RELAY 通断
   *   3. 安全提示：测试会让**真的动**
   */
  import { onMount } from 'svelte';
  import { acquireParams, getParamMeta, getParamValue, paramsState } from '../paramsFeed';
  import { commandState, isBusy, sendCommand } from '../commandFeed';

  const REFRESH_MS = 500;
  /** 显示多少个通道。ArduCopter 支持到 32，但多数装机只有前 8 个 */
  const MAX_CH = 32;

  interface ChRow {
    ch: number;
    fn: number | null;
    fnText: string;
    min: number | null;
    max: number | null;
    /** 当前测试输出的 PWM（null = 没有测试中） */
    live: number | null;
  }

  let rows = $state<ChRow[]>([]);
  let relayCount = $state(0);
  /** 0..relayCount-1，用来 each（直接 each Array(n) 会带一个未使用的元素变量） */
  const relays = $derived(Array.from({ length: relayCount }, (_, i) => i));
  let busy = $state(false);
  let lastText = $state('');
  let propsRemoved = $state(false);
  let showAll = $state(false);

  function fnName(v: number | null): string {
    if (v === null) return '—';
    if (v === 0) return 'Disabled';
    // 常用的几个；其余显示数值（完整表在 SERVO_BLH_* / 参数面板里）
    const map: Record<number, string> = {
      33: 'Motor1',
      34: 'Motor2',
      35: 'Motor3',
      36: 'Motor4',
      37: 'Motor5',
      38: 'Motor6',
      39: 'Motor7',
      40: 'Motor8',
      51: 'RCIN1',
      52: 'RCIN2',
      53: 'RCIN3',
      54: 'RCIN4',
      7: 'Mount Pan',
      8: 'Mount Tilt',
      9: 'Mount Roll',
      19: 'Elevon Left',
      20: 'Elevon Right',
      21: 'Rudder',
      22: 'Elevator',
      23: 'Flap',
      24: 'Aileron'
    };
    return map[v] ?? 'Fn ' + v;
  }

  function build(): void {
    busy = isBusy();
    const l = commandState.last;
    if (l !== null) {
      lastText =
        l.error !== ''
          ? '失败：' + l.error
          : '命令 ' + l.command + ' → 结果 ' + l.result + ' · ' + Math.round(l.elapsedMs) + ' ms';
    }

    const out: ChRow[] = [];
    for (let ch = 1; ch <= MAX_CH; ch++) {
      const fn = getParamValue('SERVO' + ch + '_FUNCTION');
      const min = getParamValue('SERVO' + ch + '_MIN');
      const max = getParamValue('SERVO' + ch + '_MAX');
      // 没这个通道（有些机型只到 8）就跳过——除非用户勾了"显示全部"
      const meta = getParamMeta('SERVO' + ch + '_FUNCTION');
      if (meta === null && !showAll) continue;
      const prev = rows.find((r) => r.ch === ch);
      out.push({
        ch,
        fn: fn ?? null,
        fnText: fnName(fn ?? null),
        min: min ?? null,
        max: max ?? null,
        live: prev?.live ?? null
      });
    }
    rows = out;

    // Relay：RELAY_PIN / PIN2 / PIN3 / PIN4 有值就说明配了几个
    let n = 0;
    const names: string[] = [];
    for (const nm of ['RELAY_PIN', 'RELAY_PIN2', 'RELAY_PIN3', 'RELAY_PIN4']) {
      const v = getParamValue(nm);
      if (v !== null && v !== -1) {
        n++;
        names.push(nm + '=' + v);
      }
    }
    relayCount = n;
  }

  /** 测试某个通道：pwmLvl 1=低 2=中 3=高 */
  function test(ch: number, lvl: 1 | 2 | 3): void {
    const row = rows.find((r) => r.ch === ch);
    if (row === undefined) return;
    const lo = row.min ?? 1100;
    const hi = row.max ?? 1900;
    const pwm = Math.round(lvl === 1 ? lo : lvl === 2 ? (lo + hi) / 2 : hi);
    sendCommand(183, { param1: ch, param2: pwm }, '舵机 ' + ch + ' 输出 ' + pwm);
    // 本地记一笔，让用户知道这个通道现在停在哪个值（飞控不会回报）
    rows = rows.map((r) => (r.ch === ch ? { ...r, live: pwm } : r));
  }

  /** 拖动中：只更新本地预览，不发命令 */
  function preview(ch: number, pwm: number): void {
    rows = rows.map((r) => (r.ch === ch ? { ...r, live: pwm } : r));
  }

  /** 松手：发一次 DO_SET_SERVO */
  function applySlider(ch: number, pwm: number): void {
    sendCommand(183, { param1: ch, param2: pwm }, '舵机 ' + ch + ' 输出 ' + pwm);
  }

  /** 停止：把该通道的 MIN 发回去（ArduPilot 没有"释放舵机"命令） */
  function stop(ch: number): void {
    const row = rows.find((r) => r.ch === ch);
    if (row === undefined) return;
    const lo = row.min ?? 1100;
    sendCommand(183, { param1: ch, param2: Math.round(lo) }, '舵机 ' + ch + ' 回到 MIN');
    rows = rows.map((r) => (r.ch === ch ? { ...r, live: null } : r));
  }

  function toggleRelay(n: number, on: boolean): void {
    sendCommand(181, { param1: n, param2: on ? 1 : 0 }, 'Relay ' + (n + 1) + (on ? ' 合' : ' 断'));
  }

  onMount(() => {
    const release = acquireParams();
    const timer = window.setInterval(build, REFRESH_MS);
    build();
    return () => {
      window.clearInterval(timer);
      release();
    };
  });
  import ArduPilotOnly from './ArduPilotOnly.svelte';
  import { isPx4Now } from '../autopilotStore.svelte';
  // 固件号不是 $state，读一次不会跟随变化——用响应式 store
  const px4 = $derived(isPx4Now());
</script>

{#if px4}
  <ArduPilotOnly
    what="SERVOn_FUNCTION / SERVOn_MIN/MAX"
    alt="PX4 的输出映射在 QGC 的 Actuators 页（PWM_* / ACTUATOR_* 参数），流程与 ArduPilot 完全不同。"
  />
{:else}
  <div class="actuators">
    <div class="hdr">
      <b>执行器</b>
      <span class="dim">舵机 / 电机 / Relay</span>
      <span class="grow"></span>
      <label class="chk" title="显示 pdef 里存在的全部通道">
        <input type="checkbox" bind:checked={showAll} />全部通道
      </label>
    </div>

    <div class="warn">
      <strong>测试会让执行器真的动。</strong>
      舵机接在舵盘上、电机接在桨上时，点低/中/高就会立刻输出对应 PWM。 请先确认：<strong>
        桨已拆除
      </strong>、机体周围无人、飞控已上锁。
      <label class="chk inline"><input type="checkbox" bind:checked={propsRemoved} />桨已拆除</label>
    </div>

    {#if paramsState.stage === 'idle' && rows.length === 0}
      <div class="empty">未连接飞控 —— 执行器参数需要从飞控读取。</div>
    {:else if rows.length === 0}
      <div class="empty">参数正在拉取（{paramsState.received} / {paramsState.total || '?'}）…</div>
    {:else}
      <div class="list">
        {#each rows as r (r.ch)}
          <div class="row">
            <span class="chn">CH{r.ch}</span>
            <span class="fn" title={r.fnText}>{r.fnText}</span>
            <span class="range">{r.min ?? '—'}–{r.max ?? '—'}</span>
            <div class="btns">
              <button class="tb lo" disabled={!propsRemoved || busy} onclick={() => test(r.ch, 1)}>低</button>
              <button class="tb mid" disabled={!propsRemoved || busy} onclick={() => test(r.ch, 2)}>中</button>
              <button class="tb hi" disabled={!propsRemoved || busy} onclick={() => test(r.ch, 3)}>高</button>
              <button class="tb stop" disabled={!propsRemoved || busy} onclick={() => stop(r.ch)}>停</button>
            </div>
            <!--
            滑块：拖动时**不发命令**（DO_SET_SERVO 是串行队列，拖一次会塞几十条）；
            松手（onchange）才发一次。拖动过程中只更新本地预览值。
          -->
            <input
              class="sld"
              type="range"
              min={Math.round(r.min ?? 1100)}
              max={Math.round(r.max ?? 1900)}
              step="5"
              value={r.live ?? Math.round(r.min ?? 1100)}
              disabled={!propsRemoved || busy}
              oninput={(e) => preview(r.ch, Number(e.currentTarget.value))}
              onchange={(e) => applySlider(r.ch, Number(e.currentTarget.value))}
            />
            <span class="live">{r.live === null ? '' : r.live + ' µs'}</span>
          </div>
        {/each}
      </div>
    {/if}

    <div class="sep"></div>
    <div class="sub">
      Relay <span class="dim">
        {relayCount > 0 ? '（已配置 ' + relayCount + ' 路）' : '（未配置：RELAY_PIN 全为 -1）'}
      </span>
    </div>
    {#if relayCount > 0}
      <div class="relays">
        {#each relays as i (i)}
          <div class="relay">
            <span class="rn">Relay {i + 1}</span>
            <button class="tb" disabled={busy} onclick={() => toggleRelay(i, true)}>合</button>
            <button class="tb" disabled={busy} onclick={() => toggleRelay(i, false)}>断</button>
          </div>
        {/each}
      </div>
    {:else}
      <div class="dim small">在参数面板设 RELAY_PIN（对应 GPIO 编号）后这里会出现开关。</div>
    {/if}

    {#if lastText !== ''}<div class="note">{lastText}</div>{/if}
  </div>
{/if}

<style>
  .actuators {
    height: 100%;
    overflow: auto;
    padding: 8px;
    font-size: 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .hdr {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .dim.small {
    font-size: 10px;
    line-height: 1.6;
  }
  .grow {
    flex: 1;
  }
  .chk {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: #8aa4bb;
  }
  .chk.inline {
    margin-left: auto;
    color: #ffb020;
    font-weight: 600;
  }
  .warn {
    font-size: 11px;
    color: #d9a441;
    background: #2a2113;
    border: 1px solid #4a3a1d;
    border-radius: 4px;
    padding: 6px 8px;
    line-height: 1.65;
    font-family: ui-sans-serif, system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  }
  .warn strong {
    color: #ffd479;
    font-weight: 600;
  }
  .empty {
    color: #8aa4bb;
    font-size: 11px;
    padding: 6px 0;
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .row {
    display: grid;
    grid-template-columns: 3.4rem 6rem 5.4rem auto 9rem 4.4rem;
    gap: 6px;
    align-items: center;
    padding: 2px 4px;
    border-bottom: 1px solid #0d161e;
  }
  .chn {
    color: #8aa4bb;
    font-family: ui-monospace, monospace;
    font-size: 11px;
  }
  .fn {
    color: #c9d7e2;
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .range {
    color: #5d7486;
    font-family: ui-monospace, monospace;
    font-size: 10px;
  }
  .btns {
    display: flex;
    gap: 3px;
  }
  .tb {
    background: #16222e;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 10px;
    padding: 1px 6px;
    cursor: pointer;
  }
  .tb:hover:not(:disabled) {
    background: #1e2f3f;
  }
  .tb:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
  .tb.lo {
    background: #12202c;
  }
  .tb.hi {
    background: #2a1a0e;
    border-color: #4a3a12;
    color: #ffb020;
  }
  .tb.stop {
    background: #2a1414;
    border-color: #4a2020;
    color: #ff8c8c;
  }
  .sld {
    width: 100%;
    accent-color: #4aa3ff;
    height: 14px;
  }
  .sld:disabled {
    opacity: 0.3;
  }
  .live {
    color: #35d07f;
    font-family: ui-monospace, monospace;
    font-size: 10px;
    text-align: right;
  }
  .sep {
    height: 1px;
    background: #16222d;
    margin: 4px 0;
  }
  .sub {
    color: #c9d7e2;
    font-size: 11px;
  }
  .relays {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .relay {
    display: flex;
    align-items: center;
    gap: 4px;
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 3px;
    padding: 2px 6px;
  }
  .rn {
    color: #8aa4bb;
    font-size: 10px;
  }
  .note {
    font-size: 11px;
    color: #8aa4bb;
  }
</style>
