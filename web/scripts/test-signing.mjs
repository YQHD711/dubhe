/**
 * MAVLink v2 消息签名（GAP 5.10）前端纯逻辑单测：
 *   1. hex 密钥校验/规范化（与后端 64 hex、拒绝全零的规则一致）；
 *   2. signing.status 帧解析（decode.ts 的 ControlFrame 守卫）；
 *   3. signingFeed 单例：ingest 映射、忽略密钥类额外字段、signing.get 请求；
 *   4. 状态摘要 signingBadge：未启用/等待/已签名/未签名/拒收/配置无效。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseControlFrame } from '../src/lib/decode.ts';
import {
  ingestSigningFrame,
  isValidSigningKeyHex,
  normalizeSigningKeyInput,
  requestSigningGet,
  setSigningAvailable,
  setSigningTransport,
  signingBadge,
  signingState
} from '../src/studio/signingFeed.ts';

const KEY = 'ab'.repeat(32);
const FRAME = {
  type: 'signing.status',
  enabled: true,
  link_id: 7,
  allow_unsigned: false,
  key_set: true,
  rx_signed: 12,
  rx_unsigned: 3,
  rx_bad: 2,
  rx_rejected: 2,
  tx_signed: 5,
  state: 'signed'
};

test('isValidSigningKeyHex: 64 位十六进制、容忍首尾空白与大小写、拒绝全零', () => {
  assert.equal(isValidSigningKeyHex(KEY), true);
  assert.equal(isValidSigningKeyHex('  ' + 'AB'.repeat(32) + '\n'), true);
  assert.equal(isValidSigningKeyHex(''), false);
  assert.equal(isValidSigningKeyHex('ab'.repeat(31)), false);
  assert.equal(isValidSigningKeyHex('ab'.repeat(33)), false);
  assert.equal(isValidSigningKeyHex('zz'.repeat(32)), false);
  assert.equal(isValidSigningKeyHex('ab cd'.repeat(13)), false);
  assert.equal(isValidSigningKeyHex('00'.repeat(32)), false, '全零占位密钥必须拒绝');
  assert.equal(isValidSigningKeyHex('0x' + 'ab'.repeat(31)), false, '不接受 0x 前缀');
  assert.equal(normalizeSigningKeyInput('  ' + 'AB'.repeat(32) + ' '), KEY);
});

test('decode: signing.status 解析为 ControlFrame 并防御式归一化字段', () => {
  const got = parseControlFrame(JSON.stringify(FRAME));
  assert.deepEqual(got, {
    type: 'signing.status',
    enabled: true,
    link_id: 7,
    allow_unsigned: false,
    key_set: true,
    rx_signed: 12,
    rx_unsigned: 3,
    rx_bad: 2,
    rx_rejected: 2,
    tx_signed: 5,
    state: 'signed',
    error: ''
  });
  // 缺字段：全部降级为安全默认，不抛异常
  const bare = parseControlFrame(JSON.stringify({ type: 'signing.status' }));
  assert.equal(bare.type, 'signing.status');
  assert.equal(bare.enabled, false);
  assert.equal(bare.key_set, false);
  assert.equal(bare.link_id, 0);
  assert.equal(bare.state, 'disabled');
  assert.equal(bare.rx_bad, 0);
  // 非法类型/范围：布尔只认真 true；计数非负取整；link_id 夹在 0..255；未知 state 降级
  const dirty = parseControlFrame(
    JSON.stringify({
      type: 'signing.status',
      enabled: 'true',
      key_set: 1,
      link_id: 999,
      rx_signed: -5,
      rx_bad: 2.9,
      rx_rejected: 'many',
      state: 'pwned'
    })
  );
  assert.equal(dirty.enabled, false);
  assert.equal(dirty.key_set, false);
  assert.equal(dirty.link_id, 255);
  assert.equal(dirty.rx_signed, 0);
  assert.equal(dirty.rx_bad, 2);
  assert.equal(dirty.rx_rejected, 0);
  assert.equal(dirty.state, 'disabled');
  // 非法 JSON / 其它类型不受影响
  assert.equal(parseControlFrame('{bad json'), null);
  const other = parseControlFrame(JSON.stringify({ type: 'pong', t: 1 }));
  assert.equal(other.type, 'pong');
});

test('signingFeed: ingest 映射、不含密钥、请求 signing.get', () => {
  // 未连接控制通道时请求失败且不发送
  setSigningTransport(null);
  setSigningAvailable(false);
  assert.equal(requestSigningGet(), false);

  const sent = [];
  setSigningTransport((text) => {
    sent.push(text);
    return true;
  });
  setSigningAvailable(true);
  assert.equal(requestSigningGet(), true);
  assert.deepEqual(JSON.parse(sent[0]), { type: 'signing.get' });

  // 非签名帧不吃
  assert.equal(ingestSigningFrame({ type: 'hello', signing: FRAME }), false);
  assert.equal(signingState.received, false);

  // 即便服务端误带原始密钥字段，feed 也不会保存它
  assert.equal(ingestSigningFrame({ ...FRAME, mavlink_signing_key: KEY, key: KEY }), true);
  assert.equal(signingState.received, true);
  assert.equal(signingState.enabled, true);
  assert.equal(signingState.linkId, 7);
  assert.equal(signingState.allowUnsigned, false);
  assert.equal(signingState.keySet, true);
  assert.equal(signingState.rxSigned, 12);
  assert.equal(signingState.rxUnsigned, 3);
  assert.equal(signingState.rxBad, 2);
  assert.equal(signingState.rxRejected, 2);
  assert.equal(signingState.txSigned, 5);
  assert.equal(signingState.state, 'signed');
  assert.equal(JSON.stringify(signingState).includes(KEY), false, 'feed 状态里不得出现密钥');

  // 第二帧覆盖第一帧，错误信息可携带
  assert.equal(
    ingestSigningFrame({
      type: 'signing.status',
      enabled: true,
      state: 'rejected',
      error: '签名密钥无效'
    }),
    true
  );
  assert.equal(signingState.state, 'rejected');
  assert.equal(signingState.error, '签名密钥无效');
  assert.equal(signingState.rxSigned, 0);
  assert.equal(signingState.keySet, false);

  // 通道断开：请求失败
  setSigningAvailable(false);
  assert.equal(requestSigningGet(), false);
  setSigningTransport(null);
});

test('signingBadge: 未启用/等待/已签名/未签名/拒收/配置无效 的摘要与色调', () => {
  const base = {
    enabled: false,
    linkId: 0,
    allowUnsigned: false,
    keySet: false,
    rxSigned: 0,
    rxUnsigned: 0,
    rxBad: 0,
    rxRejected: 0,
    txSigned: 0,
    state: 'disabled',
    error: '',
    received: true,
    available: true
  };
  assert.equal(signingBadge({ ...base, received: false }).label, '签名状态未知（等待服务端）');
  assert.equal(signingBadge(base).label, '未启用');
  assert.equal(signingBadge(base).tone, 'muted');
  assert.equal(signingBadge({ ...base, keySet: true }).label, '未启用（已保存密钥）');

  const waiting = signingBadge({ ...base, enabled: true, state: 'waiting' });
  assert.equal(waiting.label, '已启用 · 等待飞控帧');
  assert.equal(waiting.tone, 'muted');

  const signed = signingBadge({ ...base, enabled: true, state: 'signed', rxSigned: 8 });
  assert.match(signed.label, /已启用 · 已收到签名帧 8 条/);
  assert.equal(signed.tone, 'ok');
  const signedBad = signingBadge({ ...base, enabled: true, state: 'signed', rxSigned: 8, rxBad: 2 });
  assert.match(signedBad.label, /校验失败 2 条/);
  assert.equal(signedBad.tone, 'warn');

  const unsigned = signingBadge({ ...base, enabled: true, state: 'unsigned', rxUnsigned: 4, allowUnsigned: true });
  assert.match(unsigned.label, /飞控未签名/);
  assert.match(unsigned.label, /已放行 4 条/);
  assert.equal(unsigned.tone, 'warn');

  const rejected = signingBadge({ ...base, enabled: true, state: 'rejected', rxBad: 3, rxRejected: 5 });
  assert.match(rejected.label, /帧被拒收 5 条/);
  assert.match(rejected.label, /坏签名\/重放 3/);
  assert.match(rejected.label, /未签名被拒 2/);
  assert.equal(rejected.tone, 'bad');

  const broken = signingBadge({ ...base, enabled: true, state: 'rejected', error: '签名密钥无效' });
  assert.match(broken.label, /签名配置无效/);
  assert.equal(broken.tone, 'bad');
});
