/**
 * 预设布局。三套对应三种真实场景，**不是把十个面板塞满了事**：
 *
 *   飞行     —— 眼睛在窗外/在飞机上，扫一眼就要知道姿态、位置、有没有异常。
 *   调试分析 —— 协议不对、参数不对的时候用，raw + 参数 + 曲线是主战场。
 *   日志分析 —— 落地之后复盘的，主角是日志面板与曲线。
 *
 * 每套都只放**这个场景真的会看**的面板；塞太多会让人找不到重点，
 * 而加面板的成本很低（面板栏里点一下即可），所以默认布局要克制。
 */

import type { LayoutDoc, LayoutNode } from './types';
import { newId } from './layout';

function panel(type: string, config: Record<string, unknown> = {}): LayoutNode {
  return { kind: 'panel', id: newId(), type, config };
}

function split(direction: 'row' | 'column', children: LayoutNode[]): LayoutNode {
  return {
    kind: 'split',
    id: newId(),
    direction,
    sizes: children.map(() => 1 / children.length),
    children
  };
}

/** 带自定义比例的 split（默认均分，但地图/HUD 这类面板需要不同权重） */
function splitAt(direction: 'row' | 'column', sizes: number[], children: LayoutNode[]): LayoutNode {
  return { kind: 'split', id: newId(), direction, sizes, children };
}

export interface Preset {
  id: string;
  name: string;
  build(): LayoutDoc;
}

export const PRESETS: readonly Preset[] = [
  {
    id: 'flight',
    name: '飞行',
    build: () => ({
      version: 1,
      name: '飞行',
      // 左 62%：地图（要看得见航点与飞机）；左上角压一个 HUD 会挡视野，所以 HUD 放右列。
      // 右 38%：HUD / 数值表 / 曲线 —— 上到下按'看多久'排序。
      root: splitAt(
        'row',
        [0.62, 0.38],
        [
          panel('map', { provider: 'esri-hybrid' }),
          splitAt(
            'column',
            [0.45, 0.3, 1],
            [
              panel('hud'),
              panel('table'),
              panel('plot', {
                series: [
                  { id: 1, axis: 'left', color: '#35d07f', visible: true },
                  { id: 2, axis: 'left', color: '#4aa3ff', visible: true },
                  { id: 10, axis: 'right', color: '#ffb020', visible: true }
                ],
                window_s: 30
              })
            ]
          )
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
      // 左：协议层（raw 帧流 / 曲线）。右：状态与参数。
      // 曲线给左列 40%：协议异常经常表现为'某个字段跳变'，曲线比逐帧看快得多。
      root: split('row', [
        splitAt(
          'column',
          [0.6, 1],
          [
            panel('raw', { paused: false, filter: '' }),
            panel('plot', {
              series: [
                { id: 1, axis: 'left', color: '#35d07f', visible: true },
                { id: 2, axis: 'left', color: '#4aa3ff', visible: true },
                { id: 3, axis: 'left', color: '#ffb020', visible: true },
                { id: 10, axis: 'right', color: '#c58bff', visible: true }
              ],
              window_s: 60
            })
          ]
        ),
        splitAt('column', [0.55, 1], [panel('params'), panel('table')])
      ])
    })
  },
  {
    id: 'log',
    name: '日志分析',
    build: () => ({
      version: 1,
      name: '日志分析',
      // 落地复盘：主区是日志面板与曲线。地图留着（看航迹），但只给 30%。
      root: splitAt(
        'column',
        [1, 0.55],
        [
          splitAt('row', [0.7, 0.3], [panel('log', {}), panel('map', { provider: 'esri-hybrid' })]),
          panel('plot', {
            series: [
              { id: 1, axis: 'left', color: '#35d07f', visible: true },
              { id: 2, axis: 'left', color: '#4aa3ff', visible: true },
              { id: 10, axis: 'right', color: '#ffb020', visible: true }
            ],
            window_s: 120
          })
        ]
      )
    })
  }
];

export function presetById(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}
