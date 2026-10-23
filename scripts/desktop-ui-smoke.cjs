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
    console.log('Desktop startup ms:', Date.now() - started);
    await wait(2000);
    const ps = `$all = Get-CimInstance Win32_Process; $ids = [System.Collections.Generic.HashSet[int]]::new(); [void]$ids.Add(${child.pid}); do { $previous = $ids.Count; foreach($entry in $all) { if($ids.Contains([int]$entry.ParentProcessId)) { [void]$ids.Add([int]$entry.ProcessId) } } } while($ids.Count -gt $previous); $rows = Get-Process -Id @($ids) -ErrorAction SilentlyContinue; $rows | Select-Object ProcessName,Id,@{Name='WorkingSetMiB';Expression={[math]::Round($_.WorkingSet64/1MB,1)}},@{Name='PrivateMiB';Expression={[math]::Round($_.PrivateMemorySize64/1MB,1)}} | ConvertTo-Json -Compress`;
    console.log('Process memory:', execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true }).trim());
    await evaluate("document.querySelector('[aria-label=\"打开便签\"]').click()");
    await eventually(() => evaluate("Boolean(document.querySelector('textarea[aria-label=\"便签内容\"]') && !document.querySelector('textarea[aria-label=\"便签内容\"]').readOnly)"));
    await evaluate("document.querySelector('textarea[aria-label=\"便签内容\"]').focus()");
    const draft = 'Desktop close flush test\n\n' + '\n'.repeat(30) + 'Saved';
    await command('Input.insertText', { text: draft });
    // Request close before the 650 ms autosave timer expires.
    await evaluate("window.dispatchEvent(new Event('scrum-desktop-close'))");
    await Promise.race([exited, wait(15000).then(() => { throw new Error('Desktop did not shut down'); })]);
    const config = JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8'));
    const source = config.datasources.find((item) => item.id === config.localDatasourceId);
    const db = new DatabaseSync(path.join(data, source.database));
    try { assert.equal(db.prepare('SELECT content FROM scrum_notes').get().content, draft); } finally { db.close(); }
    await assert.rejects(fetch(`${page.url.replace(/\/$/, '')}/api/health`));
    console.log('PASS: desktop UI input, close-time draft flush, SQLite persistence, backend exit.');
  } finally {
    socket?.close();
    if (child.exitCode === null) child.kill();
    await exited.catch(() => {});
    await wait(1500);
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
