// Runs only against an isolated temporary workspace and WebView profile.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const root = path.resolve(__dirname, '..');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually(fn, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { try { const value = await fn(); if (value) return value; } catch {} await wait(200); }
  throw new Error('Timed out waiting for desktop UI');
}
(async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'scrum-desktop-ui-'));
  const data = path.join(temporary, 'data'); fs.mkdirSync(data);
  const listener = net.createServer(); listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const debugPort = listener.address().port; await new Promise((resolve) => listener.close(resolve));
  const child = spawn(path.join(root, 'src-tauri/target/release/scrum-canvas-desktop.exe'), [], {
    cwd: root, windowsHide: true, stdio: 'ignore', env: { ...process.env,
      SCRUM_CANVAS_DATA_DIR: data, SCRUM_CANVAS_DESKTOP_PROFILE: path.join(temporary, 'profile'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort}`,
    },
  });
  const exited = once(child, 'exit');
  let socket;
  try {
    const page = await eventually(async () => {
      const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      return pages.find((page) => page.type === 'page' && page.url.startsWith('http://127.0.0.1:'));
    }, 45000);
    socket = new WebSocket(page.webSocketDebuggerUrl); await once(socket, 'open');
    let sequence = 0; const pending = new Map();
    socket.addEventListener('message', ({ data }) => {
      const event = JSON.parse(data); const call = pending.get(event.id);
      if (call) { pending.delete(event.id); event.error ? call.reject(new Error(JSON.stringify(event.error))) : call.resolve(event.result); }
    });
    const command = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => (await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
    await eventually(() => evaluate("Boolean(window.__SCRUM_DESKTOP_READY__ && document.querySelector('[aria-label=\"打开便签\"]'))"));
    const click = async (label) => {
      const expression = `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled)?.click()`;
      await evaluate(expression); await wait(100);
    };
    await click('配置'); await click('看板列');
    await eventually(() => evaluate(`document.querySelectorAll('[data-column-id]').length >= 2`));
    const order = () => evaluate(`Array.from(document.querySelectorAll('[data-column-id]')).map(e=>e.dataset.columnId)`);
    const initial = await order();
    async function drag(from, to) {
      const points = await evaluate(`(() => {const cards=Array.from(document.querySelectorAll('[data-column-id]'));const a=cards[${from}].querySelector('[draggable]').getBoundingClientRect();const b=cards[${to}].getBoundingClientRect();const c=cards[${from}].getBoundingClientRect();return {x:a.x+a.width/2,y:a.y+a.height/2,end:b.x+(a.x+a.width/2-c.x)}})()`);
      await command('Input.dispatchMouseEvent', {type:'mouseMoved',x:points.x,y:points.y});
      await command('Input.dispatchMouseEvent', {type:'mousePressed',x:points.x,y:points.y,button:'left',buttons:1,clickCount:1});
      for(let step=1;step<=12;step++) {
        await command('Input.dispatchMouseEvent', {type:'mouseMoved',x:points.x+(points.end-points.x)*step/12,y:points.y,button:'left',buttons:1});
        await wait(50);
      }
      await wait(250);
      for(let repeat=0;repeat<3;repeat++){await command('Input.dispatchMouseEvent',{type:'mouseMoved',x:points.end,y:points.y,button:'left',buttons:1});await wait(100)}
      assert.equal(await evaluate(`Array.from(document.querySelectorAll('[data-column-id]')).some(e=>e.style.transform && e.style.transform!=='translateX(0px)')`),true,'Drag must show a position preview');
      await command('Input.dispatchMouseEvent', {type:'mouseReleased',x:points.end,y:points.y,button:'left',buttons:0,clickCount:1});
      await eventually(()=>evaluate(`!document.querySelector('[aria-busy="true"]')`));
    }
    const swapped=[initial[1],initial[0],...initial.slice(2)];
    await drag(0,1);
    await eventually(async()=>JSON.stringify(await order())===JSON.stringify(swapped));
    const dbFile=fs.readdirSync(data).find(name=>name.endsWith('.sqlite'));
    const saved=()=>{const db=new DatabaseSync(path.join(data,dbFile),{readOnly:true});try{return db.prepare('SELECT id FROM scrum_columns ORDER BY position').all().map(row=>row.id)}finally{db.close()}};
    await eventually(()=>JSON.stringify(saved())===JSON.stringify(swapped));
    await drag(1,0);
    await eventually(()=>JSON.stringify(saved())===JSON.stringify(initial));
    await evaluate(`window.dispatchEvent(new Event('scrum-desktop-close'))`);
    await Promise.race([exited, wait(15000).then(()=>{throw new Error('Desktop did not exit')})]);
    console.log('PASS: desktop mouse drag in both directions, live preview and SQLite persistence.');
  } finally {
    socket?.close();
    if (child.exitCode === null) child.kill();
    await exited.catch(() => {});
    await wait(1500);
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
