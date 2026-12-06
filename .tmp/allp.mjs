// 七套预设的端到端走查：每套检查 layoutName / 面板数 / item 数 / 缺失数。
//
// **切换用 id 不用名称**——上一轮用名称踩过：`presetById('安全设置')` 返回 undefined，
// applyPreset 直接 return，change 事件触发了但布局没变，截图拍到的还是原布局。

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9404;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PRESETS = ['flight','debug','sensors','planner','log','tuning','safety'];

const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1600,1000',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/allp-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/'], { stdio: 'ignore' });

async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}

const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable');
await rpc(ws,'Page.enable');
await sleep(15000);

const rows = [];
for (const pid of PRESETS) {
  const sw = await ev(ws, "(() => { for (const s of document.querySelectorAll('select')) { if ([...s.options].some(o => o.value === '" + pid + "')) { s.value='" + pid + "'; s.dispatchEvent(new Event('change',{bubbles:true})); return 'ok'; } } return 'no'; })()");
  await sleep(7000);
  const info = await ev(ws, "(() => { var txt=document.body.innerText; return { name: (function(){ for (const s of document.querySelectorAll('select')) { if ([...s.options].some(o=>o.value==='" + pid + "')) return s.value; } return '?'; })(), panels: document.querySelectorAll('[data-panel-type]').length, items: document.querySelectorAll('.item').length, groups: document.querySelectorAll('.group').length, absent: (txt.split('该固件无此参数').length-1), loading: (txt.split('加载中').length-1), errs: (txt.split('出错了').length-1) }; })()");
  rows.push({ pid, sw, ...info });
  console.log(pid.padEnd(9) + ' sw=' + sw + ' name=' + String(info.name).padEnd(9) + ' items=' + String(info.items).padStart(3) + ' groups=' + String(info.groups).padStart(2) + ' absent=' + info.absent + ' loading=' + info.loading + ' errs=' + info.errs);
}

const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/all-presets.png', Buffer.from(shot.data,'base64'));
ws.close();
try { proc.kill(); } catch {}

const bad = rows.filter(r => r.name !== r.pid || r.errs > 0 || r.loading > 0);
console.log('');
console.log(bad.length === 0 ? '七套全部通过（名称一致 / 无错误 / 无残留加载态）' : '有问题的: ' + JSON.stringify(bad.map(b => b.pid)));
