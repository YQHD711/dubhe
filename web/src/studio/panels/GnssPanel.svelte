<script lang="ts">
  /**
   * GPS 完整性面板（proto/gnss.md，GAP 5.9）：展示接收机上报的 GNSS_INTEGRITY。
   * 数据源是普通对象单例 gnssFeed.gnssState（不走响应式），这里每 250 ms 镜像一次快照，
   * 再用纯函数 classifyGnss 计算总体徽标/摘要/告警列表。
   */
  import { onMount } from 'svelte';
  import {
    classifyGnss,
    fomText,
    formatGnssErrors,
    gnssState,
    isGnssReportOverdue,
    qualityText,
    type GnssAlert,
    type GnssClassification,
    type GnssState
  } from '../gnssFeed';

  const REFRESH_MS = 250;

  interface View extends GnssState {
    now: number;
  }

  function snapshot(): View {
    return { ...gnssState, now: Date.now() };
  }

  let view = $state<View>(snapshot());
  let cls = $state<GnssClassification>(classifyGnss(gnssState));

  onMount(() => {
    const refresh = (): void => {
      view = snapshot();
      cls = classifyGnss(gnssState);
    };
    refresh();
    const timer = window.setInterval(refresh, REFRESH_MS);
    return () => window.clearInterval(timer);
  });

  type Tone = 'ok' | 'warn' | 'bad' | 'muted';

  interface Row {
    text: string;
    tone: Tone;
  }

  function jammingRow(v: number): Row {
    switch (v) {
      case 0:
        return { text: '接收机不提供（UNKNOWN）', tone: 'muted' };
      case 1:
        return { text: '未检测到干扰（NOT_JAMMED）', tone: 'ok' };
      case 2:
        return { text: '检测到干扰 · 接收机已缓解（MITIGATED）', tone: 'warn' };
      case 3:
        return { text: '检测到干扰（DETECTED）', tone: 'bad' };
      default:
        return { text: '未定义状态值 ' + String(v), tone: 'warn' };
    }
  }

  function spoofingRow(v: number): Row {
    switch (v) {
      case 0:
        return { text: '接收机不提供（UNKNOWN）', tone: 'muted' };
      case 1:
        return { text: '未检测到欺骗（NOT_SPOOFED）', tone: 'ok' };
      case 2:
        return { text: '检测到欺骗 · 接收机已缓解（MITIGATED）', tone: 'warn' };
      case 3:
        return { text: '检测到欺骗（DETECTED）', tone: 'bad' };
      default:
        return { text: '未定义状态值 ' + String(v), tone: 'warn' };
    }
  }

  function authRow(v: number): Row {
    switch (v) {
      case 0:
        return { text: '接收机不提供（UNKNOWN）', tone: 'muted' };
      case 1:
        return { text: '初始化中（INITIALIZING）', tone: 'warn' };
      case 2:
        return { text: '错误（ERROR）', tone: 'bad' };
      case 3:
        return { text: '已认证（OK）', tone: 'ok' };
      case 4:
        return { text: '已禁用（DISABLED）', tone: 'warn' };
      default:
        return { text: '未定义状态值 ' + String(v), tone: 'warn' };
    }
  }

  function raimRow(v: number): Row {
    switch (v) {
      case 0:
        return { text: '接收机不提供（UNKNOWN）', tone: 'muted' };
      case 1:
        return { text: '已禁用（DISABLED）', tone: 'warn' };
      case 2:
        return { text: '完好性检查通过（OK）', tone: 'ok' };
      case 3:
        return { text: '完好性检查失败（FAILED）', tone: 'bad' };
      default:
        return { text: '未定义状态值 ' + String(v), tone: 'warn' };
    }
  }

  const QUALITY_ROWS: ReadonlyArray<{
    key: 'corrections_quality' | 'system_status_summary' | 'gnss_signal_quality' | 'post_processing_quality';
    label: string;
  }> = [
    { key: 'corrections_quality', label: '改正数质量' },
    { key: 'system_status_summary', label: '接收机总体状态' },
    { key: 'gnss_signal_quality', label: 'GNSS 信号质量' },
    { key: 'post_processing_quality', label: '后处理（PPK）质量' }
  ];

  const noReport = $derived(isGnssReportOverdue(view, view.now));
  const ageS = $derived(view.hasData ? Math.max(0, Math.floor((view.now - view.lastAt) / 1000)) : 0);
  const lastAtText = $derived(
    view.lastAt > 0 ? new Date(view.lastAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'
  );

  function alertTone(level: GnssAlert['level']): Tone | 'info' {
    return level;
  }
</script>

<div class="gnss">
  <div class="head">
    <span class="title">GPS 完整性</span>
    <span class="badge" data-tone={cls.level}>{cls.label}</span>
    <span class="id" title="GNSS 接收机实例 id">接收机 #{view.hasData ? view.id : '—'}</span>
  </div>

  <div class="summary" data-tone={cls.level}>{cls.summary}</div>
  <div class="meta">
    {#if view.hasData}
      <span>最后更新 {lastAtText}（{ageS} 秒前）</span>
      {#if cls.stale}
        <span class="stale">数据已过期</span>
      {:else}
        <span class="fresh">数据新鲜</span>
      {/if}
    {:else}
      <span>最后更新 —</span>
      <span class="stale">尚无数据</span>
    {/if}
  </div>

  {#if noReport}
    <div class="warnbox">
      {#if !view.available}
        <div>控制通道未连接，无法接收 GNSS 完整性上报。</div>
      {:else if view.hasData}
        <div>GNSS 完整性数据已超过 10 秒未更新。</div>
      {/if}
      <div>未收到 GNSS_INTEGRITY 上报：固件/接收机可能不支持或未启用</div>
    </div>
  {/if}

  <div class="rows">
    <div class="row">
      <span class="k">干扰 jamming_state</span>
      <span class="v" data-tone={jammingRow(view.jamming_state).tone}>
        {jammingRow(view.jamming_state).text}
      </span>
    </div>
    <div class="row">
      <span class="k">欺骗 spoofing_state</span>
      <span class="v" data-tone={spoofingRow(view.spoofing_state).tone}>
        {spoofingRow(view.spoofing_state).text}
      </span>
    </div>
    <div class="row">
      <span class="k">认证 authentication_state</span>
      <span class="v" data-tone={authRow(view.authentication_state).tone}>
        {authRow(view.authentication_state).text}
      </span>
    </div>
    <div class="row">
      <span class="k">RAIM raim_state</span>
      <span class="v" data-tone={raimRow(view.raim_state).tone}>{raimRow(view.raim_state).text}</span>
    </div>
    <div class="row">
      <span class="k">RAIM 精度 HFOM / VFOM</span>
      <span class="v" data-tone={view.raim_hfom === 65535 || view.raim_vfom === 65535 ? 'muted' : 'plain'}>
        水平 {fomText(view.raim_hfom)} · 垂直 {fomText(view.raim_vfom)}
      </span>
    </div>
    <div class="row">
      <span class="k">系统错误 system_errors</span>
      {#if view.system_errors >>> 0 === 0}
        <span class="v" data-tone="ok">0x00000000（无错误位）</span>
      {:else}
        <span class="v" data-tone="bad">系统错误: {formatGnssErrors(view.system_errors)}</span>
      {/if}
    </div>
    {#each QUALITY_ROWS as q (q.key)}
      <div class="row">
        <span class="k">{q.label} {q.key}</span>
        <span class="v" data-tone={view[q.key] === 255 ? 'muted' : 'plain'}>
          {qualityText(view[q.key])}
        </span>
      </div>
    {/each}
  </div>

  {#if cls.alerts.length > 0}
    <div class="alerts">
      {#each cls.alerts as a, i (i)}
        <div class="alert" data-tone={alertTone(a.level)}>{a.text}</div>
      {/each}
    </div>
  {/if}

  <div class="notes">
    <div>
      数据来源：飞控转发的 GNSS 接收机 GNSS_INTEGRITY 消息（MAVLink 441，数据值按 MAVLink development.xml
      原始数值显示）。
    </div>
    <div>指示器仅展示接收机上报，不等于任务安全结论。UNKNOWN 表示接收机不提供该项，不等同于未检测到。</div>
  </div>
</div>

<style>
  .gnss {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
    height: 100%;
    overflow: auto;
    font-size: 11px;
    color: #c9d7e2;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .title {
    font-size: 12px;
    color: #d6e6f5;
    font-weight: 600;
  }
  .id {
    margin-left: auto;
    color: #6c8399;
  }
  .badge {
    padding: 1px 8px;
    border: 1px solid #24303d;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
  }
  [data-tone='ok'] {
    color: #35d07f;
  }
  .badge[data-tone='ok'] {
    border-color: #1f6b43;
    background: #0f2419;
  }
  [data-tone='warn'] {
    color: #f0b429;
  }
  .badge[data-tone='warn'] {
    border-color: #6b5421;
    background: #241d0f;
  }
  [data-tone='bad'] {
    color: #ff6b6b;
  }
  .badge[data-tone='bad'] {
    border-color: #6b2128;
    background: #2a1216;
  }
  [data-tone='muted'],
  [data-tone='info'] {
    color: #7b8fa1;
  }
  .badge[data-tone='muted'] {
    border-color: #2a3845;
    background: #121b24;
  }
  .summary {
    font-size: 12px;
    line-height: 1.5;
    font-weight: 600;
  }
  .meta {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    color: #6c8399;
  }
  .stale {
    color: #f0b429;
  }
  .fresh {
    color: #35d07f;
  }
  .warnbox {
    font-size: 11px;
    line-height: 1.5;
    padding: 4px 6px;
    color: #f0b429;
    background: #1f1a0d;
    border: 1px solid #4a3d1c;
    border-radius: 3px;
  }
  .rows {
    display: flex;
    flex-direction: column;
    gap: 2px;
    background: #0d1922;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 4px 6px;
  }
  .row {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
    padding: 2px 0;
    border-bottom: 1px solid #15222d;
  }
  .row:last-child {
    border-bottom: none;
  }
  .k {
    color: #5d7486;
    white-space: nowrap;
  }
  .v {
    color: #cfe3f5;
    text-align: right;
    overflow-wrap: anywhere;
  }
  .alerts {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px 6px;
    background: #0d1922;
    border: 1px solid #1b2a36;
    border-radius: 3px;
  }
  .alert {
    line-height: 1.5;
  }
  .notes {
    display: flex;
    flex-direction: column;
    gap: 3px;
    font-size: 10px;
    line-height: 1.5;
    color: #5d7486;
  }
</style>
