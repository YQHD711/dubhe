<script lang="ts">
  /** 极简 JSON 树：对象/数组可折叠，叶子节点等宽显示。用于 raw 面板的 fields 详情。 */
  import { untrack } from 'svelte';
  import Self from './JsonTree.svelte';

  let { value, depth = 0, keyName = '' }: { value: unknown; depth?: number; keyName?: string } = $props();

  const isContainer = $derived(value !== null && typeof value === 'object');
  // 默认展开前两层：MAVLink 消息基本是平的，再深就是嵌套数组了。
  // depth 在组件生命周期内不变，所以只读初始值（untrack 明确表达这个意图）。
  let open = $state(untrack(() => depth < 2));

  const entries = $derived(isContainer ? Object.entries(value as Record<string, unknown>) : []);
  const summary = $derived(
    isContainer ? (Array.isArray(value) ? '[' + entries.length + ']' : '{' + entries.length + '}') : ''
  );
</script>

{#if isContainer}
  <div class="node">
    <button class="toggle" onclick={() => (open = !open)}>
      <span class="arrow">{open ? '▾' : '▸'}</span>{#if keyName}<span class="key">{keyName}</span>{/if}<span
        class="sum"
      >
        {summary}
      </span>
    </button>
    {#if open}
      <div class="children">
        {#each entries as [k, v] (k)}
          <Self value={v} depth={depth + 1} keyName={k} />
        {/each}
      </div>
    {/if}
  </div>
{:else}
  <div class="leaf">
    {#if keyName}<span class="key">{keyName}</span><span class="colon">:</span>{/if}<span
      class="val"
      class:num={typeof value === 'number'}
    >
      {value === null ? 'null' : typeof value === 'string' ? JSON.stringify(value) : String(value)}
    </span>
  </div>
{/if}

<style>
  .node,
  .leaf {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    line-height: 16px;
  }
  .children {
    padding-left: 12px;
    border-left: 1px solid #16232e;
    margin-left: 5px;
  }
  .toggle {
    font: inherit;
    background: none;
    border: none;
    padding: 0;
    cursor: pointer;
    color: #8ea4b5;
    text-align: left;
    display: inline-flex;
    gap: 3px;
  }
  .toggle:hover .key {
    color: #35d07f;
  }
  .arrow {
    color: #4d6373;
    width: 9px;
  }
  .sum {
    color: #4d6373;
  }
  .leaf {
    display: flex;
    gap: 0;
    padding-left: 12px;
  }
  .key {
    color: #79c0ff;
  }
  .colon {
    color: #4d6373;
    margin-right: 4px;
  }
  .val {
    color: #c9d7e2;
    word-break: break-all;
  }
  .val.num {
    color: #ffb020;
  }
</style>
