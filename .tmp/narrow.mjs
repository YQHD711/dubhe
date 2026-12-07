import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9458;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 窄面板（520px 左右），模拟用户截图的情况
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=560,780',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/narrow-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:'params'}}),'utf8').toString('base64'))], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable'); await rpc(ws,'Page.enable');
await sleep(17000);
const info = await ev(ws, "(() => { var hs=[...document.querySelectorAll('.c-human')]; var h0=hs[0]; var cs=document.querySelector('.list'); return { humans: hs.length, humanWidth: h0 ? Math.round(h0.getBoundingClientRect().width) : null, sample: hs.slice(1,4).map(function(x){return x.innerText}), scrollW: cs ? cs.scrollWidth : null, clientW: cs ? cs.clientWidth : null }; })()");
console.log(JSON.stringify(info, null, 1));
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/narrow-params.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
