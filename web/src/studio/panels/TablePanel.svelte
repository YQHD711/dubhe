<script lang="ts">
  /**
   * 数值表面板：包装 TelemetryPanel（5 Hz 低频面板，允许走响应式）。
   * 传入按 panelId 唯一的 rawFeed 消费者 id，同一布局开两块数值表也能各自订阅/卸载。
   */
  import TelemetryPanel from '../../panels/TelemetryPanel.svelte';
  let { panelId = 'table' }: { panelId?: string } = $props();
</script>

<div class="wrap">
  <TelemetryPanel wantId={'table:' + panelId} />
</div>

<style>
  .wrap {
    height: 100%;
    overflow: auto;
    padding: 0 10px;
  }
</style>
