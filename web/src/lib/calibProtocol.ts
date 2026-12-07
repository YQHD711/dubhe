/**
 * 加速度计/罗盘六面校准的**飞控消息协议**（参考 QGC 的 `SensorsComponentController.cc`）。
 *
 * 协议原文（PX4，`[cal]` 前缀）：
 *
 *   [cal] calibration started: <version> <type>        type = accel|mag|gyro|airspeed|level|baro
 *   [cal] <side> orientation detected                  该面开始（飞控检测到机体停在这一面）
 *   [cal] <side> side done, rotate to a different side 该面完成，换一面
 *   [cal] progress <N>                                 进度百分比
 *
 * `side` 是 down|up|left|right|front|back。
 *
 * **这一步不需要地面站确认。**
 *
 * 我原来以为要发 ACCELCAL_VEHICLE_POS(42429) 告诉飞控「这一面好了」。
 * 读 QGC 源码才知道：**PX4 自己检测机体静止就认为这一面到位了**，地面站只负责显示。
 * 这就是「QGC 对 PX4 是自动的」的含义——用户只需要摆，不用点。
 *
 * ArduPilot 那套不同：它要等一条 COMMAND_ACK 才走下一步（见 APMSensorsComponentController）。
 *
 * 为什么单独一个模块：解析规则有十来条，塞进面板会让那个文件一半是字符串比较。
 * 而且它是纯函数，可以单测——这在「只靠日志推断状态」的场景里很重要，
 * 因为错一个词整个引导就停住不动，而且没有任何报错。
 */

/** 飞控说的六个面。命名沿用 QGC，不用 1..6 的数字——数字看不出是哪一面。 */
export type CalSide = 'level' | 'nose' | 'left' | 'tail' | 'right' | 'flipped';

/** 单面状态 */
export type SideState = 'idle' | 'in-progress' | 'completed';

/** 校准类型 */
export type CalType = 'accel' | 'mag' | 'gyro' | 'airspeed' | 'level' | 'baro' | 'unknown';

/** 一条 [cal] 消息解析出来的动作 */
export type CalEvent =
  | { kind: 'started'; calType: CalType }
  | { kind: 'side-begin'; side: CalSide }
  | { kind: 'side-done'; side: CalSide }
  | { kind: 'progress'; percent: number }
  | { kind: 'none' };

/**
 * 飞控日志里的 side 词 -> 我们的 CalSide。
 *
 * 注意 down 是**水平**（机腹朝下、正常摆放），up 才是倒扣。
 * 这两个最容易搞反：down 指的是「机腹朝下」。
 */
const SIDE_WORDS: Record<string, CalSide> = {
  down: 'level',
  up: 'flipped',
  left: 'left',
  right: 'right',
  front: 'nose',
  back: 'tail'
};

/** 建议的摆放顺序（与 QGC PX4SensorsOrientation.js 的 sideIds 一致） */
export const SIDE_ORDER: CalSide[] = ['level', 'nose', 'left', 'tail', 'right', 'flipped'];

/** 相对的两面——从一面到它的对面要翻 180°，是最费劲的一步 */
const OPPOSITE: Record<CalSide, CalSide> = {
  level: 'flipped',
  flipped: 'level',
  nose: 'tail',
  tail: 'nose',
  left: 'right',
  right: 'left'
};

/**
 * 建议下一面该摆哪。current 是当前所在面（没有就 null），done 是已完成的面。
 *
 * 规则（照抄 QGC 的取舍）：
 *   - 优先**相邻的 90° 翻转**（从当前面翻一下就到的）
 *   - flipped（倒扣）**留到最后**——它最难摆
 *   - 实在没有相邻的就挑一个没做过的
 *
 * 飞控接受任意顺序，这只是在替用户挑一个省力的顺序。
 */
export function suggestNext(current: CalSide | null, done: CalSide[]): CalSide | null {
  let best: CalSide | null = null;
  let bestCost = Infinity;
  for (let i = 0; i < SIDE_ORDER.length; i++) {
    const side = SIDE_ORDER[i]!;
    if (side === current) continue;
    if (done.includes(side)) continue;
    let cost = i;
    // 从当前面到不了（要 180° 翻面）就加个大惩罚
    if (current !== null && OPPOSITE[current] === side) cost += 100;
    // 倒扣本身难摆，再加一点
    if (side === 'flipped') cost += 10;
    if (cost < bestCost) {
      best = side;
      bestCost = cost;
    }
  }
  return best;
}

/** 解析一条 STATUSTEXT。不是校准消息就返回 none。大小写不敏感。 */
export function parseCalText(raw: string): CalEvent {
  const text = raw.trim();
  if (!text.toLowerCase().startsWith('[cal]')) return { kind: 'none' };
  const body = text.slice(5).trim();
  const lower = body.toLowerCase();

  // progress <N>
  if (lower.startsWith('progress')) {
    //
    // 真实格式带尖括号：`[cal] progress <42>`。
    // QGC 的解析是 `split("<").last().split(">").first()`——
    // 它连 `text.replace("&lt;", "<")` 都做了（MAVLink 会给特殊字符转义）。
    // 这里同时容忍带尖括号和不带的两种写法。
    const raw = body.slice('progress'.length).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/[<>]/g, '').trim();
    const n = Number(raw);
    if (Number.isFinite(n)) return { kind: 'progress', percent: Math.max(0, Math.min(100, n)) };
    return { kind: 'none' };
  }

  // calibration started: <version> <type>
  if (lower.startsWith('calibration started:')) {
    const parts = body.slice('calibration started:'.length).trim().split(/\s+/);
    const last = parts[parts.length - 1] ?? '';
    const t = last.toLowerCase();
    const calType: CalType =
      t === 'accel' || t === 'mag' || t === 'gyro' || t === 'airspeed' || t === 'level' || t === 'baro'
        ? (t as CalType)
        : 'unknown';
    return { kind: 'started', calType };
  }

  // <side> orientation detected
  const begin = /^(\w+)\s+orientation\s+detected/i.exec(body);
  if (begin !== null) {
    const side = SIDE_WORDS[begin[1]!.toLowerCase()];
    return side === undefined ? { kind: 'none' } : { kind: 'side-begin', side };
  }

  // <side> side done, rotate to a different side
  const done = /^(\w+)\s+side\s+done/i.exec(body);
  if (done !== null) {
    const side = SIDE_WORDS[done[1]!.toLowerCase()];
    return side === undefined ? { kind: 'none' } : { kind: 'side-done', side };
  }

  return { kind: 'none' };
}

/** 面的中文名（界面上用） */
export const SIDE_LABEL: Record<CalSide, string> = {
  level: '水平',
  nose: '机头朝下',
  tail: '机尾朝下',
  left: '左侧朝下',
  right: '右侧朝下',
  flipped: '倒扣'
};

/** 面的操作提示 */
export const SIDE_HINT: Record<CalSide, string> = {
  level: '机头朝前、机身水平',
  nose: '机头压低 90°',
  tail: '机尾压低 90°（机头抬起）',
  left: '往左翻 90°',
  right: '往右翻 90°',
  flipped: '机身翻转 180°（最难摆，留到最后）'
};
