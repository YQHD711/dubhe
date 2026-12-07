import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = 9440;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function layoutB64(t){return Buffer.from(JSON.stringify({version:1,name:'x',root:{kind:'panel',id:'p1',type:t}}),'utf8').toString('base64');}
const proc = spawn(EDGE, ['--headless=new','--disable-gpu','--hide-scrollbars','--window-size=1100,760',
  '--remote-debugging-port=' + port, '--user-data-dir=' + process.env.TEMP + '/ctx-' + port + '-' + Date.now(),
  '--disable-application-cache','http://127.0.0.1:8080/?layout=' + encodeURIComponent(layoutB64('map'))], { stdio: 'ignore' });
async function findPage(){for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:'+port+'/json');const l=await r.json();const p=l.find(t=>t.type==='page'&&t.webSocketDebuggerUrl);if(p)return p;}catch{}await sleep(250);}throw new Error('no cdp');}
let id=1;
function rpc(ws,method,params={}){const myId=id++;return new Promise((res,rej)=>{const on=(ev)=>{const m=JSON.parse(ev.data);if(m.id!==myId)return;ws.removeEventListener('message',on);if(m.error)rej(new Error(m.error.message));else res(m.result);};ws.addEventListener('message',on);ws.send(JSON.stringify({id:myId,method,params}));});}
async function ev(ws,e){const r=await rpc(ws,'Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)return {err:(r.exceptionDetails.exception?.description||r.exceptionDetails.text)};return r.result.value;}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
await rpc(ws,'Runtime.enable'); await rpc(ws,'Page.enable');
await sleep(15000);
// 找到地图 canvas 的矩形
const rect = await ev(ws, "(() => { var cs=[...document.querySelectorAll('canvas')]; var c=cs.find(function(x){return x.closest('.cw')}); if(!c) return null; var r=c.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()");
console.log('canvas:', JSON.stringify(rect));
if (rect && rect.w > 100) {
  const mx = Math.round(rect.x + rect.w * 0.4);
  const my = Math.round(rect.y + rect.h * 0.5);
  await rpc(ws,'Input.dispatchMouseEvent',{type:'mousePressed',x:mx,y:my,button:'right',clickCount:1});
  await rpc(ws,'Input.dispatchMouseEvent',{type:'mouseReleased',x:mx,y:my,button:'right',clickCount:1});
  await sleep(1500);
  const menu = await ev(ws, "(() => { var m=document.querySelector('.ctxmenu'); if(!m) return null; return { visible: true, coord: m.querySelector('.ctxcoord') ? m.querySelector('.ctxcoord').innerText : null, items: [...m.querySelectorAll('.ctxitem')].map(function(b){return b.innerText.trim() + (b.disabled ? ' [禁用]' : '')}), alt: m.querySelector('.ctxalt input') ? m.querySelector('.ctxalt input').value : null }; })()");
  console.log('菜单:', JSON.stringify(menu, null, 1));
} else { console.log('没找到地图 canvas'); }
const shot = await rpc(ws,'Page.captureScreenshot',{format:'png'});
writeFileSync('G:/RGCS/.tmp/ctxmenu.png', Buffer.from(shot.data,'base64'));
ws.close(); try{proc.kill();}catch{}
