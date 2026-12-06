/**
 * 工作台布局与面板的类型定义。
 * 契约来源：docs/STUDIO.md §4.1（布局是一棵只有两种节点的 JSON 树）与 §4.2（面板注册表）。
 *
 * 为什么节点要带 id：布局是可编辑的，拖拽/关闭/换类型都需要稳定标识，
 * 否则 Svelte 的 keyed each 会在每次结构变化时重建整个子树——所有 canvas 都会重新挂载，
 * HUD/Map 的 rAF 与瓦片缓存全部白扔。
 */

export type SplitDirection = 'row' | 'column';

/** 面板节点：type 对应注册表里的 PanelSpec.type，config 是面板自己的配置 */
export interface PanelNode {
  kind: 'panel';
  id: string;
  type: string;
  config: Record<string, unknown>;
}

/** 分割节点：sizes 是各 children 的比例（和 = 1，长度 = children.length） */
export interface SplitNode {
  kind: 'split';
  id: string;
  direction: SplitDirection;
  sizes: number[];
  children: LayoutNode[];
}

export type LayoutNode = PanelNode | SplitNode;

/** 序列化格式。version 变了就必须写迁移，否则老布局读进来会错位 */
export interface LayoutDoc {
  version: 1;
  name: string;
  root: LayoutNode;
}
