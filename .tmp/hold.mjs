import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9650;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const layout = Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:'calib'}}),'utf8').toString('base64');
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1000,900','--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/h-' + port + '-' + Date.now(), '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(layout)], { stdio: 'ignore' });
let page = null;
for (let i = 0; i < 40; i++) { try { const r = await fetch('http://127.0.0.1:' + port + '/json'); const l = await r.json(); page = l.find(t => t.type === 'page' && t.webSocketDebuggerUrl); if (page) break; } catch {} await sleep(250); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let id = 1;
function rpc(m, prm = {}) { const myId = id++; return new Promise((res, rej) => { const on = (ev) => { const x = JSON.parse(ev.data); if (x.id !== myId) return; ws.removeEventListener('message', on); if (x.error) rej(new Error(x.error.message)); else res(x.result); }; ws.addEventListener('message', on); ws.send(JSON.stringify({ id: myId, method: m, params: prm })); }); }
async function ev(e) { const r = await rpc('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); return r.result ? r.result.value : null; }
await rpc('Runtime.enable');
await sleep(20000);
await ev("(() => { var bs=[...document.querySelectorAll('button')].filter(function(b){return b.innerText.indexOf('打开引导')>=0}); if(bs.length) bs[0].click(); return true; })()");
await sleep(2500);
await ev("(() => { var g=document.querySelector('.guide'); var b=[...g.querySelectorAll('button')].find(function(x){return x.innerText.indexOf('开始校准')>=0}); if(b) b.click(); return true; })()");
await sleep(2000);
const info = await ev("(() => { var faces=[...document.querySelectorAll('.face')]; var g=document.querySelector('.guide'); return { disabledCount: faces.filter(function(b){return b.disabled}).length, total: faces.length, texts: faces.map(function(b){return b.innerText.replace(/\\s+/g,' ')}).slice(0,3), guideText: g.innerText.replace(/\\s+/g,' ').slice(0,180), hasDian: g.innerText.indexOf('点')>=0 }; })()");
console.log(JSON.stringify(info, null, 1));
const shot = await rpc('Page.captureScreenshot', { format: 'png' });
writeFileSync('G:/RGCS/.tmp/calib-hold.png', Buffer.from(shot.data, 'base64'));
ws.close(); proc.kill();
