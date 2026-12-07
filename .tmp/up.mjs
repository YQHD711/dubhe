const ws = new WebSocket('ws://127.0.0.1:8080/ws');
let sent = false;
ws.onmessage = (ev) => {
  if (typeof ev.data !== 'string') return;
  const m = JSON.parse(ev.data);
  if (m.type && m.type.indexOf('mission.') === 0) console.log('  ' + m.type + ' ' + JSON.stringify(m).slice(0,100));
  if (m.type === 'hello' && !sent) {
    sent = true;
    // 5 点：4 个航点 + 1 个「改变速」
    const items = [
      { seq: 1, command: 16, lat: 47.39836, lon: 8.54573, alt: 50 },
      { seq: 2, command: 178, lat: 0, lon: 0, alt: 0, param1: 8 },
      { seq: 3, command: 16, lat: 47.39727, lon: 8.54438, alt: 50 },
      { seq: 4, command: 16, lat: 47.39692, lon: 8.54693, alt: 50 },
      { seq: 5, command: 16, lat: 47.39813, lon: 8.54736, alt: 50 }
    ];
    setTimeout(() => ws.send(JSON.stringify({ type: 'mission.upload', items })), 1500);
  }
};
setTimeout(() => process.exit(0), 16000);
