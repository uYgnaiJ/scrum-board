const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'scrum-users-test-'));
process.env.SCRUM_CANVAS_DATA_DIR = directory;
const db = require('./database.cjs');
after(() => fs.rmSync(directory, { recursive: true, force: true }));
const sourceFor = () => ({ type: 'sqlite', database: `${randomUUID()}.sqlite` });
async function setup() {
  const source = sourceFor();
  const alice = await db.registerUser(source, { username: 'Alice', password: 'plain-password' });
  const bob = await db.registerUser(source, { username: 'Bob', password: 'bob-password' });
  return { source, alice, bob };
}
function task(board, title = 'Task') {
  return { title, requester: 'Me', column_id: board.columns[0].id, project_id: board.projects[0].id, priority_id: board.priorities[0].id, requested_at: '2026-10-23T02:00:00.000Z' };
}
const isConflict = (error) => error.code === 'VERSION_CONFLICT';

test('history preserves field changes, deleted titles and cascading operations', async () => {
  const { source, alice } = await setup();
  let board = await db.loadBoard(source, alice.id);
  board = await db.createTask(source, alice.id, task(board, 'Original'));
  const original = board.tasks[0];
  board = await db.updateTask(source, alice.id, { ...original, title: 'Renamed', content: 'Details', requester: 'Other', expected_finish: '2026-11-01T00:00:00.000Z', project_id: board.projects[1].id, priority_id: board.priorities[1].id });
  const edit = board.movements.find((event) => event.event_type === 'edit');
  const details = JSON.parse(edit.details);
  assert.equal(details.before.title, 'Original');
  assert.equal(details.after.title, 'Renamed');
  assert.equal(details.after.content, 'Details');
  assert.equal(details.after.requester, 'Other');
  assert.equal(details.after.expected_finish, '2026-11-01T00:00:00.000Z');
  assert.equal(details.after.project_id.name, board.projects[1].name);
  assert.equal(details.after.priority_id.name, board.priorities[1].name);
  assert.equal(board.movements.find((event) => event.event_type === 'create').task_title, 'Original');
  board = await db.updateTask(source, alice.id, board.tasks[0]);
  assert.equal(board.movements.length, 2, 'unchanged saves do not create events');
  await assert.rejects(db.updateTask(source, alice.id, { ...original, title: 'Stale' }), isConflict);
  assert.equal((await db.loadBoard(source, alice.id)).movements.length, 2);
  board = await db.createTask(source, alice.id, { ...task(board, 'Child'), parent_id: original.id });
  const child = board.tasks.find((row) => row.parent_id);
  board = await db.moveTask(source, alice.id, original.id, board.columns[1].id, board.version);
  const moves = board.movements.filter((event) => event.event_type === 'move');
  assert.equal(moves.length, 2);
  assert.equal(JSON.parse(moves.find((event) => event.task_id === child.id).details).causeTaskId, original.id);
  board = await db.softDeleteTask(source, alice.id, original.id, board.version);
  assert.equal(board.tasks.length, 0);
  const deletions = board.movements.filter((event) => event.event_type === 'delete');
  assert.deepEqual(deletions.map((event) => event.task_title).sort(), ['Child', 'Renamed']);
  assert.equal(JSON.parse(deletions.find((event) => event.task_id === child.id).details).causeTaskId, original.id);
  assert.equal(board.movements.length, 7);
});

test('a failed history insert rolls back the task edit', async () => {
  const { source, alice } = await setup();
  let board = await db.loadBoard(source, alice.id);
  board = await db.createTask(source, alice.id, task(board));
  const connection = await db.connect(source);
  try {
    await connection.query("CREATE TRIGGER fail_history BEFORE INSERT ON scrum_task_movements WHEN NEW.event_type = 'edit' BEGIN SELECT RAISE(ABORT, 'history failure'); END");
  } finally { await connection.close(); }
  await assert.rejects(db.updateTask(source, alice.id, { ...board.tasks[0], title: 'Must roll back' }), /history failure/);
  assert.deepEqual(await db.loadBoard(source, alice.id), board);
});

test('accounts normalize names, store plaintext, reject bad logins and missing identities', async () => {
  const { source, alice } = await setup();
  assert.equal(alice.username, 'alice'); assert.equal(alice.password, undefined);
  assert.equal((await db.loginUser(source, { username: ' ALICE ', password: 'plain-password' })).id, alice.id);
  await assert.rejects(db.loginUser(source, { username: 'alice', password: 'wrong' }), { code: 'INVALID_CREDENTIALS' });
  await assert.rejects(db.registerUser(source, { username: 'ALICE', password: 'other' }), { code: 'USERNAME_EXISTS' });
  await assert.rejects(db.loadBoard(source), { code: 'LOGIN_REQUIRED' });
  await assert.rejects(db.loadBoard(source, 'missing-user'), { code: 'LOGIN_REQUIRED' });
  const connection = await db.connect(source);
  try { assert.equal((await connection.query('SELECT password FROM scrum_users WHERE id = ?', [alice.id]))[0].password, 'plain-password'); }
  finally { await connection.close(); }
});

test('tasks, settings, histories and notes are isolated; foreign IDs cannot be written', async () => {
  const { source, alice, bob } = await setup();
  let a = await db.loadBoard(source, alice.id), b = await db.loadBoard(source, bob.id);
  assert.equal(a.columns.length, 4);
  assert.ok(a.columns.every((item) => item.user_id === alice.id && !b.columns.some((other) => other.id === item.id)));
  a = await db.createTask(source, alice.id, { ...task(a), user_id: bob.id });
  const original = a.tasks[0];
  assert.equal(original.user_id, alice.id); assert.equal(original.requested_at, '2026-10-23T02:00:00.000Z');
  b = await db.loadBoard(source, bob.id);
  assert.equal(b.tasks.length, 0); assert.equal(b.movements.length, 0);
  for (const field of ['project_id', 'column_id', 'priority_id', 'parent_id']) {
    const id = field === 'parent_id' ? original.id : original[field];
    await assert.rejects(db.createTask(source, bob.id, { ...task(b), [field]: id }), { code: 'NOT_FOUND' });
  }
  await assert.rejects(db.updateTask(source, bob.id, { ...original, title: 'Hijack' }), { code: 'NOT_FOUND' });
  await assert.rejects(db.moveTask(source, bob.id, original.id, b.columns[0].id, b.version), { code: 'NOT_FOUND' });
  await assert.rejects(db.softDeleteTask(source, bob.id, original.id, b.version), { code: 'NOT_FOUND' });
  await assert.rejects(db.saveBoardConfig(source, bob.id, { ...b, projects: a.projects }), { code: 'ID_CONFLICT' });
  assert.deepEqual(await db.loadBoard(source, alice.id), a);
  await db.saveNote(source, alice.id, 'Alice private note', 0); await db.saveNote(source, bob.id, 'Bob private note', 0);
  assert.equal((await db.loadNote(source, alice.id)).content, 'Alice private note');
  assert.equal((await db.loadNote(source, bob.id)).content, 'Bob private note');
  b.projects = []; b = await db.saveBoardConfig(source, bob.id, b);
  assert.equal(b.projects.length, 0); assert.equal((await db.loadBoard(source, alice.id)).projects.length, 2);
});

test('concurrent task, note and configuration writes reject stale versions', async () => {
  const { source, alice } = await setup();
  let board = await db.loadBoard(source, alice.id);
  board = await db.createTask(source, alice.id, task(board));
  const original = board.tasks[0];
  const results = await Promise.allSettled([db.updateTask(source, alice.id, { ...original, title: 'A' }), db.updateTask(source, alice.id, { ...original, title: 'B' })]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.find((result) => result.status === 'rejected').reason.code, 'VERSION_CONFLICT');
  board = await db.loadBoard(source, alice.id);
  const stale = structuredClone(board); board.columns[0].name = 'Renamed';
  board = await db.saveBoardConfig(source, alice.id, board);
  await assert.rejects(db.saveBoardConfig(source, alice.id, stale), isConflict);
  const notes = await Promise.allSettled([db.saveNote(source, alice.id, 'First', 0), db.saveNote(source, alice.id, 'Second', 0)]);
  assert.equal(notes.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(notes.find((result) => result.status === 'rejected').reason.code, 'VERSION_CONFLICT');
  assert.equal((await db.loadNote(source, alice.id)).version, 1);
  assert.deepEqual(await db.loadBoard(source, alice.id), board);
});

test('cascade operations check workspace versions and commit task/history changes together', async () => {
  const { source, alice, bob } = await setup();
  let board = await db.loadBoard(source, alice.id);
  board = await db.createTask(source, alice.id, task(board, 'Parent')); const parent = board.tasks[0];
  board = await db.createTask(source, alice.id, { ...task(board, 'Child'), parent_id: parent.id });
  const staleVersion = board.version, child = board.tasks.find((item) => item.parent_id);
  board = await db.updateTask(source, alice.id, { ...child, title: 'Edited elsewhere' });
  await assert.rejects(db.moveTask(source, alice.id, parent.id, board.columns[1].id, staleVersion), isConflict);
  await assert.rejects(db.softDeleteTask(source, alice.id, parent.id, staleVersion), isConflict);
  board = await db.moveTask(source, alice.id, parent.id, board.columns[1].id, board.version);
  assert.ok(board.tasks.every((item) => item.column_id === board.columns[1].id)); assert.equal(board.movements.length, 5);
  const invalid = structuredClone(board); invalid.columns = invalid.columns.filter((item) => item.id !== board.columns[1].id);
  await assert.rejects(db.saveBoardConfig(source, alice.id, invalid));
  assert.deepEqual(await db.loadBoard(source, alice.id), board);
  board = await db.softDeleteTask(source, alice.id, parent.id, board.version);
  assert.equal(board.tasks.length, 0); assert.equal((await db.loadBoard(source, bob.id)).movements.length, 0);
});

test('legacy database backup retains original schema; only first user claims old data', async () => {
  const source = sourceFor(); await db.ensureSchema(source);
  const connection = await db.connect(source);
  try {
    for (const table of db.OWNED_TABLES) {
      await connection.query(`DROP INDEX ${table}_user_idx`);
      await connection.query(`ALTER TABLE ${table} DROP COLUMN user_id`);
    }
    for (const table of ['scrum_tasks', 'scrum_notes']) await connection.query(`ALTER TABLE ${table} DROP COLUMN version`);
    for (const field of ['event_type', 'task_title', 'details']) await connection.query(`ALTER TABLE scrum_task_movements DROP COLUMN ${field}`);
    await connection.query('DROP TABLE scrum_users');
    await connection.query("INSERT INTO scrum_columns VALUES ('old-column','Existing column','#abc',0,1,'2026-01-01 00:00:00')");
    await connection.query("INSERT INTO scrum_projects VALUES ('old-project',NULL,'Existing project','2026-01-01 00:00:00')");
    await connection.query("INSERT INTO scrum_priorities VALUES ('old-priority','Existing priority','#abc',0,'2026-01-01 00:00:00')");
    await connection.query("INSERT INTO scrum_tasks (id,title,requester,column_id,project_id,priority_id,created_at,updated_at) VALUES ('old-task','Existing task','Me','old-column','old-project','old-priority','2026-01-01 00:00:00','2026-01-01 00:00:00')");
    await connection.query("INSERT INTO scrum_task_movements VALUES ('old-move','old-task',NULL,'old-column','2026-01-01 00:00:00')");
    await connection.query("INSERT INTO scrum_notes VALUES ('workspace-note','Do not lose this note','2026-01-01 00:00:00')");
  } finally { await connection.close(); }
  const first = await db.registerUser(source, { username: 'owner', password: '123' });
  const board = await db.loadBoard(source, first.id);
  assert.equal(board.tasks[0].id, 'old-task'); assert.equal(board.columns[0].name, 'Existing column');
  assert.equal(board.projects[0].id, 'old-project'); assert.equal(board.priorities[0].id, 'old-priority'); assert.equal(board.movements[0].id, 'old-move');
  assert.equal((await db.loadNote(source, first.id)).content, 'Do not lose this note'); assert.equal((await db.loadNote(source, first.id)).id, first.id);
  const second = await db.registerUser(source, { username: 'second', password: '123' });
  assert.equal((await db.loadBoard(source, second.id)).tasks.length, 0); assert.equal((await db.loadNote(source, second.id)).content, '');
  await db.ensureSchema(source); assert.deepEqual(await db.loadBoard(source, first.id), board);
  const backups = fs.readdirSync(path.join(directory, 'backups')).filter((filename) => filename.startsWith(source.database));
  assert.equal(backups.length, 1);
  const { DatabaseSync } = require('node:sqlite');
  const backup = new DatabaseSync(path.join(directory, 'backups', backups[0]), { readOnly: true });
  try {
    assert.equal(backup.prepare('SELECT title FROM scrum_tasks').get().title, 'Existing task');
    assert.equal(backup.prepare('PRAGMA table_info(scrum_tasks)').all().some((row) => row.name === 'user_id'), false);
    assert.equal(backup.prepare('SELECT content FROM scrum_notes').get().content, 'Do not lose this note');
  } finally { backup.close(); }
});

test('invalid local paths and unsupported engines are rejected', async () => {
  for (const filename of ['../outside.sqlite', 'C:\\outside.db', ':memory:', 'invalid.txt']) await assert.rejects(db.connect({ type: 'sqlite', database: filename }), /SQLite filename/);
  await assert.rejects(db.connect({ type: 'unknown' }), /Unsupported database engine/);
});

test('browser migration remaps IDs, preserves old data and cannot replace a populated workspace', async () => {
  const { source, alice, bob } = await setup();
  let original = await db.loadBoard(source, alice.id);
  original = await db.createTask(source, alice.id, task(original, 'Browser legacy'));
  const target = await db.loadBoard(source, bob.id);
  const imported = await db.importLegacy(source, bob.id, { board: original, note: 'Old browser note', version: target.version });
  assert.equal(imported.tasks[0].title, 'Browser legacy');
  assert.notEqual(imported.tasks[0].id, original.tasks[0].id);
  assert.equal(imported.tasks[0].user_id, bob.id);
  assert.equal(imported.movements[0].task_id, imported.tasks[0].id);
  assert.equal((await db.loadNote(source, bob.id)).content, 'Old browser note');
  assert.deepEqual(await db.loadBoard(source, alice.id), original);
  await assert.rejects(db.importLegacy(source, bob.id, { board: original, version: imported.version }));
  assert.deepEqual(await db.loadBoard(source, bob.id), imported);
});

test('simultaneous first registrations claim legacy rows once', async () => {
  const source = sourceFor();
  const users = await Promise.all([db.registerUser(source, { username: 'one', password: '123' }), db.registerUser(source, { username: 'two', password: '123' })]);
  assert.equal(users.filter((user) => user.claimedLegacyData).length, 1);
  assert.equal((await db.loadBoard(source, users[0].id)).columns.length, 4);
  assert.equal((await db.loadBoard(source, users[1].id)).columns.length, 4);
});

async function launch(apiDirectory) {
  const child = spawn(process.execPath, [path.join(__dirname, 'index.cjs')], { env: { ...process.env, SCRUM_CANVAS_DATA_DIR: apiDirectory, SCRUM_CANVAS_PORT: '0', SCRUM_CANVAS_HOST: '127.0.0.1' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stderr.on('data', (data) => { errors += data; });
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Startup timeout: ${errors}`)), 10000);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(errors)); });
      child.stdout.on('data', (data) => { output += data; const match = output.match(/ready at (http:\/\/[^\s]+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
    });
    return { child, url };
  } catch (error) { child.kill(); throw error; }
}
async function stop(child) { const exited = once(child, 'exit'); child.kill(); await exited; }
async function api(url, route, method = 'GET', body, headers = {}, expected = 200) {
  const response = await fetch(`${url}/api${route}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json(); assert.equal(response.status, expected, JSON.stringify(data)); return data;
}
test('two API processes reject stale writes, isolate users and retain data after restart', async () => {
  const apiDirectory = path.join(directory, 'api'); let first = await launch(apiDirectory), second, headers;
  try {
    const config = await api(first.url, '/config'), sourceHeaders = { 'X-Datasource-Id': config.activeDatasourceId };
    const local = await api(first.url, '/local/open', 'POST', {}, sourceHeaders);
    assert.ok(local.user.id); assert.equal(local.user.password, undefined);
    assert.deepEqual(await api(first.url, '/sync/links', 'GET', undefined, { ...sourceHeaders, 'X-User-Id': local.user.id }), []);
    const user = await api(first.url, '/users/register', 'POST', { username: 'Alice', password: 'password' }, sourceHeaders, 201);
    headers = { ...sourceHeaders, 'X-User-Id': user.id };
    const bob = await api(first.url, '/users/register', 'POST', { username: 'bob', password: 'password' }, sourceHeaders, 201);
    await api(first.url, '/board', 'GET', undefined, sourceHeaders, 401);
    let board = await api(first.url, '/board', 'GET', undefined, headers);
    board = await api(first.url, '/tasks', 'POST', task(board), headers, 201);
    second = await launch(apiDirectory); const old = board.tasks[0];
    const responses = await Promise.all([first, second].map((server, index) => fetch(`${server.url}/api/tasks/${old.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ ...old, title: `Client ${index}` }) })));
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    await api(second.url, `/tasks/${old.id}`, 'PUT', old, { ...sourceHeaders, 'X-User-Id': bob.id }, 404);
    assert.equal((await api(second.url, '/board', 'GET', undefined, { ...sourceHeaders, 'X-User-Id': bob.id })).tasks.length, 0);
    await api(first.url, '/note', 'PUT', { content: 'Persistent private note', version: 0 }, headers);
    await api(second.url, '/note', 'PUT', { content: 'Stale overwrite', version: 0 }, headers, 409);
    await api(first.url, '/datasources', 'POST', { name: 'Other', type: 'sqlite', database: 'other.sqlite' }, {}, 409);
    await api(first.url, `/datasources/${config.activeDatasourceId}/connect`, 'POST', {}, {}, 409);
    assert.equal((await api(first.url, '/config')).activeDatasourceId, config.activeDatasourceId);
    assert.equal((await api(first.url, '/backup')).pending, true);
    assert.equal((await api(second.url, '/board', 'GET', undefined, headers)).tasks.length, 1);
  } finally { if (second) await stop(second.child); await stop(first.child); }
  first = await launch(apiDirectory);
  try {
    assert.equal((await api(first.url, '/users/login', 'POST', { username: 'alice', password: 'password' }, headers)).id, headers['X-User-Id']);
    assert.equal((await api(first.url, '/note', 'GET', undefined, headers)).content, 'Persistent private note');
  } finally { await stop(first.child); }
});

test('single-local upgrade preserves selected imported database and never removes other files', async () => {
  const source = sourceFor(); source.id = randomUUID(); source.name = 'Imported';
  const user = (await db.openLocalWorkspace(source)).user;
  const board = await db.loadBoard(source, user.id);
  await db.createTask(source, user.id, task(board, 'Keep imported task'));
  const apiDirectory = path.join(directory, 'single-local-upgrade'); fs.mkdirSync(apiDirectory);
  fs.copyFileSync(path.join(directory, source.database), path.join(apiDirectory, source.database));
  fs.writeFileSync(path.join(apiDirectory, 'unused.sqlite'), 'preserve this file');
  fs.writeFileSync(path.join(apiDirectory, 'config.json'), JSON.stringify({ activeDatasourceId: source.id, datasources: [
    { id: 'unused', type: 'sqlite', database: 'unused.sqlite' }, { ...source, localUserId: user.id },
    { id: 'cloud', type: 'postgres', host: 'not-connected', database: 'cloud' },
  ] }));
  const server = await launch(apiDirectory);
  try {
    const config = await api(server.url, '/config');
    assert.equal(config.localDatasourceId, source.id);
    assert.equal(config.datasources.filter((item) => item.type === 'sqlite').length, 1);
    const opened = await api(server.url, '/local/open', 'POST', {}, { 'X-Datasource-Id': source.id });
    const result = await api(server.url, '/board', 'GET', undefined, { 'X-Datasource-Id': source.id, 'X-User-Id': opened.user.id });
    assert.equal(result.tasks[0].title, 'Keep imported task');
    await api(server.url, '/board', 'GET', undefined, { 'X-Datasource-Id': 'cloud', 'X-User-Id': user.id }, 409);
    assert.equal(fs.readFileSync(path.join(apiDirectory, 'unused.sqlite'), 'utf8'), 'preserve this file');
    assert.ok(fs.readdirSync(apiDirectory).some((file) => file.startsWith('config-before-single-local-')));
  } finally { await stop(server.child); }
});
