// Runs only against an isolated temporary workspace and WebView profile.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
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
  const started = Date.now();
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
    assert.equal(await evaluate(`(() => { const search=document.querySelector('input[placeholder="搜索任务"]');const project=Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('所有项目'));return project.getBoundingClientRect().x < search.getBoundingClientRect().x })()`), true);
    await evaluate(`window.__restoreApplied=0;window.__tests=0;window.__previewKinds=[];window.__cloudId='';window.__realFetch=window.fetch;window.fetch=async (url,options={})=>{
      const json=(data,status=200)=>Promise.resolve(new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}}));
      const route=String(url);
      if(route==='/api/datasources/test')return ++window.__tests===1?json({ok:true,inspection:{valid:true}}):json({error:'connect ECONNREFUSED'},500);
      if(route==='/api/backup')return json({mode:'manual',minutes:5,linkId:'test-link',pending:false});
      if(route==='/api/sync/links' && options.method==='POST')return window.__loginFail?json({error:'timeout expired'},500):json({id:'test-link'});
      if(route==='/api/sync/links')return json([{id:'test-link',cloudSourceId:window.__cloudId,username:'test'}]);
      if(route==='/api/backup/snapshots')return json([{id:'snapshot',device_id:'device-1234',created_at:new Date().toISOString()}]);
      if(route==='/api/backup/restore/preview'){window.__previewKinds.push(JSON.parse(options.body).kind);return json({token:'token',local:{tasks:0,projects:2,history:0},cloud:{tasks:5,projects:3,history:8}})}
      if(route==='/api/backup/restore/apply'){window.__restoreApplied++;return json({safetyBackup:'test.sqlite'})}
      const response=await window.__realFetch(url,options);
      if(route==='/api/datasources' && options.method==='POST')window.__cloudId=(await response.clone().json()).sourceId;
      return response;
    }`);
    await click('配置'); await click('数据库');
    assert.equal(await evaluate(`Boolean(document.querySelector('#backup-user'))`),false);
    await click('测试连接');
    await eventually(()=>evaluate(`Array.from(document.querySelectorAll('[aria-live="polite"]')).some(e=>e.textContent.includes('连接成功'))`));
    await click('测试连接');
    assert.equal(await evaluate(`Array.from(document.querySelectorAll('[aria-live="polite"]')).some(e=>e.textContent.includes('连接成功') && e.textContent.includes('无法连接数据库'))`),true);
    assert.equal(await evaluate(`Array.from(document.querySelectorAll('[role="alert"]')).some(e=>e.textContent.includes('连接成功')||e.textContent.includes('无法连接数据库'))`),false);
    await evaluate(`document.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`);
    await eventually(()=>evaluate(`Boolean(document.querySelector('button[aria-label="查看云端备份"]'))`));
    await click('test');
    await evaluate(`window.__loginFail=true;document.querySelector('#backup-user').closest('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`);
    await eventually(()=>evaluate(`Array.from(document.querySelectorAll('[aria-live="polite"]')).some(e=>e.textContent.includes('无法连接数据库'))`));
    assert.equal(await evaluate(`document.querySelectorAll('[role="alert"]').length`),0);
    await evaluate(`window.__loginFail=false;document.querySelector('#backup-user').closest('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`);
    await eventually(()=>evaluate(`Array.from(document.querySelectorAll('[aria-live="polite"]')).some(e=>e.textContent.includes('登录成功'))`));
    await evaluate(`document.querySelector('button[aria-label="查看云端备份"]').click()`); await wait(150);
    await click('恢复到本地');
    await eventually(()=>evaluate(`document.body.textContent.includes('确认恢复')`));
    assert.equal(await evaluate(`document.querySelectorAll('[role="dialog"]').length`),2);
    await click('取消'); assert.equal(await evaluate('window.__restoreApplied'),0);
    await click('恢复到本地'); await eventually(()=>evaluate(`document.body.textContent.includes('确认恢复')`));
    await click('确认恢复'); await eventually(()=>evaluate('window.__restoreApplied===1'));
    await eventually(()=>evaluate(`Array.from(document.querySelectorAll('[aria-live="polite"]')).some(e=>e.textContent.includes('已恢复到本地'))`));
    await click('导入云端看板'); await eventually(()=>evaluate(`window.__previewKinds.includes('board')`));
    await click('取消');
    await evaluate(`window.dispatchEvent(new Event('scrum-desktop-close'))`);
    await Promise.race([exited, wait(15000).then(()=>{throw new Error('Desktop did not exit')})]);
    console.log('PASS: filter order, stacked success/error notices, restore preview/cancel/apply and legacy import UI. Cloud responses are mocked; SQLite backend restore is covered by restore.test.cjs.');
  } finally {
    socket?.close();
    if (child.exitCode === null) child.kill();
    await exited.catch(() => {});
    await wait(1500);
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
