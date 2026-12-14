<script lang="ts">
  /**
   * 低频（5 Hz）纯文本遥测面板。
   *
   * 这里**允许**用 Svelte 响应式：字段表只有 60 行，5 Hz 刷新，
   * 一秒钟 300 个字符串，v8 的短命对象池完全吃得下。
   * 关键在于**数据源**：读的是 state/telemetry 的预分配 snapshot 数组，
   * 不是每秒新建的遥测对象（PITFALLS F2）。
   */
  import { onMount } from 'svelte';
  import { FIELDS, UNKNOWN_SPEC_IDS } from '../lib/fields';
  import { fieldLabel } from '../lib/i18n/fieldLabels';
  import { currentLang } from '../lib/i18n/lang.svelte';
  import { commit, get, hasSeen } from '../state/telemetry';

  interface Row {
    id: number;
    name: string;
    /** 英文原名，作 tooltip */
    raw: string;
    unit: string;
    text: string;
    unknownSpec: boolean;
  }

  const REFRESH_MS = 200;

  let rows = $state<Row[]>([]);

  /**
   * 数值格式化。**不臆造精度**：契约只给了单位，没给「该显示几位小数」，
   * 所以只按量级做通用处理，并按单位把离散量（枚举/位掩码）当整数。
   * TODO(unknown-spec): 每个字段的推荐显示精度需要 Lead 定，定了再改成查表。
   */
  function fmt(id: number, unit: string, value: number): string {
    if (!Number.isFinite(value)) return '—';
    if (unit === '-' || unit === 'bitmask' || unit === '0/1') return String(Math.round(value));
    if (unit === '%') return value.toFixed(1) + '%';
    const a = Math.abs(value);
    if (a >= 1000) return value.toFixed(0);
    if (a >= 100) return value.toFixed(1);
    if (a >= 1) return value.toFixed(2);
    return value.toFixed(3);
  }

  onMount(() => {
    // 一次拿到预分配缓冲的引用（永不重新分配，只读）
    const snap = get();
    const timer = window.setInterval(() => {
      // 必须自己 commit：遥测是 values(写端) → snapshot(读端) 的双缓冲，
      // 而 commit 原本只由 HUD/Map/Plot 的 rAF 循环调用。
      // 布局里只有数值表（没有任何高频面板）时，没人提交，snapshot 永远是初值 0 ——
      // 表现就是"表里全是 0.000"，但数据其实已经到了。
      commit();
      rows = FIELDS.map((f) => ({
        id: f.id,
        // 显示名跟着顶栏语言走；英文原名留在 title 里（拿去搜文档要用）
        name: fieldLabel(f.name, currentLang()),
        raw: f.name,
        unit: f.unit,
        // hasSeen 区分「值就是 0」和「还没收到过」——不加这个判断，
        // 断线时整张表会显示一片 0，看起来像遥测正常
        text: hasSeen(f.id) ? fmt(f.id, f.unit, snap[f.id]!) : '—',
        unknownSpec: UNKNOWN_SPEC_IDS.has(f.id)
      }));
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  });
</script>

<div class="panel">
  <div class="head">
    <span>字段表</span>
    <span class="note">5 Hz · 只读 Float32Array</span>
  </div>
  <div class="grid">
    {#each rows as r (r.id)}
      <div class="row">
        <span class="id">{r.id}</span>
        <span class="name" title={r.unknownSpec ? 'TODO(unknown-spec)：语义未定，恒为 0 属正常' : r.raw}>
          {r.name}{#if r.unknownSpec}<em>*</em>{/if}
        </span>
        <span class="val">{r.text}</span>
        <span class="unit">{r.unit}</span>
      </div>
    {/each}
  </div>
  <div class="foot">
    <span>*</span> 标记的是 frames.md §3 明确的不确定项（43/47/48/60），恒为 0 属正常，不代表飞控没数据。
  </div>
</div>

<style>
  .panel {
    border-top: 1px solid #16232e;
    padding: 8px 12px calc(16px + env(safe-area-inset-bottom));
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    font-size: 12px;
    color: #5d7486;
    padding: 4px 0 8px;
  }
  .note {
    color: #35d07f;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
    gap: 2px 12px;
  }
  .row {
    display: grid;
    grid-template-columns: 26px 1fr auto 34px;
    align-items: baseline;
    gap: 4px;
    font-size: 12px;
    padding: 1px 0;
    border-bottom: 1px solid rgba(22, 35, 46, 0.55);
  }
  .id {
    color: #33475a;
    text-align: right;
  }
  .name {
    color: #8ea4b5;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .name em {
    color: #ffb020;
    font-style: normal;
  }
  .val {
    color: #c9d7e2;
    font-variant-numeric: tabular-nums;
  }
  .unit {
    color: #4d6373;
  }
  .foot {
    margin-top: 10px;
    font-size: 11px;
    color: #4d6373;
    line-height: 1.6;
  }
  .foot span {
    color: #ffb020;
  }
</style>
