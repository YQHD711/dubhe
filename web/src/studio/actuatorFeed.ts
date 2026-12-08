/**
 * 执行器测试通道（`MAV_CMD_ACTUATOR_TEST`, 310）。
 *
 * 为什么单独一个模块而不是用 `sendCommand`：命令队列是「一次一条 + 等 ACK」，
 * 而滑块按住时要 10 Hz 持续重发当前值。走队列会被前一帧堵住，表现就是
 * 「拖了没反应、松手还在转」。服务端为此开了一条和手动控制同类的通道
 * （`actuator.test`，不排队、满了丢帧）。
 *
 * 参数语义（与 QGC 的 ActuatorTesting.cc 一致）：
 *   value    = param1（停止时服务端发 NaN）
 *   function = param5 = 1000 + 输出功能号
 */
import { sendRawFrame } from './commandFeed';

/** 输出功能号 -> ACTUATOR_TEST 的 param5 */
export function actuatorFunctionCode(fn: number): number {
  return 1000 + fn;
}

/** 发一帧测试值。返回 false 表示没有可用链路。 */
export function actuatorTest(fn: number, value: number, timeoutS = 1): boolean {
  return sendRawFrame({
    type: 'actuator.test',
    function: actuatorFunctionCode(fn),
    value,
    timeout: timeoutS
  });
}

/** 停止测试：服务端发 value=NaN、timeout=0。 */
export function actuatorStop(fn: number): boolean {
  return sendRawFrame({ type: 'actuator.test', function: actuatorFunctionCode(fn), stop: true });
}
