// 直接复刻面板里的 deviationTo，验证六面互斥
const FACE_TARGET = {
  1: { roll: 0, pitch: 0 },
  2: { roll: -90, pitch: 0 },
  3: { roll: 90, pitch: 0 },
  4: { roll: 0, pitch: -90 },
  5: { roll: 0, pitch: 90 },
  6: { roll: 180, pitch: 0 }
};
function wrap180(a) { return ((a + 180) % 360 + 360) % 360 - 180; }
function deviationTo(pos, curRoll, curPitch) {
  const t = FACE_TARGET[pos];
  const dr = Math.abs(wrap180(curRoll - t.roll));
  const dp = Math.abs(wrap180(curPitch - t.pitch));
  const isHalf = Math.abs(t.roll) === 180 || Math.abs(t.pitch) === 180;
  const r = isHalf ? Math.min(dr, Math.abs(wrap180(curRoll + t.roll))) : dr;
  const p = isHalf ? Math.min(dp, Math.abs(wrap180(curPitch + t.pitch))) : dp;
  return Math.max(r, p);
}

const READY = 5;
let fail = 0;
function check(label, curRoll, curPitch, expectReady) {
  const ready = [];
  for (let pos = 1; pos <= 6; pos++) {
    const d = deviationTo(pos, curRoll, curPitch);
    if (d <= READY) ready.push(pos);
  }
  const ok = JSON.stringify(ready) === JSON.stringify(expectReady);
  if (!ok) fail++;
  console.log((ok ? 'ok   ' : 'FAIL ') + label.padEnd(22) + ' 到位=' + JSON.stringify(ready) + (ok ? '' : '  期望=' + JSON.stringify(expectReady)));
}

check('水平', 0, 0, [1]);
check('右倾 90', 90, 0, [3]);
check('左倾 90', -90, 0, [2]);
check('机头朝下', 0, -90, [4]);
check('机头朝上', 0, 90, [5]);
check('倒扣 roll+180', 180, 0, [6]);
check('倒扣 roll-180', -180, 0, [6]);

// 关键：左右不能同时到位
const lr = [[90,0],[-90,0]];
for (const [r, p] of lr) {
  const both = deviationTo(2, r, p) <= READY && deviationTo(3, r, p) <= READY;
  if (both) { console.log('FAIL 左右同时到位 roll=' + r); fail++; }
}
if (fail === 0) console.log('\n左右不会同时到位，六面互斥 ✅'); else console.log('\n' + fail + ' 条失败');
process.exit(fail > 0 ? 1 : 0);
