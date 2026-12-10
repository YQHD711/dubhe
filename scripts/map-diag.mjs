import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.SHOT_BASE || 'http://127.0.0.1:8080';
const [w, h] = (process.argv[2] || '390x844').split('x').map(Number);
const layout = { version: 1, name: 'diag', root: { kind: 'panel', id: 'n1', type: 'map', config: {} } };
const b64 = Buffer.from(JSON.stringify(layout), 'utf8').toString('base64url');
const url = BASE + '/?mapdiag=1&layout=' + b64;

const r = spawnSync(EDGE, [
  '--headless=new', '--disable-gpu',
  '--force-device-scale-factor=1', '--no-first-run',
  '--user-data-dir=' + resolve('G:/RGCS/.tmp/edge-profile'),
  '--window-size=' + w + ',' + h,
  '--virtual-time-budget=15000',
  '--dump-dom', url
], { encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024 });

const m = /<title>([^<]*)<\/title>/.exec(r.stdout || '');
console.log(m ? m[1] : '(没有 title)  退出码 ' + r.status);
