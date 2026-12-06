<script lang="ts">
  /**
   * HUD 面板。内部还是原来那个 render/hud.ts，一行没改——面板化只是换了挂载点。
   * 高频路径不经过 Svelte：canvas 自绘，每帧直接读 state/telemetry 的 Float32Array。
   */
  import { onMount } from 'svelte';
  import { createHud } from '../../render/hud';
  import { registerPanelFps } from '../fpsBus';
  import type { PanelProps } from '../registry';

  let { panelId }: PanelProps = $props();
  let el: HTMLCanvasElement | undefined = $state();

  onMount(() => {
    if (el === undefined) return;
    const hud = createHud(el);
    hud.start();
    const unregister = registerPanelFps(panelId, () => hud.fps);
    return () => {
      unregister();
      hud.stop();
    };
  });
</script>

<canvas bind:this={el}></canvas>

<style>
  canvas {
    display: block;
    width: 100%;
    height: 100%;
  }
</style>
