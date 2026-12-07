<script lang="ts">
  /**
   * 「这个面板在 PX4 上做不到」的统一提示。
   *
   * ## 它现在的适用范围（**已经比最初小得多**）
   *
   * 最初所有面板都在 PX4 时显示这段提示，因为参数名全是 ArduPilot 的
   * （PID 的 ATC_RAT_*、执行器的 SERVOn_*、围栏的 FENCE_* …），PX4 上一个都不存在。
   * 照常渲染只会得到**一排「—」和写不进去的输入框**，比空白更糟：
   * 那会让人以为飞控坏了。
   *
   * 现在大部分面板已经**按 PX4 的参数名真做事了**，参数名集中在
   * src/lib/paramNames.ts，并由 scripts/check-px4-params.mjs 逐条对照
   * data/px4-params-1.18.txt（真机导出的 1200 个参数名）校验。
   *
   * 只剩两种地方还会用到这个提示：
   *
   *   1. **电机测试**：PX4 的电机编号由机型/混控决定，没有 ArduCopter 那种
   *      固定的 A/B/C/D 位置；猜错顺序的后果是「照着界面确认了错误的转向」。
   *      详见 MotorTestPanel 里的说明。
   *   2. **还没有 px4Groups 的 DSL 面板**：defs/*.json 里的参数名是 ArduPilot 的，
   *      而两边的对应关系只对部分面板查得清。查不清的不编 —— 编一套不存在的
   *      对应关系比说「这里做不到」更危险。
   *
   * ## 那 PX4 用户怎么办
   *
   * 参数面板能看能改（只是没有人类名/单位），校准与剩余功能去 QGC 或
   * PX4 自己的工具。这个提示里把出路写清楚，而不是只说「不支持」。
   */
  import { autopilotName, readAutopilot } from '../../lib/vehicleMode';

  const ap = $derived(readAutopilot());

  interface Props {
    /** 这个面板依赖什么，用来具体说清「缺的是什么」 */
    what: string;
    /** 一句话说清 PX4 下该去哪做这件事 */
    alt: string;
  }
  let { what, alt }: Props = $props();
</script>

<div class="aponly">
  <div class="h">
    <span class="ic">⚠</span>
    <b>此面板为 ArduPilot 专用</b>
  </div>
  <div class="body">
    <p>
      当前飞控是 <b>{autopilotName(ap)}</b>。这个面板依赖 <code>{what}</code>， 这些参数在 PX4 上<b>不存在</b>（PX4
      用的是另一套完全不同的参数体系）。
    </p>
    <p class="why">
      两边的参数<b>不是一一对应</b>的，所以这里不做自动映射—— 编一套不存在的对应关系比直接说「不适用」更危险。
    </p>
    <p class="alt"><b>PX4 上怎么做到这件事：</b>{alt}</p>
  </div>
</div>

<style>
  .aponly {
    padding: 10px 12px;
    font-size: 12px;
    line-height: 1.7;
    color: #9fb4c7;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .h {
    display: flex;
    align-items: center;
    gap: 6px;
    color: #d9a441;
    font-family: ui-sans-serif, system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  }
  .ic {
    font-size: 14px;
  }
  .body {
    background: #2a2113;
    border: 1px solid #4a3a1d;
    border-radius: 4px;
    padding: 8px 10px;
    font-family: ui-sans-serif, system-ui, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  }
  .body p {
    margin: 0 0 6px;
  }
  .body p:last-child {
    margin-bottom: 0;
  }
  .body b {
    color: #ffd479;
  }
  .why {
    color: #8aa4bb;
    font-size: 11px;
  }
  .alt {
    color: #8ee9b0;
    font-size: 11px;
  }
  code {
    font-family: ui-monospace, monospace;
    background: #1a1408;
    color: #ffb020;
    padding: 0 3px;
    border-radius: 2px;
  }
</style>
