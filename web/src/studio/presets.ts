/**
 * 预设布局（docs/STUDIO.md §4.1 末尾点名三套：飞行 / 调试 / 分析）。
 * 占位面板（plot/raw）类型已经在注册表里存在，S2/S3 填实现时不用动布局代码。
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
      // 左：HUD 上 / 地图下；右：曲线。现场飞行时一眼能看到姿态 + 位置 + 趋势
      root: split('row', [
        split('column', [panel('hud'), panel('map', { provider: 'amap-road' })]),
        panel('plot', {
          series: [
            { id: 1, axis: 'left', color: '#35d07f', visible: true },
            { id: 2, axis: 'left', color: '#4aa3ff', visible: true },
            { id: 10, axis: 'right', color: '#ffb020', visible: true }
          ],
          window_s: 30
        })
      ])
    })
  },
  {
    id: 'debug',
    name: '调试',
    build: () => ({
      version: 1,
      name: '调试',
      // 左：原始帧流（调试协议时看这个）；右：HUD 上 / 地图下
      root: split('row', [
        panel('raw', { paused: false, filter: '' }),
        split('column', [panel('hud'), panel('map', { provider: 'amap-road' })])
      ])
    })
  },
  {
    id: 'analysis',
    name: '分析',
    build: () => ({
      version: 1,
      name: '分析',
      // 上：大图曲线；下：数值表
      root: split('column', [
        panel('plot', {
          series: [
            { id: 1, axis: 'left', color: '#35d07f', visible: true },
            { id: 2, axis: 'left', color: '#4aa3ff', visible: true },
            { id: 3, axis: 'left', color: '#ffb020', visible: true }
          ],
          window_s: 60
        }),
        panel('table')
      ])
    })
  }
];

export function presetById(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}
