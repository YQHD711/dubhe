<script lang="ts">
  /**
   * 地图面板。渲染器仍是 render/map.ts（瓦片缓存 / GCJ-02 / 轨迹全在里面），
   * 这里只负责：按 config.provider 选图源、挂载、把 fps 报给外壳、生成验收用的合成航点。
   */
  import { onMount } from 'svelte';
  import { createMap, type MapHandle } from '../../render/map';
  import { registerPanelFps } from '../fpsBus';
  import { providerById, resolveProvider } from '../../lib/providers';
  import type { PanelProps } from '../registry';

  let { config, panelId }: PanelProps = $props();
  let el: HTMLCanvasElement | undefined = $state();
  let map: MapHandle | null = null;

  onMount(() => {
    if (el === undefined) return;
    const params = new URLSearchParams(location.search);
    const wanted = typeof config.provider === 'string' ? config.provider : null;
    const resolved = resolveProvider(wanted);
    const zParam = params.get('z');
    const z = zParam !== null && zParam !== '' ? Number(zParam) : Number.NaN;
    map = createMap(el, { provider: resolved.provider, initialZoom: Number.isFinite(z) ? z : 16 });
    map.start();
    const unregister = registerPanelFps(panelId, () => map?.fps ?? 0);

    // 航点：协议里还没有航点数据源，所以只在 ?mock=1 时造一批用于性能验收。
    // TODO(S5): 换成真实 MISSION_ITEM_INT 流。
    const wpParam = params.get('waypoints');
    const count = wpParam !== null ? Math.max(0, Math.floor(Number(wpParam))) : params.get('mock') === '1' ? 1200 : 0;
    if (count > 0) map.setWaypoints(syntheticWaypoints(count), count);

    return () => {
      unregister();
      map?.stop();
      map = null;
    };
  });

  // provider 变了（外壳里的下拉）就换图源；地图内部会保持地理位置不变
  $effect(() => {
    const wanted = typeof config.provider === 'string' ? config.provider : '';
    const next = providerById(wanted);
    if (next === undefined) return;
    if (map !== null && map.provider.id !== next.id) map.setProvider(next);
  });

  /**
   * 可复现的伪随机航点（LCG 固定种子）。
   * 范围刻意压到 0.012°（约 1.3 km）——正好铺满 z=16 的视口，
   * 这样"1000+ 航点"是真的一屏全在画，性能验收才有意义。
   */
  function syntheticWaypoints(count: number): Float32Array {
    const pts = new Float32Array(count * 2);
    let seed = 0x2545f491;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < count; i++) {
      pts[i * 2] = 39.9087 + (rnd() - 0.5) * 0.012;
      pts[i * 2 + 1] = 116.3975 + (rnd() - 0.5) * 0.012;
    }
    return pts;
  }
</script>

<canvas bind:this={el}></canvas>

<style>
  canvas {
    display: block;
    width: 100%;
    height: 100%;
    touch-action: none;
    cursor: grab;
  }
  canvas:active {
    cursor: grabbing;
  }
</style>
