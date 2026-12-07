import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9431;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(t){return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:t}}),'utf8').toString('base64');}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1100,800',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/actui-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(layoutB64('actuators'))], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable'); await rpc(ws,'Page.enable');
await sleep(16000);
const info = await ev(ws, "(() => { var rows=[...document.querySelectorAll('.row')]; var btns=document.querySelectorAll('.tb'); return { chRows: rows.length, buttons: btns.length, firstRows: rows.slice(0,4).map(function(r){return r.innerText.replace(/\\s+/g,' ').slice(0,60)}), disabled: btns.length ? btns[0].disabled : null, relayText: document.querySelector('.sub') ? document.querySelector('.sub').innerText : null }; })()");
console.log(JSON.stringify(info, null, 1));
// 勾"桨已拆除"后按钮应解锁
await ev(ws, "(() => { var cb=[...document.querySelectorAll('input[type=checkbox]')].find(c=>c.parentElement.innerText.includes('桨已拆除')); if(cb) { cb.click(); return cb.checked; } return 'no'; })()");
await sleep(1200);
const after = await ev(ws, "(() => { var btns=document.querySelectorAll('.tb'); return { firstDisabled: btns.length ? btns[0].disabled : null }; })()");
console.log('勾选后按钮 disabled =', after.firstDisabled);
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/actuators.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
