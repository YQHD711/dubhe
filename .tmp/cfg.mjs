import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9427;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(t){return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:t}}),'utf8').toString('base64');}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1000,760',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/cfg-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(layoutB64('hud'))], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable'); await rpc(ws,'Page.enable');
await sleep(14000);
// 进编辑模式
await ev(ws, "(() => { var b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('编辑布局')); if(b) b.click(); return true; })()");
await sleep(1200);
const gear = await ev(ws, "(() => { var b=[...document.querySelectorAll('button')].find(x=>x.title==='HUD 显示设置'); if(!b) return 'no-gear'; b.click(); return 'clicked'; })()");
console.log('齿轮:', gear);
await sleep(1200);
const menu = await ev(ws, "(() => { var m=document.querySelector('[role=dialog]'); if(!m) return null; return { visible: true, title: m.querySelector('.mh b') ? m.querySelector('.mh b').innerText : null, checkboxes: m.querySelectorAll('input[type=checkbox]').length, chips: m.querySelectorAll('.chip').length, onChips: m.querySelectorAll('.chip.on').length }; })()");
console.log('浮层:', JSON.stringify(menu));
// 关掉速度带
const toggled = await ev(ws, "(() => { var m=document.querySelector('[role=dialog]'); var rows=[...m.querySelectorAll('.row')]; var row=rows.find(r=>r.innerText.includes('速度带')); if(!row) return 'no-row'; var cb=row.querySelector('input'); cb.click(); return cb.checked; })()");
console.log('关速度带 -> checked =', toggled);
await sleep(2500);
const after = await ev(ws, "(() => { var m=document.querySelector('[role=dialog]'); var on=[...m.querySelectorAll('.chip.on')].length; return { onChips: on, cfg: (localStorage.getItem('rgcs.layout.v1')||'').slice(0,200) }; })()");
console.log('应用后:', JSON.stringify(after));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/hud-cfgmenu.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
