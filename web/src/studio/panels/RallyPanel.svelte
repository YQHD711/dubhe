<script lang="ts">
  /**
   * 集结点面板（Rally Point，对应 MP 的 Plan > Rally Points）。
   *
   * 协议要点（proto/rally.md）：
   *   - idx 从 0 开始，与围栏不同
   *   - 上传没有逐条回执：服务端先写 RALLY_TOTAL 参数再推点
   *   - 清空是把 RALLY_TOTAL 设成 0，不是发 count=0 的点
   */
  import { onMount } from 'svelte';
  import {
    ingestRallyFrame,
    rallyState,
    requestRallyClear,
    requestRallyGet,
    requestRallyUpload,
    type RallyState
  } from '../rallyFeed';
  import type { RallyPointRaw } from '../../lib/decode';

  const REFRESH_MS = 400;

  interface Row extends RallyPointRaw {
    idx: number;
  }

  let snap = $state<{
    points: Row[];
    dir: string;
    stage: string;
    received: number;
    total: number;
    error: string;
    available: boolean;
  }>({
    points: [],
    dir: '',
    stage: 'idle',
    received: 0,
    total: 0,
    error: '',
    available: false
  });

  /** 本地草稿（点「上传」才写入飞控） */
  let draft = $state<Row[]>([]);
  let dirty = $state(false);

  let form = $state({
    lat: '',
    lng: '',
    alt: '80',
    break_alt: '40',
    land_dir: '0',
    flags: '1'
  });

  let note = $state('');

  function snapOf(s: RallyState): Row[] {
    return s.points.map((p, i) => ({ ...p, idx: i }));
  }

  function refresh(): void {
    snap = {
      points: snapOf(rallyState),
      dir: rallyState.dir,
      stage: rallyState.stage,
      received: rallyState.received,
      total: rallyState.total,
      error: rallyState.error,
      available: rallyState.available
    };
    if (!dirty) draft = snapOf(rallyState);
  }

  function addPoint(): void {
    const lat = Number(form.lat);
    const lng = Number(form.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || Math.abs(lng) > 180) {
      note = '经纬度不合法';
      return;
    }
    const alt = Math.round(Number(form.alt)) || 0;
    const break_alt = Math.round(Number(form.break_alt)) || 0;
    const land_dir = Math.max(0, Math.min(35999, Math.round(Number(form.land_dir)) || 0));
    const flags = [1, 2, 4].includes(Number(form.flags)) ? Number(form.flags) : 1;
    draft = [...draft, { idx: draft.length, lat, lng, alt, break_alt, land_dir, flags }];
    dirty = true;
    note = '';
  }

  function removeAt(i: number): void {
    draft = draft.filter((_, k) => k !== i).map((p, k) => ({ ...p, idx: k }));
    dirty = true;
  }

  function clearDraft(): void {
    draft = [];
    dirty = true;
  }

  function upload(): void {
    if (draft.length === 0) {
      note = '没有集结点：清空请用「清空飞控」';
      return;
    }
    if (requestRallyUpload(draft.map(({ lat, lng, alt, break_alt, land_dir, flags }) => ({ lat, lng, alt, break_alt, land_dir, flags })))) {
      dirty = false;
      note = '已下发：等飞控回读 RALLY_TOTAL 后逐条推送';
      refresh();
    }
  }

  function clearOnFc(): void {
    if (draft.length > 0 && snap.points.length > 0) {
      if (!window.confirm('清空飞控上的全部集结点？')) return;
    }
    if (requestRallyClear()) {
      draft = [];
      dirty = false;
      note = '已请求清空（RALLY_TOTAL=0）';
      refresh();
    }
  }

  onMount(() => {
    const timer = window.setInterval(refresh, REFRESH_MS);
    refresh();
    return () => window.clearInterval(timer);
  });

  const busy = $derived(snap.stage === 'running');
  const flagsText = (f: number) =>
    f === 1 ? '顺风降落' : f === 2 ? '立即降落' : f === 4 ? '高度框有效' : String(f);
</script>

<div class="rl">
  <div class="hdr">
    <b>集结点</b>
    <span class="tag" class:on={snap.points.length > 0}>{snap.points.length} 个</span>
    {#if !snap.available}<span class="dim">回放/离线：不可写入</span>{/if}
    <span class="grow"></span>
    <button class="tb" onclick={() => requestRallyGet()} disabled={busy}>读取飞控</button>
  </div>

  {#if snap.error}<div class="warn">{snap.error}</div>{/if}
  {#if note}<div class="note">{note}</div>{/if}
  {#if snap.stage === 'running'}
    <div class="prog">
      {snap.dir === 'upload' ? '上传' : '下载'}中 {snap.received} / {snap.total || '?'}
    </div>
  {/if}

  <div class="sec">
    <b>飞控上的集结点</b>
    {#if snap.points.length === 0}
      <div class="empty">飞控里没有集结点（或还没读取）。</div>
    {:else}
      {#each snap.points as p (p.idx)}
        <div class="row">
          <span class="idx">#{p.idx}</span>
          <span class="mono">{p.lat.toFixed(6)}, {p.lng.toFixed(6)}</span>
          <span class="dim">alt {p.alt} / break {p.break_alt}</span>
          <span class="dim">{flagsText(p.flags)}</span>
        </div>
      {/each}
    {/if}
  </div>

  <div class="sec">
    <b>本地草稿</b>
    {#if dirty}<span class="tag warn2">有未上传修改</span>{/if}
    {#if draft.length === 0}
      <div class="empty">还没有点。填下面的坐标添加，或点「读取飞控」后再改。</div>
    {:else}
      {#each draft as p, i (i)}
        <div class="row">
          <span class="idx">#{p.idx}</span>
          <span class="mono">{p.lat.toFixed(6)}, {p.lng.toFixed(6)}</span>
          <span class="dim">alt {p.alt} / break {p.break_alt}</span>
          <span class="grow"></span>
          <button class="tb danger" onclick={() => removeAt(i)}>删</button>
        </div>
      {/each}
    {/if}
    <div class="form">
      <input placeholder="纬度" bind:value={form.lat} />
      <input placeholder="经度" bind:value={form.lng} />
      <input placeholder="高度m" bind:value={form.alt} title="中转/盘旋高度（相对 home，米）" />
      <input placeholder="断点高度m" bind:value={form.break_alt} title="断点高度（相对 home，米）" />
      <input placeholder="朝向厘度" bind:value={form.land_dir} title="降落朝向，厘度 0-35999（90° = 9000）" />
      <select bind:value={form.flags} title="flags（MAVLink RallyFlags 枚举单值）">
        <option value="1">顺风降落</option>
        <option value="2">立即降落</option>
        <option value="4">高度框有效</option>
      </select>
      <button class="tb" onclick={addPoint}>添加</button>
    </div>
  </div>

  <div class="btns">
    <button class="tb primary" onclick={upload} disabled={busy || !snap.available}>上传草稿</button>
    <button class="tb" onclick={clearDraft} disabled={busy}>清空草稿</button>
    <button class="tb danger" onclick={clearOnFc} disabled={busy || !snap.available}>清空飞控</button>
  </div>

  <div class="note">
    清空 = 把 <code>RALLY_TOTAL</code> 写成 0；上传 = 先写 <code>RALLY_TOTAL</code> 等回读确认，再逐条推点。
    飞控对 <code>RALLY_POINT</code> 没有回执，推完即完成。
  </div>
</div>

<style>
  .rl {
    height: 100%;
    overflow: auto;
    padding: 8px;
    font-size: 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .hdr {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .grow {
    flex: 1;
  }
  .tag {
    font-size: 11px;
    padding: 1px 6px;
    border-radius: 3px;
    background: #16222e;
    color: #8aa4bb;
  }
  .tag.on {
    background: #12301f;
    color: #8ee9b0;
  }
  .tag.warn2 {
    background: #2a2113;
    color: #d9a441;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .mono {
    font-family: ui-monospace, monospace;
  }
  .warn {
    font-size: 11px;
    color: #ff8f8f;
    background: #2a1414;
    border: 1px solid #4a1d1d;
    border-radius: 3px;
    padding: 4px 7px;
  }
  .note {
    font-size: 11px;
    color: #5d7486;
    line-height: 1.6;
  }
  .prog {
    font-size: 11px;
    color: #d9a441;
  }
  .sec {
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 6px 8px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .empty {
    color: #5d7486;
    font-size: 11px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .idx {
    color: #5d7486;
    font-family: ui-monospace, monospace;
  }
  .form {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 4px;
  }
  .form input,
  .form select {
    width: 5.5rem;
    padding: 2px 4px;
    background: #0a1218;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 11px;
    font-family: ui-monospace, monospace;
  }
  .btns {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .tb {
    padding: 2px 8px;
    background: #16222e;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 11px;
    cursor: pointer;
  }
  .tb.primary {
    background: #173a2a;
    border-color: #24503a;
    color: #b8f0cf;
  }
  .tb.danger {
    color: #ff9b9b;
  }
  .tb:disabled {
    opacity: 0.45;
    cursor: default;
  }
</style>
