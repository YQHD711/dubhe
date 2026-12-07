import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9435;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1000,760',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/lk-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/'], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable'); await rpc(ws,'Page.enable');
await sleep(14000);
// 预置两条自定义数据源
await ev(ws, "localStorage.setItem('rgcs.links.custom', JSON.stringify(['tcp:192.168.1.50:5760','serial:COM9:115200'])); true");
await rpc(ws,'Page.reload');
await sleep(12000);
// 打开弹窗
await ev(ws, "(() => { var b=[...document.querySelectorAll('button')].find(x=>x.title && x.title.indexOf('切换数据源')>=0); if(b){b.click(); return 'ok';} return 'no'; })()");
await sleep(1200);
const info = await ev(ws, "(() => { var pop=document.querySelector('.linkpop'); if(!pop) return null; var rows=[...pop.querySelectorAll('.lprow')]; return { rows: rows.length, current: pop.querySelector('.cur') ? pop.querySelector('.cur').innerText : null, iscur: rows.filter(function(r){return r.classList.contains('iscur')}).length, delBtns: pop.querySelectorAll('.lpx').length, sep: pop.querySelector('.lpsep') ? pop.querySelector('.lpsep').innerText : null, labels: rows.map(function(r){return r.innerText.replace(/\\s+/g,' ').slice(0,50)}) }; })()");
console.log(JSON.stringify(info, null, 1));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/linkpop.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
