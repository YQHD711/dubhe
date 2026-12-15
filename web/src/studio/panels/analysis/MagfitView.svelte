<script lang="ts">
  /** MAGFit 原生视图：`log.analyze {tool:'magfit'}` 的结果展示、导出与送入参数。 */
  import { onDestroy } from 'svelte';
  import { analysisState, runAnalysis, cancelAnalysis } from '../../analysisFeed.svelte.ts';
  import AnalysisChart from './AnalysisChart.svelte';
  import { buildParamChanges, writeParamChanges, type WriteOutcome } from './analysisParamApply';
  import { copyText, downloadText } from './analysisExport';
  import type { MagfitData, MagfitFit } from './magfitTypes';

  let { logPath, logKind }: { logPath: string; logKind: string } = $props();

  // ---- 与后端 MAGFit 参数一致的选项（见 crates/logtools/src/magfit/mod.rs 头注释） ----
  let timeStart = $state<string | number>('');
  let timeEnd = $state<string | number>('');
  let lat = $state<string | number>('');
  let lon = $state<string | number>('');
  let withOffsets = $state(true);
  let withScale = $state(true);
  let withIron = $state(true);
  let motor = $state('auto');
  let attitude = $state('auto');
  let orientFix = $state('check');
  let note = $state('');
  let selectedCompass = $state(0);
  let selectedFit = $state('');

  // ---- 送入参数/写入飞控（显式确认 + 串行回执） ----
  let showApply = $state(false);
  let applying = $state(false);
  let applyDone = $state(0);
  let applyTotal = $state(0);
  let applyError = $state('');
  let applyOk = $state(false);
  let stopRequested = $state(false);
  let applyOutcome = $state<WriteOutcome | null>(null);

  const job = $derived(
    analysisState.current['magfit'] ? analysisState.jobs[analysisState.current['magfit']] : undefined
  );
  const data = $derived(job && job.status === 'done' ? (job.result as unknown as MagfitData) : null);
  const canRun = $derived(logKind === 'dataflash' && logPath !== '');
  const stale = $derived(!!data && !!data.log && data.log !== logPath);
  const present = $derived((data?.compasses ?? []).filter((c) => c.present !== false));
  const compass = $derived(present.find((c) => c.index === selectedCompass) ?? present[0] ?? null);
  const fits = $derived(compass?.fits ?? []);
  const fitKey = (f: MagfitFit) => `${f.name}|${f.motor ?? ''}`;
  const fit = $derived(fits.find((f) => fitKey(f) === selectedFit) ?? fits.find((f) => f.valid) ?? fits[0] ?? null);
  const changes = $derived(buildParamChanges(fit?.values));
  const changedCount = $derived(changes.filter((c) => c.changed).length);
  const time = $derived(compass?.plot?.time_s ?? []);
  const errorSeries = $derived(
    fit?.plot?.error_mgauss?.length ? [{ name: '误差模 (mGauss)', x: time, y: fit.plot.error_mgauss }] : []
  );
  const fieldSeries = $derived.by(() => {
    const out: { name: string; x?: number[]; y: (number | null)[] }[] = [];
    const fl = fit?.plot?.field_length_mgauss;
    if (fl?.length) out.push({ name: '拟合后场强 (mGauss)', x: time, y: fl });
    const exp = compass?.plot?.expected_field_length_mgauss;
    if (typeof exp === 'number' && time.length > 0) {
      out.push({ name: 'WMM 期望场强', x: time, y: time.map(() => exp) });
    }
    return out;
  });

  const FIT_LABEL: Record<string, string> = { offsets: '仅偏移', scale: '偏移 + 比例', iron: '偏移 + 铁磁矩阵' };
  const MOTOR_LABEL: Record<string, string> = { current: '电流补偿', throttle: '油门补偿' };

  onDestroy(() => {
    cancelAnalysis('magfit');
  });

  function fmt(v: number | null | undefined, d = 3): string {
    return v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d);
  }

  function toNum(v: string | number): number | null {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function start(): void {
    note = '';
    showApply = false;
    applyOk = false;
    applyError = '';
    const p: Record<string, unknown> = {};
    const ts = toNum(timeStart);
    const te = toNum(timeEnd);
    if (ts !== null) {
      if (ts < 0) {
        note = '时间起不能为负';
        return;
      }
      p.time_start_s = ts;
    }
    if (te !== null) p.time_end_s = te;
    if (ts !== null && te !== null && te <= ts) {
      note = '时间止必须大于时间起';
      return;
    }
    const la = toNum(lat);
    const lo = toNum(lon);
    if ((la === null) !== (lo === null)) {
      note = '经纬度必须成对填写（或都留空让后端从日志取）';
      return;
    }
    if (la !== null && lo !== null) {
      p.lat = la;
      p.lon = lo;
    }
    const fs: string[] = [];
    if (withOffsets) fs.push('offsets');
    if (withScale) fs.push('scale');
    if (withIron) fs.push('iron');
    if (fs.length === 0) {
      note = '至少选择一种拟合（偏移 / 比例 / 铁磁矩阵）';
      return;
    }
    p.fits = fs;
    p.motor = motor;
    p.attitude = attitude;
    p.orientation_fix = orientFix;
    selectedCompass = 0;
    selectedFit = '';
    runAnalysis('magfit', p);
  }

  function fitLabel(f: MagfitFit): string {
    const base = FIT_LABEL[f.name] ?? f.label ?? f.name;
    const mt = f.motor ? ` · ${MOTOR_LABEL[f.motor] ?? f.motor}` : '';
    return base + mt;
  }

  async function copyFit(): Promise<void> {
    if (!fit?.param_text) return;
    note = (await copyText(fit.param_text)) ? '已复制当前拟合的 .param' : '复制失败：剪贴板不可用';
  }

  function downloadFit(): void {
    if (!fit?.param_text || !compass) return;
    const suffix = fit.motor ? `_${fit.motor}` : '';
    downloadText(`MAGFit_compass${compass.index + 1}_${fit.name}${suffix}.param`, fit.param_text);
  }

  function downloadDefault(): void {
    if (data?.param_text) downloadText('MAGFit.param', data.param_text);
  }

  async function confirmApply(): Promise<void> {
    if (applying) return;
    applying = true;
    stopRequested = false;
    applyError = '';
    applyOk = false;
    applyDone = 0;
    applyTotal = changedCount;
    const out = await writeParamChanges(
      changes,
      (d, t) => {
        applyDone = d;
        applyTotal = t;
      },
      () => stopRequested
    );
    applyOutcome = out;
    applying = false;
    applyOk = out.ok;
    if (!out.ok) applyError = out.error;
  }
</script>

<div class="mv">
  {#if !canRun}
    <div class="hint">
      {#if logPath === ''}
        先在左侧「文件」页签打开一份 ArduPilot DataFlash <code>.bin</code> 日志，再回到「工具」→ MAGFit。
      {:else}
        当前日志是 <b>{logKind || '未知格式'}</b>：MAGFit 的结果对标只支持 ArduPilot DataFlash
        <code>.bin</code>；`.tlog`/`.ulg` 仍可用曲线与飞行概览。
      {/if}
    </div>
  {:else}
    <div class="controls">
      <div class="crow">
        <label>时间起 s<input type="number" min="0" step="1" placeholder="全部" bind:value={timeStart} /></label>
        <label>时间止 s<input type="number" min="0" step="1" placeholder="全部" bind:value={timeEnd} /></label>
        <label>纬度 °<input type="number" step="any" placeholder="从日志取" bind:value={lat} /></label>
        <label>经度 °<input type="number" step="any" placeholder="从日志取" bind:value={lon} /></label>
      </div>
      <div class="crow">
        <span class="glabel">拟合</span>
        <label class="chk"><input type="checkbox" bind:checked={withOffsets} />偏移</label>
        <label class="chk"><input type="checkbox" bind:checked={withScale} />比例</label>
        <label class="chk"><input type="checkbox" bind:checked={withIron} />铁磁矩阵</label>
        <label>
          电机补偿
          <select bind:value={motor}>
            <option value="auto">自动（有电流用电流）</option>
            <option value="none">关闭</option>
            <option value="current">电流</option>
            <option value="throttle">油门（RGCS 扩展）</option>
          </select>
        </label>
        <label>
          姿态源
          <select bind:value={attitude}>
            <option value="auto">自动</option>
            <option value="dcm">DCM (AHR2)</option>
            <option value="ekf2">EKF2 (NKQ)</option>
            <option value="ekf3">EKF3 (XKQ)</option>
          </select>
        </label>
        <label>
          方向检查
          <select bind:value={orientFix}>
            <option value="check">只报告</option>
            <option value="fix90">建议并采用（直角）</option>
            <option value="fix45">建议并采用（含 45°）</option>
          </select>
        </label>
      </div>
    </div>

    <div class="runbar">
      <button class="btn primary" onclick={start} disabled={job?.status === 'running'}>
        {job?.status === 'running' ? '拟合中…' : job ? '重新拟合' : '开始拟合'}
      </button>
      {#if job?.status === 'running'}
        <button class="btn" onclick={() => cancelAnalysis('magfit')}>取消</button>
        <div class="prog"><div class="pfill" style="width:{job.pct}%"></div></div>
        <span class="stage">{job.stage} · {job.pct.toFixed(0)}%</span>
      {:else if job?.status === 'done'}
        <span class="ok">完成 · {job.elapsedMs} ms</span>
      {/if}
      {#if note}<span class="note">{note}</span>{/if}
    </div>

    {#if job?.status === 'error'}
      <div class="errbox">分析失败：{job.error} <span class="code">{job.code}</span></div>
    {/if}
    {#if stale}
      <div class="warnbox">下方结果来自 <b>{data?.log}</b>，不是当前日志 <b>{logPath}</b>；请点「重新拟合」。</div>
    {/if}

    {#if job?.status === 'running' && !data}
      <div class="hint">正在读取 MAG/ATT/参数并拟合…（日志较大时需要几秒）</div>
    {:else if !data}
      <div class="hint">
        点击「开始拟合」：读取日志里的 MAG、姿态、位置与 COMPASS_* 参数，输出 offsets / scale / iron
        拟合、方向检查与可保存的 .param。
      </div>
    {:else}
      <div class="results">
        {#if data.warnings?.length}
          <div class="warnbox">
            <b>提示：</b>{#each data.warnings as w, i (i)}<div>· {w}</div>{/each}
          </div>
        {/if}
        {#if present.length === 0}
          <div class="hint">这份日志没有可用的 MAG 样本；无法拟合。</div>
        {:else}
          <div class="summary">
            <span><b>窗口</b> {fmt(data.time?.start_s, 1)}–{fmt(data.time?.end_s, 1)} s</span>
            <span>
              <b>位置</b>
              {fmt(data.location?.lat, 5)}, {fmt(data.location?.lon, 5)} <em>{data.location?.source ?? ''}</em>
            </span>
            <span>
              <b>地磁</b> 偏角 {fmt(data.earth_field?.declination_deg, 2)}° · 倾角 {fmt(
                data.earth_field?.inclination_deg,
                2
              )}° · {fmt(data.earth_field?.intensity_gauss, 4)} G
            </span>
            <span>
              <b>姿态</b>
              {data.attitude?.label ?? data.attitude?.source ?? '—'}（{data.attitude?.sample_count ?? 0} 样本）
            </span>
          </div>

          <div class="ctabs" role="tablist" aria-label="罗盘">
            {#each present as c (c.index)}
              <button
                type="button"
                class="ctab"
                class:on={(compass?.index ?? -1) === c.index}
                onclick={() => {
                  selectedCompass = c.index;
                  selectedFit = '';
                }}
              >
                罗盘 {c.index + 1}
              </button>
            {/each}
          </div>

          {#if compass}
            <div class="cmeta">
              <span>
                {compass.label ?? `Compass ${compass.index + 1}`} · 样本 {compass.sample_count ?? 0} · 覆盖 {fmt(
                  (compass.coverage ?? 0) * 100,
                  1
                )}%
              </span>
              <span>原校准误差 <b>{fmt(compass.original?.mean_error, 2)}</b> mGauss</span>
            </div>

            {#if compass.orientation}
              {@const o = compass.orientation}
              <div
                class="orient"
                class:bad={o.checked && o.correct === false}
                class:good={o.checked && o.correct === true}
              >
                {#if o.checked}
                  <div class="oh">
                    <b>方向检查：{o.correct ? '当前方向正确' : '当前方向可能不正确'}</b>
                    <span class="dim">当前 {o.current ?? '—'}（{o.current_label ?? o.current_name ?? ''}）</span>
                  </div>
                  <div class="od">
                    最佳 <b>{o.best ?? '—'}</b>（{o.best_label ?? o.best_name ?? ''}，误差 {fmt(o.best_error, 2)}） ·
                    次佳 {o.second_best ?? '—'} · cost ratio {fmt(o.cost_ratio, 2)}
                    · {o.confident ? '可信' : '区分度不足，不自动建议'}
                    {#if o.fix_applied}
                      · <b>已采用最佳方向（fix）</b>{/if}
                    {#if o.suggested !== null && o.suggested !== undefined}
                      · 建议改为 <b>{o.suggested}（{o.suggested_label ?? ''}）</b>{/if}
                  </div>
                {:else}
                  <div class="od">方向检查未执行：{o.reason ?? '内部罗盘/方向编码不可用'}</div>
                {/if}
              </div>
            {/if}

            <div class="fit-tabs">
              {#each fits as f (fitKey(f))}
                <button
                  type="button"
                  class="ftab"
                  class:on={fit !== null && fitKey(fit) === fitKey(f)}
                  class:invalid={f.valid === false}
                  title={f.reason ?? f.motor_source ?? ''}
                  onclick={() => {
                    selectedFit = fitKey(f);
                    showApply = false;
                    applyOk = false;
                  }}
                >
                  {fitLabel(f)}{#if f.valid === false}
                    · 无效{/if}
                </button>
              {/each}
            </div>

            {#if fit}
              {#if fit.valid === false}
                <div class="errbox">该拟合不可用：{fit.reason ?? '超出允许范围或数据不足'}（不会生成可保存的参数）</div>
              {:else}
                <div class="cards">
                  <div class="card">
                    <span class="cl">加权平均误差</span><span class="cv">{fmt(fit.mean_error, 2)} <i>mGauss</i></span>
                  </div>
                  <div class="card">
                    <span class="cl">最大误差</span><span class="cv">{fmt(fit.max_error, 2)} <i>mGauss</i></span>
                  </div>
                  <div class="card">
                    <span class="cl">残差 RMS（未加权）</span><span class="cv">
                      {fmt(fit.residual_rms, 2)} <i>mGauss</i>
                    </span>
                  </div>
                  <div class="card"><span class="cl">拟合点数</span><span class="cv">{fit.points ?? '—'}</span></div>
                </div>
                {#if fit.motor_source}<div class="dim small">电机补偿源：{fit.motor_source}</div>{/if}
                <div class="two">
                  <div class="panel">
                    <div class="ph">写入参数差异（{Object.keys(fit.values ?? {}).length} 项；当前值 → 拟合值）</div>
                    {#if Object.keys(fit.values ?? {}).length === 0}
                      <div class="dim small">与当前参数一致，无需更改。</div>
                    {:else}
                      <table class="pt">
                        <thead><tr><th>参数</th><th>当前</th><th>拟合</th></tr></thead>
                        <tbody>
                          {#each Object.entries(fit.values ?? {}) as [name, value] (name)}
                            {@const cur = compass.current_params?.[name] ?? null}
                            <tr>
                              <td class="pn">{name}</td><td>{fmt(cur, 4)}</td><td class="new">{fmt(value, 4)}</td>
                            </tr>
                          {/each}
                        </tbody>
                      </table>
                    {/if}
                  </div>
                  <div class="panel">
                    <div class="ph">.param 预览</div>
                    <pre class="raw param">{fit.param_text || '（没有差异项）'}</pre>
                    <div class="acts">
                      <button class="btn" onclick={() => void copyFit()} disabled={!fit.param_text}>复制</button>
                      <button class="btn" onclick={downloadFit} disabled={!fit.param_text}>下载 .param</button>
                      <button
                        class="btn"
                        onclick={() => {
                          showApply = !showApply;
                          applyOk = false;
                          applyError = '';
                        }}
                        disabled={changedCount === 0 || stale}
                      >
                        送入参数…
                      </button>
                    </div>
                  </div>
                </div>

                {#if showApply}
                  <div class="applybox">
                    <div class="ph">
                      确认写入飞控：{changedCount} 项参数（显式确认才写；写入串行走 RGCS 参数通道，以飞控回执为准）
                    </div>
                    {#if applying}
                      <div class="prog">
                        <div class="pfill" style="width:{(applyDone / Math.max(1, applyTotal)) * 100}%"></div>
                      </div>
                      <div class="dim small">写入中 {applyDone}/{applyTotal} …（请勿断电/断开飞控）</div>
                      <button class="btn danger" onclick={() => (stopRequested = true)}>在完成当前项后停止</button>
                    {:else if applyOk}
                      <div class="ok">
                        已写入 {applyOutcome?.written ?? applyDone} 项（飞控已回执）。请到参数面板核对参数值，必要时重新上电。
                      </div>
                    {:else}
                      {#if applyError}<div class="errbox">{applyError}</div>{/if}
                      <div class="dim small">
                        当前值来自参数面板已加载的值；未知显示
                        —。仍会按拟合值写入。写入前请再次确认飞控型号/罗盘编号与参数含义。
                      </div>
                      <div class="acts">
                        <button class="btn primary" onclick={() => void confirmApply()}>
                          确认写入 {changedCount} 项
                        </button>
                        <button class="btn" onclick={() => (showApply = false)}>取消</button>
                      </div>
                    {/if}
                  </div>
                {/if}
              {/if}

              {#if errorSeries.length > 0 || fieldSeries.length > 0}
                <div class="charts">
                  {#if errorSeries.length > 0}
                    <AnalysisChart
                      title="拟合误差（窗口内每样本）"
                      xLabel="时间 s"
                      yLabel="mGauss"
                      series={errorSeries}
                      height={170}
                    />
                  {/if}
                  {#if fieldSeries.length > 0}
                    <AnalysisChart
                      title="磁场模：拟合后 vs WMM 期望"
                      xLabel="时间 s"
                      yLabel="mGauss"
                      series={fieldSeries}
                      height={170}
                    />
                  {/if}
                </div>
              {/if}
            {/if}
          {/if}

          {#if data.param_text}
            <div class="defaults">
              <span>默认合并（各罗盘首个有效无电机拟合，与 WebTools Save Parameters 默认选择对应）</span>
              <button class="btn" onclick={downloadDefault}>下载 MAGFit.param</button>
            </div>
          {/if}
        {/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .mv {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 8px 10px 16px;
    color: #c9d5e1;
    font-size: 11px;
  }
  .hint {
    padding: 12px 4px;
    color: #8ea4b5;
    line-height: 1.7;
  }
  code {
    color: #9fd0ff;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 0 4px;
  }
  .controls {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 6px 8px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 5px;
  }
  .crow {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px 10px;
  }
  .controls label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: #8ea4b5;
    white-space: nowrap;
  }
  .controls label.chk {
    gap: 3px;
    color: #b8c7d6;
  }
  .controls input[type='number'] {
    width: 76px;
    font: inherit;
    font-size: 11px;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 4px;
  }
  .controls select {
    font: inherit;
    font-size: 11px;
    color: #dbe2ee;
    background: #070d13;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    padding: 2px 3px;
    max-width: 160px;
  }
  .glabel {
    color: #5d7486;
    font-size: 10px;
  }
  .runbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 7px 2px 3px;
  }
  .btn {
    font: inherit;
    font-size: 11px;
    color: #b8c7d6;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 4px;
    padding: 3px 9px;
    cursor: pointer;
    white-space: nowrap;
  }
  .btn:hover:not(:disabled) {
    color: #e6eef7;
    border-color: #2f6fa8;
  }
  .btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .btn.primary {
    color: #06090d;
    background: #4aa3ff;
    border-color: #4aa3ff;
    font-weight: 600;
  }
  .btn.primary:hover:not(:disabled) {
    color: #06090d;
    background: #6bb6ff;
  }
  .btn.danger {
    color: #ffb3b3;
    border-color: #4a1212;
    background: #1a0a0a;
  }
  .prog {
    flex: 0 0 120px;
    height: 6px;
    background: #0a1219;
    border: 1px solid #1b2a36;
    border-radius: 3px;
    overflow: hidden;
  }
  .pfill {
    height: 100%;
    background: #4aa3ff;
    transition: width 0.2s;
  }
  .stage {
    color: #8ea4b5;
  }
  .ok {
    color: #35d07f;
  }
  .note {
    color: #ffb020;
  }
  .dim {
    color: #5d7486;
  }
  .small {
    font-size: 10px;
    line-height: 1.6;
  }
  .errbox {
    margin: 5px 0;
    padding: 5px 7px;
    color: #ffb3b3;
    background: #1a0a0a;
    border: 1px solid #4a1212;
    border-radius: 4px;
    line-height: 1.6;
  }
  .errbox .code {
    color: #8ea4b5;
    font-size: 10px;
    margin-left: 4px;
  }
  .warnbox {
    margin: 4px 0;
    padding: 5px 7px;
    color: #e3c98e;
    background: #1a1307;
    border: 1px solid #38290f;
    border-radius: 4px;
    line-height: 1.6;
  }
  .results {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .summary {
    display: flex;
    flex-wrap: wrap;
    gap: 3px 12px;
    color: #8ea4b5;
    line-height: 1.6;
  }
  .summary b {
    color: #c9d5e1;
    font-weight: 600;
  }
  .summary em {
    color: #5d7486;
    font-style: normal;
    font-size: 10px;
  }
  .ctabs,
  .fit-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .ctab,
  .ftab {
    font: inherit;
    font-size: 11px;
    color: #9db1c2;
    background: #071018;
    border: 1px solid #1b2a36;
    border-radius: 4px;
    padding: 3px 8px;
    cursor: pointer;
  }
  .ctab:hover,
  .ftab:hover {
    color: #e6eef7;
    border-color: #2f6fa8;
  }
  .ctab.on,
  .ftab.on {
    color: #06090d;
    background: #4aa3ff;
    border-color: #4aa3ff;
  }
  .ftab.invalid {
    color: #a68c66;
  }
  .ftab.invalid.on {
    color: #1a1307;
    background: #d6a04a;
    border-color: #d6a04a;
  }
  .cmeta {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 14px;
    color: #8ea4b5;
  }
  .orient {
    padding: 5px 7px;
    border-radius: 4px;
    background: #0a1219;
    border: 1px solid #1b2a36;
    line-height: 1.65;
  }
  .orient.good {
    border-color: #12512f;
    background: #06180f;
  }
  .orient.bad {
    border-color: #4a1212;
    background: #1a0a0a;
  }
  .orient .oh {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 10px;
  }
  .orient .od {
    color: #9db1c2;
    font-size: 11px;
  }
  .cards {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .card {
    flex: 1 1 120px;
    min-width: 110px;
    padding: 4px 7px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 4px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .cl {
    color: #5d7486;
    font-size: 10px;
  }
  .cv {
    color: #e6eef7;
    font-size: 13px;
    font-weight: 600;
  }
  .cv i {
    font-style: normal;
    font-weight: 400;
    font-size: 9px;
    color: #5d7486;
  }
  .two {
    display: grid;
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr);
    gap: 6px;
  }
  @media (max-width: 560px) {
    .two {
      grid-template-columns: 1fr;
    }
  }
  .panel {
    min-width: 0;
    padding: 5px 7px;
    background: #0a1219;
    border: 1px solid #14222d;
    border-radius: 4px;
  }
  .ph {
    color: #8ea4b5;
    font-size: 10px;
    margin-bottom: 3px;
  }
  .pt {
    width: 100%;
    border-collapse: collapse;
    font-size: 10.5px;
  }
  .pt th {
    text-align: left;
    color: #5d7486;
    font-weight: 400;
    padding: 1px 4px 2px 0;
    border-bottom: 1px solid #14222d;
  }
  .pt td {
    padding: 1.5px 4px 1.5px 0;
    border-bottom: 1px solid #0f1c27;
    color: #9db1c2;
  }
  .pt .pn {
    color: #b8c7d6;
    font-family: ui-monospace, Consolas, monospace;
  }
  .pt .new {
    color: #35d07f;
    font-weight: 600;
  }
  .raw {
    margin: 0;
    color: #b8c7d6;
    font-size: 10.5px;
    line-height: 1.55;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: ui-monospace, Consolas, monospace;
  }
  .raw.param {
    max-height: 110px;
    overflow: auto;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 5px;
  }
  .applybox {
    padding: 6px 8px;
    border: 1px solid #5c451b;
    background: #12100a;
    border-radius: 4px;
    line-height: 1.65;
  }
  .charts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
    gap: 8px;
  }
  .defaults {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding-top: 4px;
    border-top: 1px solid #14222d;
    color: #8ea4b5;
    font-size: 10.5px;
  }
</style>
