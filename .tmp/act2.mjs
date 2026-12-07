import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9433;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(t){return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:t}}),'utf8').toString('base64');}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1200,800',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/act2-' + port + '-' + Date.now(),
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
await ev(ws, "(() => { var cb=[...document.querySelectorAll('input[type=checkbox]')].find(c=>c.parentElement.innerText.includes('桨已拆除')); if(cb) cb.click(); return true; })()");
await sleep(1200);
const info = await ev(ws, "(() => { var s=[...document.querySelectorAll('.sld')]; return { sliders: s.length, first: s[0] ? { min: s[0].min, max: s[0].max, value: s[0].value, disabled: s[0].disabled } : null, rangeText: s[0] ? s[0].min + '-' + s[0].max : null }; })()");
console.log(JSON.stringify(info));
// 拖动滑块模拟：改 value 并派发 input + change
await ev(ws, `(() => { var s=[...document.querySelectorAll('.sld')][0]; if(!s) return 'no'; s.value='1750'; s.dispatchEvent(new Event('input',{bubbles:true})); s.dispatchEvent(new Event('change',{bubbles:true})); return s.value; })()`);
await sleep(2000);
const after = await ev(ws, "(() => { var l=document.querySelector('.live'); return l ? l.innerText : null; })()");
console.log('拖动后 live 值:', after);
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/act-slider.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
