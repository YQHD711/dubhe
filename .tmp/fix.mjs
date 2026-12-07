import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9420;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// **故意构造脏 config**：type 是 def-rtl 但 config.def 是 stream-rates（就是 bug 的现场）
const layout = { version: 1, name: 'bugtest', root: { kind: 'panel', id: 'p1', type: 'def-rtl', config: { def: 'stream-rates' } } };
const b64 = Buffer.from(JSON.stringify(layout), 'utf8').toString('base64');
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1200,800',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/fix-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(b64)], { stdio: 'ignore' });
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
const r = await ev(ws, "(() => ({ defsel: document.querySelectorAll('.defsel').length, deflock: document.querySelector('.deflock') ? document.querySelector('.deflock').innerText : null, title: document.querySelector('.hdr b') ? document.querySelector('.hdr b').innerText : null, firstItem: document.querySelector('.item') ? document.querySelector('.item').innerText.split(String.fromCharCode(10))[0] : null }))()");
console.log(JSON.stringify(r, null, 1));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/fix-conflict.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
