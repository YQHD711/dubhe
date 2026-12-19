<script lang="ts">
  /**
   * 文件管理面板（proto/files.md）：应用数据目录的集中入口。
   *
   * 四个白名单目录：
   *   - 日志：data/logs（打开分析 / 导入 / 导出 / 删除 / 重命名 / 清理旧日志）
   *   - 固件缓存：data/firmware（列文件 / 下载 / 删除 / 导入 / 清理）
   *   - 导出文件：data/exports（所有面板导出时自动同步一份到这里，可再次下载）
   *   - 瓦片缓存：data/tiles（只显示总量，支持按天数清理或整体清空）
   *
   * 状态来自 filesFeed 单例（普通对象）：每 200 ms 镜像一次给响应式快照。
   * 危险操作（删除 / 清理 / 清空缓存）都要求二次确认；正在解析的日志由服务端拒绝删除/改名。
   */
  import { onMount } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import {
    filesDownloadUrl,
    filesState,
    formatBytes,
    requestFilesClean,
    requestFilesDelete,
    requestFilesList,
    requestFilesRename,
    uploadFileToRoot,
    type FileEntry,
    type FileRoot
  } from '../filesFeed';

  interface Snap {
    available: boolean;
    received: boolean;
    loading: boolean;
    busy: boolean;
    roots: FileRoot[];
    error: string;
    note: string;
  }

  function snapshot(): Snap {
    return {
      available: filesState.available,
      received: filesState.received,
      loading: filesState.loading,
      busy: filesState.busy,
      error: filesState.error,
      note: filesState.note,
      roots: filesState.roots.map((r) => ({ ...r, entries: r.entries.map((e) => ({ ...e })) }))
    };
  }

  let snap = $state<Snap>(snapshot());
  let picked = new SvelteSet<string>();
  let deleteAsk = $state(false);
  let cleanAsk = $state<{ root: string; days: number } | null>(null);
  let cleanDays = $state('30');
  let renameAsk = $state<{ root: string; from: string; draft: string } | null>(null);
  let renameError = $state('');
  let uploading = $state(false);
  let uploadNote = $state('');

  const keyOf = (root: string, name: string): string => root + '\u0000' + name;

  /** 只保留仍然存在的勾选，避免删除/刷新后残留幽灵选择 */
  const livePicked = $derived.by(() => {
    const out: { root: FileRoot; entry: FileEntry }[] = [];
    for (const root of snap.roots) {
      for (const e of root.entries) {
        if (picked.has(keyOf(root.id, e.name))) out.push({ root, entry: e });
      }
    }
    return out;
  });
  const pickedBytes = $derived(livePicked.reduce((s, x) => s + x.entry.size, 0));
  const totalBytes = $derived(snap.roots.reduce((s, r) => s + r.bytes, 0));
  const totalCount = $derived(snap.roots.reduce((s, r) => s + r.count, 0));

  function togglePick(root: string, name: string): void {
    const k = keyOf(root, name);
    if (picked.has(k)) picked.delete(k);
    else picked.add(k);
    deleteAsk = false;
  }

  function pickAll(root: FileRoot, on: boolean): void {
    for (const e of root.entries) {
      if (e.open) continue;
      const k = keyOf(root.id, e.name);
      if (on) picked.add(k);
      else picked.delete(k);
    }
    deleteAsk = false;
  }

  function allPicked(root: FileRoot): boolean {
    const selectable = root.entries.filter((e) => !e.open);
    return selectable.length > 0 && selectable.every((e) => picked.has(keyOf(root.id, e.name)));
  }

  function refresh(): void {
    requestFilesList();
    snap = snapshot();
  }

  function confirmClean(root: FileRoot): void {
    if (cleanAsk === null || cleanAsk.root !== root.id) return;
    requestFilesClean(root.id, cleanAsk.days);
    cleanAsk = null;
    snap = snapshot();
  }

  function openClean(root: FileRoot): void {
    if (root.aggregate) {
      cleanAsk = { root: root.id, days: 0 };
      return;
    }
    const d = Number(cleanDays);
    if (!Number.isInteger(d) || d < 1 || d > 3650) return;
    cleanAsk = { root: root.id, days: d };
  }

  function startRename(root: FileRoot, e: FileEntry): void {
    renameError = '';
    renameAsk = { root: root.id, from: e.name, draft: e.name };
  }

  function confirmRename(): void {
    if (renameAsk === null) return;
    const to = renameAsk.draft.trim();
    if (to === '' || to === renameAsk.from) {
      renameAsk = null;
      return;
    }
    if (to.includes('/') || to.includes('\\') || to.includes('..')) {
      renameError = '文件名不能包含路径分隔符或 ..';
      return;
    }
    requestFilesRename(renameAsk.root, renameAsk.from, to);
    renameAsk = null;
    renameError = '';
    snap = snapshot();
  }

  async function onUpload(root: FileRoot, ev: Event): Promise<void> {
    const input = ev.currentTarget as HTMLInputElement;
    const list = Array.from(input.files ?? []);
    input.value = '';
    if (list.length === 0) return;
    uploading = true;
    uploadNote = '';
    const errs: string[] = [];
    for (const f of list) {
      const r = await uploadFileToRoot(root.id, f);
      if (!r.ok) errs.push((r.error ?? '上传失败') + '（' + f.name + '）');
    }
    uploading = false;
    uploadNote =
      errs.length === 0
        ? '已导入 ' + list.length + ' 个文件到「' + root.label + '」'
        : '部分导入失败：' + errs.slice(0, 3).join('；');
    refresh();
  }

  function fmtDate(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return '—';
    const d = new Date(ms);
    const p2 = (n: number): string => String(n).padStart(2, '0');
    return (
      d.getFullYear() +
      '-' +
      p2(d.getMonth() + 1) +
      '-' +
      p2(d.getDate()) +
      ' ' +
      p2(d.getHours()) +
      ':' +
      p2(d.getMinutes())
    );
  }

  function acceptOf(rootId: string): string {
    if (rootId === 'logs') return '.bin,.ulg,.tlog,.mcap';
    if (rootId === 'firmware') return '.apj,.px4,.bin,.fw';
    return '';
  }

  onMount(() => {
    requestFilesList();
    snap = snapshot();
    const poll = window.setInterval(() => {
      snap = snapshot();
    }, 200);
    return () => window.clearInterval(poll);
  });
</script>

<div class="files">
  <div class="topbar">
    <b class="title">文件管理</b>
    <span class="dim">共 {totalCount} 个文件 · {formatBytes(totalBytes)}</span>
    <span class="grow"></span>
    {#if snap.busy || snap.loading || uploading}<span class="dim">处理中…</span>{/if}
    <button class="tb" type="button" disabled={snap.loading || uploading} onclick={refresh}>刷新</button>
  </div>

  {#if !snap.available}
    <div class="notice err">未连接到 gcsd：文件管理需要页面与后端控制通道在线。</div>
  {/if}
  {#if snap.error !== ''}
    <div class="notice err" role="alert">{snap.error}</div>
  {/if}
  {#if snap.note !== ''}
    <div class="notice ok">{snap.note}</div>
  {/if}
  {#if uploadNote !== ''}
    <div class="notice" class:err={uploadNote.startsWith('部分')}>{uploadNote}</div>
  {/if}

  {#if livePicked.length > 0}
    <div class="selbar">
      <span>已选 {livePicked.length} 个 · {formatBytes(pickedBytes)}</span>
      <span class="grow"></span>
      <button
        class="tb"
        type="button"
        onclick={() => {
          picked.clear();
          deleteAsk = false;
        }}
      >
        清空选择
      </button>
      {#if !deleteAsk}
        <button class="tb danger" type="button" disabled={snap.busy} onclick={() => (deleteAsk = true)}>
          删除所选…
        </button>
      {:else}
        <span class="warn">删除后不可恢复，确认？</span>
        <button
          class="tb danger"
          type="button"
          disabled={snap.busy}
          onclick={() => {
            // 按根分组删除：一次请求一个根
            const groups = new Map<string, string[]>();
            for (const x of livePicked) {
              const arr = groups.get(x.root.id) ?? [];
              arr.push(x.entry.name);
              groups.set(x.root.id, arr);
            }
            for (const [rootId, names] of groups) {
              requestFilesDelete(rootId, names);
              for (const n of names) picked.delete(keyOf(rootId, n));
            }
            deleteAsk = false;
            snap = snapshot();
          }}
        >
          确认删除 {livePicked.length} 个
        </button>
        <button class="tb" type="button" onclick={() => (deleteAsk = false)}>取消</button>
      {/if}
    </div>
  {/if}

  {#if snap.roots.length === 0}
    <div class="empty">{snap.loading ? '正在读取文件列表…' : '暂无目录数据'}</div>
  {:else}
    <div class="roots">
      {#each snap.roots as root (root.id)}
        <section class="card" data-root={root.id}>
          <div class="head">
            <b class="rname">{root.label}</b>
            <span class="badge">{root.count} 个 · {formatBytes(root.bytes)}</span>
            <code class="path" title={root.path}>{root.path}</code>
            <span class="grow"></span>
            {#if root.writable}
              <label class="tb upload" class:disabled={uploading || snap.busy}>
                {uploading ? '导入中…' : '导入'}
                <input
                  type="file"
                  multiple
                  accept={acceptOf(root.id)}
                  disabled={uploading || snap.busy}
                  onchange={(e) => onUpload(root, e)}
                />
              </label>
            {/if}
            {#if root.aggregate}
              <button
                class="tb danger"
                type="button"
                disabled={snap.busy || root.count === 0}
                onclick={() => openClean(root)}
              >
                清空缓存…
              </button>
            {:else}
              <label class="days" title="只清理修改时间早于 N 天前的文件（1–3650）">
                保留
                <input type="number" min="1" max="3650" bind:value={cleanDays} disabled={snap.busy} />
                天
              </label>
              <button class="tb" type="button" disabled={snap.busy || root.count === 0} onclick={() => openClean(root)}>
                清理旧文件…
              </button>
            {/if}
          </div>

          {#if cleanAsk !== null && cleanAsk.root === root.id}
            <div class="confirm">
              {#if root.aggregate}
                <span class="warn">
                  将清空「{root.label}」中的 {root.count} 个缓存文件（{formatBytes(root.bytes)}），不可恢复。
                </span>
              {:else}
                <span class="warn">
                  将删除「{root.label}」中修改时间早于 {cleanAsk.days} 天前的文件；正在解析的日志不动。
                </span>
              {/if}
              <span class="grow"></span>
              <button class="tb danger" type="button" disabled={snap.busy} onclick={() => confirmClean(root)}>
                确认{root.aggregate ? '清空' : '清理'}
              </button>
              <button class="tb" type="button" onclick={() => (cleanAsk = null)}>取消</button>
            </div>
          {/if}

          {#if root.aggregate}
            <div class="dim aggHint">
              瓦片缓存按目录汇总（上万张图片，不逐条列出）。地图变慢/占空间时可整体清空，之后按需重新下载。
            </div>
          {:else if !root.exists}
            <div class="empty">目录尚未创建（首次导入或导出时会自动建立）</div>
          {:else if root.entries.length === 0}
            <div class="empty">目录为空{root.id === 'exports' ? '（各面板导出时会自动保存到这里）' : ''}</div>
          {:else}
            <div class="listhead">
              <label class="selall">
                <input
                  type="checkbox"
                  checked={allPicked(root)}
                  aria-label={'全选 ' + root.label}
                  onchange={(e) => pickAll(root, e.currentTarget.checked)}
                />
                全选
              </label>
              {#if root.count > root.entries.length}
                <span class="dim">仅列出最新 {root.entries.length} 条（共 {root.count} 条）</span>
              {/if}
            </div>
            <div class="rows">
              {#each root.entries as e (e.name)}
                <div class="frow" class:renaming={renameAsk?.root === root.id && renameAsk?.from === e.name}>
                  <input
                    type="checkbox"
                    checked={picked.has(keyOf(root.id, e.name))}
                    disabled={e.open}
                    aria-label={'选择 ' + e.name}
                    title={e.open ? '正在解析的日志不可删除' : '选中后可批量删除'}
                    onchange={() => togglePick(root.id, e.name)}
                  />
                  {#if renameAsk !== null && renameAsk.root === root.id && renameAsk.from === e.name}
                    <input
                      class="renameinput"
                      type="text"
                      bind:value={renameAsk.draft}
                      aria-label="新文件名"
                      onkeydown={(ev) => {
                        if (ev.key === 'Enter') confirmRename();
                        if (ev.key === 'Escape') renameAsk = null;
                      }}
                    />
                    <button class="tb" type="button" onclick={confirmRename}>确定</button>
                    <button class="tb" type="button" onclick={() => (renameAsk = null)}>取消</button>
                  {:else}
                    <span class="nm" title={e.name + ' · ' + fmtDate(e.mtime) + ' · ' + formatBytes(e.size)}>
                      {e.name}
                      {#if e.open}<span class="tag">解析中</span>{/if}
                    </span>
                    <span class="meta">{formatBytes(e.size)}</span>
                    <span class="meta date">{fmtDate(e.mtime)}</span>
                    <a class="tb link" href={filesDownloadUrl(root.id, e.name)} download={e.name} title="下载到本机">
                      下载
                    </a>
                    {#if root.id === 'logs'}
                      <button
                        class="tb"
                        type="button"
                        disabled={e.open}
                        title={e.open ? '正在解析，先关闭日志' : '重命名（扩展名不可改）'}
                        onclick={() => startRename(root, e)}
                      >
                        改名
                      </button>
                    {/if}
                    <button
                      class="tb danger"
                      type="button"
                      disabled={e.open || snap.busy}
                      title={e.open ? '正在解析的日志不可删除' : '删除该文件'}
                      onclick={() => {
                        picked.add(keyOf(root.id, e.name));
                        deleteAsk = true;
                      }}
                    >
                      删
                    </button>
                  {/if}
                </div>
              {/each}
            </div>
            {#if renameError !== ''}<div class="notice err">{renameError}</div>{/if}
          {/if}
        </section>
      {/each}
    </div>
  {/if}

  <div class="footnote">
    文件保存在本机数据目录（gcsd --data-dir，默认 data/）；其他面板导出的任务 / 参数 / 报告 /
    截图会同时写入「导出文件」。
  </div>
</div>

<style>
  .files {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px;
    height: 100%;
    overflow: auto;
    color: #c9d7e2;
    font-size: 11px;
  }
  .topbar,
  .selbar,
  .head,
  .confirm,
  .listhead {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .title {
    font-size: 12px;
    font-weight: 600;
    color: #d6e6f5;
  }
  .grow {
    flex: 1 1 auto;
  }
  .dim {
    color: #7f95a8;
  }
  .warn {
    color: #f0b429;
  }
  .tb {
    padding: 2px 8px;
    border: 1px solid #24303d;
    border-radius: 3px;
    background: #121b24;
    color: #c9d7e2;
    font-size: 11px;
    cursor: pointer;
    text-decoration: none;
  }
  .tb:hover:not(:disabled) {
    border-color: #3a5065;
    color: #eaf4ff;
  }
  .tb:disabled,
  .tb.disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .tb.danger {
    color: #ff8b8b;
    border-color: #4a2228;
  }
  .tb.link {
    color: #7fd3ff;
  }
  .upload {
    position: relative;
    overflow: hidden;
    display: inline-block;
  }
  .upload input[type='file'] {
    position: absolute;
    inset: 0;
    opacity: 0;
    cursor: pointer;
    width: 100%;
  }
  .notice {
    padding: 4px 8px;
    border-radius: 3px;
    border: 1px solid #24303d;
    background: #121b24;
    color: #9db2c4;
    line-height: 1.55;
  }
  .notice.ok {
    color: #35d07f;
    border-color: #1f6b43;
    background: #0f2419;
  }
  .notice.err {
    color: #ff8b8b;
    border-color: #6b2128;
    background: #2a1216;
  }
  .selbar {
    padding: 5px 8px;
    border: 1px solid #1b2a36;
    border-radius: 4px;
    background: #101c26;
  }
  .roots {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
    background: #0d1922;
    border: 1px solid #1b2a36;
    border-radius: 4px;
  }
  .rname {
    font-size: 12px;
    color: #d6e6f5;
  }
  .badge {
    padding: 1px 8px;
    border: 1px solid #2a3845;
    border-radius: 999px;
    font-size: 11px;
    color: #9db2c4;
    background: #121b24;
  }
  .path {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #6f8699;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 10px;
  }
  .days {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    color: #7f95a8;
  }
  .days input {
    width: 46px;
    padding: 1px 4px;
    border: 1px solid #24303d;
    border-radius: 3px;
    background: #0b141c;
    color: #d6e6f5;
    font-size: 11px;
  }
  .confirm {
    padding: 5px 8px;
    border: 1px solid #4a3b1c;
    border-radius: 4px;
    background: #1b170d;
  }
  .listhead {
    justify-content: space-between;
    color: #7f95a8;
  }
  .selall {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    cursor: pointer;
  }
  .rows {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .frow {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 3px 4px;
    border-radius: 3px;
    min-height: 22px;
  }
  .frow:hover {
    background: #111e28;
  }
  .nm {
    flex: 1 1 auto;
    min-width: 90px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #d6e6f5;
  }
  .tag {
    margin-left: 4px;
    padding: 0 5px;
    border-radius: 999px;
    border: 1px solid #23506b;
    background: #0d2230;
    color: #7fd3ff;
    font-size: 10px;
  }
  .meta {
    flex: 0 0 auto;
    color: #8ca2b5;
    font-variant-numeric: tabular-nums;
    min-width: 56px;
    text-align: right;
  }
  .meta.date {
    min-width: 96px;
    color: #6f8699;
  }
  .renameinput {
    flex: 1 1 auto;
    min-width: 100px;
    padding: 2px 5px;
    border: 1px solid #2b4a63;
    border-radius: 3px;
    background: #0b141c;
    color: #eaf4ff;
    font-size: 11px;
  }
  .empty {
    padding: 8px;
    color: #7f95a8;
    text-align: center;
  }
  .aggHint {
    line-height: 1.55;
  }
  .footnote {
    color: #6f8699;
    line-height: 1.55;
  }
</style>
