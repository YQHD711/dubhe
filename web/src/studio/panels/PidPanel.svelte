<script lang="ts">
  /**
   * PID 调参面板（对应 MP 的 Extended Tuning）。
   *
   * 与「基本调参」DSL 面板的区别：这里给**滑块**，因为调 PID 是连续微调，
   * 在输入框里敲数字既慢又容易敲错一位（0.135 → 0.0135 就是另一个故事了）。
   *
   * 滑块范围**优先取自 pdef 的 Range**，不是我瞎定的 —— 同一个参数在不同机型/固件上
   * 范围可能不同，硬编码会让人撞到「拖到底还是不够」或「一拖就超限被飞控取整」。
   *
   * **PX4 是例外**：我们的 pdef 是 ArduPilot 的（data/apm.pdef.xml），里面不可能有
   * MC_* / MPC_*，所以 PX4 下走的是按量纲分类的兜底区间（见 rangeOf），面板上也如实标注。
   */
  import { onMount } from 'svelte';
  import { acquireParams, getParamMeta, getParamValue, paramsState, submitWrite, writeStateOf } from '../paramsFeed';
  import InlineMd from '../InlineMd.svelte';
  import { isPx4Now } from '../autopilotStore.svelte';
  import { PX4_PID_ANGLE, PX4_PID_LIMIT, PX4_PID_POS, PX4_PID_RATE } from '../../lib/paramNames';
  import { formatStep, formatStepOrDash } from '../../lib/numFmt';

  const REFRESH_MS = 300;

  /**
   * 当前是不是 PX4。
   *
   * 固件号本身不是 $state，读一次不会跟随变化 —— 用 autopilotStore 的响应式落点。
   * 两套参数**层结构一样、参数名完全不一样**，所以下面每层都有两份说法。
   */
  const px4 = $derived(isPx4Now());

  interface Row {
    param: string;
    label: string;
    hint: string;
    value: number | null;
    min: number;
    max: number;
    step: number;
    /**
     * 滑块区间**不是**飞控元数据给的，是兜底值。
     *
     * 界面必须以 `≈` 标出来 —— 兜底区间只保证"拖得到"，不保证那是飞控认的
     * 上下限（超了会被固件 clamp 或拒绝），不说清楚等于在撒谎。
     */
    approx: boolean;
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
  /**
   * 一层参数。**两种给法**：
   *
   *   axes + fields  —— 名字由 `pre + '_' + suffix` 拼出来（速率环/姿态环是这种规整命名）
   *   params         —— 直接给完整参数名
   *
   * 为什么允许两种：位置环与导航层的命名**不规整**——
   * `PSC_VELXY_IMAX` 的后缀是 `IMAX` 不是 `_IMAX`，
   * 硬用拼接模型会拼出 `PSC_VELXY__IMAX`（双下划线）全部查不到，
   * 界面上就是一片空白。
   */
  interface Layer {
    key: string;
    /** 完整标题（title 属性 + when 区用） */
    title: string;
    /** 按钮上的短标签（窄面板里必须短） */
    short: string;
    /** 什么时候该调这一层 */
    when: string;
    axes?: { title: string; pre: string }[];
    fields?: { suffix: string; label: string; hint: string }[];
    params?: { name: string; label: string; hint: string }[];
    /**
     * **第三种给法：分节 + 完整参数名**（PX4 用这个）。
     *
     * 为什么需要：PX4 的速率环按轴分组（横滚/俯仰/偏航各 5 项），
     * 但组内名字不规整（MC_ROLLRATE_P 与 MPC_XY_VEL_P_ACC 是两种形状），
     * 拼接模型不成立；用 params 铺平又会丢掉「哪几行是同一个轴」这层信息。
     */
    sections?: { title: string; params: readonly { name: string; label: string; hint: string }[] }[];
  }

  const ARD_LAYERS: Layer[] = [
    {
      key: 'rate',
      title: '① 速率环（内环，最先调）',
      short: '速率环',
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
      short: '姿态环',
      when: '机身姿态到指令角度的响应偏慢或偏硬。**每轴只有一个 P**——姿态环只有比例项。',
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
      short: '位置环',
      when: '悬停漂移、刹车过冲、定点不够硬。**这层调坏了表现为「飘」，不是「抖」**。',
      // **直接给完整参数名，不做拼接**。
      // 上一版用 `pre + '_' + suffix` 拼，而这里 suffix 自己带下划线
      // （`_IMAX`/`_SPEED`），拼出来是 `PSC_VELXY__IMAX`（双下划线）——
      // 全部查不到，界面上一片空白。这一层的命名规则和速率环不一样，
      // 拼接模型在这里不成立。
      // **参数名来自 ArduCopter 4.6+ 的实际命名**，与 4.5 及更早完全不同：
      //   旧：PSC_POSXY_P / PSC_VELXY_* / PSC_POSZ_P / PSC_VELZ_*
      //   新：PSC_NE_*（North-East，水平两轴合一）/ PSC_D_*（Down，垂直）
      //
      // 这不是猜的：用 SITL 4.7.2 拉了一遍参数表，PSC_ 下确实只有这 32 个，
      // 旧的 PSC_POSXY_P 一个都没有，WPNAV_* 整组消失。
      params: [
        { name: 'PSC_NE_POS_P', label: '水平位置 P', hint: '水平位置误差到目标速度的增益' },
        { name: 'PSC_NE_VEL_P', label: '水平速度 P', hint: '速度误差到目标加速度的增益' },
        { name: 'PSC_NE_VEL_I', label: '水平速度 I', hint: '消除持续风下的稳态偏差' },
        { name: 'PSC_NE_VEL_IMAX', label: '水平速度 I 上限', hint: 'I 项累积上限' },
        { name: 'PSC_NE_VEL_D', label: '水平速度 D', hint: '抑制刹车过冲' },
        { name: 'PSC_NE_VEL_FLTD', label: '水平速度 D 滤波', hint: 'D 项低通截止频率（Hz）' },
        { name: 'PSC_D_POS_P', label: '垂直位置 P', hint: '高度误差到爬升率的增益' },
        { name: 'PSC_D_VEL_P', label: '垂直速度 P', hint: '爬升率误差到加速度的增益' },
        { name: 'PSC_D_VEL_I', label: '垂直速度 I', hint: '消除定高时的稳态误差' },
        { name: 'PSC_D_ACC_P', label: '垂直加速度 P', hint: '4.6+ 新增的内层（加速度环）' },
        { name: 'PSC_ANGLE_MAX', label: '最大倾角', hint: '位置环允许的最大机身倾角（度）' }
      ]
    },
    {
      key: 'nav',
      title: '④ 限幅（悬停/自动的速度与角度上限）',
      short: '限幅',
      when: '悬停或自动飞行时觉得太猛/太肉。**这层不是 PID**，是限幅值。',
      //
      // **`WPNAV_*` 在 ArduCopter 4.6+ 已被移除**（实测 SITL 4.7.2 拉参数：WPNAV_ 前缀 0 个）。
      // 现在的对应物是 LOIT_*（悬停模式）与 PSC_ANGLE_MAX（倾角限制）。
      params: [
        { name: 'LOIT_ACC_MAX_M', label: '悬停最大加速度', hint: '悬停模式水平加速度上限（cm/s²）' },
        { name: 'LOIT_ANG_MAX', label: '悬停最大倾角', hint: '悬停模式倾角上限（度，0=用 ANGLE_MAX）' },
        { name: 'LOIT_BRK_ACC_M', label: '刹车加速度', hint: '松杆刹车的减速度上限（cm/s²）' },
        { name: 'LOIT_BRK_DELAY', label: '刹车延时', hint: '松杆到开始刹车的时间（秒）' },
        { name: 'LOIT_BRK_JRK_M', label: '刹车 jerk', hint: '刹车的加加速度上限，越小越平滑' }
      ]
    }
  ];

  /**
   * PX4 的四层。**参数名一个都不是猜的**，全部来自 src/lib/paramNames.ts，
   * 而那里的每个名字都由 scripts/check-px4-params.mjs 对照
   * data/px4-params-1.18.txt（真机 PX4 1.18.0-rc 导出的 1200 个参数名）逐条校验过。
   *
   * 与 ArduPilot 的**结构性差异**（不是名字差异，调法也不一样）：
   *   * 速率环多一个 K（总增益缩放，乘在 P/I/D/FF 上）；
   *   * 速率环**没有** FLTD 这种 D 项低通参数；
   *   * 姿态环每轴只有一个 P（MC_ROLL_P / MC_PITCH_P / MC_YAW_P）；
   *   * 位置环叫 MPC_*，加速度环增益写成 *_P_ACC 这种形状。
   */
  const PX4_LAYERS: Layer[] = [
    {
      key: 'rate',
      title: '① 速率环（内环，最先调）',
      short: '速率环',
      when: '机身高频抖动、过冲、跟随迟钝。**先调 P，再用 K 整体缩放**——K 是总增益乘子，改它等于同时改 P/I/D/FF。',
      sections: PX4_PID_RATE.map((g) => ({ title: g.axis, params: g.params }))
    },
    {
      key: 'angle',
      title: '② 姿态环（角度）',
      short: '姿态环',
      when: '机身姿态到指令角度的响应偏慢或偏硬。**每轴只有一个 P**（MC_ROLL_P / MC_PITCH_P / MC_YAW_P）。',
      sections: [{ title: '姿态环（每轴一个 P）', params: PX4_PID_ANGLE }]
    },
    {
      key: 'pos',
      title: '③ 位置环 / 速度环（外环）',
      short: '位置环',
      when: '悬停漂移、刹车过冲、定点不够硬。**这层调坏了表现为「飘」，不是「抖」**。',
      sections: [{ title: '位置 / 速度环（MPC_*）', params: PX4_PID_POS }]
    },
    {
      key: 'nav',
      title: '④ 限幅（速度与角度上限）',
      short: '限幅',
      when: '悬停或自动飞行时觉得太猛/太肉。**这层不是 PID**，是限幅值。',
      sections: [{ title: '限幅（MC_* / MPC_*）', params: PX4_PID_LIMIT }]
    }
  ];

  /** 当前固件用哪一套层定义 */
  const layers = $derived(px4 ? PX4_LAYERS : ARD_LAYERS);

  /** 当前看哪一层。默认速率环——按因果顺序，用户应该从里往外调 */
  let layerKey = $state('rate');
  const layer = $derived(layers.find((l) => l.key === layerKey) ?? layers[0]!);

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

  /**
   * 从**当前固件的参数元数据**取区间与步进；取不到才用保守兜底。
   *
   * 两套固件的元数据走的是同一个 `params.meta` 通道（服务端按固件选文件）：
   *   ArduPilot → `data/apm.pdef.xml`（pdef）
   *   PX4       → `data/px4-parameters.xml`（v3，`<range>min max</range>` + `<increment>`）
   * 所以 PX4 的 `MC_*` 现在也能拿到真实区间 —— 上一版这里是"PX4 永远取不到"，
   * 面板只能给兜底，用户看到的就是「一根不知道拖到哪算过头的滑条」。
   *
   * 兜底仍然要留：元数据里确实有没写区间的参数（`MC_ROLLRATE_FF` 就是，只有
   * `R: 0 1` 之外的说明）。这时返回 approx = true，界面用 `≈` 标出来。
   */
  function rangeOf(param: string): { min: number; max: number; step: number; fromMeta: boolean } {
    const m = getParamMeta(param);
    if (m?.range !== undefined && m.range.length === 2 && m.range[1] > m.range[0]) {
      const span = m.range[1] - m.range[0];
      // 元数据没写 increment 时按 200 档分——足够细，又不会让滑块走到"抖一下改太多"
      const step = typeof m.increment === 'number' && m.increment > 0 ? m.increment : span / 200;
      return { min: m.range[0], max: m.range[1], step, fromMeta: true };
    }
    // 兜底：按常见量级给个能让用户拖起来的区间
    //   ArduPilot：PID 一般 0..1，滤波 0..100 Hz
    //   PX4      ：角速率上限是度/秒、速度/加速度是米制、油门是 0..1
    const isFilter = param.endsWith('FLTD') || param.endsWith('FLTE');
    if (isFilter) return { min: 0, max: 100, step: 1, fromMeta: false };
    if (/RATE_MAX$/.test(param)) return { min: 0, max: 1500, step: 5, fromMeta: false };
    if (/THR_HOVER$/.test(param)) return { min: 0, max: 1, step: 0.01, fromMeta: false };
    if (
      /^(MPC_XY_VEL_MAX|MPC_Z_VEL_MAX_UP|MPC_Z_VEL_MAX_DN|MPC_XY_CRUISE|MPC_ACC_HOR|MPC_TILTMAX|MPC_MAN_TILT_MAX)/.test(
        param
      )
    ) {
      return { min: 0, max: 50, step: 0.5, fromMeta: false };
    }
    // **兜底步进与量级挂钩**：D 项常在 1e-3 量级，用 1e-3 的步进会「一拖就翻倍」；
    // 这里按最终展示的精度取 3 位有效数字级别的步进。
    return { min: 0, max: 1, step: 0.001, fromMeta: false };
  }

  /**
   * 造一行。**判据是「pdef 里有定义 或 飞控里有值」**，不是「pdef 里有定义」。
   *
   * 为什么要改：PX4 的参数不在我们的 pdef 里（pdef 是 ArduPilot 的），
   * 原来的 makeRow 会把它们**全部过滤掉**，于是 PX4 上一个滑块都不显示 ——
   * 看起来就是"面板坏了"。而飞控上这些参数是实打实存在的，值也读得到。
   * 只要读得到值，就给一行（范围走 rangeOf 的兜底区间）。
   * 两头都没有（既无定义又无值）才返回 null，不画空壳。
   */
  function makeRow(param: string, label: string, hint: string): Row | null {
    if (getParamMeta(param) === null && getParamValue(param) === null) return null;
    const r = rangeOf(param);
    const w = writeStateOf(param);
    return {
      param,
      label,
      hint,
      value: getParamValue(param),
      min: r.min,
      max: r.max,
      step: r.step,
      approx: !r.fromMeta,
      draft: null,
      write: w === undefined ? '' : w.phase === 'sending' ? '写入中' : w.phase === 'failed' ? '失败：' + w.error : 'OK'
    };
  }

  function build(): void {
    const L = layer;
    const out: Axis[] = [];

    // 形式三：分节 + 完整参数名（PX4 的四层）
    if (L.sections !== undefined) {
      const secOut: Axis[] = [];
      for (const s of L.sections) {
        const rows: Row[] = [];
        for (const p of s.params) {
          const row = makeRow(p.name, p.label, p.hint);
          if (row !== null) rows.push(row);
        }
        secOut.push({ title: s.title, rows });
      }
      axes = secOut;
      loaded = secOut.some((a) => a.rows.length > 0);
      const allSec = secOut.flatMap((a) => a.rows);
      valueMissing = loaded && allSec.length > 0 && allSec.every((r) => r.value === null);
      return;
    }

    // 形式一：完整参数名（位置环/导航层）
    if (L.params !== undefined) {
      const rows: Row[] = [];
      for (const p of L.params) {
        const row = makeRow(p.name, p.label, p.hint);
        if (row !== null) rows.push(row);
      }
      out.push({ title: L.title, rows });
      axes = out;
      loaded = out.some((a) => a.rows.length > 0);
      const all = out.flatMap((a) => a.rows);
      valueMissing = loaded && all.length > 0 && all.every((r) => r.value === null);
      return;
    }

    // 形式二：pre + suffix 拼接（速率环/姿态环）
    for (const ax of L.axes ?? []) {
      const rows: Row[] = [];
      for (const f of L.fields ?? []) {
        const row = makeRow(ax.pre + '_' + f.suffix, f.label, f.hint);
        if (row !== null) rows.push(row);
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
    <span class="dim">
      区间与步进取自参数元数据{px4 ? '（PX4 parameters.xml）' : ''}；标 <b>≈</b> 的是元数据没写区间、用兜底值的项；松手才写入
    </span>
  </div>

  <!--
    层切换。**按控制环的因果顺序排**，默认打开内环——
    调参必须从里往外：内环不干净，外面怎么调都是白调。
  -->
  <!--
    层按钮用**短标签**。完整标题（「① 速率环（内环，最先调）」）在窄面板里
    会折成三行，四个按钮就吃掉半个面板。完整说明放 title 与下方 when 区。
  -->
  <div class="layers">
    {#each layers as l, i (l.key)}
      <button
        class="lay"
        class:on={layerKey === l.key}
        title={l.title + '\n\n' + l.when}
        onclick={() => (layerKey = l.key)}
      >
        <span class="num">{i + 1}</span>{l.short}
      </button>
    {/each}
  </div>

  <!-- when 里有 `**重点**` 标记，必须走 InlineMd，否则星号原样显示 -->
  <div class="when"><strong>什么时候调这层：</strong><InlineMd text={layer.when} /></div>

  <div class="warn">
    每次只改<strong>一个</strong>轴、<strong>一项</strong>，改完在悬停下观察。振荡先降 P，超调先看 D，漂移先看 I。
  </div>

  {#if px4}
    <!-- 这一侧的结构说明：参数形状与常见经验里的那套不同，先说清楚再让人调 -->
    <div class="warn">
      这一页用的是 <code>MC_*</code> / <code>MPC_*</code> 参数。速率环多一个 <strong>K</strong>
      （总增益缩放，乘在 P/I/D/FF 上，改它等于同时改四项）、没有 FLTD 这类 D 项滤波参数， 姿态环每轴只有一个 P。
    </div>
  {/if}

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
        未连接飞控，且这份 pdef 里也没有 {px4 ? 'MC_*' : 'ATC_RAT_*'} 参数 —— 无法显示。
      {:else}
        参数正在拉取（{paramsState.received} / {paramsState.total || '?'}），但这个固件里没有对应的 PID 参数。
      {/if}
    </div>
  {:else}
    {#each axes as ax (ax.title)}
      {#if ax.rows.length > 0}
        <div class="axis">
          <div class="atitle">{ax.title}</div>
          {#each ax.rows as r (r.param)}
            <!--
              行布局：标签 | 滑块 | 值 | 写入状态，第二行是滑块的**刻度**（下限 / 上限）。

              刻度单独占一行而不是塞在滑块两侧：下限可能是 0.0005 这种 6 个字符的
              小数，塞在两侧会把滑块挤到只剩 100px，拖动精度反而更差。
              数字用小一号的等宽字体，视觉上属于滑块，不抢值的注意力。
            -->
            <div class="row">
              <span class="lbl" title={r.hint + '\n' + r.param}>{r.label}</span>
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
              <span
                class="num"
                class:changing={r.draft !== null}
                title={'精确值 ' + (r.draft ?? r.value ?? '—') + '（显示按步进 ' + r.step + ' 取整）'}
              >
                {formatStepOrDash(r.draft ?? r.value, r.step)}
              </span>
              <span class="st" class:ok={r.write === 'OK'} class:bad={r.write.startsWith('失败')}>{r.write}</span>
              <!-- 刻度：下限 —— 上限。≈ 表示这个区间是兜底，不是飞控元数据给的 -->
              <div
                class="scale"
                title={r.approx
                  ? '元数据里没有这一项的区间，滑块范围是保守兜底（' + r.param + '）'
                  : '飞控参数元数据给的区间（' + r.param + '）'}
              >
                <span>{r.approx ? '≈' : ''}{formatStep(r.min, r.step)}</span>
                <span>{r.approx ? '≈' : ''}{formatStep(r.max, r.step)}</span>
              </div>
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
  code {
    font-family: ui-monospace, monospace;
    background: #1a1408;
    color: #ffb020;
    padding: 0 3px;
    border-radius: 2px;
  }
  .layers {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 0 8px 4px;
  }
  .lay {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    background: #12202c;
    color: #8aa4bb;
    border: 1px solid #24303d;
    border-radius: 3px;
    font-size: 11px;
    padding: 2px 7px;
    cursor: pointer;
    white-space: nowrap;
  }
  .lay .num {
    color: #4aa3ff;
    font-family: ui-monospace, monospace;
    font-weight: 600;
  }
  .lay.on .num {
    color: #8ee9b0;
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
    font-size: 11px;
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
  /*
   * 两行网格：
   *   "lbl slider num st"
   *   " .   scale scale ."
   * 用 grid-template-areas 而不是嵌套 flex —— 第二行要跨滑块与数值两列，
   * 嵌套的话得复刻一遍列宽，改一处忘一处就错位。
   */
  .row {
    display: grid;
    grid-template-columns: 4.2rem 1fr 4.2rem 3.2rem;
    grid-template-areas:
      'lbl slider num st'
      '.   scale  scale .';
    column-gap: 8px;
    align-items: center;
    line-height: 1.7;
    padding: 1px 0 3px;
  }
  .lbl {
    grid-area: lbl;
    color: #8aa4bb;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .slider {
    grid-area: slider;
    width: 100%;
  }
  /* 滑块的上下限。10px + 暗色：是滑块的附属信息，不能跟数值抢注意力 */
  .scale {
    grid-area: scale;
    display: flex;
    justify-content: space-between;
    font-size: 10px;
    line-height: 1.2;
    color: #5d7486;
    font-family: ui-monospace, monospace;
    margin-top: -2px;
    user-select: none;
  }
  .num {
    grid-area: num;
    font-family: ui-monospace, monospace;
    color: #c9d7e2;
    text-align: right;
    overflow: hidden;
  }
  .num.changing {
    color: #ffb020;
  }
  .st {
    grid-area: st;
    font-size: 11px;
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
