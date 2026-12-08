/**
 * 预设布局。**按场景挑面板，不是把所有面板塞满**。
 *
 *   飞行      —— 眼睛在窗外，扫一眼要知道姿态、位置、健康度、还能立刻切模式。
 *   调试分析  —— 协议/参数不对时用，raw 检查器 + 参数 + 曲线是主战场。
 *   传感器调校 —— 装完机第一次上电：状态、遥控、电机、罗盘、空速计。
 *   规划      —— 画航线、上传、核对（地图占大头）。
 *   日志分析  —— 落地复盘，主角是日志面板与曲线。
 *   参数调校  —— 改参数时的专用台：PID/调参/EKF/串口，左侧参数树对照。
 *   装机检查  —— 新机装好后的第一屏：向导 + 健康度 + 校准 + 遥控 + 电机。
 *   安全设置  —— 围栏/失效保护/飞行模式，起飞前逐项核对用。
 *
 * 每套只放这个场景真的会看的面板。加面板的成本很低（面板栏点一下），
 * 所以默认布局要克制——塞满了反而找不到重点。
 */

import type { LayoutDoc, LayoutNode } from './types';
import { newId } from './layout';

function panel(type: string, config: Record<string, unknown> = {}): LayoutNode {
  return { kind: 'panel', id: newId(), type, config };
}

/** 带比例的 split。原来的均分版本在五套预设里一次都没用到，直接去掉了 */
function splitAt(direction: 'row' | 'column', sizes: number[], children: LayoutNode[]): LayoutNode {
  return { kind: 'split', id: newId(), direction, sizes, children };
}

export interface Preset {
  id: string;
  name: string;
  build(): LayoutDoc;
}

/** 曲线默认那三条：roll/pitch 走左轴，alt_rel 走右轴 */
function plotSeries(windowS: number) {
  return {
    series: [
      { id: 1, axis: 'left', color: '#35d07f', visible: true },
      { id: 2, axis: 'left', color: '#4aa3ff', visible: true },
      { id: 10, axis: 'right', color: '#ffb020', visible: true }
    ],
    window_s: windowS
  };
}

export const PRESETS: readonly Preset[] = [
  {
    id: 'flight',
    name: '飞行',
    build: () => ({
      version: 1,
      name: '飞行',
      // 地图给 55%：要看航点与飞机；右列从上到下按"看多久"排：HUD → 状态 → 曲线。
      // 动作面板放最右：切模式/解锁是低频但紧急的操作，位置固定比大小重要。
      root: splitAt(
        'row',
        [0.55, 0.2, 0.25],
        [
          panel('map', { provider: 'esri-hybrid' }),
          splitAt('column', [0.5, 1], [panel('hud'), panel('status')]),
          splitAt('column', [0.55, 1], [panel('actions'), panel('plot', plotSeries(30))])
        ]
      )
    })
  },
  {
    id: 'debug',
    name: '调试分析',
    build: () => ({
      version: 1,
      name: '调试分析',
      // 左：协议层（raw 检查器 / 曲线）。右：参数 + 数值表。
      root: splitAt(
        'row',
        [0.5, 0.5],
        [
          splitAt('column', [0.6, 1], [panel('raw'), panel('plot', plotSeries(60))]),
          splitAt(
            'column',
            [0.6, 1],
            [panel('params'), splitAt('row', [1, 1], [panel('table'), panel('def-stream-rates')])]
          )
        ]
      )
    })
  },
  {
    id: 'sensors',
    name: '传感器调校',
    build: () => ({
      version: 1,
      name: '传感器调校',
      // 装完机第一次上电的检查台：左边看健康度，中间看摇杆与电机，右边是传感器参数。
      root: splitAt(
        'row',
        [0.32, 0.34, 0.34],
        [
          panel('status'),
          splitAt('column', [1, 1, 1], [panel('rc'), panel('actuators'), panel('calib')]),
          // 罗盘/空速的参数已并入 calib（一体化），这里换回与传感器相关的两块：
          // 电池监控（装机必看）与 EKF 状态（校准是否被接受，看这里）
          splitAt('column', [1, 1, 1], [panel('airframe'), panel('def-ekf'), panel('def-failsafe')])
        ]
      )
    })
  },
  {
    id: 'planner',
    name: '规划',
    build: () => ({
      version: 1,
      name: '规划',
      // 画航线时地图要占绝对大头；右侧放状态（确认 GPS/解锁可行）与曲线（看航向趋势）。
      root: splitAt(
        'row',
        [0.72, 0.28],
        [
          panel('map', { provider: 'esri-hybrid' }),
          splitAt('column', [1, 1, 1], [panel('status'), panel('def-flight-modes'), panel('def-fence')])
        ]
      )
    })
  },
  {
    id: 'log',
    name: '日志分析',
    build: () => ({
      version: 1,
      name: '日志分析',
      // 落地复盘：主区是日志面板与曲线；地图留着看航迹，只给 30%。
      root: splitAt(
        'column',
        [1, 0.55],
        [
          splitAt(
            'row',
            [0.7, 0.15, 0.15],
            [panel('log'), panel('map', { provider: 'esri-hybrid' }), panel('def-logging')]
          ),
          panel('plot', plotSeries(120))
        ]
      )
    })
  },
  {
    id: 'tuning',
    name: '参数调校',
    build: () => ({
      version: 1,
      name: '参数调校',
      // 改参数时的专用台：左边参数树搜索定位，右边 PID/EKF/调参/串口四个常用组。
      // 不放地图和 HUD —— 调参时飞机在地上，看不看姿态没意义。
      root: splitAt(
        'row',
        [0.4, 0.3, 0.3],
        [
          panel('params'),
          splitAt('column', [1, 1], [panel('pid'), panel('def-ekf')]),
          splitAt('column', [1, 1], [panel('def-tuning'), panel('def-serial')])
        ]
      )
    })
  },
  {
    id: 'safety',
    name: '安全设置',
    build: () => ({
      version: 1,
      name: '安全设置',
      // 起飞前逐项核对：围栏 / 失效保护 / 飞行模式 / 健康度。
      // 四块缺一项就不该起飞，所以放一屏里。
      root: splitAt(
        'row',
        [0.25, 0.25, 0.25, 0.25],
        [panel('def-fence'), panel('def-failsafe'), panel('def-flight-modes'), panel('status')]
      )
    })
  },
  {
    id: 'setup',
    name: '装机检查',
    build: () => ({
      version: 1,
      name: '装机检查',
      // 新机组装完的第一屏。向导放最大——它是"告诉你下一步该做什么"的，
      // 其余三块是它指向的工具（健康度看结果，校准/遥控/电机是它让你去做的动作）。
      root: splitAt(
        'row',
        [0.36, 0.24, 0.4],
        [
          panel('wizard'),
          panel('status'),
          splitAt('column', [1, 1, 1], [panel('calib'), panel('rc'), panel('motortest')])
        ]
      )
    })
  }
];

export function presetById(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}
