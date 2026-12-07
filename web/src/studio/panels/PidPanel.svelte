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

  /**
   * 参数按**控制环**分四层，而不是一锅端。
   *
   * 为什么要分层：ArduCopter 的控制是级联的——
   * 位置环算速度、速度环算角度、姿态环算角速度、速率环算电机输出。
   * 调参的因果方向也是这个顺序：**先让内环干净，调外环才有意义**。
   * 一锅端会让人从位置环开始调，然后在外环振荡里永远找不到原因。
   *
   * 每层给一句「什么时候该调这一层」，比只列参数有用。
   */
  interface Layer {
    key: string;
    title: string;
    /** 什么时候该调这一层 */
    when: string;
    axes: { title: string; pre: string }[];
    fields: { suffix: string; label: string; hint: string }[];
  }

  const LAYERS: Layer[] = [
    {
      key: 'rate',
      title: '① 速率环（内环，最先调）',
      when: '机身高频抖动、过冲、跟随迟钝。**所有其他环都依赖这个**——内环不干净，外面怎么调都是白调。',
      axes: [
        { title: '横滚 (Roll)', pre: 'ATC_RAT_RLL' },
        { title: '俯仰 (Pitch)', pre: 'ATC_RAT_PIT' },
        { title: '偏航 (Yaw)', pre: 'ATC_RAT_YAW' }
      ],
      fields: [
        { suffix: 'P', label: 'P', hint: '主要增益。振荡先降它' },
        { suffix: 'I', label: 'I', hint: '消除稳态误差。过低会漂移，过高会慢振荡' },
        { suffix: 'D', label: 'D', hint: '抑制超调。过高会放大噪声与振动' },
        { suffix: 'FF', label: 'FF', hint: '前馈：按角速度指令直接给输出，减小跟随误差（4.0+）' },
        { suffix: 'FLTD', label: 'D 滤波', hint: 'D 项低通截止频率（Hz）。振动大就往下调' }
      ]
    },
    {
      key: 'angle',
      title: '② 姿态环（角度）',
      when: '机身姿态到指令角度的响应偏慢或偏硬。**每轴只有一个 P**——ArduPilot 的姿态环只有比例项。',
      axes: [
        { title: '横滚 (Roll)', pre: 'ATC_ANG_RLL' },
        { title: '俯仰 (Pitch)', pre: 'ATC_ANG_PIT' },
        { title: '偏航 (Yaw)', pre: 'ATC_ANG_YAW' }
      ],
      fields: [{ suffix: 'P', label: '角度 P', hint: '越大越快地追角度指令，过大会在速率环上振荡' }]
    },
    {
      key: 'pos',
      title: '③ 位置环 / 速度环（外环）',
      when: '悬停漂移、刹车过冲、定点不够硬。**这层调坏了表现为「飘」，不是「抖」**。',
      axes: [
        { title: '水平 (XY)', pre: 'PSC_POSXY' },
        { title: '水平速度 (XY)', pre: 'PSC_VELXY' },
        { title: '高度 (Z)', pre: 'PSC_POSZ' },
        { title: '垂直速度 (Z)', pre: 'PSC_VELZ' }
      ],
      fields: [
        { suffix: 'P', label: 'P', hint: '位置/速度误差到目标速度/加速度的增益' },
        { suffix: 'I', label: 'I', hint: '只有速度环有。消除持续风下的稳态偏差' },
        { suffix: 'D', label: 'D', hint: '只有水平速度环有。抑制刹车过冲' },
        { suffix: '_IMAX', label: 'I 上限', hint: 'I 项累积上限，防止大偏差后长时间恢复不过来' },
        { suffix: '_FILT', label: '滤波', hint: '该环的低通截止频率（Hz）' }
      ]
    },
    {
      key: 'nav',
      title: '④ 导航（自动模式的速度/角度上限）',
      when: '自动任务飞得太猛或太慢、转弯半径不合适。**这层不是 PID**，是限幅。',
      axes: [{ title: '航点', pre: 'WPNAV' }],
      fields: [
        { suffix: '_SPEED', label: '水平速度', hint: '自动模式水平速度上限（cm/s）' },
        { suffix: '_SPEED_UP', label: '上升速度', hint: '自动模式爬升速度上限（cm/s）' },
        { suffix: '_SPEED_DN', label: '下降速度', hint: '自动模式下降速度上限（cm/s）' }
      ]
    }
  ];

  /** 当前看哪一层。默认速率环——按因果顺序，用户应该从里往外调 */
  let layerKey = $state('rate');
  const layer = $derived(LAYERS.find((l) => l.key === layerKey) ?? LAYERS[0]!);

  // 换层要重建 rows（不同层的参数完全不同）
  $effect(() => {
    // 读一次 layerKey 建立依赖（它唯一的用途就是当变更信号）
    const k = layerKey;
    if (k !== '' && loaded) build();
  });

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
    const L = layer;
    const out: Axis[] = [];
    for (const ax of L.axes) {
      const rows: Row[] = [];
      for (const f of L.fields) {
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

  <!--
    层切换。**按控制环的因果顺序排**，默认打开内环——
    调参必须从里往外：内环不干净，外面怎么调都是白调。
  -->
  <div class="layers">
    {#each LAYERS as l (l.key)}
      <button class="lay" class:on={layerKey === l.key} onclick={() => (layerKey = l.key)}>
        {l.title}
      </button>
    {/each}
  </div>

  <div class="when"><strong>什么时候调这层：</strong>{layer.when}</div>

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
  .layers {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 0 8px 4px;
  }
  .lay {
    background: #12202c;
    color: #8aa4bb;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 10px;
    padding: 2px 8px;
    cursor: pointer;
  }
  .lay:hover {
    background: #182838;
  }
  .lay.on {
    background: #1b3550;
    color: #cfe3f5;
    border-color: #2f557f;
  }
  .when {
    margin: 0 8px 6px;
    padding: 5px 8px;
    background: #0d1a22;
    border-left: 3px solid #4aa3ff;
    border-radius: 3px;
    font-size: 10px;
    color: #9fb4c7;
    line-height: 1.65;
  }
  .when strong {
    color: #cfe3f5;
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
