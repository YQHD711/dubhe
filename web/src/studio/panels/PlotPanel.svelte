<script lang="ts">
  /**
   * Plot 占位（S2 实现）。
   * 类型已经在注册表里、highFrequency 已标 true，所以 S2 只要把这里换成真正的
   * Canvas2D 曲线渲染即可，布局/持久化/预设都不用动。
   */
  import type { PanelProps } from '../registry';
  let { config }: PanelProps = $props();
  const series = $derived(Array.isArray(config.series) ? (config.series as unknown[]).map(String) : []);
</script>

<div class="placeholder">
  <strong>未实现</strong>
  <span>时序曲线面板（docs/STUDIO.md §6 的 S2）</span>
  {#if series.length > 0}
    <span class="dim">已配置曲线：{series.join(' / ')}</span>
  {/if}
  <span class="dim">highFrequency = true，实现时必须在 rAF 里读 Float32Array</span>
</div>

<style>
  .placeholder {
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    color: #5d7486;
    font-size: 12px;
    text-align: center;
    padding: 12px;
  }
  strong {
    color: #ffb020;
    font-size: 15px;
    letter-spacing: 0.08em;
  }
  .dim {
    color: #3f5567;
  }
</style>
