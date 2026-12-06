<script lang="ts">
  /**
   * 参数面板（S5，契约 proto/params.md）。
   *
   * 三条性能约束决定了实现形态：
   *   1. **5855 行不许有 5855 个 DOM 节点**：固定行高虚拟化，只渲染可见的十几行；
   *   2. **搜索在服务端**（§3 规则 5）：本地不发全量过滤请求，输入框 debounce 200 ms 后发 params.search；
   *   3. **元数据懒渲染**：documentation 是 2.42 MB 里的大头，只在这一行被选中时才渲染。
   *
   * **可写**（阶段 2）：点值就地编辑，回车提交。写入是串行的（proto/params.md §6）——
   * 上一条没回执时新请求会被服务端拒绝，所以这里先挡一道并给一句人话。
   *
   * 飞控会按 Range/Increment **取整**，所以 ack 回来的是飞控实际接受的值，
   * 可能和我们写的不同；界面上要显示那个值，不能拿我们的输入当结果。
   */
  import { onMount } from 'svelte';
  import {
    acquireParams,
    currentRows,
    isWriteBusy,
    submitWrite,
    writeStateOf,
    formatValue,
    isSearchActive,
    paramsState,
    requestSearch,
    type ParamEntry
  } from '../paramsFeed';
  // 这个面板不读 config/panelId（数据在 paramsFeed 单例里），不声明 $props()。
  // 与 TablePanel / RawPanel 同一处理，注册表里对组件类型做了一次断言。

  const ROW_H = 22;
  const OVERSCAN = 8;

  let listEl: HTMLDivElement | undefined = $state();
  let scrollTop = $state(0);
  let viewportH = $state(400);

  // 过滤开关（低频，用户操作才变）
  let onlyWithValue = $state(false);
  /**
   * 是否显示高级/开发级参数（对应 MP 的 Ctrl+F）。
   *
   * 默认**只显示 Standard**：5855 条里大部分是 Advanced/Dev，全列出来会把人淹了。
   * MP 也是这个设计——Ctrl+F 之前你只能看到常用的那部分。
   */
  let showAdvanced = $state(false);
  /** 当前过滤的分组（一级或二级都存这里，用 sub 区分） */
  let groupFilter = $state('');
  /** 非空表示 groupFilter 是二级分组名 */
  let subFilter = $state('');
  let keyword = $state('');

  // 行数据：每次刷新从 paramsFeed 取当前列表，再按开关过滤
  let rows = $state<ParamEntry[]>([]);
  /**
   * 两级分组树：一级按第一段（ATC/MOT），二级按前两段（ATC_RAT/ATC_ANG）。
   * 5855 条参数分到 156 个一级组，其中 ATC 一组就占 500 多条——
   * 一级列表能定位到"哪一类"，二级才能定位到"哪个子模块"。
   */
  let groups = $state<{ name: string; count: number; subs: { name: string; count: number }[] }[]>([]);
  /** 已展开的一级分组（折叠状态不放响应式，避免每次 refresh 重算） */
  let expanded = $state<Record<string, boolean>>({});
  let selected = $state<ParamEntry | null>(null);
  let readOnlyHint = $state('');

  // 统计（10 Hz 刷新）
  let stat = $state({
    stage: 'idle' as string,
    received: 0,
    total: 0,
    metaPages: 0,
    metaPageCount: 0,
    valuesChunks: 0,
    valuesChunkCount: 0,
    firstInteractiveMs: 0,
    allMetaMs: 0,
    searchMs: 0,
    searchPages: 0,
    rowCount: 0,
    withValueCount: 0
  });

  let refreshTimer = 0;
  /** rebuild 时顺手算出的"有值条数"，避免再遍历一遍 5855 条 */
  let totalWithValue = 0;

  function rebuild(): void {
    const all = currentRows();
    const out: ParamEntry[] = [];
    // 原生 Map：这是每次刷新重建的临时聚合表，不需要任何响应式语义
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const groupMap = new Map<string, { count: number; withValue: number; subs: Map<string, number> }>();
    let withValue = 0;

    for (let i = 0; i < all.length; i++) {
      const e = all[i];
      if (e === undefined) continue;
      const hasVal = e.value !== null;
      if (hasVal) withValue++;
      // 分组统计要基于未过滤的全集，否则点了分组之后其他组会消失
      let g = groupMap.get(e.group);
      if (g === undefined) {
        g = { count: 0, withValue: 0, subs: new Map() };
        groupMap.set(e.group, g);
      }
      g.count++;
      if (hasVal) g.withValue++;
      g.subs.set(e.sub, (g.subs.get(e.sub) ?? 0) + 1);

      if (onlyWithValue && !hasVal) continue;
      if (groupFilter !== '' && e.group !== groupFilter) continue;
      if (subFilter !== '' && e.sub !== subFilter) continue;
      // 高级参数过滤：只认 'Standard' 与缺省；Advanced / Dev / Mandatory 都藏起来
      if (!showAdvanced) {
        const u = e.meta?.user;
        if (u !== undefined && u !== 'Standard') continue;
      }
      out.push(e);
    }

    rows = out;
    totalWithValue = withValue;
    const gs = Array.from(groupMap.entries())
      .map(([name, v]) => ({
        name,
        count: v.count,
        subs: Array.from(v.subs.entries())
          .map(([s, c]) => ({ name: s, count: c }))
          .sort((a, b) => b.count - a.count)
      }))
      .sort((a, b) => b.count - a.count);
    groups = gs;
  }

  /** 点二级分组：同时定住父组，避免别的组同名子模块混进来 */
  function pickSub(parent: string, sub: string): void {
    const same = groupFilter === parent && subFilter === sub;
    groupFilter = same ? '' : parent;
    subFilter = same ? '' : sub;
    rebuild();
  }

  function refresh(): void {
    const s = paramsState;
    stat = {
      stage: s.stage,
      received: s.received,
      total: s.total,
      metaPages: s.metaPages,
      metaPageCount: s.metaPageCount,
      valuesChunks: s.valuesChunks,
      valuesChunkCount: s.valuesChunkCount,
      firstInteractiveMs: s.firstMetaAt > 0 && s.requestAt > 0 ? Math.round(s.firstMetaAt - s.requestAt) : 0,
      allMetaMs: s.lastMetaAt > 0 && s.requestAt > 0 ? Math.round(s.lastMetaAt - s.requestAt) : 0,
      searchMs: s.searchDoneAt > 0 && s.searchStartedAt > 0 ? +(s.searchDoneAt - s.searchStartedAt).toFixed(1) : 0,
      searchPages: s.searchPages,
      rowCount: 0,
      withValueCount: 0
    };
    rebuild();
    stat = { ...stat, rowCount: rows.length, withValueCount: totalWithValue };
  }

  onMount(() => {
    const release = acquireParams();
    // Ctrl+F（macOS 上 Cmd+F）切高级参数，与 MP 一致。
    // preventDefault 是必要的：否则浏览器打开自己的查找框。
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        showAdvanced = !showAdvanced;
        refresh();
      }
    };
    window.addEventListener('keydown', onKey);
    refreshTimer = window.setInterval(refresh, 100);
    refresh();

    let ro: ResizeObserver | null = null;
    if (listEl !== undefined && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        viewportH = listEl?.clientHeight ?? 400;
      });
      ro.observe(listEl);
      viewportH = listEl.clientHeight;
    }
    return () => {
      window.removeEventListener('keydown', onKey);
      window.clearInterval(refreshTimer);
      ro?.disconnect();
      release();
    };
  });

  // ---- 搜索：debounce 200 ms，走服务端 ----
  let debounceTimer = 0;
  function onKeyword(v: string): void {
    keyword = v;
    window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      if (v.trim() === '') {
        requestSearch('');
        refresh();
        return;
      }
      requestSearch(v, 200);
      // 服务端 1 ms 就回，但要等它真正到（下一轮宏任务）再重建一次，
      // 不能等 100 ms 的定时器 —— 那会把"搜索响应"变成 100 ms 起步。
      window.setTimeout(refresh, 0);
      window.setTimeout(refresh, 20);
    }, 200);
  }

  function pickGroup(g: string): void {
    const same = groupFilter === g && subFilter === '';
    groupFilter = same ? '' : g;
    subFilter = '';
    rebuild();
    rebuild();
  }

  function toggleOnlyValue(): void {
    onlyWithValue = !onlyWithValue;
    rebuild();
  }

  /** 阶段 1 只读：不请求写入，只给一句明确的话 */
  /** 进入编辑态时自动聚焦（不用 autofocus：Svelte 会报 a11y 警告） */
  function focusOnMount(node: HTMLInputElement): { destroy(): void } {
    node.focus();
    node.select();
    return { destroy() {} };
  }

  /** 正在编辑的参数名（null = 没在编辑） */
  let editing: string | null = $state(null);
  let editText = $state('');

  /** 点值进入编辑态；回车提交，Esc 取消。 */
  function beginEdit(e: ParamEntry): void {
    if (readOnlyHint !== '') readOnlyHint = '';
    editing = e.name;
    editText = e.value === null ? '' : String(e.value);
  }

  function commitEdit(): void {
    const name = editing;
    if (name === null) return;
    const val = Number(editText);
    if (!Number.isFinite(val)) {
      readOnlyHint = '不是合法数字';
      return;
    }
    readOnlyHint = '';
    submitWrite(name, val);
    editing = null;
  }

  /** 写入状态的简短文字（只在 related 参数上显示） */
  function writeHint(name: string): string {
    const w = writeStateOf(name);
    if (w === undefined) return '';
    if (w.phase === 'sending') return '写入中…';
    if (w.phase === 'failed') return '失败：' + w.error;
    if (w.phase === 'done') return '已写入 ' + (w.value ?? '') + ' · ' + Math.round(w.elapsedMs) + 'ms';
    return '';
  }

  const startIndex = $derived(Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN));
  const endIndex = $derived(Math.min(rows.length, Math.ceil((scrollTop + viewportH) / ROW_H) + OVERSCAN));
  const visible = $derived(rows.slice(startIndex, endIndex));

  function onScroll(): void {
    if (listEl === undefined) return;
    scrollTop = listEl.scrollTop;
    viewportH = listEl.clientHeight;
  }

  function progressText(): string {
    if (stat.stage === 'idle') return '未开始（这条链路没有飞控可拉参数）';
    const total = stat.total > 0 ? String(stat.total) : '未知';
    return stat.stage + ' · ' + stat.received + ' / ' + total;
  }
</script>

<div class="params">
  <div class="tools">
    <input
      class="kw"
      type="search"
      placeholder="服务端搜索（如 ATC_RAT / BATT_）"
      value={keyword}
      oninput={(e) => onKeyword((e.currentTarget as HTMLInputElement).value)}
    />
    <button class="tb" class:on={onlyWithValue} onclick={toggleOnlyValue}>只显示有值</button>
    <button
      class="tb"
      class:on={showAdvanced}
      title="显示高级/开发级参数（快捷键 Ctrl+F，与 Mission Planner 一致）"
      onclick={() => {
        showAdvanced = !showAdvanced;
        refresh();
      }}
    >
      {showAdvanced ? '高级参数：显示中' : '高级参数：隐藏'}
    </button>
    {#if isSearchActive()}
      <span class="tag">搜索结果{stat.searchPages > 1 ? '（共 ' + stat.searchPages + ' 页）' : ''}</span>
      <button
        class="tb"
        onclick={() => {
          onKeyword('');
        }}
      >
        清除
      </button>
    {/if}
    {#if groupFilter !== ''}
      <span class="tag">分组 {groupFilter}</span>
      <button class="tb" onclick={() => pickGroup(groupFilter)}>清除分组</button>
    {/if}
    <span class="grow"></span>
    <span class="stat" class:warn={readOnlyHint !== ''}>{readOnlyHint || '阶段 1 只读'}</span>
  </div>

  <div class="stats">
    <span class:ok={stat.stage === 'done'}>{progressText()}</span>
    <span>元数据 {stat.metaPages}/{stat.metaPageCount || 0} 页</span>
    <span>值 {stat.valuesChunks}/{stat.valuesChunkCount || 0} 帧</span>
    <span>首屏可交互 <b>{stat.firstInteractiveMs} ms</b></span>
    <span>全部 meta <b>{stat.allMetaMs} ms</b></span>
    <span>搜索 <b>{stat.searchMs} ms</b></span>
    <span>行 <b>{stat.rowCount}</b>（有值 {stat.withValueCount}）</span>
    <span class="dim">DOM {visible.length} 行</span>
  </div>

  <div class="body">
    <div class="groups">
      <div class="gh">分组（{groups.length}）</div>
      {#each groups as g (g.name)}
        <!-- 一级：点名字过滤整组，点箭头展开子模块 -->
        <div class="grow1">
          <button class="gitem" class:on={groupFilter === g.name && subFilter === ''} onclick={() => pickGroup(g.name)}>
            <span class="gn">{g.name}</span>
            <span class="gc">{g.count}</span>
          </button>
          {#if g.subs.length > 1}
            <button
              class="gexp"
              title={expanded[g.name] ? '收起子模块' : '展开子模块'}
              onclick={() => (expanded = { ...expanded, [g.name]: !expanded[g.name] })}
            >
              {expanded[g.name] ? '▾' : '▸'}
            </button>
          {/if}
        </div>
        {#if expanded[g.name] && g.subs.length > 1}
          {#each g.subs as s (s.name)}
            <button
              class="gitem sub"
              class:on={groupFilter === g.name && subFilter === s.name}
              onclick={() => pickSub(g.name, s.name)}
            >
              <span class="gn">{s.name}</span>
              <span class="gc">{s.count}</span>
            </button>
          {/each}
        {/if}
      {/each}
    </div>

    <div class="table">
      {#if isWriteBusy() || readOnlyHint !== ''}
        <div class="wline">
          {#if isWriteBusy()}参数写入是串行的，正在等飞控回执…{/if}
          {#if readOnlyHint !== ''}<span class="err">{readOnlyHint}</span>{/if}
        </div>
      {/if}
      <div class="thead">
        <span class="c-name">参数名</span>
        <span class="c-val">值</span>
        <span class="c-unit">单位</span>
        <span class="c-human">人类名</span>
      </div>
      <div class="list" bind:this={listEl} onscroll={onScroll}>
        {#if rows.length === 0}
          <div class="empty">
            {#if stat.stage === 'idle' || stat.stage === 'fetching'}
              正在拉取参数…（回放模式下没有飞控可拉，会一直停在 fetching）
            {:else if isSearchActive()}
              没有匹配「{paramsState.searchQuery}」的参数
            {:else}
              没有参数
            {/if}
          </div>
        {:else}
          <div style="height:{startIndex * ROW_H}px"></div>
          {#each visible as e (e.name)}
            <div class="row" class:sel={selected?.name === e.name} style="height:{ROW_H}px">
              <button class="c-name" onclick={() => (selected = e)}>{e.name}</button>
              {#if editing === e.name}
                <input
                  class="c-val edit"
                  bind:value={editText}
                  use:focusOnMount
                  onblur={commitEdit}
                  onkeydown={(ev) => {
                    if (ev.key === 'Enter') commitEdit();
                    if (ev.key === 'Escape') editing = null;
                  }}
                />
              {:else}
                <button
                  class="c-val"
                  class:warn={writeStateOf(e.name)?.phase === 'failed'}
                  class:ok={writeStateOf(e.name)?.phase === 'done'}
                  title={writeHint(e.name) || '点一下就地编辑，回车提交'}
                  onclick={() => beginEdit(e)}
                >
                  {formatValue(e)}
                </button>
              {/if}
              <span class="c-unit">{e.meta?.units ?? ''}</span>
              <span class="c-human">
                {e.meta?.human_name ?? (stat.stage === 'done' ? '该固件无此参数' : '元数据加载中…')}
              </span>
            </div>
          {/each}
          <div style="height:{Math.max(0, (rows.length - endIndex) * ROW_H)}px"></div>
        {/if}
      </div>
    </div>
  </div>

  {#if selected !== null}
    <div class="detail">
      <div class="dhead">
        <b>{selected.name}</b>
        <span>{selected.meta?.human_name ?? ''}</span>
        <span class="grow"></span>
        <button class="tb" onclick={() => (selected = null)}>关闭</button>
      </div>
      <div class="dbody">
        <div class="kv"><span>当前值</span><b>{formatValue(selected)}</b></div>
        <div class="kv"><span>单位</span><b>{selected.meta?.units || '—'}</b></div>
        <div class="kv">
          <span>范围</span><b>{selected.meta?.range ? selected.meta.range[0] + ' … ' + selected.meta.range[1] : '—'}</b>
        </div>
        <div class="kv"><span>步进</span><b>{selected.meta?.increment ?? '—'}</b></div>
        <div class="kv"><span>用户级别</span><b>{selected.meta?.user ?? '—'}</b></div>
        {#if selected.meta?.values && selected.meta.values.length > 0}
          <div class="kv">
            <span>枚举</span><b>{selected.meta.values.map((v) => v.value + '=' + v.text).join(' / ')}</b>
          </div>
        {/if}
        {#if selected.meta?.bitmask && selected.meta.bitmask.length > 0}
          <div class="kv">
            <span>位掩码</span><b>{selected.meta.bitmask.map((b) => 'bit' + b.bit + '=' + b.text).join(' / ')}</b>
          </div>
        {/if}
        <!-- documentation 只在这一行被选中时才渲染：2.42 MB 里大头就是它 -->
        <div class="doc">{selected.meta?.documentation ?? '（元数据里没有说明）'}</div>
      </div>
    </div>
  {/if}
</div>

<style>
  .params {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    font-size: 11px;
  }
  .tools {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 3px 5px;
    border-bottom: 1px solid #101a24;
    flex-wrap: wrap;
    flex: 0 0 auto;
  }
  .kw {
    font: inherit;
    font-size: 11px;
    color: #c9d7e2;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 6px;
    width: 250px;
  }
  .tb {
    font: inherit;
    font-size: 10px;
    color: #8ea4b5;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 7px;
    cursor: pointer;
  }
  .tb.on {
    color: #06090d;
    background: #35d07f;
    border-color: #35d07f;
  }
  .tag {
    color: #ffb020;
    border: 1px solid #4a3a12;
    border-radius: 3px;
    padding: 0 5px;
    font-size: 10px;
  }
  .grow {
    flex: 1 1 auto;
  }
  .stat {
    color: #5d7486;
    font-size: 10px;
    white-space: nowrap;
  }
  .stat.warn {
    color: #ffb020;
  }
  .stats {
    display: flex;
    gap: 12px;
    padding: 2px 6px;
    color: #5d7486;
    font-size: 10px;
    border-bottom: 1px solid #101a24;
    overflow-x: auto;
    white-space: nowrap;
    flex: 0 0 auto;
  }
  .stats b {
    color: #c9d7e2;
  }
  .stats .ok {
    color: #35d07f;
  }
  .stats .dim {
    color: #3f5567;
  }
  .body {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
  }
  .groups {
    width: 108px;
    flex: 0 0 auto;
    border-right: 1px solid #101a24;
    overflow-y: auto;
    padding: 2px 0;
  }
  .gh {
    color: #4d6373;
    font-size: 10px;
    padding: 2px 6px;
  }
  .grow1 {
    display: flex;
    align-items: stretch;
  }
  .grow1 .gitem {
    flex: 1;
    min-width: 0;
  }
  .gexp {
    width: 1.2rem;
    background: none;
    border: none;
    color: #5d7486;
    cursor: pointer;
    font-size: 10px;
    padding: 0;
  }
  .gexp:hover {
    color: #8aa4bb;
  }
  .gitem.sub {
    padding-left: 1.4rem;
    font-size: 10px;
  }

  .gitem {
    display: flex;
    justify-content: space-between;
    width: 100%;
    font: inherit;
    font-size: 10px;
    color: #8ea4b5;
    background: transparent;
    border: none;
    padding: 1px 6px;
    cursor: pointer;
    text-align: left;
  }
  .gitem:hover {
    background: #0d1822;
  }
  .gitem.on {
    background: #10202c;
    color: #35d07f;
  }
  .gc {
    color: #4d6373;
  }
  .table {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .thead {
    display: grid;
    grid-template-columns: 200px 90px 46px 1fr;
    gap: 6px;
    padding: 2px 6px;
    color: #4d6373;
    font-size: 10px;
    border-bottom: 1px solid #101a24;
    flex: 0 0 auto;
  }
  .list {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    contain: strict;
  }
  .row {
    display: grid;
    grid-template-columns: 200px 90px 46px 1fr;
    gap: 6px;
    align-items: center;
    padding: 0 6px;
    border-bottom: 1px solid #0d161e;
  }
  .row:hover {
    background: #0d1822;
  }
  .row.sel {
    background: #10202c;
  }
  .c-name {
    font: inherit;
    font-size: 11px;
    color: #79c0ff;
    background: none;
    border: none;
    padding: 0;
    text-align: left;
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .c-name:hover {
    color: #35d07f;
  }
  .c-val.warn {
    color: #ff9b9b;
  }
  .c-val.ok {
    color: #8ee9b0;
  }
  .c-val.edit {
    width: 100%;
    padding: 0 4px;
    background: #0a1218;
    color: #cfe3f5;
    border: 1px solid #2b3d4f;
    border-radius: 2px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
  }
  .wline {
    padding: 3px 8px;
    font-size: 11px;
    color: #ffb020;
    background: #2a2113;
    border-bottom: 1px solid #4a3a1d;
  }
  .wline .err {
    color: #ff9b9b;
    margin-left: 8px;
  }

  .c-val {
    font: inherit;
    font-size: 11px;
    color: #8ea4b5;
    background: none;
    border: none;
    padding: 0;
    text-align: right;
    cursor: not-allowed;
    font-variant-numeric: tabular-nums;
  }
  .c-unit {
    color: #4d6373;
    font-size: 10px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .c-human {
    color: #5d7486;
    font-size: 10px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .empty {
    padding: 12px;
    color: #4d6373;
  }
  .detail {
    flex: 0 0 34%;
    min-height: 90px;
    display: flex;
    flex-direction: column;
    border-top: 1px solid #1b2a36;
    background: #070d13;
  }
  .dhead {
    display: flex;
    gap: 10px;
    align-items: center;
    padding: 2px 6px;
    color: #5d7486;
    font-size: 10px;
    border-bottom: 1px solid #101a24;
  }
  .dhead b {
    color: #79c0ff;
  }
  .dbody {
    flex: 1 1 auto;
    overflow: auto;
    padding: 4px 8px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .kv {
    display: flex;
    gap: 8px;
    font-size: 10px;
  }
  .kv span {
    color: #4d6373;
    width: 70px;
    flex: 0 0 auto;
  }
  .kv b {
    color: #c9d7e2;
    font-weight: 400;
  }
  .doc {
    margin-top: 4px;
    color: #8ea4b5;
    font-size: 10px;
    line-height: 1.5;
    white-space: pre-wrap;
  }
</style>
