import { parseCalText, suggestNext } from '../web/src/lib/calibProtocol.ts';

let fail = 0;
function eq(actual, expected, label) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) { console.log('FAIL ' + label + '\n  实际 ' + a + '\n  期望 ' + e); fail++; }
  else console.log('ok   ' + label);
}

eq(parseCalText('[cal] calibration started: 2 accel'), { kind: 'started', calType: 'accel' }, 'started accel');
eq(parseCalText('[cal] calibration started: 2 mag'), { kind: 'started', calType: 'mag' }, 'started mag');
eq(parseCalText('[cal] down orientation detected'), { kind: 'side-begin', side: 'level' }, 'down = 水平');
eq(parseCalText('[cal] up orientation detected'), { kind: 'side-begin', side: 'flipped' }, 'up = 倒扣');
eq(parseCalText('[cal] front orientation detected'), { kind: 'side-begin', side: 'nose' }, 'front = 机头朝下');
eq(parseCalText('[cal] back orientation detected'), { kind: 'side-begin', side: 'tail' }, 'back = 机尾朝下');
eq(parseCalText('[cal] left side done, rotate to a different side'), { kind: 'side-done', side: 'left' }, 'left done');
eq(parseCalText('[cal] progress <42>'), { kind: 'progress', percent: 42 }, 'progress 带尖括号（真实格式）');
eq(parseCalText('[cal] progress 77'), { kind: 'progress', percent: 77 }, 'progress 不带尖括号');
eq(parseCalText('PreArm: check'), { kind: 'none' }, '非校准消息');
eq(parseCalText('[CAL] DOWN ORIENTATION DETECTED'), { kind: 'side-begin', side: 'level' }, '大小写不敏感');

eq(suggestNext(null, []), 'level', '首次建议 level');
eq(suggestNext('level', ['level']), 'nose', 'level 之后建议 nose');
eq(suggestNext('level', ['level','nose','left','tail','right']), 'flipped', '只剩倒扣');
eq(suggestNext(null, ['level','nose','left','tail','right']), 'flipped', '空 current 也选倒扣');
// 当前面会被跳过（它正在做，不用建议）
eq(suggestNext('right', ['level','nose','left','tail']), 'flipped', '当前面跳过，剩倒扣');
eq(suggestNext('level', ['level','nose','left']), 'tail', 'level 之后优先相邻');

if (fail > 0) { console.log('\n' + fail + ' 条失败'); process.exit(1); }
console.log('\n全部通过');
