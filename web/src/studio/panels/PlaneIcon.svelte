<script lang="ts">
  /**
   * 六面校准的姿态示意图：画一架四轴，按「飞控要求的这一面」摆好。
   *
   * ## 为什么不用图标
   *
   * 之前每个面只给一个抽象符号（`◧` / `◨` / `⬓`），用户得先读懂符号才知道是哪个方向。
   * **QGC 画的是飞机本身**——一眼就能对上自己手里那台机器。这里做同样的事。
   *
   * ## 怎么表达「哪个面朝上」
   *
   * 六面校准的目标姿态都能用「机体的哪个轴指向哪里」描述，落到 2D 就是：
   * ```
   * pos 1  水平        俯视，正常                     无变换
   * pos 2  左侧朝下    绕机头轴滚转 90°               rotate(90deg)
   * pos 3  右侧朝下    绕机头轴滚转 -90°              rotate(-90deg)
   * pos 4  机头朝下    机头指向观察者（俯视转 180°）  rotate(180deg)
   * pos 5  机头朝上    机头远离观察者，看到机腹        scaleY(-1)
   * pos 6  倒扣        翻过来看到机顶                 scale(1,-1) 再转 180°
   * ```
   * 这些是**示意**不是几何投影：校准要的是方向感，不是真实透视。
   * 画真透视会让六个面差别更小而更难认。
   */
  interface Props {
    /** 1..6，与 `ACCELCAL_VEHICLE_POS` 一致；0 = 画中性姿态 */
    pos: number;
    /** 边长（px） */
    size?: number;
    /** 是否高亮（当前该摆的那一面） */
    active?: boolean;
  }
  let { pos, size = 56, active = false }: Props = $props();

  /** 每个面的 CSS 变换 */
  const TRANSFORM: Record<number, string> = {
    1: 'none',
    2: 'rotate(90deg)',
    3: 'rotate(-90deg)',
    4: 'rotate(180deg)',
    5: 'scaleY(-1)',
    6: 'rotate(180deg) scaleY(-1)'
  };

  const tf = $derived(TRANSFORM[pos] ?? 'none');
</script>

<svg
  width={size}
  height={size}
  viewBox="-50 -50 100 100"
  class="plane"
  class:active
  role="img"
  aria-label={'姿态 ' + pos}
>
  <g style="transform: {tf}; transform-origin: 50% 50%">
    <!-- 机臂（X 形） -->
    <line x1="-34" y1="-34" x2="34" y2="34" stroke="#4d6373" stroke-width="7" stroke-linecap="round" />
    <line x1="34" y1="-34" x2="-34" y2="34" stroke="#3d4f5e" stroke-width="7" stroke-linecap="round" />
    <!-- 四个电机（顺时针从机头右开始：1 右前 2 右后 3 左后 4 左前） -->
    <circle cx="34" cy="-34" r="11" fill="#1b3550" stroke="#8aa4bb" stroke-width="2" />
    <circle cx="34" cy="34" r="11" fill="#12202c" stroke="#5d7486" stroke-width="2" />
    <circle cx="-34" cy="34" r="11" fill="#12202c" stroke="#5d7486" stroke-width="2" />
    <circle cx="-34" cy="-34" r="11" fill="#12202c" stroke="#5d7486" stroke-width="2" />
    <!-- 桨盘（细环，表示这是多旋翼不是固定翼） -->
    <circle cx="34" cy="-34" r="17" fill="none" stroke="#3d4f5e" stroke-width="1.5" />
    <circle cx="34" cy="34" r="17" fill="none" stroke="#24303d" stroke-width="1.5" />
    <circle cx="-34" cy="34" r="17" fill="none" stroke="#24303d" stroke-width="1.5" />
    <circle cx="-34" cy="-34" r="17" fill="none" stroke="#24303d" stroke-width="1.5" />
    <!-- 机身 -->
    <rect x="-15" y="-20" width="30" height="40" rx="8" fill="#2f557f" stroke="#6aa0d8" stroke-width="2" />
    <!-- 机头标记（三角形指向 -Y） -->
    <path d="M 0 -34 L -9 -22 L 9 -22 Z" fill={active ? '#ffb020' : '#8ec7ff'} />
  </g>
  <!-- 地面线：让「朝下」有参照物，否则转 90° 后看不出上下 -->
  <line x1="-46" y1="46" x2="46" y2="46" stroke="#24303d" stroke-width="2" stroke-dasharray="4 3" />
</svg>

<style>
  .plane {
    display: block;
  }
  .plane.active {
    filter: drop-shadow(0 0 4px #ffb02066);
  }
</style>
