const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const runtime = path.resolve(__dirname, '../src-tauri/runtime');
async function launch(data) {
  const child = spawn(path.join(runtime, 'node.exe'), [path.join(runtime, 'server/index.cjs')], {
    cwd: runtime, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, NODE_OPTIONS: '', SCRUM_CANVAS_DESKTOP: '1', SCRUM_CANVAS_PORT: '0', SCRUM_CANVAS_HOST: '127.0.0.1', SCRUM_CANVAS_DATA_DIR: data },
  });
  const exit = once(child, 'exit');
  let log = '';
  child.stderr.on('data', (chunk) => { log += chunk; });
  const url = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { child.kill(); reject(new Error(log || 'Startup timeout')); }, 15000);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('exit', () => { clearTimeout(timeout); reject(new Error(log || 'Exited during startup')); });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = output.match(/SCRUM_DESKTOP_READY=(\d+)/);
      if (match) { clearTimeout(timeout); resolve(`http://127.0.0.1:${match[1]}`); }
    });
  });
  return { child, url, exit };
}

test('packaged Node serves the app, preserves SQLite across restart and exits with its parent', { timeout: 30000 }, async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'scrum-desktop-'));
  let current;
  t.after(async () => {
    if (current && current.child.exitCode === null) { current.child.kill(); await current.exit; }
    fs.rmSync(data, { recursive: true, force: true });
  });
  assert.equal(fs.existsSync(path.join(runtime, 'server/data')), false);
  current = await launch(data);
  const request = async (route, options = {}) => {
    const response = await fetch(`${current.url}/api${route}`, options);
    assert.ok(response.ok, `${route}: ${response.status}`);
    return response.json();
  };
  assert.equal((await fetch(current.url)).status, 200);
  assert.equal((await request('/health')).ok, true);
  const config = await request('/config');
  const headers = { 'Content-Type': 'application/json', 'X-Datasource-Id': config.localDatasourceId };
  const { user } = await request('/local/open', { method: 'POST', headers, body: '{}' });
  headers['X-User-Id'] = user.id;
  await request('/note', { method: 'PUT', headers, body: JSON.stringify({ content: 'Desktop draft\n\nSaved', version: 0 }) });
  assert.equal((await fetch(`${current.url}/api/desktop/close`, { method: 'POST' })).status, 403);
  await request('/desktop/close', { method: 'POST', headers: { 'X-Scrum-Desktop': '1' } });
  assert.equal((await current.exit)[0], 0);
  current = await launch(data);
  assert.equal((await request('/note', { headers })).content, 'Desktop draft\n\nSaved');
  current.child.stdin.end();
  assert.equal((await current.exit)[0], 0);
});
