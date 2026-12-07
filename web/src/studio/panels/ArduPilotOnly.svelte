<script lang="ts">
  /**
   * 「这个面板是 ArduPilot 专用」的统一提示。
   *
   * ## 为什么需要它
   *
   * 我们绝大多数的面板是**按 ArduPilot 的参数名写死**的：
   *   PID 调参      ATC_RAT_RLL_P
   *   执行器        SERVOn_FUNCTION
   *   起飞前检查     BATT_ARM_VOLT / INS_ACCOFFS_*
   *   围栏          FENCE_ENABLE
   *   DSL 面板 19 个 全是一串 ArduPilot 参数
   *
   * 接 PX4 时这些参数一个都不存在（PX4 用 `EKF2_*` / `PWM_*` / `SYS_AUTOSTART`）。
   * 面板如果照常渲染，用户看到的是**一排「—」和写不进去的输入框**——
   * 那比空白更糟：它会让人以为飞控坏了，或者以为参数就是这样。
   *
   * ## 为什么不「自动转成 PX4 参数」
   *
   * 两边的参数**不是一一对应的**。`ATC_RAT_RLL_P`（速率环 P）在 PX4 里
   * 对应的是 MPC_XY_VEL_P_ACC 之类的组合，语义与量纲都不一样。
   * 硬做映射表等于编一套不存在的对应关系——那比说「此面板不适用」更危险。
   *
   * ## 那 PX4 用户怎么办
   *
   * 参数面板能看能改（只是没有人类名/单位），校准与执行器要去 QGC 或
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
