/** 内置 ROS 2 数据源前端纯逻辑单测：状态/频道/消息快照、数值叶子提取、路径读取、发送封装。 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  rosState,
  resetRosState,
  resetRosData,
  setRosTransport,
  setRosAvailable,
  ingestRosFrame,
  onRosFrame,
  requestRosGet,
  requestRosConnect,
  requestRosDisconnect,
  requestRosSubscribe,
  collectNumericLeaves,
  getAtPath,
  formatRosTime,
  richKindForSchema,
  richKindLabel,
  textKindForSchema,
  textKindLabel,
  MAX_SAMPLES
} from '../src/studio/rosFeed.ts';

test('ros.state 与 ros.channels：连接状态、频道列表与 URL 变更清空数据', () => {
  resetRosState();
  setRosAvailable(true);
  ingestRosFrame({
    type: 'ros.state',
    url: 'ws://127.0.0.1:8765/',
    status: 'connecting',
    error: '',
    channelCount: 0,
    subscribed: [],
    droppedFrames: 0
  });
  assert.equal(rosState.url, 'ws://127.0.0.1:8765/');
  assert.equal(rosState.status, 'connecting');
  ingestRosFrame({
    type: 'ros.channels',
    channels: [
      {
        id: 3,
        topic: '/imu',
        encoding: 'cdr',
        schemaName: 'sensor_msgs/msg/Imu',
        schemaEncoding: 'ros2msg',
        messageCount: 0
      }
    ]
  });
  assert.equal(rosState.channels.length, 1);
  assert.equal(rosState.channels[0].topic, '/imu');
  ingestRosFrame({
    type: 'ros.state',
    url: 'ws://127.0.0.1:8765/',
    status: 'connected',
    error: '',
    serverName: 'foxglove_bridge',
    channelCount: 1,
    subscribed: [3],
    droppedFrames: 0
  });
  assert.equal(rosState.status, 'connected');
  assert.equal(rosState.serverName, 'foxglove_bridge');
  assert.deepEqual(rosState.subscribed, [3]);
  ingestRosFrame({
    type: 'ros.message',
    channelId: 3,
    topic: '/imu',
    seq: 1,
    timestampNs: 1700000000000000000,
    truncated: false,
    value: { x: 1 }
  });
  assert.ok(rosState.latest[3]);
  // 换 URL 重新连接：旧频道、消息、样本清空
  ingestRosFrame({
    type: 'ros.state',
    url: 'ws://other:8765/',
    status: 'connecting',
    error: '',
    channelCount: 0,
    subscribed: [],
    droppedFrames: 0
  });
  assert.equal(rosState.channels.length, 0);
  assert.deepEqual(rosState.latest, {});
  assert.deepEqual(rosState.samples, {});
});

test('ros.message：保留最新值、样本环形上限、计数、解码错误清除', () => {
  resetRosState();
  ingestRosFrame({
    type: 'ros.state',
    url: 'ws://x:8765/',
    status: 'connected',
    error: '',
    channelCount: 1,
    subscribed: [1],
    droppedFrames: 0
  });
  ingestRosFrame({
    type: 'ros.channels',
    channels: [
      {
        id: 1,
        topic: '/pose',
        encoding: 'cdr',
        schemaName: 'geometry_msgs/msg/Pose',
        schemaEncoding: 'ros2msg',
        messageCount: 0
      }
    ]
  });
  ingestRosFrame({ type: 'ros.decodeError', channelId: 1, message: '缺少 schema' });
  assert.equal(rosState.decodeErrors[1], '缺少 schema');
  for (let i = 1; i <= MAX_SAMPLES + 20; i++) {
    ingestRosFrame({
      type: 'ros.message',
      channelId: 1,
      topic: '/pose',
      seq: i,
      timestampNs: i * 1000,
      truncated: i === 1,
      value: { position: { x: i, y: -i } }
    });
  }
  assert.equal(rosState.samples[1].length, MAX_SAMPLES);
  assert.equal(rosState.samples[1][0].seq, 21);
  assert.equal(rosState.latest[1].seq, MAX_SAMPLES + 20);
  assert.equal(rosState.channels[0].messageCount, MAX_SAMPLES + 20);
  assert.equal(rosState.decodeErrors[1], undefined, '成功消息清除该频道旧解码错误');
});

test('collectNumericLeaves / getAtPath：嵌套对象、数组、跳过 $ 预览占位符', () => {
  const msg = {
    pose: { position: { x: 1.5, y: -2 }, orientation: [0, 0, 0, 1] },
    big: { $type: 'uint8[]', $length: 5000, $truncated: true, $preview: [1, 2, 3] },
    name: 'ignored',
    flag: true
  };
  const leaves = collectNumericLeaves(msg);
  assert.deepEqual(leaves.map((l) => l.path).sort(), [
    'pose.orientation[0]',
    'pose.orientation[1]',
    'pose.orientation[2]',
    'pose.orientation[3]',
    'pose.position.x',
    'pose.position.y'
  ]);
  assert.equal(getAtPath(msg, 'pose.position.x'), 1.5);
  assert.equal(getAtPath(msg, 'pose.orientation[3]'), 1);
  assert.equal(getAtPath(msg, 'pose.position.missing'), null);
  assert.equal(getAtPath(msg, 'name'), null);
  assert.equal(getAtPath(msg, 'pose.orientation[99]'), null);
  assert.deepEqual(collectNumericLeaves({ a: 1 }, 1), [{ path: 'a', value: 1 }]);
});

test('ros.error / ros.decodeError / 监听器与 reset', () => {
  resetRosState();
  const seen = [];
  const off = onRosFrame((f) => seen.push(f.type));
  ingestRosFrame({ type: 'ros.error', code: 'not_supported', message: '仅拓展版支持内置 ROS 数据源' });
  assert.ok(rosState.commandError.includes('仅拓展版'));
  ingestRosFrame({ type: 'ros.decodeError', channelId: 9, message: 'ros2idl 不支持' });
  assert.equal(rosState.decodeErrors[9], 'ros2idl 不支持');
  assert.ok(seen.includes('ros.error') && seen.includes('ros.decodeError'));
  off();
  ingestRosData();
  function ingestRosData() {
    resetRosData();
  }
  assert.deepEqual(rosState.channels, []);
  assert.ok(formatRosTime(0).includes('—'));
  assert.match(formatRosTime(1700000000000000000), /^\d\d:\d\d:\d\d\.\d{3}$/);
});

test('发送封装：configure / subscribe / get / disconnect 生成正确 JSON', () => {
  resetRosState();
  const sent = [];
  setRosTransport((text) => {
    sent.push(JSON.parse(text));
    return true;
  });
  assert.equal(requestRosConnect('  ws://127.0.0.1:8765  '), true);
  assert.deepEqual(sent.pop(), { type: 'ros.configure', url: 'ws://127.0.0.1:8765' });
  assert.equal(requestRosConnect('   '), false, '空地址本地拒绝');
  assert.equal(requestRosSubscribe(4, true), true);
  assert.deepEqual(sent.pop(), { type: 'ros.subscribe', channelId: 4, enabled: true });
  assert.equal(requestRosSubscribe(4, false), true);
  assert.deepEqual(sent.pop(), { type: 'ros.subscribe', channelId: 4, enabled: false });
  assert.equal(requestRosGet(), true);
  assert.deepEqual(sent.pop(), { type: 'ros.get' });
  assert.equal(requestRosDisconnect(), true);
  assert.deepEqual(sent.pop(), { type: 'ros.disconnect' });
  setRosTransport(null);
  assert.equal(requestRosGet(), false);
  assert.ok(rosState.commandError.includes('未连接'));
});

test('富数据类型识别：按 schemaName 选择专用视图与文本视图', () => {
  assert.equal(richKindForSchema('sensor_msgs/msg/Image'), 'image');
  assert.equal(richKindForSchema('sensor_msgs/CompressedImage'), 'compressed_image');
  assert.equal(richKindForSchema('nav_msgs/msg/OccupancyGrid'), 'occupancy_grid');
  assert.equal(richKindForSchema('sensor_msgs/LaserScan'), 'laser_scan');
  assert.equal(richKindForSchema('sensor_msgs/msg/PointCloud2'), 'point_cloud2');
  assert.equal(richKindForSchema('geometry_msgs/msg/PoseStamped'), null);
  assert.equal(richKindLabel('image'), '图像');
  assert.equal(richKindLabel('point_cloud2'), '点云');
  assert.equal(richKindLabel(null), '专用视图');
  assert.equal(textKindForSchema('std_msgs/msg/String'), 'string');
  assert.equal(textKindForSchema('rcl_interfaces/msg/Log'), 'log');
  assert.equal(textKindForSchema('diagnostic_msgs/DiagnosticArray'), 'diagnostics');
  assert.equal(textKindForSchema('sensor_msgs/msg/Image'), null);
  assert.equal(textKindLabel('diagnostics'), '诊断');
});

test('ros.rich / ros.richError：按频道保存富数据，成功后清除错误，频道移除时清理', () => {
  resetRosState();
  ingestRosFrame({
    type: 'ros.state',
    url: 'ws://x:8765/',
    status: 'connected',
    error: '',
    channelCount: 1,
    subscribed: [4],
    droppedFrames: 0
  });
  ingestRosFrame({
    type: 'ros.channels',
    channels: [
      {
        id: 4,
        topic: '/camera/image_raw',
        encoding: 'cdr',
        schemaName: 'sensor_msgs/msg/Image',
        schemaEncoding: 'ros2msg',
        messageCount: 0
      }
    ]
  });
  ingestRosFrame({ type: 'ros.richError', channelId: 4, seq: 1, message: '超过显示上限' });
  assert.equal(rosState.richErrors[4], '超过显示上限');
  ingestRosFrame({
    type: 'ros.rich',
    channelId: 4,
    seq: 2,
    kind: 'image',
    data: { width: 2, height: 2, encoding: 'rgb8', step: 6, isBigendian: false, dataBase64: '////' }
  });
  assert.equal(rosState.rich[4].kind, 'image');
  assert.equal(rosState.rich[4].seq, 2);
  assert.equal(rosState.rich[4].data.width, 2);
  assert.equal(rosState.richErrors[4], undefined, '收到新的富数据后清除该频道错误');
  ingestRosFrame({ type: 'ros.channels', channels: [] });
  assert.deepEqual(rosState.rich, {}, '频道下线后清理富数据缓存');
});

test('Raw 视图不截断长字符串（由组件完整渲染，数据层保持原样）', () => {
  resetRosState();
  ingestRosFrame({
    type: 'ros.state',
    url: 'ws://x:8765/',
    status: 'connected',
    error: '',
    channelCount: 1,
    subscribed: [9],
    droppedFrames: 0
  });
  const long = 'x'.repeat(5000);
  ingestRosFrame({
    type: 'ros.message',
    channelId: 9,
    topic: '/log',
    seq: 1,
    timestampNs: 1,
    truncated: false,
    value: { data: long }
  });
  assert.equal(rosState.latest[9].value.data.length, 5000);
});
