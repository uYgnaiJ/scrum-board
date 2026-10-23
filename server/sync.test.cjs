const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'scrum-sync-test-'));
process.env.SCRUM_CANVAS_DATA_DIR = directory;
const db = require('./database.cjs');
const sync = require('./sync.cjs');
const { empty, merge } = require('./sync-merge.cjs');
after(() => fs.rmSync(directory, { recursive: true, force: true }));
const source = () => ({ id: randomUUID(), type: 'sqlite', database: `${randomUUID()}.sqlite` });
const task = (board, title = 'Original') => ({ title, content: 'Original content', requester: 'Me', column_id: board.columns[0].id, project_id: board.projects[0].id, priority_id: board.priorities[0].id });
async function setup({ baseline = true } = {}) {
  const local = source(), cloud = source();
  const l = (await db.openLocalWorkspace(local)).user;
  const r = await db.registerUser(cloud, { username: 'remote', password: 'cloud-password' });
  let board = await db.loadBoard(local, l.id);
  board = await db.createTask(local, l.id, task(board));
  await db.saveNote(local, l.id, 'Original note', 0);
  // Simulates the user's completed cloud import: same business IDs, different
  // local/cloud user IDs. All actual sync reads/writes use real SQLite files.
  const a = await db.connect(local), b = await db.connect(cloud);
  try {
    for (const table of db.OWNED_TABLES) {
      await b.query(`DELETE FROM ${table}`);
      for (const row of await a.query(`SELECT * FROM ${table}`)) {
        row.user_id = r.id;
        if (table === 'scrum_notes') row.id = r.id;
        const fields = Object.keys(row), values = fields.map((field) => row[field] && (field.endsWith('_at') || field === 'expected_finish') ? new Date(row[field]).toISOString().replace('T', ' ').replace('Z', '') : row[field]);
        await b.query(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`, values);
      }
    }
  } finally { await a.close(); await b.close(); }
  const binding = await sync.link(local, l.id, cloud, { username: 'remote', password: 'cloud-password' });
  if (baseline) {
    const preview = await sync.preview(local, l.id, cloud, binding.id, 'upload');
    assert.equal(preview.ready, true); assert.equal(preview.changes.length, 0);
    await sync.apply(local, l.id, cloud, preview.id);
  }
  return { local, cloud, l, r, binding, taskId: board.tasks[0].id };
}
async function edit(source, user, taskId, change) {
  const board = await db.loadBoard(source, user.id);
  return db.updateTask(source, user.id, { ...board.tasks.find((row) => row.id === taskId), ...change, boardVersion: board.version });
}
async function transfer(f, direction, choices = {}) {
  const preview = await sync.preview(f.local, f.l.id, f.cloud, f.binding.id, direction);
  assert.equal(sync.resolve(f.local, f.l.id, preview.id, choices).ready, true);
  return sync.apply(f.local, f.l.id, f.cloud, preview.id, choices);
}

test('SQLite opens without credentials and existing multiple users require a selection', async () => {
  const local = source();
  const first = await db.openLocalWorkspace(local);
  assert.ok(first.user.id); assert.equal(first.user.password, undefined);
  assert.equal((await db.openLocalWorkspace(local)).user.id, first.user.id);
  const other = await db.registerUser(local, { username: 'old-user', password: 'old-password' });
  const selection = await db.openLocalWorkspace(local);
  assert.equal(selection.requiresSelection, true); assert.equal(selection.users.length, 2);
  assert.equal((await db.openLocalWorkspace(local, other.id)).user.id, other.id);
  await assert.rejects(db.openLocalWorkspace({ type: 'postgres' }));
});

test('upload merges different fields, download converges, repeated upload does not revert decisions', async () => {
  const f = await setup();
  await edit(f.local, f.l, f.taskId, { title: 'Local title' });
  await edit(f.cloud, f.r, f.taskId, { content: 'Cloud content' });
  const p = await sync.preview(f.local, f.l.id, f.cloud, f.binding.id, 'upload');
  assert.equal(p.ready, true); assert.ok(p.automatic.length > 0);
  await sync.apply(f.local, f.l.id, f.cloud, p.id);
  const uploaded = (await db.loadBoard(f.cloud, f.r.id)).tasks[0];
  assert.equal(uploaded.title, 'Local title'); assert.equal(uploaded.content, 'Cloud content');
  assert.equal((await db.loadBoard(f.local, f.l.id)).tasks[0].content, 'Original content');
  await transfer(f, 'download');
  const downloaded = (await db.loadBoard(f.local, f.l.id)).tasks[0];
  assert.equal(downloaded.title, 'Local title'); assert.equal(downloaded.content, 'Cloud content');
  const again = await sync.preview(f.local, f.l.id, f.cloud, f.binding.id, 'upload');
  assert.equal(again.changes.length, 0); assert.equal(again.conflicts.length, 0);
  await sync.cancel(f.local, f.l.id, again.id);
});

test('field conflicts require explicit choices, support custom text, and persist across direction changes', async () => {
  const f = await setup();
  await edit(f.local, f.l, f.taskId, { title: 'Local edit' }); await edit(f.cloud, f.r, f.taskId, { title: 'Cloud edit' });
  const p = await sync.preview(f.local, f.l.id, f.cloud, f.binding.id, 'upload');
  assert.equal(p.ready, false);
  await assert.rejects(sync.apply(f.local, f.l.id, f.cloud, p.id), { code: 'UNRESOLVED_CONFLICTS' });
  const conflict = p.conflicts.find((item) => item.field === 'title');
  assert.equal(conflict.base, 'Original');
  const choices = { [conflict.key]: { side: 'custom', value: 'Combined title' } };
  assert.equal(sync.resolve(f.local, f.l.id, p.id, choices).ready, true);
  await sync.apply(f.local, f.l.id, f.cloud, p.id, choices);
  await assert.rejects(sync.apply(f.local, f.l.id, f.cloud, p.id, choices), { code: 'PREVIEW_EXPIRED' });
  const p2 = await sync.preview(f.local, f.l.id, f.cloud, f.binding.id, 'upload');
  assert.equal(p2.changes.length, 0); await sync.cancel(f.local, f.l.id, p2.id);
  await transfer(f, 'download'); assert.equal((await db.loadBoard(f.local, f.l.id)).tasks[0].title, 'Combined title');
});

test('delete versus edit is explicit; keeping cloud restores the task on a later download', async () => {
  const f = await setup();
  const local = await db.loadBoard(f.local, f.l.id);
  await db.softDeleteTask(f.local, f.l.id, f.taskId, local.version);
  await edit(f.cloud, f.r, f.taskId, { content: 'Keep my edit' });
  const p = await sync.preview(f.local, f.l.id, f.cloud, f.binding.id, 'upload');
  const conflict = p.conflicts.find((item) => item.kind === 'delete-edit'); assert.ok(conflict);
  await sync.apply(f.local, f.l.id, f.cloud, p.id, { [conflict.key]: { side: 'remote' } });
  await transfer(f, 'download');
  assert.equal((await db.loadBoard(f.local, f.l.id)).tasks[0].content, 'Keep my edit');
});

test('deleting a project with a newly created remote task presents a reference decision', async () => {
  const f = await setup();
  let local = await db.loadBoard(f.local, f.l.id);
  const unused = local.projects.find((row) => row.id !== local.tasks[0].project_id && !local.projects.some((child) => child.parent_id === row.id));
  assert.ok(unused);
  local.projects = local.projects.filter((row) => row.id !== unused.id);
  await db.saveBoardConfig(f.local, f.l.id, local);
  let remote = await db.loadBoard(f.cloud, f.r.id);
  remote = await db.createTask(f.cloud, f.r.id, { ...task(remote, 'New cloud task'), project_id: unused.id });
  const p = await sync.preview(f.local, f.l.id, f.cloud, f.binding.id, 'upload');
  const conflict = p.conflicts.find((item) => item.kind === 'reference'); assert.ok(conflict);
  const choices = { [conflict.key]: { side: 'restore' } };
  assert.equal(sync.resolve(f.local, f.l.id, p.id, choices).ready, true);
  await sync.apply(f.local, f.l.id, f.cloud, p.id, choices);
  await transfer(f, 'download');
  const after = await db.loadBoard(f.local, f.l.id);
  assert.ok(after.projects.some((row) => row.id === unused.id)); assert.equal(after.tasks.length, 2);
});

test('stale preview and changed note versions abort without overwriting either side', async () => {
  const f = await setup();
  await edit(f.local, f.l, f.taskId, { title: 'Pending upload' });
  const p = await sync.preview(f.local, f.l.id, f.cloud, f.binding.id, 'upload');
  const note = await db.loadNote(f.cloud, f.r.id);
  await db.saveNote(f.cloud, f.r.id, 'Changed after preview', note.version);
  const before = await db.loadBoard(f.cloud, f.r.id);
  await assert.rejects(sync.apply(f.local, f.l.id, f.cloud, p.id), { code: 'SYNC_STALE' });
  assert.deepEqual(await db.loadBoard(f.cloud, f.r.id), before);
  assert.equal((await db.loadNote(f.cloud, f.r.id)).content, 'Changed after preview');
});

test('foreign ID collision rolls back the entire target write and cannot expose another account', async () => {
  const f = await setup();
  const other = await db.registerUser(f.cloud, { username: 'other', password: 'other' });
  const foreign = await db.loadBoard(f.cloud, other.id);
  let local = await db.loadBoard(f.local, f.l.id);
  local.columns[0].name = 'Should roll back';
  local.projects.push({ id: foreign.projects[0].id, parent_id: null, name: 'Collision' });
  await db.saveBoardConfig(f.local, f.l.id, local);
  const before = await db.loadBoard(f.cloud, f.r.id);
  const p = await sync.preview(f.local, f.l.id, f.cloud, f.binding.id, 'upload');
  await assert.rejects(sync.apply(f.local, f.l.id, f.cloud, p.id), { code: 'ID_COLLISION' });
  assert.deepEqual(await db.loadBoard(f.cloud, f.r.id), before);
  assert.deepEqual(await db.loadBoard(f.cloud, other.id), foreign);
  assert.throws(() => sync.resolve(f.local, 'another-local-user', p.id, {}), { code: 'PREVIEW_MISMATCH' });
  assert.equal((await sync.links(f.local, f.l.id))[0].password, undefined);
});

test('notes normalize account IDs and cancel never writes business data', async () => {
  const f = await setup();
  const note = await db.loadNote(f.local, f.l.id);
  await db.saveNote(f.local, f.l.id, 'Local new note', note.version);
  const before = await db.loadNote(f.cloud, f.r.id);
  const p = await sync.preview(f.local, f.l.id, f.cloud, f.binding.id, 'upload');
  assert.equal(p.changes.filter((row) => row.table === 'scrum_notes').length, 1);
  await sync.cancel(f.local, f.l.id, p.id);
  assert.deepEqual(await db.loadNote(f.cloud, f.r.id), before);
  await transfer(f, 'upload');
  const remote = await db.loadNote(f.cloud, f.r.id); assert.equal(remote.id, f.r.id); assert.equal(remote.content, 'Local new note');
});

test('fresh unrelated defaults require choosing one default column', async () => {
  const a = empty(), b = empty();
  a.scrum_columns.a = { id: 'a', name: 'Local', color: '#123', position: 0, is_todo: 1 };
  b.scrum_columns.b = { id: 'b', name: 'Cloud', color: '#123', position: 0, is_todo: 1 };
  const plan = merge(a, b, null);
  assert.ok(plan.conflicts.some((conflict) => conflict.kind === 'default-column'));
  const resolved = merge(a, b, null, { 'default-column': { value: 'a' } });
  assert.ok(resolved.conflicts.every((item) => item.resolved)); assert.equal(resolved.merged.scrum_columns.b.is_todo, 0);
});

test('new deletion markers are visible in preview and retained on the target', async () => {
  const f = await setup();
  let local = await db.loadBoard(f.local, f.l.id);
  local = await db.createTask(f.local, f.l.id, task(local, 'Created and removed offline'));
  const id = local.tasks.find((row) => row.title === 'Created and removed offline').id;
  await db.softDeleteTask(f.local, f.l.id, id, local.version);
  const preview = await sync.preview(f.local, f.l.id, f.cloud, f.binding.id, 'upload');
  assert.ok(preview.changes.some((row) => row.id === id && row.kind === 'delete'));
  await sync.apply(f.local, f.l.id, f.cloud, preview.id);
  const connection = await db.connect(f.cloud);
  try { assert.ok((await connection.query('SELECT deleted_at FROM scrum_tasks WHERE id = ?', [id]))[0].deleted_at); }
  finally { await connection.close(); }
});

test('sync history survives module restart and cloud credentials must still match', async () => {
  const f = await setup();
  await edit(f.local, f.l, f.taskId, { title: 'Persisted sync' }); await transfer(f, 'upload');
  const file = require.resolve('./sync.cjs'); delete require.cache[file]; const restarted = require('./sync.cjs');
  const p = await restarted.preview(f.local, f.l.id, f.cloud, f.binding.id, 'download');
  assert.equal(p.firstSync, false); assert.equal(p.ready, true);
  await restarted.apply(f.local, f.l.id, f.cloud, p.id);
  const connection = await db.connect(f.cloud);
  try { await connection.query('UPDATE scrum_users SET password = ? WHERE id = ?', ['new-password', f.r.id]); }
  finally { await connection.close(); }
  await assert.rejects(restarted.preview(f.local, f.l.id, f.cloud, f.binding.id, 'upload'), { code: 'CLOUD_CREDENTIALS_CHANGED' });
});
