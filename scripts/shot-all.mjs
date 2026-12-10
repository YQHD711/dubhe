#!/usr/bin/env node
/**
 * 批量截图：每个面板类型一张。
 *
 * 用法：
 *   node scripts/shot-all.mjs [宽x高] [type1,type2,...]
 *   node scripts/shot-all.mjs 492x844                 # 全部 41 个
 *   node scripts/shot-all.mjs 492x844 params,log,pid  # 指定几个
 *
 * 一次只截一张（Edge 无头一个进程一张），所以宁可分批：全部 41 个约 4 分钟。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.SHOT_BASE || 'http://127.0.0.1:8080';
const [w, h] = (process.argv[2] || '492x844').split('x').map(Number);

const ALL = [
  'hud', 'map', 'plot', 'raw', 'params', 'log', 'table', 'scene3d', 'messages', 'status',
  'pid', 'rc', 'joystick', 'airframe', 'actuators', 'camera', 'rtk', 'fence',
  'calib', 'accelcal', 'compasscal', 'spectrum', 'backup', 'firmware', 'preflight', 'wizard',
  'actions', 'streamrates',
  'def-flight-modes', 'def-failsafe', 'def-rc-input', 'def-fence', 'def-serial',
  'def-stream-rates', 'def-logging', 'def-ekf', 'def-notify', 'def-attitude',
  'def-rtl', 'def-motor', 'def-land'
];

const list = (process.argv[3] || ALL.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
const outDir = resolve('G:/RGCS/.tmp/shots/all');
mkdirSync(outDir, { recursive: true });

let ok = 0;
for (const type of list) {
  const layout = { version: 1, name: type, root: { kind: 'panel', id: 'n1', type, config: {} } };
  const b64 = Buffer.from(JSON.stringify(layout), 'utf8').toString('base64url');
  const out = outDir + '/' + type + '.png';
  const r = spawnSync(EDGE, [
    '--headless=new', '--disable-gpu', '--force-device-scale-factor=1', '--hide-scrollbars',
    '--no-first-run', '--user-data-dir=' + resolve('G:/RGCS/.tmp/edge-profile'),
    '--window-size=' + w + ',' + h,
    '--virtual-time-budget=6000',
    '--screenshot=' + out,
    BASE + '/?layout=' + b64
  ], { encoding: 'utf8', timeout: 90000 });
  if (r.status === 0) ok++;
  else console.log(type + ' 失败：' + (r.stderr || '').slice(0, 120));
}
console.log('完成 ' + ok + '/' + list.length + '，输出目录 ' + outDir);
