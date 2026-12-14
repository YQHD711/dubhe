<script lang="ts">
  /**
   * 相机 / 云台面板（对应 MP 的 Camera Gimbal 页的简化版）。
   *
   * **只做两条命令**：
   *   DO_DIGICAM_CONTROL(203)  触发一次拍照
   *   DO_MOUNT_CONTROL(205)    云台指向（MAVLINK_TARGETING 模式）
   *
   * 不做预置位/跟随模式：那些依赖 RC 通道映射或飞控内部状态机，
   * 地面站只能设参数（MNT_TYPE / MNT_DEFLT_MODE），设完能不能用取决于硬件。
   *
   * **固件差异（PX4）**：这两条命令本身是 MAVLink 标准，两套固件都收；但「配置在
   * 哪」完全不同 —— PX4 没有 `CAM_TRIG_*` / `MNT_*` 这一套，拍照走 `TRIG_*`
   * （TRIG_INTERFACE / TRIG_MODE / TRIG_ACT_TIME），云台走 MAVLink 云台协议。
   * 原来这段说明和只读参数表是写死的 ArduPilot 版本，在 PX4 上四行全是「—」，
   * 用户会以为云台没识别到。
   */
  import { onMount } from 'svelte';
  import { RESULT_NAMES, commandState, isBusy, sendCommand } from '../commandFeed';
  import { acquireParams, getParamValue } from '../paramsFeed';
  import { isPx4Now } from '../autopilotStore.svelte';

  const px4 = $derived(isPx4Now());

  const REFRESH_MS = 400;

  let busy = $state(false);
  let lastText = $state('');
  let shots = $state(0);

  // 云台角度（MAVLink 约定：pitch 正朝下、负朝上，单位度）
  let pitch = $state(0);
  let roll = $state(0);
  let yaw = $state(0);

  /** 从参数读出来的云台能力（只读展示，改这些要去参数面板） */
  let mntType = $state<number | null>(null);
  let mntMode = $state<number | null>(null);
  let servoMin = $state<number | null>(null);
  let servoMax = $state<number | null>(null);

  /** PX4 的拍照触发配置（没有 MNT_*，只有 TRIG_*） */
  let trigMode = $state<number | null>(null);
  let trigIface = $state<number | null>(null);
  let trigTime = $state<number | null>(null);

  function refresh(): void {
    busy = isBusy();
    const l = commandState.last;
    if (l !== null) {
      lastText =
        l.error !== ''
          ? '失败：' + l.error
          : '命令 ' +
            l.command +
            ' → ' +
            (RESULT_NAMES[l.result] ?? l.result) +
            ' · ' +
            Math.round(l.elapsedMs) +
            ' ms';
      if (l.command === 203 && l.result === 0 && l.error === '') shots++;
    }
    mntType = getParamValue('MNT_TYPE');
    mntMode = getParamValue('MNT_DEFLT_MODE');
    servoMin = getParamValue('MNT_RC_IN_TILT');
    servoMax = getParamValue('MNT_STAB_TILT');
    trigMode = getParamValue('TRIG_MODE');
    trigIface = getParamValue('TRIG_INTERFACE');
    trigTime = getParamValue('TRIG_ACT_TIME');
  }

  /** DO_DIGICAM_CONTROL: param6=1 表示"立即拍摄"（其余参数留 0 由相机默认决定） */
  function shoot(): void {
    sendCommand(203, { param6: 1 }, '拍照');
  }

  /** DO_MOUNT_CONTROL: param1=pitch param2=roll param3=yaw param7=MAVLINK_TARGETING(2) */
  function point(): void {
    sendCommand(205, { param1: pitch, param2: roll, param3: yaw, param7: 2 }, '云台指向');
  }

  /** 中性位置：pitch=0 表示水平（ArduPilot 的 MNT_NEUTRAL_* 通常也是这个值） */
  function neutral(): void {
    pitch = 0;
    roll = 0;
    yaw = 0;
    point();
  }

  onMount(() => {
    const release = acquireParams();
    const timer = window.setInterval(refresh, REFRESH_MS);
    refresh();
    return () => {
      window.clearInterval(timer);
      release();
    };
  });
</script>

<div class="cg">
  <div class="hdr">
    <b>相机 / 云台</b>
    <span class="dim">DO_DIGICAM_CONTROL / DO_MOUNT_CONTROL</span>
  </div>

  <div class="blk">
    <div class="bt">相机</div>
    <div class="row">
      <button class="big" disabled={busy} onclick={shoot}>拍照</button>
      <span class="dim">本次会话已触发 {shots} 次</span>
    </div>
    <div class="hint">
      下发 <strong>DO_DIGICAM_CONTROL(param6=1)</strong>。
      {#if px4}
        拍照方式由 <code>TRIG_INTERFACE</code> / <code>TRIG_MODE</code> /
        <code>TRIG_ACT_TIME</code> 决定（PX4 没有 <code>CAM_TRIG_*</code>）。未接相机时飞控仍回 result=0，但不会成像。
      {:else}
        需飞控侧配置 <code>CAM_TRIGG_TYPE</code> / <code>CAM_DURATION</code>，且相机接好快门线。 未接相机时飞控仍回
        result=0，但不会成像。
      {/if}
    </div>
  </div>

  <div class="blk">
    <div class="bt">云台（MAVLINK_TARGETING）</div>
    <div class="row">
      <label class="fld">
        <span>俯仰</span>
        <input type="range" min="-90" max="90" step="1" bind:value={pitch} />
        <b>{pitch}°</b>
      </label>
    </div>
    <div class="row">
      <label class="fld">
        <span>横滚</span>
        <input type="range" min="-45" max="45" step="1" bind:value={roll} />
        <b>{roll}°</b>
      </label>
    </div>
    <div class="row">
      <label class="fld">
        <span>偏航</span>
        <input type="range" min="-180" max="180" step="1" bind:value={yaw} />
        <b>{yaw}°</b>
      </label>
    </div>
    <div class="row">
      <button class="big" disabled={busy} onclick={point}>指向</button>
      <button class="big" disabled={busy} onclick={neutral}>回中</button>
    </div>
    <div class="hint">
      俯仰遵循 MAVLink 约定：<strong>正数朝下</strong>。超出 ±90°/±45°/±180°
      的值会被服务端拒绝，防止云台顶到机械限位堵转。
    </div>
  </div>

  {#if px4}
    <!-- PX4 没有 MNT_*：云台不进参数表，走 MAVLink 云台协议；只把拍照触发配置摆出来 -->
    <div class="blk">
      <div class="bt">拍照触发配置（只读，改去参数面板）</div>
      {#each [{ k: 'TRIG_MODE', v: trigMode }, { k: 'TRIG_INTERFACE', v: trigIface }, { k: 'TRIG_ACT_TIME', v: trigTime }] as r (r.k)}
        {#if r.v !== null}
          <div class="kv"><span>{r.k}</span><b>{r.v}</b></div>
        {/if}
      {/each}
      {#if trigMode === null && trigIface === null && trigTime === null}
        <div class="hint">
          这台飞控没有 <code>TRIG_*</code> 参数：PX4 只为<b>启用了触发模块</b>的机型生成它们。
        </div>
      {/if}
      <div class="hint">
        PX4 的云台不走参数：用 <code>DO_MOUNT_CONTROL</code> 或 MAVLink 云台协议 v2 （<code>
          GIMBAL_MANAGER_SET_ATTITUDE
        </code>）。上面的「指向」发的是前者。
      </div>
    </div>
  {:else}
    <div class="blk">
      <div class="bt">云台配置（只读，改去参数面板）</div>
      <div class="kv"><span>MNT_TYPE</span><b>{mntType ?? '—'}</b></div>
      <div class="kv"><span>MNT_DEFLT_MODE</span><b>{mntMode ?? '—'}</b></div>
      <div class="kv"><span>MNT_RC_IN_TILT</span><b>{servoMin ?? '—'}</b></div>
      <div class="kv"><span>MNT_STAB_TILT</span><b>{servoMax ?? '—'}</b></div>
    </div>
  {/if}

  {#if busy}
    <div class="note run">命令在途…（一次只允许一条）</div>
  {:else if lastText !== ''}
    <div class="note">{lastText}</div>
  {/if}
</div>

<style>
  .cg {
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
  .blk {
    background: #0b131a;
    border: 1px solid #16222d;
    border-radius: 4px;
    padding: 8px;
  }
  .bt {
    font-size: 11px;
    color: #4aa3ff;
    margin-bottom: 6px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 6px;
  }
  .fld {
    display: flex;
    align-items: center;
    gap: 6px;
    color: #8aa4bb;
    flex: 1;
  }
  .fld input[type='range'] {
    flex: 1;
  }
  .fld b {
    color: #c9d7e2;
    font-family: ui-monospace, monospace;
    min-width: 3rem;
    text-align: right;
  }
  .big {
    flex: 1;
    padding: 7px;
    background: #12202c;
    color: #cfe3f5;
    border: 1px solid #24303d;
    border-radius: 4px;
    cursor: pointer;
    font-size: 12px;
  }
  .big:hover:not(:disabled) {
    background: #182838;
  }
  .big:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .hint {
    font-size: 11px;
    color: #5d7486;
    line-height: 1.6;
  }
  .kv {
    display: flex;
    justify-content: space-between;
    font-size: 11px;
    line-height: 1.7;
  }
  .kv span {
    color: #8aa4bb;
  }
  .kv b {
    color: #c9d7e2;
    font-family: ui-monospace, monospace;
  }
  .note {
    font-size: 11px;
    color: #8aa4bb;
  }
  .note.run {
    color: #ffb020;
  }
</style>
