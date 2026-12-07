const ws = new WebSocket('ws://127.0.0.1:8080/ws');
let mode = -1;
ws.onmessage = (ev) => {
  if (typeof ev.data !== 'string') return;
  const m = JSON.parse(ev.data);
  if (m.type.startsWith('guided.')) console.log('  ' + m.type + ' ' + JSON.stringify(m).slice(0,130));
  if (m.type === 'command.ack') console.log('  ack cmd=' + m.command + ' result=' + m.result);
};
ws.onopen = () => {
  // 切 GUIDED：DO_SET_MODE(176) param1=1(CUSTOM_MODE_ENABLED) param2=4(GUIDED)
  setTimeout(() => { console.log('--- 切 GUIDED ---'); ws.send(JSON.stringify({type:'command.send',command:176,param1:1,param2:4,param3:0,param4:0,param5:0,param6:0,param7:0})); }, 2000);
  setTimeout(() => { console.log('--- alt=900 应 bad_request ---'); ws.send(JSON.stringify({type:'guided.goto', lat:47.3977419, lon:8.5455939, alt:900})); }, 6000);
  setTimeout(() => { console.log('--- 正常 20m 应 ack ---'); ws.send(JSON.stringify({type:'guided.goto', lat:47.3977419, lon:8.5455939, alt:20})); }, 9000);
  setTimeout(() => { console.log('--- lat=999 应 bad_request ---'); ws.send(JSON.stringify({type:'guided.goto', lat:999, lon:8.5455939, alt:20})); }, 12000);
  setTimeout(() => process.exit(0), 16000);
};
