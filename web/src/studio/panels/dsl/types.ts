/**
 * 面板声明式 DSL 的类型（docs/PANEL_DSL.md §2/§3/§5）。
 *
 * 铁律：**一个渲染器 + N 份 JSON 定义**。任何"只给某个面板写的一次性界面代码"
 * 都是对 §1 的违背（那也是 MP 61 个手写面板失控的起点）。
 *
 * 字段类型只有 6 种、联动操作符只有 5 个（§3/§5 明文规定"多一种都要论证"）。
 */

/** §3：只有这六种，多一种都要先论证 */
export type ItemType = 'number' | 'enum' | 'bitmask' | 'bool' | 'string' | 'readonly';

/**
 * §5：联动条件。**只有这五个操作符，不做表达式引擎**。
 * 语义：cond 成立 → 该项可用；不成立 → 禁用（不是隐藏，隐藏会让人以为参数不存在）。
 */
export interface CondDef {
  /** 监听哪个参数 */
  param: string;
  eq?: number | string;
  neq?: number | string;
  in?: (number | string)[];
  gt?: number;
  lt?: number;
}

export interface ItemDef {
  /** 参数名（MAVLink/pdef 原名，绝不用显示名做逻辑，PITFALLS C3） */
  param: string;
  type: ItemType;
  /** 以下字段是 pdef 给不了的"显示层补充"；能给的一律从 meta 取 */
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  decimals?: number;
  max_len?: number;
  /** 覆盖 pdef 的 human_name（少用） */
  label?: string;
  /** 补充说明（pdef 的 documentation 之外的一句话） */
  help?: string;
  cond?: CondDef;
}

export interface GroupDef {
  title: string;
  items?: ItemDef[];
  /**
   * 生成器：多实例参数（PITFALLS D3）。本期只实现 multi_instance，
   * 且明确"只生成名字，不猜分组"（§4）。
   */
  generator?: {
    kind: 'multi_instance';
    prefix: string;
    suffixes: string[];
    instances: number[];
  };
}

export interface PanelDef {
  /** 稳定 id；永不用显示名做逻辑（PITFALLS C3） */
  id: string;
  title: string;
  /** 适用机型；不匹配时面板置灰而不是隐藏（§2） */
  vehicle?: string;
  /** §6：每个面板都必须有危险提示 */
  danger: string;
  groups: GroupDef[];
}
