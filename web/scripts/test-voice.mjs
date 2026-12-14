/**
 * 语音播报（src/studio/voice.ts）的单元测试。
 *
 * 全部跑在纯 Node 里：不访问真实 window / localStorage / speechSynthesis。
 * 存储、时钟、合成器、Utterance 构造器都通过参数注入。
 *
 * 跑法：node --test scripts/test-voice.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VOICE_ALERTS_KEY,
  VOICE_LOW_BATTERY_KEY,
  DEFAULT_REPEAT_WINDOW_MS,
  parseVoiceEnabled,
  normalizeLowBatteryPct,
  normalizeVoicePrefs,
  loadVoicePrefs,
  saveVoicePrefs,
  setVoicePrefs,
  onVoicePrefsChange,
  modeDisplayName,
  createVoiceLogic,
  createVoiceEngine,
  speakText,
  cancelSpeech,
  normalizeVoiceRate
} from '../src/studio/voice.ts';

/** 可注入故障的内存 Storage 替身（只实现 getItem/setItem）。 */
class FakeStorage {
  constructor(initial = {}) {
    this.data = new Map(Object.entries(initial));
    this.throwOnGet = false;
    this.throwOnSet = false;
  }
  getItem(key) {
    if (this.throwOnGet) throw new Error('storage denied');
    return this.data.has(key) ? this.data.get(key) : null;
  }
  setItem(key, value) {
    if (this.throwOnSet) throw new Error('quota exceeded');
    this.data.set(key, String(value));
  }
}

/** 假合成器：记录被朗读的 utterance 与 cancel 次数。 */
class FakeSynth {
  constructor() {
    this.spoken = [];
    this.cancelCount = 0;
    this.throwOnSpeak = false;
    this.throwOnCancel = false;
  }
  speak(u) {
    if (this.throwOnSpeak) throw new Error('speak failed');
    this.spoken.push(u);
  }
  cancel() {
    this.cancelCount++;
    if (this.throwOnCancel) throw new Error('cancel failed');
  }
}

/** 假 Utterance 构造器。 */
function fakeUtterance(text) {
  return { text, lang: '', rate: 0, volume: 1 };
}

const LINK_ONLINE = { phase: 'connected', vehicle: true, hbAgeS: 0.2 };
const LINK_LOST = { phase: 'disconnected', vehicle: false, hbAgeS: null };
const LINK_TIMEOUT = { phase: 'connected', vehicle: false, hbAgeS: 4.2 };
const LINK_WAITING = { phase: 'connected', vehicle: false, hbAgeS: null };
const LINK_CONNECTING = { phase: 'connecting', vehicle: false, hbAgeS: null };
const ON = { enabled: true };
const OFF = { enabled: false };

/* ==========================================================================
 * 纯逻辑
 * ========================================================================== */

test('初始状态只建立基线，不播报', () => {
  const v = createVoiceLogic();
  assert.deepEqual(v.update(0, { ...ON, link: LINK_ONLINE }), []);
  assert.deepEqual(v.update(100, { ...ON, armed: true }), []);
  assert.deepEqual(v.update(200, { ...ON, mode: 'LOITER' }), []);
  assert.deepEqual(v.update(300, { ...ON, batteryPct: 85 }), []);
  // 同值重复（每次遥测帧都会再来一遍）仍然没有事件
  assert.deepEqual(v.update(500, { ...ON, link: LINK_ONLINE, armed: true, mode: 'LOITER', batteryPct: 85 }), []);
  assert.equal(DEFAULT_REPEAT_WINDOW_MS, 8000);
});

test('解锁 / 上锁只在变化时播报，重复状态不重复', () => {
  const v = createVoiceLogic();
  assert.deepEqual(v.update(0, { ...ON, armed: false }), []);
  assert.deepEqual(v.update(1000, { ...ON, armed: true }), ['飞行器已解锁']);
  assert.deepEqual(v.update(2000, { ...ON, armed: true }), []);
  assert.deepEqual(v.update(3000, { ...ON, armed: true }), []);
  assert.deepEqual(v.update(4000, { ...ON, armed: false }), ['飞行器已上锁']);
  assert.deepEqual(v.update(5000, { ...ON, armed: false }), []);
});

test('解锁状态快速抖动：同一文本在窗口内不重复播报', () => {
  const v = createVoiceLogic({ repeatWindowMs: 8000 });
  v.update(0, { ...ON, armed: false });
  assert.deepEqual(v.update(100, { ...ON, armed: true }), ['飞行器已解锁']);
  assert.deepEqual(v.update(200, { ...ON, armed: false }), ['飞行器已上锁']);
  assert.deepEqual(v.update(300, { ...ON, armed: true }), []); // 「已解锁」200ms 前刚念过
  assert.deepEqual(v.update(9000, { ...ON, armed: false }), ['飞行器已上锁']); // 距上次上锁 8800ms，窗口已过
});

test('飞行模式切换播报中文模式名；初次拿到模式不播报；同模式不重复', () => {
  const v = createVoiceLogic();
  assert.deepEqual(v.update(0, { ...ON, mode: 'STABILIZE' }), []);
  assert.deepEqual(v.update(1000, { ...ON, mode: 'LOITER' }), ['飞行模式已切换为悬停模式']);
  assert.deepEqual(v.update(2000, { ...ON, mode: 'LOITER' }), []);
  assert.deepEqual(v.update(2500, { ...ON, mode: ' loiter ' }), []); // 大小写/空白不算切换
  assert.deepEqual(v.update(3000, { ...ON, mode: 'RTL' }), ['飞行模式已切换为返航模式']);
  assert.deepEqual(v.update(4000, { ...ON, mode: 'AUTO.RTL' }), ['飞行模式已切换为自动返航模式']);
  assert.deepEqual(v.update(5000, { ...ON, mode: 'AUTO.LOITER' }), ['飞行模式已切换为自动悬停模式']);
  assert.deepEqual(v.update(6000, { ...ON, mode: 'mode 27' }), ['飞行模式已切换为模式 27']);
  assert.deepEqual(v.update(7000, { ...ON, mode: '' }), []); // 空串 = 未知，不更新基线也不算切换
  assert.deepEqual(v.update(8000, { ...ON, mode: 'mode 27' }), []); // 仍是同一个模式
});

test('模式名中文映射：覆盖 ArduCopter / PX4 常见模式，未知保留原文', () => {
  assert.equal(modeDisplayName('STABILIZE'), '自稳模式');
  assert.equal(modeDisplayName('ALT_HOLD'), '定高模式');
  assert.equal(modeDisplayName('POSHOLD'), '定点悬停模式');
  assert.equal(modeDisplayName('LAND'), '降落模式');
  assert.equal(modeDisplayName('AUTO_RTL'), '自动返航模式');
  assert.equal(modeDisplayName('GUIDED'), '引导模式');
  assert.equal(modeDisplayName('MANUAL'), '手动模式');
  assert.equal(modeDisplayName('ALTCTL'), '定高模式');
  assert.equal(modeDisplayName('POSCTL'), '定点模式');
  assert.equal(modeDisplayName('OFFBOARD'), '外部控制模式');
  assert.equal(modeDisplayName('AUTO'), '自动模式');
  assert.equal(modeDisplayName('AUTO.MISSION'), '自动任务模式');
  assert.equal(modeDisplayName('AUTO.LAND'), '自动降落模式');
  assert.equal(modeDisplayName('POSCTL.ORBIT'), '定点环绕模式');
  assert.equal(modeDisplayName('AUTO.EXTERNAL3'), '外部模式 3');
  assert.equal(modeDisplayName('EXTERNAL8'), '外部模式 8');
  assert.equal(modeDisplayName('mode 50593792'), '模式 50593792');
  assert.equal(modeDisplayName('CUSTOM_THING'), 'CUSTOM_THING');
  assert.equal(modeDisplayName(''), '');
});

test('模式来回切换：同一目标模式在窗口内不重复播报', () => {
  const v = createVoiceLogic({ repeatWindowMs: 8000 });
  v.update(0, { ...ON, mode: 'STABILIZE' }); // 初始基线，不播
  assert.deepEqual(v.update(1000, { ...ON, mode: 'LOITER' }), ['飞行模式已切换为悬停模式']);
  assert.deepEqual(v.update(2000, { ...ON, mode: 'RTL' }), ['飞行模式已切换为返航模式']);
  assert.deepEqual(v.update(3000, { ...ON, mode: 'LOITER' }), []); // 悬停 2s 前刚播过
  assert.deepEqual(v.update(10001, { ...ON, mode: 'RTL' }), ['飞行模式已切换为返航模式']); // 距上次 RTL 8001ms
});

test('低电量：阈值处只报一次，带滞回恢复后可再次播报', () => {
  const v = createVoiceLogic({ lowBatteryPct: 20 });
  assert.deepEqual(v.update(0, { ...ON, batteryPct: 80 }), []);
  assert.deepEqual(v.update(1000, { ...ON, batteryPct: 21 }), []);
  assert.deepEqual(v.update(2000, { ...ON, batteryPct: 20 }), ['电池电量低，剩余 20%']);
  assert.deepEqual(v.update(3000, { ...ON, batteryPct: 19 }), []);
  assert.deepEqual(v.update(4000, { ...ON, batteryPct: 12 }), []);
  assert.deepEqual(v.update(5000, { ...ON, batteryPct: 15 }), []);
  assert.deepEqual(v.update(6000, { ...ON, batteryPct: 21 }), []); // 回到阈值上但没到 阈值+余量(23)，还没重新布防
  assert.deepEqual(v.update(7000, { ...ON, batteryPct: 22 }), []);
  assert.deepEqual(v.update(8000, { ...ON, batteryPct: 24 }), []); // 静默恢复布防
  // 上次播报在 t=2000，这里只过了 6000ms（< 8s 窗口）：低电量靠 latch，不被重复窗口吞掉
  assert.deepEqual(v.update(9000, { ...ON, batteryPct: 19 }), ['电池电量低，剩余 19%']);
  assert.deepEqual(v.update(10000, { ...ON, batteryPct: 18 }), []);
});

test('低电量：首份有效读数就偏低时静默锁存，不把初始状态当事件播报', () => {
  const v = createVoiceLogic({ lowBatteryPct: 20 });
  assert.deepEqual(v.update(0, { ...ON, batteryPct: 15 }), []);
  assert.deepEqual(v.update(1000, { ...ON, batteryPct: 15 }), []);
  assert.deepEqual(v.update(2000, { ...ON, batteryPct: 12 }), []);
  assert.deepEqual(v.update(3000, { ...ON, batteryPct: 24 }), []); // 恢复布防
  assert.deepEqual(v.update(4000, { ...ON, batteryPct: 17 }), ['电池电量低，剩余 17%']);
});

test('低电量：未知哨兵 / 非法值不触发、不解除已布防状态', () => {
  const v = createVoiceLogic({ lowBatteryPct: 20 });
  v.update(0, { ...ON, batteryPct: 80 });
  for (const bad of [-1, 0, Number.NaN, 101, null]) {
    assert.deepEqual(v.update(1, { ...ON, batteryPct: bad }), [], '无效值 ' + String(bad) + ' 不该触发');
  }
  assert.deepEqual(v.update(2, { ...ON, batteryPct: 19 }), ['电池电量低，剩余 19%']);
  // 已锁存后收到 -1 / 0 仍不算「回到安全值」
  assert.deepEqual(v.update(4, { ...ON, batteryPct: -1 }), []);
  assert.deepEqual(v.update(5, { ...ON, batteryPct: 0 }), []);
  assert.deepEqual(v.update(6, { ...ON, batteryPct: 19 }), []);
  assert.deepEqual(v.update(7, { ...ON, batteryPct: 100 }), []); // 100% 合法且安全
  assert.deepEqual(v.update(8, { ...ON, batteryPct: 19 }), ['电池电量低，剩余 19%']);
});

test('低电量：阈值与恢复余量可配置', () => {
  const v = createVoiceLogic({ lowBatteryPct: 30, lowBatteryResetMargin: 5 });
  v.update(0, { ...ON, batteryPct: 40 });
  assert.deepEqual(v.update(1, { ...ON, batteryPct: 29 }), ['电池电量低，剩余 29%']);
  assert.deepEqual(v.update(2, { ...ON, batteryPct: 34 }), []); // 30+5=35 才恢复
  assert.deepEqual(v.update(3, { ...ON, batteryPct: 35 }), []);
  assert.deepEqual(v.update(4, { ...ON, batteryPct: 30 }), ['电池电量低，剩余 30%']);
  // configure 改阈值立即影响后续判定
  const w = createVoiceLogic({ lowBatteryPct: 20 });
  w.update(0, { ...ON, batteryPct: 40 });
  assert.deepEqual(w.update(1, { ...ON, batteryPct: 28 }), []);
  w.configure({ lowBatteryPct: 30 });
  assert.deepEqual(w.update(2, { ...ON, batteryPct: 28 }), ['电池电量低，剩余 28%']);
});

test('链路丢失 / 恢复：只在 online↔lost 时播报，同一事件受防抖窗口约束', () => {
  const v = createVoiceLogic({ repeatWindowMs: 8000 });
  assert.deepEqual(v.update(0, { ...ON, link: { phase: 'idle', vehicle: false, hbAgeS: null } }), []);
  assert.deepEqual(v.update(100, { ...ON, link: LINK_ONLINE }), []); // 初次上线不播「已恢复」
  assert.deepEqual(v.update(1000, { ...ON, link: LINK_TIMEOUT }), ['链路丢失']); // 心跳超时（connected 但 vehicle=false 且有年龄）
  assert.deepEqual(v.update(1500, { ...ON, link: LINK_TIMEOUT }), []);
  assert.deepEqual(v.update(2000, { ...ON, link: LINK_ONLINE }), ['链路已恢复']);
  // 重连抖动：1 秒内又断又被拉起，不刷屏
  assert.deepEqual(v.update(2500, { ...ON, link: LINK_LOST }), []);
  assert.deepEqual(v.update(2600, { ...ON, link: LINK_CONNECTING }), []);
  assert.deepEqual(v.update(3000, { ...ON, link: LINK_ONLINE }), []);
  assert.deepEqual(v.update(9000, { ...ON, link: LINK_TIMEOUT }), ['链路丢失']); // 距上次丢失正好 8000ms
  assert.deepEqual(v.update(9500, { ...ON, link: LINK_ONLINE }), []); // 距上次恢复 7500ms < 8000ms，抑制
  assert.deepEqual(v.update(10001, { ...ON, link: LINK_LOST }), []); // 距上次丢失 1001ms，抑制
  assert.deepEqual(v.update(20000, { ...ON, link: LINK_ONLINE }), ['链路已恢复']);
});

test('链路：中间态不算丢失；初次直接处于断开不播报，后续恢复才播', () => {
  const v = createVoiceLogic();
  assert.deepEqual(v.update(0, { ...ON, link: LINK_WAITING }), []); // 刚连上等待第一帧心跳
  assert.deepEqual(v.update(100, { ...ON, link: LINK_ONLINE }), []);
  assert.deepEqual(v.update(200, { ...ON, link: LINK_WAITING }), []); // 中间态不改状态
  assert.deepEqual(v.update(300, { ...ON, link: LINK_CONNECTING }), []); // 切换端点也不当成丢失
  assert.deepEqual(v.update(400, { ...ON, link: LINK_ONLINE }), []); // 切回来：无事件
  assert.deepEqual(v.update(500, { ...ON, link: LINK_LOST }), ['链路丢失']);
  assert.deepEqual(v.update(10000, { ...ON, link: LINK_ONLINE }), ['链路已恢复']);

  const w = createVoiceLogic();
  assert.deepEqual(w.update(0, { ...ON, link: LINK_LOST }), []); // 初值就是断开：不误报
  assert.deepEqual(w.update(1000, { ...ON, link: LINK_ONLINE }), ['链路已恢复']);
});

test('语音开关关闭：不播报也不排队，重新打开不补报旧事件，只播后续新变化', () => {
  const v = createVoiceLogic({ lowBatteryPct: 20 });
  assert.deepEqual(v.update(0, { ...OFF, link: LINK_ONLINE, armed: false, mode: 'LOITER', batteryPct: 80 }), []);
  assert.deepEqual(v.update(1000, { ...OFF, armed: true }), []);
  assert.deepEqual(v.update(2000, { ...OFF, mode: 'RTL' }), []);
  assert.deepEqual(v.update(3000, { ...OFF, batteryPct: 15 }), []);
  assert.deepEqual(v.update(4000, { ...OFF, link: LINK_LOST }), []);
  assert.deepEqual(v.update(4500, { ...OFF, statustext: { severity: 0, text: 'EMERGENCY' } }), []);
  // 打开（enabled=true）后把当前状态再喂一遍：什么都不补报
  // （STATUSTEXT 是一次性消息不是状态基线：关闭期间收到的那条已被丢弃、不排队；打开后不会自动重播。）
  assert.deepEqual(v.update(5000, { ...ON, link: LINK_LOST, armed: true, mode: 'RTL', batteryPct: 15 }), []);
  // 之后真正的新事件才播
  assert.deepEqual(v.update(6000, { ...ON, armed: false }), ['飞行器已上锁']);
  assert.deepEqual(v.update(7000, { ...ON, mode: 'LOITER' }), ['飞行模式已切换为悬停模式']);
  assert.deepEqual(v.update(8000, { ...ON, link: LINK_ONLINE }), ['链路已恢复']);
  assert.deepEqual(v.update(9000, { ...ON, batteryPct: 24 }), []); // 静默恢复布防
  assert.deepEqual(v.update(10000, { ...ON, batteryPct: 19 }), ['电池电量低，剩余 19%']);
});

test('STATUSTEXT：只播报 ERROR 及更严重，重复文本受窗口抑制、超长截断', () => {
  const v = createVoiceLogic({ repeatWindowMs: 8000, statustextMaxSeverity: 3 });
  assert.deepEqual(v.update(0, { ...ON, statustext: { severity: 6, text: '信息' } }), []);
  assert.deepEqual(v.update(10, { ...ON, statustext: { severity: 4, text: 'PreArm: GPS glitch' } }), []);
  assert.deepEqual(v.update(20, { ...ON, statustext: { severity: 3, text: 'PreArm: Compass not calibrated' } }), [
    'PreArm: Compass not calibrated'
  ]);
  assert.deepEqual(v.update(30, { ...ON, statustext: { severity: 3, text: 'PreArm: Compass not calibrated' } }), []);
  assert.deepEqual(v.update(40, { ...ON, statustext: { severity: 0, text: '   ' } }), []);
  assert.deepEqual(v.update(50, { ...ON, statustext: { severity: 2, text: 'EKF failsafe' } }), ['EKF failsafe']);
  assert.deepEqual(v.update(8100, { ...ON, statustext: { severity: 3, text: 'PreArm: Compass not calibrated' } }), [
    'PreArm: Compass not calibrated'
  ]);
  const long = 'x'.repeat(500);
  const out = v.update(9000, { ...ON, statustext: { severity: 1, text: long } });
  assert.equal(out.length, 1);
  assert.equal(out[0].length, 200);
  const disabled = createVoiceLogic({ statustextMaxSeverity: -1 });
  assert.deepEqual(disabled.update(0, { ...ON, statustext: { severity: 0, text: 'EMERGENCY' } }), []);
});

test('reset 后重新从基线开始（首值不播）', () => {
  const v = createVoiceLogic();
  v.update(0, { ...ON, armed: false, mode: 'LOITER', batteryPct: 80 });
  assert.deepEqual(v.update(1, { ...ON, armed: true }), ['飞行器已解锁']);
  v.reset();
  assert.deepEqual(v.update(2, { ...ON, armed: true }), []); // 重新建立基线
  assert.deepEqual(v.update(3, { ...ON, armed: false }), ['飞行器已上锁']);
});

/* ==========================================================================
 * 偏好与存储
 * ========================================================================== */

test('偏好默认关闭；存储往返读写', () => {
  const storage = new FakeStorage();
  assert.deepEqual(loadVoicePrefs(storage), { enabled: false, lowBatteryPct: 20 });
  assert.deepEqual(saveVoicePrefs({ enabled: true, lowBatteryPct: 25 }, storage), { enabled: true, lowBatteryPct: 25 });
  assert.equal(storage.data.get(VOICE_ALERTS_KEY), '1');
  assert.equal(storage.data.get(VOICE_LOW_BATTERY_KEY), '25');
  assert.deepEqual(loadVoicePrefs(storage), { enabled: true, lowBatteryPct: 25 });
  saveVoicePrefs({ enabled: false, lowBatteryPct: 20 }, storage);
  assert.equal(storage.data.get(VOICE_ALERTS_KEY), '0');
  assert.equal(storage.data.get(VOICE_LOW_BATTERY_KEY), '20');
  assert.deepEqual(loadVoicePrefs(storage), { enabled: false, lowBatteryPct: 20 });
  assert.ok(VOICE_ALERTS_KEY.startsWith('rgcs.'));
  assert.ok(VOICE_LOW_BATTERY_KEY.startsWith('rgcs.'));
});

test('损坏的 localStorage 值容错：逐键回默认，不抛错', () => {
  for (const bad of ['{bad', '', 'yes', '2', 'null', 'undefined', 'off', null, undefined]) {
    assert.equal(parseVoiceEnabled(bad), false, '损坏开关应回关：' + String(bad));
  }
  assert.equal(parseVoiceEnabled('1'), true);
  assert.equal(parseVoiceEnabled('true'), true);
  assert.equal(parseVoiceEnabled(' TRUE '), true);

  for (const bad of ['abc', '', 'NaN', '-5', '0', '4', '91', '999', 'Infinity', '20abc', null, undefined]) {
    assert.equal(normalizeLowBatteryPct(bad), 20, '非法阈值应回默认：' + String(bad));
  }
  assert.equal(normalizeLowBatteryPct('5'), 5);
  assert.equal(normalizeLowBatteryPct('90'), 90);
  assert.equal(normalizeLowBatteryPct(33), 33);
  assert.equal(normalizeLowBatteryPct('25'), 25);

  assert.deepEqual(normalizeVoicePrefs(null), { enabled: false, lowBatteryPct: 20 });
  assert.deepEqual(normalizeVoicePrefs('garbage'), { enabled: false, lowBatteryPct: 20 });
  assert.deepEqual(normalizeVoicePrefs({ enabled: 'true', lowBatteryPct: 22 }), { enabled: false, lowBatteryPct: 22 });

  const broken = new FakeStorage({ [VOICE_ALERTS_KEY]: '{not json', [VOICE_LOW_BATTERY_KEY]: 'oops' });
  assert.deepEqual(loadVoicePrefs(broken), { enabled: false, lowBatteryPct: 20 });
  const weird = new FakeStorage({ [VOICE_ALERTS_KEY]: 'TRUE', [VOICE_LOW_BATTERY_KEY]: '999' });
  assert.deepEqual(loadVoicePrefs(weird), { enabled: true, lowBatteryPct: 20 });
});

test('localStorage 不可用或读写抛异常时降级到会话内存，不抛错', () => {
  // 显式无存储 → 本次会话记住
  assert.deepEqual(saveVoicePrefs({ enabled: true, lowBatteryPct: 35 }, null), { enabled: true, lowBatteryPct: 35 });
  assert.deepEqual(loadVoicePrefs(null), { enabled: true, lowBatteryPct: 35 });

  // getItem 抛异常 → 读回本次会话值，不抛
  const deniedOnGet = new FakeStorage();
  deniedOnGet.throwOnGet = true;
  assert.deepEqual(loadVoicePrefs(deniedOnGet), { enabled: true, lowBatteryPct: 35 });

  // setItem 抛异常 → save 不抛，并记住本次会话值
  const deniedOnSet = new FakeStorage();
  deniedOnSet.throwOnSet = true;
  assert.deepEqual(saveVoicePrefs({ enabled: false, lowBatteryPct: 30 }, deniedOnSet), {
    enabled: false,
    lowBatteryPct: 30
  });
  assert.deepEqual(loadVoicePrefs(null), { enabled: false, lowBatteryPct: 30 });

  // Node 里没有 window / localStorage：默认读取也不抛错
  assert.equal(typeof globalThis.window, 'undefined');
  assert.deepEqual(loadVoicePrefs(), { enabled: false, lowBatteryPct: 30 });

  // 复位内存值，避免影响其它用例
  saveVoicePrefs({ enabled: false, lowBatteryPct: 20 }, null);
  assert.deepEqual(loadVoicePrefs(), { enabled: false, lowBatteryPct: 20 });
});

test('setVoicePrefs 合并保存并通知订阅者；抛错的订阅者不影响保存', () => {
  saveVoicePrefs({ enabled: false, lowBatteryPct: 20 }, null);
  const storage = new FakeStorage();
  const seen = [];
  const off = onVoicePrefsChange((p) => seen.push(p));
  let offBad = () => {};
  try {
    const saved = setVoicePrefs({ enabled: true }, storage);
    assert.deepEqual(saved, { enabled: true, lowBatteryPct: 20 });
    assert.equal(storage.data.get(VOICE_ALERTS_KEY), '1');
    assert.equal(storage.data.get(VOICE_LOW_BATTERY_KEY), '20');
    assert.deepEqual(seen, [{ enabled: true, lowBatteryPct: 20 }]);

    setVoicePrefs({ lowBatteryPct: 28 }, storage);
    assert.deepEqual(loadVoicePrefs(storage), { enabled: true, lowBatteryPct: 28 });
    assert.deepEqual(seen[1], { enabled: true, lowBatteryPct: 28 });

    offBad = onVoicePrefsChange(() => {
      throw new Error('subscriber boom');
    });
    assert.deepEqual(setVoicePrefs({ enabled: false }, storage), { enabled: false, lowBatteryPct: 28 });
    assert.equal(seen.length, 3);
  } finally {
    offBad();
    off();
  }
  // 退订后不再收到通知，但保存照常生效
  setVoicePrefs({ enabled: false }, storage);
  assert.equal(seen.length, 3);
  saveVoicePrefs({ enabled: false, lowBatteryPct: 20 }, null);
});

/* ==========================================================================
 * 薄封装与引擎（假合成器，不碰真实 window）
 * ========================================================================== */

test('speakText / cancelSpeech：注入假合成器，语言 zh-CN、语速可调并钳制在 0.5–2.0', () => {
  const synth = new FakeSynth();
  const deps = { synth, createUtterance: fakeUtterance };
  assert.equal(speakText('你好', {}, deps), true);
  assert.equal(synth.spoken[0].text, '你好');
  assert.equal(synth.spoken[0].lang, 'zh-CN');
  assert.equal(synth.spoken[0].rate, 1.0);

  assert.equal(speakText('快一点', { rate: 1.4 }, deps), true);
  assert.equal(synth.spoken[1].rate, 1.4);
  assert.equal(speakText('太快', { rate: 9 }, deps), true);
  assert.equal(synth.spoken[2].rate, 2.0);
  assert.equal(speakText('太慢', { rate: 0.01, volume: 5 }, deps), true);
  assert.equal(synth.spoken[3].rate, 0.5);
  assert.equal(synth.spoken[3].volume, 1);

  assert.equal(speakText('', {}, deps), false);
  assert.equal(speakText('   ', {}, deps), false);
  assert.equal(speakText('没有合成器', {}, { synth: null, createUtterance: fakeUtterance }), false);
  assert.equal(speakText('没有构造器', {}, { synth, createUtterance: null }), false);

  // interrupt：先 cancel 再 speak
  assert.equal(speakText('打断', { interrupt: true }, deps), true);
  assert.equal(synth.cancelCount, 1);

  cancelSpeech({ synth });
  assert.equal(synth.cancelCount, 2);

  assert.equal(normalizeVoiceRate(undefined), 1);
  assert.equal(normalizeVoiceRate(Number.NaN), 1);
  assert.equal(normalizeVoiceRate(1.25), 1.25);
  assert.equal(normalizeVoiceRate(100), 2);
  assert.equal(normalizeVoiceRate(-3), 0.5);
});

test('引擎：事件触发朗读，首次基线不播；模式播报中文；dispose 后忽略后续更新', () => {
  const synth = new FakeSynth();
  let now = 0;
  const voice = createVoiceEngine({
    prefs: { enabled: true, lowBatteryPct: 20 },
    synth,
    createUtterance: fakeUtterance,
    now: () => now
  });

  assert.deepEqual(voice.onArmed(false), []); // 初始基线
  now = 1000;
  assert.deepEqual(voice.onArmed(true), ['飞行器已解锁']);
  assert.equal(synth.spoken.length, 1);
  assert.equal(synth.spoken[0].text, '飞行器已解锁');
  assert.equal(synth.spoken[0].lang, 'zh-CN');
  assert.equal(synth.spoken[0].rate, 1.0);

  assert.deepEqual(voice.onMode('STABILIZE'), []); // 初始基线不播
  now = 2000;
  assert.deepEqual(voice.onMode('RTL'), ['飞行模式已切换为返航模式']);
  assert.equal(synth.spoken.length, 2);
  assert.equal(synth.spoken[1].text, '飞行模式已切换为返航模式');

  assert.deepEqual(voice.onLink(LINK_ONLINE), []); // 初始基线
  now = 3000;
  assert.deepEqual(voice.onLink(LINK_LOST), ['链路丢失']);
  assert.deepEqual(voice.onBatteryPct(80), []);
  now = 4000;
  assert.deepEqual(voice.onBatteryPct(19), ['电池电量低，剩余 19%']);
  assert.equal(synth.spoken.length, 4);

  // STATUSTEXT 走同一条链路
  now = 5000;
  assert.deepEqual(voice.onStatustext(4, 'warning should stay silent'), []);
  assert.deepEqual(voice.onStatustext(3, 'PreArm: Compass not calibrated'), ['PreArm: Compass not calibrated']);
  assert.equal(synth.spoken.length, 5);

  voice.dispose();
  assert.equal(synth.cancelCount, 1);
  assert.deepEqual(voice.onArmed(false), []); // dispose 后不再更新/播报
  assert.equal(voice.speak('已经卸载'), false);
  voice.dispose(); // 幂等
  assert.equal(synth.cancelCount, 1);
});

test('引擎：语速可调；关闭开关立即停止并静音，重新打开不补报旧事件', () => {
  const synth = new FakeSynth();
  const voice = createVoiceEngine({
    prefs: { enabled: true, lowBatteryPct: 20 },
    synth,
    createUtterance: fakeUtterance,
    rate: 1.4
  });

  assert.equal(voice.speak('测试'), true);
  assert.equal(synth.spoken[0].rate, 1.4);
  assert.equal(synth.spoken[0].lang, 'zh-CN');
  assert.equal(voice.speak('打断', { interrupt: true, rate: 0.8 }), true);
  assert.equal(synth.cancelCount, 1);
  assert.equal(synth.spoken[1].rate, 0.8);
  assert.equal(voice.speak('   '), false);

  voice.cancel();
  assert.equal(synth.cancelCount, 2);

  // 关闭：cancel 当前朗读，之后不排队、不播报
  voice.setPrefs({ enabled: false, lowBatteryPct: 20 });
  assert.equal(synth.cancelCount, 3);
  assert.equal(voice.getPrefs().enabled, false);
  const before = synth.spoken.length;
  assert.deepEqual(voice.onArmed(false), []); // 关闭期间仍更新基线
  assert.deepEqual(voice.onArmed(true), []); // 关闭期间的变化不排队
  assert.equal(voice.speak('关着不念'), false);
  assert.equal(synth.spoken.length, before);

  // 重新打开：不补报关闭期间发生的事件
  voice.setPrefs({ enabled: true, lowBatteryPct: 20 });
  assert.deepEqual(voice.onArmed(true), []);
  assert.equal(synth.spoken.length, before);
  assert.deepEqual(voice.onArmed(false), ['飞行器已上锁']);
  assert.equal(synth.spoken.length, before + 1);

  // 关闭时重复 setPrefs 不重复 cancel
  const cancels = synth.cancelCount;
  voice.setPrefs({ enabled: true, lowBatteryPct: 25 });
  assert.equal(synth.cancelCount, cancels);
  assert.equal(voice.getPrefs().lowBatteryPct, 25);

  voice.dispose();
  assert.equal(synth.cancelCount, cancels + 1);
});

test('引擎：设置里改低电量阈值立即生效', () => {
  const synth = new FakeSynth();
  let now = 0;
  const voice = createVoiceEngine({
    prefs: { enabled: true, lowBatteryPct: 20 },
    synth,
    createUtterance: fakeUtterance,
    now: () => now
  });
  voice.onBatteryPct(40);
  now = 1000;
  assert.deepEqual(voice.onBatteryPct(28), []);
  voice.setPrefs({ enabled: true, lowBatteryPct: 30 });
  now = 2000;
  assert.deepEqual(voice.onBatteryPct(28), ['电池电量低，剩余 28%']);
  assert.equal(synth.spoken.length, 1);
  voice.dispose();
});

test('引擎：偏好来自注入存储加载的默认值（默认关闭）；onVoicePrefsChange → setPrefs 保存即生效', () => {
  // 默认关闭（内存值复位为默认）
  saveVoicePrefs({ enabled: false, lowBatteryPct: 20 }, null);
  const synth = new FakeSynth();
  const voice = createVoiceEngine({ synth, createUtterance: fakeUtterance });
  assert.equal(voice.getPrefs().enabled, false);
  voice.onArmed(false);
  assert.deepEqual(voice.onArmed(true), []);
  assert.equal(synth.spoken.length, 0);

  const off = onVoicePrefsChange((p) => voice.setPrefs(p));
  try {
    const storage = new FakeStorage();
    setVoicePrefs({ enabled: true }, storage); // 等价于设置抽屉里勾选开关
    assert.equal(voice.getPrefs().enabled, true);
    assert.deepEqual(voice.onArmed(false), ['飞行器已上锁']); // 开启后真正的新变化
    assert.equal(synth.spoken.length, 1);
  } finally {
    off();
    voice.dispose();
    saveVoicePrefs({ enabled: false, lowBatteryPct: 20 }, null);
  }
});

test('浏览器没有 Web Speech API / 合成器抛错 / 没有构造器：安全 no-op，不抛错', () => {
  // 显式无合成器
  const silent = createVoiceEngine({ prefs: { enabled: true }, synth: null, createUtterance: fakeUtterance });
  assert.doesNotThrow(() => silent.onArmed(false));
  assert.deepEqual(silent.onArmed(true), ['飞行器已解锁']); // 逻辑仍判定事件，只是交不出去
  assert.equal(silent.speak('不会响'), false);
  assert.doesNotThrow(() => silent.cancel());
  silent.dispose();

  // 有合成器但 SpeechSynthesisUtterance 构造器缺失
  const synth = new FakeSynth();
  const noCtor = createVoiceEngine({ prefs: { enabled: true }, synth, createUtterance: null });
  assert.equal(noCtor.speak('没有构造器'), false);
  assert.doesNotThrow(() => noCtor.onArmed(false));
  assert.deepEqual(noCtor.onArmed(true), ['飞行器已解锁']);
  assert.equal(synth.spoken.length, 0);
  noCtor.dispose();

  // 合成器自己抛错：吞掉，不向上冒
  const bad = new FakeSynth();
  bad.throwOnSpeak = true;
  bad.throwOnCancel = true;
  const eng = createVoiceEngine({ prefs: { enabled: true }, synth: bad, createUtterance: fakeUtterance });
  assert.equal(eng.speak('会抛'), false);
  assert.doesNotThrow(() => eng.onArmed(false));
  assert.deepEqual(eng.onArmed(true), ['飞行器已解锁']);
  assert.doesNotThrow(() => eng.cancel());
  assert.doesNotThrow(() => eng.dispose());

  // 构造器自己抛错
  const throwCtor = createVoiceEngine({
    prefs: { enabled: true },
    synth,
    createUtterance: () => {
      throw new Error('constructor failed');
    }
  });
  assert.equal(throwCtor.speak('构造失败'), false);
  throwCtor.dispose();

  // 默认探测：纯 Node 没有 speechSynthesis / SpeechSynthesisUtterance → 安全降级
  assert.equal(typeof globalThis.speechSynthesis, 'undefined');
  assert.equal(typeof globalThis.SpeechSynthesisUtterance, 'undefined');
  assert.equal(speakText('hello'), false);
  assert.doesNotThrow(() => cancelSpeech());
  const bare = createVoiceEngine({ prefs: { enabled: true } });
  assert.doesNotThrow(() => bare.onLink(LINK_ONLINE));
  assert.deepEqual(bare.onLink(LINK_LOST), ['链路丢失']);
  assert.equal(bare.speak('没人听'), false);
  assert.doesNotThrow(() => bare.dispose());
});
