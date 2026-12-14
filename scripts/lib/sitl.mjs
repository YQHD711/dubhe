// ArduPilot SITL 的定位与拉起。
//
// ## 为什么需要它
//
// 合成数据源（`--synth`）已删除：它造出来的遥测不是飞控真值，用它跑通的探针
// 只能证明「界面在假数据下不崩」，证明不了「在真飞控语义下是对的」。
// 所以凡是**需要遥测**的探针，现在一律走 SITL，由脚本自己拉起。
//
// ## 找不到 SITL 时怎么办
//
// **显式 SKIP，绝不假绿也绝不假红**。调用方拿到 `null` 就把该项记成 SKIP，
// 并让整轮以退出码 3 结束 —— 既不是 0（通过）也不是 1（失败）。
//
// ## 端口为什么要错开
//
// 开发者机器上常常已经有一个 SITL 在 5760/5762/5763 跑着。SITL 的每个 TCP 端口
// **只接受一个客户端**，所以不能直接连 5760。用 `--instance N` 把端口整体抬高
// 10×N（官方选项，见 `ArduCopter.exe --help`），起一个互不干扰的专用实例。
//
// ## ⚠ 怎么判断 SITL 已经就绪（踩过的坑）
//
// **不能靠「连一下端口看通不通」。** 实测：对 SERIAL0 发起一次连接再断开，
// SITL 会在日志里打 `New connection on SERIAL0` / `Closed connection on SERIAL0`
// 然后**整个进程退出**（2026-12-14 实测，端口随即消失，gcsd 一直报
// 「目标计算机积极拒绝」）。所以就绪判据改为**读 SITL 的标准输出**：
// 它绑定完端口会打一行 `SERIAL0 on TCP port <N>`，看到这一行才算起好。
//
// ## 用法
//
//   import { startSitl, findSitl } from './lib/sitl.mjs';
//   const sitl = await startSitl({ instance: 10 });   // 端口 5860/5862/5863
//   if (sitl === null) { /* 记 SKIP */ } else { ...; sitl.kill(); }

import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, appendFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

/** SITL 默认 TCP 端口相对 base 的偏移（SERIAL0 = base+90）。 */
const SERIAL0_OFFSET = 90;
/** SITL 默认 base port（`--base-port` 的默认值）。 */
const DEFAULT_BASE_PORT = 5670;
/** SITL 绑定完端口后打印的那一行，用它判断就绪。 */
const READY_RE = /SERIAL0 on TCP port (\d+)/;

/**
 * SITL 可能的安装位置。`RGCS_SITL_DIR` 优先，方便 CI 与非常规安装。
 * Mission Planner 的 Windows 版把 SITL 装在「文档/Mission Planner/sitl」。
 */
function candidateDirs() {
  return [
    process.env.RGCS_SITL_DIR,
    join(homedir(), 'Documents', 'Mission Planner', 'sitl'),
    join(homedir(), 'Documents', 'MissionPlanner', 'sitl'),
    '/opt/ardupilot/build/SITL',
    join(homedir(), 'ardupilot', 'build', 'SITL')
  ].filter((d) => typeof d === 'string' && d.length > 0);
}

/**
 * 找一个可用的 ArduCopter SITL。
 *
 * @returns {{dir: string, exe: string, defaults: string} | null} 找不到返回 null（调用方记 SKIP）
 */
export function findSitl() {
  const exeName = process.platform === 'win32' ? 'ArduCopter.exe' : 'arducopter';
  for (const dir of candidateDirs()) {
    const exe = join(dir, exeName);
    if (existsSync(exe)) {
      const defaults = join(dir, 'default_params', 'copter.parm');
      return { dir, exe, defaults: existsSync(defaults) ? defaults : null };
    }
  }
  return null;
}

/**
 * 端口号：与 SITL 的 `--instance N` 一致 —— 所有端口号 +10×N。
 * @param {number} instance
 * @param {number} [base]
 */
export function serial0Port(instance, base = DEFAULT_BASE_PORT) {
  return base + SERIAL0_OFFSET + 10 * instance;
}

/**
 * 拉起一个专用 SITL 实例，并等它把 SERIAL0 端口绑好。
 *
 * @param {object} [opt]
 * @param {number} [opt.instance=10]  端口整体抬高 10×N，避免撞上开发实例
 * @param {string} [opt.model='+']    机型（+ = Quad Plus）
 * @param {number} [opt.lat]          home 纬度
 * @param {number} [opt.lon]          home 经度
 * @param {number} [opt.alt]          home 高度（米）
 * @param {number} [opt.heading]      home 航向（度）
 * @param {number} [opt.timeoutMs=30000] 等就绪的上限
 * @returns {Promise<{proc: import('node:child_process').ChildProcess, port: number, dir: string, home: string, output: () => string, kill: () => void} | null>}
 *          找不到 SITL 或起不来时返回 null
 */
export function startSitl(opt = {}) {
  const found = findSitl();
  if (found === null) return Promise.resolve(null);

  const instance = opt.instance ?? 10;
  const model = opt.model ?? '+';
  const lat = opt.lat ?? 47.3977419;
  const lon = opt.lon ?? 8.5455939;
  const alt = opt.alt ?? 488;
  const heading = opt.heading ?? 270;
  const timeoutMs = opt.timeoutMs ?? 30000;

  // 每实例一个独立的 HOME：eeprom.bin / logs 都在它下面，共用会互相覆盖。
  const home = mkdtempSync(join(tmpdir(), 'rgcs-sitl-'));
  mkdirSync(join(home, 'logs'), { recursive: true });

  // 参数文件：拷贝官方默认值再加 LOG_DISARMED（未解锁也记日志，便于排查）。
  let defaultsArg = [];
  if (found.defaults !== null) {
    const parm = join(home, 'copter.parm');
    copyFileSync(found.defaults, parm);
    appendFileSync(parm, '\nLOG_DISARMED 1\n');
    defaultsArg = ['--defaults', parm];
  }

  const port = serial0Port(instance);
  const args = [
    '--model', model,
    '--home', `${lat},${lon},${alt},${heading}`,
    ...defaultsArg,
    '--serial0', 'tcp:0',
    '--instance', String(instance)
  ];

  // 必须接管输出：就绪判据就是它打印的那一行（见文件头「怎么判断就绪」）。
  const proc = spawn(found.exe, args, {
    cwd: found.dir,
    env: { ...process.env, HOME: home },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let buf = '';
  const onData = (d) => {
    buf += d.toString();
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);

  const kill = () => {
    try {
      proc.kill();
    } catch {
      /* 已退出 */
    }
  };

  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (value === null) kill();
      resolve(value);
    };

    const timer = setTimeout(() => settle(null), timeoutMs);

    // 进程退出 = 起不来（多半是端口被占或缺 DLL）：立刻放弃，别干等超时。
    proc.once('exit', () => settle(null));

    const check = () => {
      const m = READY_RE.exec(buf);
      if (m === null) return;
      const bound = Number(m[1]);
      // 端口对不上说明 `--instance` 的语义与预期不符，宁可失败也不要连错实例。
      if (bound !== port) {
        settle(null);
        return;
      }
      settle({ proc, port, dir: found.dir, home, output: () => buf, kill });
    };
    proc.stdout.on('data', check);
    proc.stderr.on('data', check);
    check();
  });
}

/** 人类可读的「为什么 SKIP」，直接打进探针输出。 */
export function sitlMissingHint() {
  return (
    '本机找不到 ArduCopter SITL。装 Mission Planner（自带 SITL），' +
    '或用 RGCS_SITL_DIR 指向 ArduPilot build/SITL 目录。'
  );
}
