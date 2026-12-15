<script lang="ts">
  /** 分析工具主区：按选中工具渲染对应的原生视图；尚未接入的工具显示阶段说明。 */
  import type { Component } from 'svelte';
  import { ANALYSIS_BY_ID, PHASE_LABEL } from '../../analysisCatalog';
  import AirspeedFitView from './AirspeedFitView.svelte';
  import AnalyticTuneView from './AnalyticTuneView.svelte';
  import FilterReviewView from './FilterReviewView.svelte';
  import FilterToolView from './FilterToolView.svelte';
  import GeofenceView from './GeofenceView.svelte';
  import HardwareReportView from './HardwareReportView.svelte';
  import KinematicView from './KinematicView.svelte';
  import LogFinderView from './LogFinderView.svelte';
  import MagfitView from './MagfitView.svelte';
  import PidReviewView from './PidReviewView.svelte';
  import RotationCheckView from './RotationCheckView.svelte';
  import ScurveView from './ScurveView.svelte';
  import StreamStatsView from './StreamStatsView.svelte';
  import ThrustExpoView from './ThrustExpoView.svelte';

  let { tool, logPath, logKind }: { tool: string; logPath: string; logKind: string } = $props();

  const def = $derived(ANALYSIS_BY_ID[tool]);
  const VIEWS: Record<string, Component<{ logPath: string; logKind: string }>> = {
    magfit: MagfitView,
    filter_review: FilterReviewView,
    pid_review: PidReviewView,
    filter_tool: FilterToolView,
    hardware_report: HardwareReportView,
    log_finder: LogFinderView,
    // 二期
    stream_stats: StreamStatsView,
    rotation_check: RotationCheckView,
    scurve_tool: ScurveView,
    kinematic_tool: KinematicView,
    airspeed_fit: AirspeedFitView,
    geofence_generator: GeofenceView,
    thrust_expo: ThrustExpoView,
    analytic_tune: AnalyticTuneView
  };
  const View = $derived(VIEWS[tool]);
</script>

<div class="atv">
  {#if def}
    <div class="atv-head">
      <div class="atv-title">
        <span class="atv-name">{def.name}</span>
        <span class="atv-en">{def.english}</span>
        <span class="tag">原生</span>
        <span class="tag phase">{PHASE_LABEL[def.phase]}</span>
      </div>
      <div class="atv-sum">{def.summary}</div>
    </div>
    {#if View}
      <View {logPath} {logKind} />
    {:else}
      <div class="atv-soon">
        <div class="soon-title">这个工具计划在{PHASE_LABEL[def.phase]}实现</div>
        <p>
          当前 RGCS 原生分析先交付一期 8 个主力工具；本工具的能力口径与黄金对标已登记在
          <code>docs/NATIVE-ANALYSIS.md</code>。
        </p>
        {#if def.phase === 3 && def.id === 'ai_log_analyzer'}
          <p>届时复用站内 AI（AI 设置里的模型/端点），不在浏览器保存 API Key；已有的站内 AI 抽屉可先用。</p>
        {/if}
      </div>
    {/if}
  {:else}
    <div class="atv-soon">未知工具：{tool}</div>
  {/if}
</div>

<style>
  .atv {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: #080d13;
  }
  .atv-head {
    flex: 0 0 auto;
    padding: 6px 9px 5px;
    border-bottom: 1px solid #101a24;
  }
  .atv-title {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
  }
  .atv-name {
    color: #e6eef7;
    font-size: 13px;
    font-weight: 600;
  }
  .atv-en {
    color: #5d7486;
    font-size: 10px;
  }
  .tag {
    font-size: 9px;
    color: #6fa8d8;
    background: #0e1d2b;
    border: 1px solid #1e3a52;
    border-radius: 3px;
    padding: 0 4px;
  }
  .tag.phase {
    color: #9c8253;
    background: #1a1307;
    border-color: #38290f;
  }
  .atv-sum {
    color: #8ea4b5;
    font-size: 11px;
    line-height: 1.55;
    margin-top: 3px;
  }
  .atv-soon {
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    gap: 8px;
    color: #8ea4b5;
    padding: 20px;
    text-align: center;
    overflow: auto;
  }
  .soon-title {
    color: #ffb020;
    font-size: 14px;
  }
  .atv-soon p {
    max-width: 560px;
    margin: 0;
    line-height: 1.7;
    font-size: 11px;
  }
  .atv-soon code {
    color: #9fd0ff;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 0 4px;
  }
</style>
