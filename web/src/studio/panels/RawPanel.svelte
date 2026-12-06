<script lang="ts">
  /** Raw Messages 占位（S3 实现）。 */
  import type { PanelProps } from '../registry';
  let { config }: PanelProps = $props();
  const paused = $derived(config.paused === true);
</script>

<div class="placeholder">
  <strong>未实现</strong>
  <span>原始消息流面板（docs/STUDIO.md §6 的 S3）</span>
  <span class="dim">状态：{paused ? '暂停' : '跟随'} · 低频面板，允许走响应式</span>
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
