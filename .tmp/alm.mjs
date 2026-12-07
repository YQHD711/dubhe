import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9434;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 构造一个带警告的 HUD 布局：电压低于 999 必然触发（SITL 是 0V）
const doc = { version:1, name:'alarm', root:{ kind:'panel', id:'p1', type:'hud',
  config: { alarms: [ { id:'a1', fieldId:21, op:'lt', value:999, level:'fail', text:'电池电压过低（测试）' } ] } } };
const b64 = Buffer.from(JSON.stringify(doc),'utf8').toString('base64');
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=900,650',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/alm-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(b64)], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable'); await rpc(ws,'Page.enable');
await sleep(17000);
// 进编辑模式打开配置浮层，看警告区
await ev(ws, "(() => { var b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('编辑布局')); if(b) b.click(); return true; })()");
await sleep(1200);
await ev(ws, "(() => { var b=[...document.querySelectorAll('button')].find(x=>x.title==='HUD 显示设置'); if(b) b.click(); return true; })()");
await sleep(1200);
const info = await ev(ws, "(() => { var m=document.querySelector('[role=dialog]'); if(!m) return null; var alarms=[...m.querySelectorAll('.alarm')]; return { alarmRows: alarms.length, first: alarms[0] ? alarms[0].innerText.replace(/\\s+/g,' ').slice(0,60) : null }; })()");
console.log('配置浮层里的警告:', JSON.stringify(info));
await ev(ws, "(() => { var m=document.querySelector('[role=dialog]'); var x=m.querySelector('.mh .x'); if(x) x.click(); return true; })()");
await sleep(2500);
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/alarm-banner.png', Buffer.from(shot.data,'base64'));
console.log('saved');
ws.close(); try{proc.kill();}catch{}
