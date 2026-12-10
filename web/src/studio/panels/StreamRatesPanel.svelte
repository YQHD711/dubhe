<script lang="ts">
  /**
   * 消息流速率：**我们请求的 Hz vs 实际收到的 Hz**，逐条消息对比。
   *
   * ## 为什么不用 SRn_* 参数
   *
   * ArduCopter **4.6+ 移除了 `SRn_*` 参数流控**——实测 4.7.2 的 1351 个参数里
   * `SRn_*` 一个都没有（只剩 `SRTL_*`，那是 SmartRTL 的）。
   * 后端本来就用 `MAV_CMD_SET_MESSAGE_INTERVAL` 逐条请求，
   * 所以「目标频率」的真值是 `hello.streams` 那张表，不是飞控参数。
   *
   * ## 为什么逐消息比按组好
   *
   * `SR1_POSITION` 这类组名是 ArduPilot **内部**的分组，GCS 不知道它包含哪几条消息，
   * 所以按组只能对比总量。逐消息能直接看出「ATTITUDE 要 50 拿到 48」——
   * 这才是调流速率时真正要看的东西。
   *
   * 实际频率来自 `rawFeed.msgStats()`，**只在订阅了「原始消息」时才有**（不订阅不统计，
   * 这是不给正常使用付代价的设计）。
   */
  import { onMount } from 'svelte';
  import { msgStats } from '../rawFeed';
  import { streamState } from '../streamFeed';
  import { stats } from '../../state/telemetry';

  const REFRESH_MS = 500;

  interface Row {
    id: number;
    name: string;
    /** 我们请求的 Hz */
    want: number;
    /** 实际收到的 Hz；null = 没订阅/没收到 */
    got: number | null;
  }

  let rows = $state<Row[]>([]);
  /** 整体 RX 帧率（所有消息合计） */
  let totalHz = $state(0);
  /** 是否订阅了原始消息（没订阅就没有 per-message 统计） */
  let subscribed = $state(false);

  function build(): void {
    const st = msgStats(performance.now());
    const byName = new Map(st.map((m) => [m.msg, m.hz]));
    subscribed = st.length > 0;
    rows = streamState.rows.map((r) => ({
      id: r.id,
      name: r.name,
      want: r.hz,
      got: byName.get(r.name) ?? null
    }));
    totalHz = stats.fps;
  }

  /** 请求合计 —— 「我们把链路要求到了多少」 */
  const wantSum = $derived(rows.reduce((s, r) => s + r.want, 0));

  /**
   * 达成率低于 80% 的行。
   *
   * ArduPilot 的 `cap_message_interval()` 会夹紧超限请求（请求 50 拿到 40 是正常的），
   * 所以留 20% 余量；差得更多才说明链路真的不够。
   */
  function short(r: Row): boolean {
    return r.got !== null && r.want > 0 && r.got < r.want * 0.8;
  }

  onMount(() => {
    const timer = window.setInterval(build, REFRESH_MS);
    build();
    return () => window.clearInterval(timer);
  });
</script>

<div class="sr">
  <div class="hdr">
    <b>消息流速率</b>
    <span class="dim">请求 vs 实际</span>
    <span class="grow"></span>
    <span class="dim">整体 RX {totalHz.toFixed(0)} Hz</span>
  </div>

  <div class="warn">
    <strong>调太高会打满数传带宽</strong>，表现是姿态数据延迟——看起来像飞控卡顿，实际是链路堵了。
    改完看下面「实际」有没有跟上「请求」。
  </div>

  {#if rows.length === 0}
    <div class="empty">{streamState.loaded ? '后端没有请求任何数据流' : '还没收到 hello（未连接）'}</div>
  {:else}
    {#if !subscribed}
      <div class="hint">
        <b>要看到「实际」列，得先订阅原始消息。</b>
        在「原始消息」面板里订阅全部消息——per-message 频率是基于收到的帧统计的， 不订阅就不统计（这是不给正常使用付代价的设计）。
      </div>
    {/if}

    <div class="thead">
      <span>消息</span>
      <span class="r">请求</span>
      <span class="r">实际</span>
      <span class="r">达成</span>
    </div>
    {#each rows as r (r.id)}
      <div class="row" class:bad={short(r)}>
        <span class="nm" title={'msgid ' + r.id}>{r.name}</span>
        <span class="r want">{r.want.toFixed(0)} Hz</span>
        <span class="r got">{r.got === null ? '—' : r.got.toFixed(0) + ' Hz'}</span>
        <span class="r pct">
          {#if r.got === null}
            —
          {:else}
            {Math.round((r.got / Math.max(0.001, r.want)) * 100)}%
          {/if}
        </span>
      </div>
    {/each}

    <div class="sum">
      请求合计 <b>{wantSum.toFixed(0)} Hz</b> · 实际整体 <b>{totalHz.toFixed(0)} Hz</b>
      {#if subscribed && totalHz > 0}
        <span class="dim">（实际整体高于请求合计是正常的：飞控还会发没在请求表里的消息）</span>
      {/if}
    </div>
  {/if}
</div>

<style>
  .sr {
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
    align-items: baseline;
    gap: 8px;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .grow {
    flex: 1;
  }
  .warn {
    font-size: 11px;
    color: #d9a441;
    background: #2a2113;
    border: 1px solid #4a3a1d;
    border-radius: 4px;
    padding: 6px 8px;
    line-height: 1.6;
    font-family: ui-sans-serif, system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  }
  .warn strong {
    color: #ffd479;
  }
  .hint {
    font-size: 11px;
    color: #8aa4bb;
    background: #0d1a22;
    border-left: 3px solid #4aa3ff;
    padding: 5px 8px;
    line-height: 1.65;
  }
  .hint b {
    color: #cfe3f5;
  }
  .empty {
    color: #8aa4bb;
    font-size: 11px;
    padding: 6px 0;
  }
  .thead,
  .row {
    display: grid;
    /* 5/5/4rem（=224px）收到 4/4/3.2rem（=179px）：三列都是数字（Hz、间隔、计数），
       64/64/51px 仍然够放，把省下的 45px 还给流名字那一列 */
    grid-template-columns: 1fr 4rem 4rem 3.2rem;
    gap: 6px;
    align-items: baseline;
    padding: 2px 4px;
  }
  .thead {
    color: #4d6373;
    font-size: 11px;
    border-bottom: 1px solid #101a24;
  }
  .row {
    border-bottom: 1px solid #0d161e;
  }
  .row.bad {
    background: #2a1414;
  }
  .r {
    text-align: right;
    font-family: ui-monospace, monospace;
    font-size: 11px;
  }
  .nm {
    color: #c9d7e2;
    font-size: 11px;
  }
  .want {
    color: #8aa4bb;
  }
  .got {
    color: #35d07f;
  }
  .row.bad .got {
    color: #ff8c8c;
  }
  .pct {
    color: #5d7486;
    font-size: 11px;
  }
  .row.bad .pct {
    color: #ff8c8c;
  }
  .sum {
    font-size: 11px;
    color: #8aa4bb;
    margin-top: 4px;
  }
  .sum b {
    color: #c9d7e2;
    font-family: ui-monospace, monospace;
  }
</style>
