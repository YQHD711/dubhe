<script lang="ts">
  /**
   * HUD 面板。绘制逻辑在 render/hud.ts（Canvas2D 自绘，高频路径不经过 Svelte）。
   *
   * 这里只做一件额外的事：**把 config 里的显示开关传进去，配置变了就重建**。
   * 重建而不是热更新，是因为这些开关影响布局计算（关掉速度带后中间要重新居中），
   * 热更新会让代码到处判断"这个带在不在"。重建一次的开销是几毫秒，用户感知不到。
   */
  import { onMount } from 'svelte';
  import { createHud, HUD_CONFIG_DEFAULT, type HudConfig } from '../../render/hud';
  import { evalAlarms, fieldName, readAlarms } from '../alarms';
  import { fieldLabel } from '../../lib/i18n/fieldLabels';
  import { currentLang } from '../../lib/i18n/lang.svelte';
  import { get, hasSeen } from '../../state/telemetry';
  import { registerPanelFps } from '../fpsBus';
  import type { PanelProps } from '../registry';

  let { panelId, config }: PanelProps = $props();
  let el: HTMLCanvasElement | undefined = $state();

  /** 从 config 提取 HUD 配置；缺的用默认值补齐 */
  function readConfig(c: Record<string, unknown>): HudConfig {
    const out = { ...HUD_CONFIG_DEFAULT };
    for (const k of Object.keys(HUD_CONFIG_DEFAULT) as (keyof HudConfig)[]) {
      if (k === 'customFields') {
        const v = c[k];
        if (Array.isArray(v)) out.customFields = v.filter((x) => typeof x === 'number').slice(0, 4);
      } else if (typeof c[k] === 'boolean') {
        // 逐项拷贝：类型收窄在循环里写起来麻烦，但比 `as any` 安全
        (out as unknown as Record<string, boolean>)[k] = c[k] as boolean;
      }
    }
    return out;
  }

  // 配置的**序列化**结果当作重建的判据：对象本身每次都是新的，直接比较会无限重建
  const cfgKey = $derived(JSON.stringify(readConfig(config)));

  let hud: ReturnType<typeof createHud> | null = null;
  let unregister: (() => void) | null = null;

  /**
   * 警告求值循环。**放在面板里而不是 hud.ts**：
   * 判断逻辑（alarms.ts）要同时被 HUD 和起飞前检查复用，
   * 而 hud.ts 是纯绘制，不该引入 telemetry 之外的依赖。
   */
  let alarmTimer: number | null = null;
  function startAlarmLoop(): void {
    stopAlarmLoop();
    const list = readAlarms(config);
    if (list.length === 0) {
      hud?.setAlarms([]);
      return;
    }
    alarmTimer = window.setInterval(() => {
      const hits = evalAlarms(list, get(), hasSeen);
      hud?.setAlarms(
        hits
          .filter((h) => h.fired)
          .map((h) => ({
            text:
              h.alarm.text.trim() !== ''
                ? h.alarm.text
                : fieldLabel(fieldName(h.alarm.fieldId), currentLang()) + ' ' + (h.current ?? '?'),
            level: h.alarm.level
          }))
      );
    }, 500);
  }
  function stopAlarmLoop(): void {
    if (alarmTimer !== null) {
      window.clearInterval(alarmTimer);
      alarmTimer = null;
    }
  }

  function teardown(): void {
    stopAlarmLoop();
    unregister?.();
    unregister = null;
    hud?.stop();
    hud = null;
  }

  onMount(() => {
    if (el === undefined) return;
    const canvas = el;

    function build(): void {
      teardown();
      hud = createHud(canvas, { config: readConfig(config) });
      hud.start();
      startAlarmLoop();
      unregister = registerPanelFps(panelId, () => hud?.fps ?? 0);
    }

    build();

    // cfgKey 变了（用户改了开关）就重建。$effect 在 onMount 之外更合适，
    // 但这里需要 canvas 引用，所以用一段手动订阅：Svelte 5 的 $effect 也能在组件内用，
    // 只是要保证 el 已绑定。放在 onMount 里靠 untrack 读一次再监听更直白。
    const stop = $effect.root(() => {
      $effect(() => {
        // 读一次 cfgKey 建立依赖（它的唯一作用就是当变更信号）
        const key = cfgKey;
        if (key !== '' && el !== undefined) build();
      });
    });

    return () => {
      stop();
      teardown();
    };
  });
</script>

<canvas bind:this={el}></canvas>

<style>
  canvas {
    display: block;
    width: 100%;
    height: 100%;
  }
</style>
