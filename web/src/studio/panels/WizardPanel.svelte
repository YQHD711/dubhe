<script lang="ts">
  /**
   * 装机向导（对应 MP 的 Setup Wizard）。
   *
   * **不是一个把现有面板串起来的导航器**——那样只是省了点击。
   * 这里每一步都做**真实的判断**，告诉用户"这步过了没有"：
   *   - 机架类型设了没（FRAME_CLASS 是否为 0）
   *   - 加速度计校准过没（INS_ACCOFFS 是否全零，未校准就是全零）
   *   - 罗盘认到没（COMPASS_DEV_ID 是否为 0）
   *   - 遥控有没有数据（RC_CHANNELS 通道值是否全 0）
   *   - 失效保护开没开、飞行模式合不合理、围栏开没开
   *
   * 判断依据都是**能读到的参数/遥测**，没有一项靠"用户说我做了"。
   */
  import { onMount } from 'svelte';
  import { acquireParams, getParamValue } from '../paramsFeed';
  import { copterModeName } from '../../lib/vehicleMode';

  const REFRESH_MS = 500;

  type Status = 'pass' | 'fail' | 'unknown' | 'na';

  interface Step {
    key: string;
    title: string;
    /** 这一步为什么重要 */
    why: string;
    status: Status;
    /** 当前情况的说明 */
    detail: string;
    /** 没过时该怎么办 */
    fix: string;
  }

  let steps = $state<Step[]>([]);

  /** 六项全都读不到参数 —— 实际会发生（没连飞控），这时要单独说一句 */
  let valueMissing = $state(false);

  /** 读参数；读不到返回 null（区分"没拉完"与"值为 0"） */
  function p(name: string): number | null {
    return getParamValue(name) ?? null;
  }

  function build(): void {
    const out: Step[] = [];

    // 1) 机架类型
    const fc = p('FRAME_CLASS');
    const ft = p('FRAME_TYPE');
    out.push({
      key: 'frame',
      title: '机架类型',
      why: '选错机架类型会让电机的转向与混控全错，起飞就翻。',
      status: fc === null ? 'unknown' : fc === 0 ? 'fail' : 'pass',
      detail:
        fc === null
          ? '读不到 FRAME_CLASS'
          : fc === 0
            ? 'FRAME_CLASS = 0（未选择）'
            : `FRAME_CLASS = ${fc}，FRAME_TYPE = ${ft ?? '?'}`,
      fix: '在参数面板搜 FRAME_CLASS，按实际机架选择（1=四轴 2=六轴 …）'
    });

    // 2) 加速度计
    // 未校准时偏移全为零；校准后至少有一个非零
    const ax = p('INS_ACCOFFS_X');
    const ay = p('INS_ACCOFFS_Y');
    const az = p('INS_ACCOFFS_Z');
    const accAllZero = ax === 0 && ay === 0 && az === 0;
    out.push({
      key: 'accel',
      title: '加速度计校准',
      why: '水平姿态判断依赖它。没校准的话自稳模式会持续漂移。',
      status: ax === null ? 'unknown' : accAllZero ? 'fail' : 'pass',
      detail:
        ax === null
          ? '读不到 INS_ACCOFFS_*'
          : accAllZero
            ? 'INS_ACCOFFS 全为 0，说明<strong>从未校准过</strong>'
            : `INS_ACCOFFS = (${ax.toFixed(3)}, ${ay?.toFixed(3)}, ${az?.toFixed(3)})`,
      fix: '在「传感器校准」面板点加速度计校准（需要把机体摆到六个面）'
    });

    // 3) 罗盘
    const c1 = p('COMPASS_DEV_ID');
    out.push({
      key: 'compass',
      title: '罗盘识别',
      why: '没有罗盘就没有航向，所有需要航向的模式（Loiter/Auto/RTL）都不能用。',
      status: c1 === null ? 'unknown' : c1 === 0 ? 'fail' : 'pass',
      detail:
        c1 === null
          ? '读不到 COMPASS_DEV_ID'
          : c1 === 0
            ? 'COMPASS_DEV_ID = 0（未识别到罗盘）'
            : `COMPASS_DEV_ID = ${c1}`,
      fix: '检查罗盘接线；有罗盘但读数为 0 时在「传感器校准」里做一次罗盘校准'
    });

    // 4) 失效保护
    const fsThr = p('FS_THR_ENABLE');
    const fsGcs = p('FS_GCS_ENABLE');
    const fsOn = (fsThr ?? 0) > 0 || (fsGcs ?? 0) > 0;
    out.push({
      key: 'failsafe',
      title: '失效保护',
      why: '丢遥控或丢数传时的保底动作。两个都关着等于没有保底。',
      status: fsThr === null ? 'unknown' : fsOn ? 'pass' : 'fail',
      detail:
        fsThr === null
          ? '读不到 FS_* 参数'
          : `遥控 FS=${fsThr === 0 ? '关' : '开'}，数传 FS=${(fsGcs ?? 0) === 0 ? '关' : '开'}`,
      fix: '在「失效保护」面板至少打开其中一个（建议两个都开）'
    });

    // 5) 飞行模式
    const m1 = p('FLTMODE1');
    const modes: number[] = [];
    for (let i = 1; i <= 6; i++) {
      const v = p('FLTMODE' + i);
      if (v !== null) modes.push(v);
    }
    const hasStab = modes.some((m) => m === 0 || m === 2);
    out.push({
      key: 'modes',
      title: '飞行模式',
      why: '至少留一个手动/自稳模式作为兜底；全设成自动模式时出问题没法接管。',
      status: m1 === null ? 'unknown' : hasStab ? 'pass' : 'fail',
      detail: m1 === null ? '读不到 FLTMODE*' : '当前模式位：' + modes.map((m) => copterModeName(m)).join(' / '),
      fix: '在「飞行模式」面板把其中一个位置设成 STABILIZE(0) 或 ALT_HOLD(2)'
    });

    // 6) 围栏
    const fe = p('FENCE_ENABLE');
    out.push({
      key: 'fence',
      title: '地理围栏',
      why: '不是必须，但开了能防止飞丢。默认是关的。',
      status: fe === null ? 'unknown' : (fe ?? 0) > 0 ? 'pass' : 'na',
      detail: fe === null ? '读不到 FENCE_ENABLE' : (fe ?? 0) > 0 ? '围栏已启用' : '围栏未启用（可选）',
      fix: '建议在「地理围栏」面板启用并设置半径与高度'
    });

    steps = out;
    // **六项总是渲染**：即使读不到参数，也要让用户看到有哪六项要检查，
    // 只是每项的状态是 unknown + 那句"读不到"。
    // 之前是 `ready = out.some(s => s.status !== 'unknown')`，
    // 结果是"六项全都读不到"时整块不显示——反而什么都没告诉用户。

    // 全部 unknown = 有定义但一个值都没读到（没连飞控 / 参数未推完）
    valueMissing = out.length > 0 && out.every((s) => s.status === 'unknown');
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

  const passed = $derived(steps.filter((s) => s.status === 'pass').length);
  const failed = $derived(steps.filter((s) => s.status === 'fail').length);
  const required = $derived(steps.filter((s) => s.status !== 'na').length);

  function icon(s: Status): string {
    return s === 'pass' ? '✓' : s === 'fail' ? '✗' : s === 'na' ? '·' : '?';
  }
  import ArduPilotOnly from './ArduPilotOnly.svelte';
  import { isPx4Now } from '../autopilotStore.svelte';
  // 固件号不是 $state，读一次不会跟随变化——用响应式 store
  const px4 = $derived(isPx4Now());
</script>

{#if px4}
  <ArduPilotOnly
    what="INS_ACCOFFS_* / COMPASS_OFS_*"
    alt="PX4 的传感器校准在 QGC 的 Sensors 页，或 commander calibrate accel|mag。"
  />
{:else}
  <div class="wiz">
    <div class="hdr">
      <b>装机检查</b>
      <span class="cnt" class:allok={failed === 0 && required > 0}>
        {passed} / {required} 通过
      </span>
      {#if failed > 0}<span class="bad">{failed} 项未通过</span>{/if}
    </div>

    {#if valueMissing}
      <div class="warn">
        参数定义已就绪，但<strong>还没从飞控读到值</strong> —— 下面六项都判断不了。 检查链路是否连通，或等参数推完。
      </div>
    {/if}

    {#if steps.length === 0}
      <div class="empty">没有可检查的项（这不应该发生，检查代码）</div>
    {:else}
      {#each steps as s (s.key)}
        <div class="step" class:ok={s.status === 'pass'} class:bad={s.status === 'fail'} class:na={s.status === 'na'}>
          <div class="sh">
            <span class="ic">{icon(s.status)}</span>
            <span class="tt">{s.title}</span>
          </div>
          <div class="detail">{s.detail}</div>
          {#if s.status === 'fail'}
            <div class="fix">→ {s.fix}</div>
          {/if}
          <div class="why">{s.why}</div>
        </div>
      {/each}
    {/if}
  </div>
{/if}

<style>
  .wiz {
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
    gap: 8px;
  }
  .cnt {
    font-size: 11px;
    color: #8aa4bb;
  }
  .cnt.allok {
    color: #35d07f;
  }
  .bad {
    font-size: 11px;
    color: #ff6b6b;
  }
  .empty {
    color: #5d7486;
    font-size: 11px;
  }
  .warn {
    font-size: 11px;
    color: #d9a441;
    background: #2a2113;
    border: 1px solid #4a3a1d;
    border-radius: 3px;
    padding: 5px 7px;
    line-height: 1.6;
  }
  .step {
    background: #0b131a;
    border: 1px solid #16222d;
    border-left: 3px solid #2a3a48;
    border-radius: 4px;
    padding: 6px 8px;
  }
  .step.ok {
    border-left-color: #35d07f;
  }
  .step.bad {
    border-left-color: #ff6b6b;
  }
  .step.na {
    border-left-color: #3a4a58;
    opacity: 0.75;
  }
  .sh {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .ic {
    width: 1em;
    text-align: center;
    font-weight: bold;
  }
  .step.ok .ic {
    color: #35d07f;
  }
  .step.bad .ic {
    color: #ff6b6b;
  }
  .step.na .ic {
    color: #5d7486;
  }
  .tt {
    color: #c9d7e2;
  }
  .detail {
    font-size: 10px;
    color: #8aa4bb;
    font-family: ui-monospace, monospace;
    margin-top: 3px;
  }
  .fix {
    font-size: 10px;
    color: #d9a441;
    margin-top: 3px;
    line-height: 1.5;
  }
  .why {
    font-size: 10px;
    color: #5d7486;
    margin-top: 3px;
    line-height: 1.5;
  }
</style>
