import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9432;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(t){return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:t}}),'utf8').toString('base64');}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1100,820',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/pf-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(layoutB64('preflight'))], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable'); await rpc(ws,'Page.enable');
await sleep(17000);
// 触发一次解锁失败，让 PreArm 消息出现
await ev(ws, "(() => { const w = new WebSocket('ws://127.0.0.1:8080/ws'); w.onopen=()=>{ setTimeout(()=>w.send(JSON.stringify({type:'command.send',command:400,param1:1,param2:0,param3:0,param4:0,param5:0,param6:0,param7:0})), 300); }; return true; })()");
await sleep(5000);
const info = await ev(ws, "(() => { var items=[...document.querySelectorAll('.item')]; return { checks: items.length, pass: items.filter(function(x){return x.classList.contains('ok')}).length, bad: items.filter(function(x){return x.classList.contains('bad')}).length, warn: items.filter(function(x){return x.classList.contains('warn')}).length, lines: items.map(function(x){return x.innerText.replace(/\\s+/g,' ').slice(0,70)}), fcbox: document.querySelector('.fcbox') ? document.querySelector('.fcbox').innerText.replace(/\\s+/g,' ').slice(0,200) : null }; })()");
console.log(JSON.stringify(info, null, 1));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/preflight.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
