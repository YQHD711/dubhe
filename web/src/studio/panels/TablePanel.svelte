<script lang="ts">
  /**
   * 数值表面板。
   * 这里没有做占位：TelemetryPanel 已经存在并且是 5 Hz 的低频面板（PITFALLS F2 允许走响应式），
   * 直接包进来比留个空壳更有用。S5 要做的"Table"如果要更通用的列配置，再在它上面演进。
   */
  import TelemetryPanel from '../../panels/TelemetryPanel.svelte';
  // 这个面板不读 config，所以刻意不声明 $props()：外壳传进来的 config/panelId 会被忽略。
  // （声明了再 void 掉会触发 svelte 的 state_referenced_locally 警告，得不偿失。）
</script>

<div class="wrap">
  <TelemetryPanel />
</div>

<style>
  .wrap {
    height: 100%;
    overflow: auto;
    padding: 0 10px;
  }
</style>
