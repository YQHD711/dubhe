<script lang="ts">
  /**
   * 面板外壳：标题栏 + 主体。
   *
   * 严格分工：外壳只处理"布局相关"的东西（标题、fps 读数、编辑按钮），
   * **不碰任何遥测数据**。面板本体自己决定要不要读 Float32Array、要不要走 rAF。
   */
  import { onMount } from 'svelte';
  import type { PanelNode } from './types';
  import { aliasOf, getPanel, PANELS, PANEL_GROUPS, type PanelSpec } from './registry';
  import { readPanelFps } from './fpsBus';
  import HudConfigMenu from './panels/HudConfigMenu.svelte';

  export interface PanelActions {
    split(id: string, direction: 'row' | 'column'): void;
    close(id: string): void;
    changeType(id: string, type: string): void;
    changeConfig(id: string, patch: Record<string, unknown>): void;
    /** 布局被就地改过（目前只有拖分隔条）：通知外壳落盘 */
    changed(): void;
  }

  let { node, editing, actions }: { node: PanelNode; editing: boolean; actions: PanelActions } = $props();

  /** HUD 配置浮层是否展开（只在编辑模式出现） */
  let hudMenuOpen = $state(false);

  const spec = $derived(getPanel(node.type));
  /** 这个类型是不是已废弃、被别名接住的（旧存档会走到这里） */
  const aliasedTo = $derived(aliasOf(node.type));

  /**
   * 合并 defaultConfig 与 node.config，**并处理 `def-*` 面板的冲突**。
   *
   * 背景：`def-rtl` 这类面板靠 defaultConfig 指定子定义（`{def:'rtl'}`）。
   * 但 PanelEditor 内部还有一个能写 `config.def` 的下拉，用户点了之后
   * `node.config.def` 会变成别的值，而 `node.type` 仍是 `def-rtl`——
   * 于是面板头部显示"返航行为"、内部却渲染"消息流速率"。
   *
   * 修法：**type 是 `def-xxx` 时，def 一律由 type 推导**，`node.config` 里的同名键被忽略。
   * 这样即使旧布局里存了脏值，显示也永远与类型一致。
   */
  function mergedConfig(s: PanelSpec, n: PanelNode): Record<string, unknown> {
    const merged = { ...s.defaultConfig, ...n.config };
    if (n.type.startsWith('def-')) {
      merged.def = n.type.slice(4);
    }
    return merged;
  }
  const title = $derived(spec?.title ?? node.type);

  // 5 Hz 读一次 fps：这是低频读数字，不是把高频数据塞进响应式
  let fps = $state<number | null>(null);
  onMount(() => {
    const timer = window.setInterval(() => {
      fps = spec?.highFrequency === true ? Math.round(readPanelFps(node.id) ?? 0) : null;
    }, 200);
    return () => window.clearInterval(timer);
  });

  const providerChoices = [
    { id: 'amap-road', label: '高德路网 (GCJ-02)' },
    { id: 'amap-sat', label: '高德卫星 (GCJ-02)' },
    { id: 'osm-de', label: 'OSM (WGS84)' },
    { id: 'osm-fr-hot', label: 'OSM HOT (WGS84)' },
    { id: 'esri-world-imagery', label: 'Esri 影像 (WGS84)' }
  ];
</script>

<section class="frame">
  <header class="head">
    <span class="title">{title}</span>
    {#if spec?.placeholder}
      <span class="tag">未实现</span>
    {/if}
    {#if aliasedTo !== undefined}
      <!--
        旧布局里存的是已废弃的类型名。**不能只静默接住**——
        用户会疑惑「我的调参面板怎么变成 PID 调参了」，
        而且下次保存布局时类型会被顺手改掉，得有解释。
      -->
      <span class="tag merged" title="这个面板已并入「{spec?.title ?? aliasedTo}」，你的布局会自动换成新面板">
        已合并
      </span>
    {/if}
    {#if spec?.highFrequency}
      <span class="fps">{fps === null ? '—' : fps} fps</span>
    {/if}

    <span class="grow"></span>

    {#if node.type === 'map'}
      <!-- 与地图面板自己的图源下拉重复；窄屏下这句会挤掉标题，直接藏起来 -->
      <select
        class="mini prov"
        title="图源 / 坐标系"
        value={typeof node.config.provider === 'string' ? node.config.provider : 'amap-road'}
        onchange={(e) => actions.changeConfig(node.id, { provider: (e.currentTarget as HTMLSelectElement).value })}
      >
        {#each providerChoices as c (c.id)}
          <option value={c.id}>{c.label}</option>
        {/each}
      </select>
    {/if}

    {#if editing}
      {#if node.type === 'hud'}
        <!-- HUD 的显示开关：齿轮在编辑模式才出现，飞行时不该有东西能弹出来 -->
        <button class="ic" title="HUD 显示设置" onclick={() => (hudMenuOpen = !hudMenuOpen)}>⚙</button>
      {/if}
      <select
        class="mini"
        title="换面板类型"
        value={node.type}
        onchange={(e) => actions.changeType(node.id, (e.currentTarget as HTMLSelectElement).value)}
      >
        <!-- 按功能区分组：24 个面板平铺在一个下拉里没人找得到 -->
        {#each PANEL_GROUPS as g (g)}
          {@const items = PANELS.filter((p) => p.group === g)}
          {#if items.length > 0}
            <optgroup label={g}>
              {#each items as p (p.type)}
                <option value={p.type}>{p.title}</option>
              {/each}
            </optgroup>
          {/if}
        {/each}
      </select>
      <button class="ic" title="左右拆分" onclick={() => actions.split(node.id, 'row')}>◫</button>
      <button class="ic" title="上下拆分" onclick={() => actions.split(node.id, 'column')}>⊟</button>
      <button class="ic danger" title="关闭面板" onclick={() => actions.close(node.id)}>×</button>
    {/if}

    {#if editing && node.type === 'hud' && hudMenuOpen}
      <HudConfigMenu
        config={node.config}
        update={(patch) => actions.changeConfig(node.id, patch)}
        close={() => (hudMenuOpen = false)}
      />
    {/if}
  </header>

  <div class="body">
    {#if spec === undefined}
      <div class="unknown">这个面板不可用（可能是旧版本留下的），请用标题栏的菜单换一个面板</div>
    {:else}
      {@const Comp = spec.component}
      <!--
        **必须合并 defaultConfig**：布局里存的是 node.config，新建面板时通常是空的。
        不合并的话，"def-failsafe" 这类靠 defaultConfig 指定子定义的注册项
        会把 undefined 传给面板，面板只能退回第一个定义（实测：失效保护显示成了空速计）。
      -->
      <Comp
        config={mergedConfig(spec, node)}
        {editing}
        panelId={node.id}
        panelType={node.type}
        updateConfig={(patch) => actions.changeConfig(node.id, patch)}
      />
    {/if}
  </div>
</section>

<style>
  .frame {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
    min-height: 0;
    background: #0a1017;
    border: 1px solid #16232e;
    border-radius: 3px;
    overflow: hidden;
  }
  /* 标题栏统一按手机给尺寸：34px 高、13px 字、左右各 10px。
     原来的 22px/11px 是按桌面鼠标密度定的，手指点不到、也读不清。 */
  .head {
    position: relative;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    background: #0d1720;
    border-bottom: 1px solid #16232e;
    font-size: 13px;
    color: #8ea4b5;
    flex: 0 0 auto;
    min-height: 34px;
  }
  .title {
    font-weight: 600;
    color: #c9d7e2;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tag.merged {
    background: #2a2113;
    color: #d9a441;
    border-color: #4a3a1d;
  }
  .tag {
    color: #ffb020;
    border: 1px solid #4a3a12;
    border-radius: 3px;
    padding: 1px 5px;
    font-size: 10px;
  }
  .fps {
    color: #35d07f;
    font-variant-numeric: tabular-nums;
  }
  .grow {
    flex: 1 1 auto;
  }
  .mini {
    font: inherit;
    font-size: 10px;
    color: #8ea4b5;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 0 2px;
    max-width: 120px;
  }
  .ic {
    font: inherit;
    font-size: 12px;
    line-height: 1;
    color: #8ea4b5;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 5px;
    cursor: pointer;
  }
  .ic:hover {
    color: #35d07f;
    border-color: #35d07f;
  }
  .ic.danger:hover {
    color: #ff6b6b;
    border-color: #ff6b6b;
  }
  .body {
    flex: 1 1 auto;
    min-height: 0;
    position: relative;
  }
  .unknown {
    padding: 12px;
    color: #ff6b6b;
    font-size: 12px;
  }
  /* ---- 窄屏（横屏手机）----
     标题栏 22 px + 11 px 字在 480 px 高的可用区里占掉一成，太贵；
     压到 18 px / 10 px，同时把 fps 读数藏起来（它只在调性能时有用）。 */
  @media (max-width: 1100px), (max-height: 700px) {
    .head {
      min-height: 18px;
      padding: 1px 5px;
      font-size: 10px;
      gap: 4px;
    }
    .fps {
      display: none;
    }
    .prov {
      display: none;
    }
    .mini {
      max-width: 84px;
    }
    .ic {
      font-size: 11px;
      padding: 1px 4px;
    }
  }
</style>
