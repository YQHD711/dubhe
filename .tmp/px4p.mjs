import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9450;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(t){return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:t}}),'utf8').toString('base64');}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1200,800',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/px4-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(layoutB64('params'))], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable'); await rpc(ws,'Page.enable');
await sleep(16000);
// ArduPilot 基线：读 autopilot
const base = await ev(ws, "(() => { var t=document.body.innerText; return { hasWarn: t.indexOf('PX4') >= 0 && t.indexOf('元数据') >= 0, rows: document.querySelectorAll('.row').length }; })()");
console.log('ArduPilot 基线:', JSON.stringify(base));
// 注入 autopilot=12 的遥测：找 telemetry 的写入缓冲
const injected = await ev(ws, `(() => {
  // 通过 window 上的调试钩子拿不到写入缓冲时，直接改状态模块做不到（模块作用域）。
  // 折中：用 fetch 拿到 /ws 之外没有路径，所以这里改用'重放'思路——直接改全局。
  var g = window.__rgcsTel;
  return g ? 'hasHook' : 'noHook';
})()`);
console.log('遥测钩子:', injected);
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/px4-params.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
