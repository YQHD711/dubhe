/**
 * 已保存布局的**面板类型迁移**。
 *
 * 为什么需要：布局存在 localStorage（以及分享链接）里，里面写的是面板 type。
 * 我们合并/删除面板之后，用户的存档里还留着旧 type —— 打开就是一块
 * 「未知面板类型」，数据在但用不了。
 *
 * 两道处理，缺一不可：
 *
 *   1. `registry.ts` 的 `PANEL_ALIASES` —— 兜底。任何来源（旧存档、别人给的
 *      分享链接、Android 上的旧安装）里出现旧 type 时，`getPanel()` 都能
 *      查到对应的新面板，**绝不会出现空白块**。
 *   2. 本文件的迁移 —— 把旧 type **换掉**。因为三个旧面板合并成同一个 `calib`，
 *      只靠别名会让一列里出现三块一模一样的面板。这里按顺序换成不同面板，
 *      并写回存档（只迁移一次）。
 *
 * 迁移是幂等的：跑第二次时已经没有旧 type，`changed` 为 false。
 */

import type { LayoutDoc, LayoutNode } from './types';
import { PANELS } from './registry';

/**
 * 旧 type -> 候选新 type（按优先级）。
 *
 * 选这些候选的理由：传感器调校这一页本来就该有「EKF 状态」（校准有没有被接受要看它）
 * 与「消息速率」（校准过程中流断了要能看见）。
 */
const REPLACEMENTS: Record<string, string[]> = {
  'def-compass': ['calib', 'def-ekf', 'def-stream-rates'],
  'def-airspeed': ['def-ekf', 'def-stream-rates', 'calib'],
  'def-battery': ['def-stream-rates', 'def-failsafe', 'def-ekf'],
  // 声明式电机测试与 motortest 重复，已删除；旧存档换到专用的那个
  'def-motor-test': ['motortest', 'def-motor', 'def-rc-input'],
  // 通用「可选定义」面板删除：旧布局换成参数面板（能看能改所有参数）
  panel: ['params', 'def-ekf', 'table'],
  // 电机测试已并入执行器页面
  motortest: ['actuators', 'def-motor', 'rc']
};

const VALID = new Set(PANELS.map((p) => p.type));

/** 收集布局里已用的类型（跳过待迁移的旧类型），用于避免换出重复面板 */
function collect(node: LayoutNode, used: Set<string>): void {
  if (node.kind === 'panel') {
    if (REPLACEMENTS[node.type] === undefined) used.add(node.type);
    return;
  }
  for (const c of node.children) collect(c, used);
}

export function migrateLayout(doc: LayoutDoc): { doc: LayoutDoc; changed: boolean } {
  const used = new Set<string>();
  collect(doc.root, used);
  let changed = false;

  const walk = (node: LayoutNode): LayoutNode => {
    if (node.kind === 'split') {
      return { ...node, children: node.children.map(walk) };
    }
    const candidates = REPLACEMENTS[node.type];
    if (candidates === undefined) return node;
    const pick =
      candidates.find((c) => VALID.has(c) && !used.has(c)) ??
      candidates.find((c) => VALID.has(c)) ??
      // 理论上到不了这里（候选里都有合法类型）；真到了就退回第一个注册的面板，
      // 宁可显示别的东西，也不留一块「未知面板类型」。
      PANELS[0].type;
    used.add(pick);
    changed = true;
    // config 也要清：旧面板的 config 是 { def: 'compass' }，对新面板没有意义
    return { ...node, type: pick, config: {} };
  };

  const root = walk(doc.root);
  return { doc: changed ? { ...doc, root } : doc, changed };
}
