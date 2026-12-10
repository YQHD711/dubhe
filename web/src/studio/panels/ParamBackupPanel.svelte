<script lang="ts">
  /**
   * 参数备份 / 恢复面板。
   *
   * 导出：把 paramsFeed 里所有**有值**的参数导成 JSON（文件名带时间戳）。
   * 导入：选文件 → 解析 → **先预览差异** → 二次确认 → 串行逐条 params.set。
   *
   * 串行这一点不可省：服务端参数写入是逐条请求-应答，一次发几百条会被直接 failed
   * （PITFALLS A3）。队列逻辑在 studio/paramBackup.ts，这里只负责展示与确认。
   */
  import { onMount } from 'svelte';
  import {
    backupState,
    buildBackupText,
    diffBackup,
    parseBackup,
    resetBackup,
    startImport,
    type ImportDiff
  } from '../paramBackup';
  import { paramsState } from '../paramsFeed';

  let pending = $state<{ name: string; diff: ImportDiff } | null>(null);
  let parseError = $state('');
  let copied = $state('');
  let fileInput: HTMLInputElement | undefined = $state();
  let snap = $state({ done: 0, total: 0, failed: 0, phase: 'idle', current: '', elapsedMs: 0, errors: 0 });

  const writable = $derived(paramsState.stage === 'done' && paramsState.received > 0);

  onMount(() => {
    const poll = window.setInterval(() => {
      snap = {
        done: backupState.done,
        total: backupState.total,
        failed: backupState.failed,
        phase: backupState.phase,
        current: backupState.current,
        elapsedMs: backupState.elapsedMs,
        errors: backupState.errors.length
      };
    }, 150);
    return () => window.clearInterval(poll);
  });

  function exportNow(): void {
    const text = buildBackupText();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const name = 'rgcs-params-' + stamp + '.json';
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
    const count = Object.keys(JSON.parse(text).params as Record<string, number>).length;
    copied = '已导出 ' + count + ' 条 · ' + (text.length / 1024).toFixed(1) + ' KB · ' + name;
  }

  async function onFile(ev: Event): Promise<void> {
    const input = ev.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    parseError = '';
    pending = null;
    if (file === undefined) return;
    const text = await file.text();
    const parsed = parseBackup(text);
    if (parsed === null) {
      parseError = '这个文件不是有效的参数备份（需要 {"version":1,"params":{...}}）';
      return;
    }
    const diff = diffBackup(parsed);
    pending = { name: file.name, diff };
    backupState.diff = diff;
    backupState.phase = 'preview';
    backupState.fileName = file.name;
  }

  function doImport(): void {
    if (pending === null) return;
    startImport(pending.diff, pending.name);
    pending = null;
    if (fileInput !== undefined) fileInput.value = '';
  }

  function cancel(): void {
    pending = null;
    if (fileInput !== undefined) fileInput.value = '';
    resetBackup();
  }
</script>

<div class="pb">
  <div class="bar">
    <span class="title">参数备份 / 恢复</span>
    <span class="grow"></span>
    <span class="kv">飞控参数 <b>{paramsState.received}</b> 条{paramsState.stage === 'done' ? '' : '（未拉全）'}</span>
  </div>

  {#if !writable}
    <div class="note err">还没有拉到完整参数表：导入按钮禁用（导入需要与飞控现值比对）。</div>
  {/if}

  <div class="sect">
    <h4>导出</h4>
    <p class="dim">把当前全部参数（{paramsState.received} 条）导成 JSON，文件名带时间戳。</p>
    <button class="tb" disabled={!writable} onclick={exportNow}>导出为 JSON</button>
    {#if copied !== ''}<span class="ok">{copied}</span>{/if}
  </div>

  <div class="sect">
    <h4>导入</h4>
    <p class="dim">选文件 → 预览差异 → 确认后<strong>逐条串行写入</strong>（不是批量）。</p>
    <input bind:this={fileInput} type="file" accept=".json,application/json" disabled={!writable} onchange={onFile} />
    {#if parseError !== ''}<div class="note err">{parseError}</div>{/if}
  </div>

  {#if pending !== null}
    <div class="sect preview">
      <h4>差异预览 · {pending.name}</h4>
      <div class="diff">
        <span class="d added">新增 <b>{pending.diff.unknown.length}</b></span>
        <span class="d changed">改变 <b>{pending.diff.changed}</b></span>
        <span class="d same">相同 <b>{pending.diff.same}</b></span>
      </div>
      <p class="warn">这会向飞控写入 <b>{pending.diff.toWrite.length}</b> 条参数（覆盖现值，不可撤销）。</p>
      {#if pending.diff.unknown.length > 0}
        <p class="dim">
          文件里有 {pending.diff.unknown.length} 条参数在飞控上不存在，将被跳过：{pending.diff.unknown
            .slice(0, 5)
            .join(', ')}{pending.diff.unknown.length > 5 ? ' …' : ''}
        </p>
      {/if}
      <div class="row">
        <button class="tb danger" onclick={doImport}>确认导入 {pending.diff.toWrite.length} 条</button>
        <button class="tb" onclick={cancel}>取消</button>
      </div>
    </div>
  {/if}

  {#if snap.phase === 'writing' || snap.phase === 'done'}
    <div class="sect">
      <h4>写入进度</h4>
      <div class="prog">
        <div class="pbar">
          <div class="pfill" style="width:{snap.total > 0 ? (snap.done / snap.total) * 100 : 0}%"></div>
        </div>
        <span class="pnum">{snap.done} / {snap.total}{snap.failed > 0 ? ' · 失败 ' + snap.failed : ''}</span>
      </div>
      {#if snap.phase === 'writing'}
        <p class="dim">正在写：{snap.current}（串行，等下一条 ack）</p>
      {:else}
        <p class="ok">
          完成：成功 {snap.done} 条{snap.failed > 0 ? '，失败 ' + snap.failed + ' 条' : ''} · 总耗时 {snap.elapsedMs} ms
        </p>
        {#if backupState.errors.length > 0}
          <div class="errs">
            {#each backupState.errors.slice(0, 10) as e (e.name)}
              <div class="erritem">{e.name}：{e.error}</div>
            {/each}
            {#if backupState.errors.length > 10}
              <div class="dim">… 共 {backupState.errors.length} 条失败</div>
            {/if}
          </div>
        {/if}
        <button class="tb" onclick={resetBackup}>清除结果</button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .pb {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    overflow-y: auto;
    font-size: 11px;
    padding-bottom: 10px;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 3px 6px;
    border-bottom: 1px solid #101a24;
    flex: 0 0 auto;
  }
  .title {
    color: #c9d7e2;
  }
  .grow {
    flex: 1 1 auto;
  }
  .kv {
    color: #5d7486;
    font-size: 11px;
  }
  .kv b {
    color: #c9d7e2;
  }
  .note {
    padding: 2px 8px;
    font-size: 11px;
  }
  .note.err {
    color: #ff6b6b;
    background: #1a0a0a;
  }
  .sect {
    padding: 6px 8px;
    border-bottom: 1px solid #0d161e;
  }
  .sect h4 {
    margin: 0 0 4px;
    font-size: 11px;
    color: #79c0ff;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
    margin: 2px 0 6px;
    line-height: 1.5;
  }
  .tb {
    font: inherit;
    font-size: 11px;
    color: #8ea4b5;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 9px;
    cursor: pointer;
  }
  .tb:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
  .tb.danger {
    color: #ff9d9d;
    border-color: #4a1212;
  }
  .ok {
    color: #35d07f;
    font-size: 11px;
    margin-left: 8px;
  }
  .diff {
    display: flex;
    gap: 14px;
    margin: 4px 0;
    font-size: 11px;
  }
  .d {
    color: #5d7486;
  }
  .d b {
    color: #c9d7e2;
  }
  .d.added b {
    color: #ffb020;
  }
  .d.changed b {
    color: #4aa3ff;
  }
  .warn {
    color: #ffb020;
    font-size: 11px;
    margin: 4px 0;
  }
  .row {
    display: flex;
    gap: 8px;
    margin-top: 6px;
  }
  .prog {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 4px 0;
  }
  .pbar {
    flex: 1 1 auto;
    height: 6px;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    overflow: hidden;
  }
  .pfill {
    height: 100%;
    background: #35d07f;
    transition: width 0.12s linear;
  }
  .pnum {
    color: #c9d7e2;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
  .errs {
    margin-top: 4px;
    font-size: 11px;
  }
  .erritem {
    color: #ff6b6b;
  }
  input[type='file'] {
    font: inherit;
    font-size: 11px;
    color: #8ea4b5;
    max-width: 100%;
  }
</style>
