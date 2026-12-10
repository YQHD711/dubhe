<script lang="ts">
  /**
   * 布局树渲染器（递归）。
   *
   * 只有两种节点：split 渲染成 flex 容器 + 分隔条，panel 渲染成面板外壳。
   * 分隔条拖动直接改 node.sizes（$state 深代理，改字段就会重排），不碰任何高频数据通路。
   *
   * 自引用：Svelte 5 移除了 <svelte:self>，改成普通地 import 自己。
   */
  import Self from './Layout.svelte';
  import PanelFrame from './PanelFrame.svelte';
  import type { PanelActions } from './PanelFrame.svelte';
  import type { LayoutNode } from './types';

  let { node, editing, actions }: { node: LayoutNode; editing: boolean; actions: PanelActions } = $props();

  let containerEl: HTMLDivElement | undefined = $state();

  /**
   * 按面板类型给最小高度。
   *
   * 统一 300 px 对「一行行读」的面板（参数表、日志）够用，但 HUD / 地图 / 曲线
   * 是**按形状看**的：300 px 高、390 px 宽会把它们压成一条扁缝 ——
   * HUD 的姿态球半径只剩 60 出头，地图还没铺开就撞到边。所以这几类单独给高。
   */
  function cellMinH(n: LayoutNode): string | undefined {
    if (n.kind !== 'panel') return undefined;
    switch (n.type) {
      case 'hud':
        // 接近正方形：姿态球 + 底部状态行都要位置
        return '460px';
      case 'map':
      case 'scene':
        return '400px';
      case 'plot':
      case 'spectrum':
        return '340px';
      default:
        return undefined;
    }
  }

  /**
   * 拖动分隔条：delta 换算成"占容器的比例"，只重分配相邻两格，总和保持不变。
   * 用 pointerdown 时的快照算，避免"边拖边读当前值"带来的累积误差。
   */
  function startDrag(ev: PointerEvent, index: number): void {
    if (node.kind !== 'split') return;
    const el = containerEl;
    if (el === undefined) return;
    ev.preventDefault();

    const split = node;
    const rect = el.getBoundingClientRect();
    const horizontal = split.direction === 'row';
    const total = horizontal ? rect.width : rect.height;
    if (total <= 0) return;

    const startPos = horizontal ? ev.clientX : ev.clientY;
    const a0 = split.sizes[index] ?? 0.5;
    const b0 = split.sizes[index + 1] ?? 0.5;
    const sum = a0 + b0;
    const MIN = 0.12;

    const move = (e: PointerEvent) => {
      const pos = horizontal ? e.clientX : e.clientY;
      const delta = (pos - startPos) / total;
      const nextA = Math.max(MIN, Math.min(sum - MIN, a0 + delta));
      split.sizes[index] = nextA;
      split.sizes[index + 1] = sum - nextA;
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      // 拖完才落盘一次：拖动过程中每帧写 localStorage 是没必要的 I/O
      actions.changed();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }
</script>

{#if node.kind === 'split'}
  <div
    class="split"
    class:vertical={node.direction !== 'row'}
    bind:this={containerEl}
    style:flex-direction={node.direction === 'row' ? 'row' : 'column'}
  >
    {#each node.children as child, i (child.id)}
      <div
        class="cell"
        style:flex="{node.sizes[i] ?? 1 / node.children.length} 1 0"
        style:min-height={cellMinH(child)}
      >
        <Self node={child} {editing} {actions} />
      </div>
      {#if i < node.children.length - 1}
        <div
          class="divider"
          class:vertical={node.direction !== 'row'}
          class:editing
          role="separator"
          onpointerdown={(e) => startDrag(e, i)}
        ></div>
      {/if}
    {/each}
  </div>
{:else}
  <PanelFrame {node} {editing} {actions} />
{/if}

<style>
  .split {
    display: flex;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
  }
  /*
    单列（= 本项目唯一的形态）允许纵向滚动，并给每块面板一个最小高度。
    没有这两条时，5 块面板在手机上各分 20% 高 —— 标题栏 + 两行就没了，
    也就是"挤"的真正来源。最小高度 300px 的依据：标题栏 34px + 6 行 13px 文本。
  */
  .split.vertical {
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
  }
  .split.vertical > .cell {
    min-height: 300px;
  }
  .cell {
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    display: flex;
  }
  .cell > :global(*) {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
  }
  /* 分隔条加宽到 10px：手机上 5px 抓不住，而它没有任何视觉信息，只是拖拽目标 */
  .divider {
    flex: 0 0 auto;
    width: 10px;
    cursor: col-resize;
    background: #0d1720;
    border-left: 1px solid #16232e;
    border-right: 1px solid #16232e;
    touch-action: none;
  }
  .divider.vertical {
    width: auto;
    height: 10px;
    cursor: row-resize;
    border-left: none;
    border-right: none;
    border-top: 1px solid #16232e;
    border-bottom: 1px solid #16232e;
  }
  .divider:hover,
  .divider.editing {
    background: #1b3346;
  }
</style>
