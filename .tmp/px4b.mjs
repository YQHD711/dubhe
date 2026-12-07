import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9451;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(t){return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:t}}),'utf8').toString('base64');}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1200,820',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/px4b-' + port + '-' + Date.now(),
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
const before = await ev(ws, "(() => { var t=document.body.innerText; return { rows: document.querySelectorAll('.row').length, px4Warn: t.indexOf('PX4 元数据') >= 0 || t.indexOf('没有 PX4') >= 0 }; })()");
console.log('注入前（ArduPilot）:', JSON.stringify(before));
// 注入 autopilot=12（字段 39 = autopilot），custom_mode=262148 (AUTO.MISSION)
const inj = await ev(ws, "(() => { var g=window.__rgcsTel; if(!g) return 'noHook'; g.poke(39, 12); g.poke(37, 262148); return 'ok'; })()");
console.log('注入:', inj);
await sleep(3000);
const after = await ev(ws, "(() => { var t=document.body.innerText; var warn=[...document.querySelectorAll('*')].find(function(e){return e.children.length===0 && e.innerText && e.innerText.indexOf('PX4')>=0}); return { rows: document.querySelectorAll('.row').length, px4Warn: t.indexOf('PX4 元数据') >= 0 || t.indexOf('没有 PX4') >= 0 || t.indexOf('仓库') >= 0 && t.indexOf('PX4')>=0, sample: warn ? warn.innerText.slice(0,100) : null }; })()");
console.log('注入后（PX4）:', JSON.stringify(after, null, 1));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/px4-params.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
