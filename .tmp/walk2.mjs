import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9403;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1600,1000',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/walk2-' + port + '-' + Date.now(),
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

// **下拉的 value 是 id 不是名称**
const switched = await ev(ws, "(() => { for (const s of document.querySelectorAll('select')) { const os = [...s.options]; if (os.some(o => o.value === 'safety')) { s.value='safety'; s.dispatchEvent(new Event('change',{bubbles:true})); return 'ok([' + os.length + ' 项]'; } } return 'no'; })()");
console.log('切到 safety:', switched);
await sleep(7000);

const report = await ev(ws, "(() => { var txt=document.body.innerText; var items=[...document.querySelectorAll('.item')]; return { layoutName: (document.querySelector('select') || {}).value, itemCount: items.length, first8: items.slice(0,8).map(function(x){return x.innerText.split(String.fromCharCode(10))[0];}), absent: (txt.split('该固件无此参数').length-1), loading: (txt.split('加载中').length-1), groups: document.querySelectorAll('.group').length, notes: document.querySelectorAll('.pnote').length }; })()");
console.log(JSON.stringify(report, null, 1));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/safety-walk.png', Buffer.from(shot.data,'base64'));
ws.close();
try { proc.kill(); } catch {}
