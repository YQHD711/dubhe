<script lang="ts">
  /**
   * PID 调参面板（对应 MP 的 Extended Tuning）。
   *
   * 与「基本调参」DSL 面板的区别：这里给**滑块**，因为调 PID 是连续微调，
   * 在输入框里敲数字既慢又容易敲错一位（0.135 → 0.0135 就是另一个故事了）。
   *
   * 滑块范围**取自 pdef 的 Range**，不是我瞎定的 —— 同一个参数在不同机型/固件上
   * 范围可能不同，硬编码会让人撞到"拖到底还是不够"或"一拖就超限被飞控取整"。
   */
  import { onMount } from 'svelte';
  import { acquireParams, getParamMeta, getParamValue, paramsState, submitWrite, writeStateOf } from '../paramsFeed';

  const REFRESH_MS = 300;

  interface Row {
    param: string;
    label: string;
    hint: string;
    value: number | null;
    min: number;
    max: number;
    step: number;
    /** 拖动中的草稿值（松手才写） */
    draft: number | null;
    write: string;
  }
  interface Axis {
    title: string;
    rows: Row[];
  }

  const AXES = [
    { title: '横滚 (Roll)', pre: 'ATC_RAT_RLL' },
    { title: '俯仰 (Pitch)', pre: 'ATC_RAT_PIT' },
    { title: '偏航 (Yaw)', pre: 'ATC_RAT_YAW' }
  ];

  /** 每轴要显示的项：参数后缀 + 人话标签 + 说明 */
  const FIELDS: { suffix: string; label: string; hint: string }[] = [
    { suffix: 'P', label: '速率 P', hint: '主要增益。振荡先降它' },
    { suffix: 'I', label: '速率 I', hint: '消除稳态误差。过低会漂移，过高会慢振荡' },
    { suffix: 'D', label: '速率 D', hint: '抑制超调。过高会放大噪声与振动' },
    { suffix: 'FF', label: '前馈 FF', hint: '按角速度指令直接给输出，减小跟随误差（4.0+）' },
    { suffix: 'FLTD', label: 'D 滤波', hint: 'D 项低通截止频率（Hz）。振动大就往下调' }
  ];

  let axes = $state<Axis[]>([]);
  let loaded = $state(false);
  /**
   * 有元数据但一个值都没读到 —— 实际会发生（没连飞控 / 参数还没推完）。
   * 这时滑块会渲染在默认位置，看起来像"飞控里的值是 0.2"，其实不是。
   */
  let valueMissing = $state(false);

  /** 从 pdef 取范围；取不到就给一个保守区间并标出来 */
  function rangeOf(param: string): { min: number; max: number; step: number; fromPdef: boolean } {
    const m = getParamMeta(param);
    if (m?.range !== undefined && m.range.length === 2) {
      const step = typeof m.increment === 'number' && m.increment > 0 ? m.increment : (m.range[1] - m.range[0]) / 200;
      return { min: m.range[0], max: m.range[1], step, fromPdef: true };
    }
    // pdef 里没有范围时按 ArduPilot 的常见量级给个兜底（PID 一般 0..1，滤波 0..100）
    const isFilter = param.endsWith('FLTD') || param.endsWith('FLTE');
    return isFilter ? { min: 0, max: 100, step: 1, fromPdef: false } : { min: 0, max: 1, step: 0.001, fromPdef: false };
  }

  function build(): void {
    const out: Axis[] = [];
    for (const ax of AXES) {
      const rows: Row[] = [];
      for (const f of FIELDS) {
        const param = ax.pre + '_' + f.suffix;
        const meta = getParamMeta(param);
        // 参数不存在时**不显示**这一行，而不是显示一个永远写不进去的空壳
        if (meta === null) continue;
        const r = rangeOf(param);
        const w = writeStateOf(param);
        rows.push({
          param,
          label: f.label,
          hint: f.hint,
          value: getParamValue(param),
          min: r.min,
          max: r.max,
          step: r.step,
          draft: null,
          write:
            w === undefined ? '' : w.phase === 'sending' ? '写入中' : w.phase === 'failed' ? '失败：' + w.error : 'OK'
        });
      }
      out.push({ title: ax.title, rows });
    }
    axes = out;
    loaded = out.some((a) => a.rows.length > 0);
    // 全部行的 value 都是 null -> 有定义但没值
    const allRows = out.flatMap((a) => a.rows);
    valueMissing = loaded && allRows.length > 0 && allRows.every((r) => r.value === null);
  }

  function onSlide(row: Row, v: number): void {
    row.draft = v;
  }

  /** 松手/失焦才写：拖动过程中每毫秒发一次会把服务端的串行队列打爆 */
  function onCommit(row: Row, v: number): void {
    row.draft = null;
    submitWrite(row.param, v);
  }

  onMount(() => {
    const release = acquireParams();
    const timer = window.setInterval(build, REFRESH_MS);
    build();
    return () => {
      window.clearInterval(timer);
      release();
    };
  });
</script>

<div class="pid">
  <div class="hdr">
    <b>PID 调参</b>
    <span class="dim">范围与步进取自 pdef；松手才写入</span>
  </div>

  <div class="warn">
    每次只改<strong>一个</strong>轴、<strong>一项</strong>，改完在悬停下观察。振荡先降 P，超调先看 D，漂移先看 I。
  </div>

  {#if valueMissing}
    <div class="warn">
      参数定义已就绪，但<strong>还没从飞控读到值</strong>（滑块位置不代表当前值）。 检查链路是否连通，或等参数推完再拖。
    </div>
  {/if}

  {#if !loaded}
    <!-- 与围栏面板同理：loaded 的判断是「pdef 里有 ATC_RAT_* 就算 loaded」，
         所以在没连飞控时也会渲染滑块（值显示 —）。
         走到这里只可能是 pdef 里没有这些参数。 -->
    <div class="empty">
      {#if paramsState.stage === 'idle'}
        未连接飞控，且这份 pdef 里也没有 ATC_RAT_* 参数 —— 无法显示。
      {:else}
        参数正在拉取（{paramsState.received} / {paramsState.total || '?'}），但这个固件的 pdef 里没有 PID 参数。
      {/if}
    </div>
  {:else}
    {#each axes as ax (ax.title)}
      {#if ax.rows.length > 0}
        <div class="axis">
          <div class="atitle">{ax.title}</div>
          {#each ax.rows as r (r.param)}
            <div class="row">
              <span class="lbl" title={r.hint}>{r.label}</span>
              <input
                class="slider"
                type="range"
                min={r.min}
                max={r.max}
                step={r.step}
                value={r.draft ?? r.value ?? r.min}
                oninput={(e) => onSlide(r, Number((e.currentTarget as HTMLInputElement).value))}
                onchange={(e) => onCommit(r, Number((e.currentTarget as HTMLInputElement).value))}
              />
              <span class="num" class:changing={r.draft !== null}>
                {(r.draft ?? r.value ?? 0).toFixed(r.step < 0.01 ? 4 : 2)}
              </span>
              <span class="st" class:ok={r.write === 'OK'} class:bad={r.write.startsWith('失败')}>{r.write}</span>
            </div>
          {/each}
        </div>
      {/if}
    {/each}
  {/if}
</div>

<style>
  .pid {
    height: 100%;
    overflow: auto;
    padding: 8px;
    font-size: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .hdr {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .dim {
    color: #5d7486;
    font-size: 11px;
  }
  .warn {
    font-size: 11px;
    color: #d9a441;
    background: #2a2113;
    border: 1px solid #4a3a1d;
    border-radius: 3px;
    padding: 4px 6px;
    line-height: 1.5;
  }
  .empty {
    color: #5d7486;
    font-size: 11px;
  }
  .axis {
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 6px 8px;
  }
  .atitle {
    color: #4aa3ff;
    font-size: 11px;
    margin-bottom: 4px;
  }
  .row {
    display: grid;
    grid-template-columns: 4.5rem 1fr 4rem 4rem;
    gap: 8px;
    align-items: center;
    line-height: 1.9;
  }
  .lbl {
    color: #8aa4bb;
  }
  .slider {
    width: 100%;
  }
  .num {
    font-family: ui-monospace, monospace;
    color: #c9d7e2;
    text-align: right;
  }
  .num.changing {
    color: #ffb020;
  }
  .st {
    font-size: 10px;
    color: #5d7486;
    text-align: right;
  }
  .st.ok {
    color: #35d07f;
  }
  .st.bad {
    color: #ff6b6b;
  }
</style>
