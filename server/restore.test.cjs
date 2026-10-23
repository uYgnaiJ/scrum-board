const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'scrum-restore-test-'));
process.env.SCRUM_CANVAS_DATA_DIR = directory;
const db = require('./database.cjs');
const backup = require('./backup.cjs');
const sync = require('./sync.cjs');
const restore = require('./restore.cjs');
after(() => fs.rmSync(directory, { recursive: true, force: true }));
const source = () => ({ id: randomUUID(), type: 'sqlite', database: `${randomUUID()}.sqlite` });
async function setup() {
  const local = source(), cloud = source(), original = source();
  const localUser = (await db.openLocalWorkspace(local)).user;
  const originalUser = (await db.openLocalWorkspace(original)).user;
  const account = await db.registerUser(cloud, { username: 'backup', password: 'secret' });
  const link = await sync.link(local, localUser.id, cloud, { username: 'backup', password: 'secret' });
  const originalLink = await sync.link(original, originalUser.id, cloud, { username: 'backup', password: 'secret' });
  const options = { source: local, userId: localUser.id, cloud, linkId: link.id, deviceId: randomUUID() };
  const uploadOptions = { source: original, userId: originalUser.id, cloud, linkId: originalLink.id, deviceId: randomUUID() };
  return { options, uploadOptions, account };
}
async function create(options, title) {
  const board = await db.loadBoard(options.source, options.userId);
  return db.createTask(options.source, options.userId, { title, requester: 'Me', column_id: board.columns[0].id, project_id: board.projects[0].id, priority_id: board.priorities[0].id });
}

test('restore across devices preserves relations/history, backs up local data and preserves accounts', async () => {
  const { options, uploadOptions, account } = await setup();
  let remote = await create(uploadOptions, 'Cloud task');
  const parent = remote.tasks[0];
  remote = await db.createTask(uploadOptions.source, uploadOptions.userId, { title: 'Child', requester: 'Me', parent_id: parent.id, column_id: parent.column_id });
  await db.moveTask(uploadOptions.source, uploadOptions.userId, parent.id, remote.columns[1].id, remote.version);
  await db.saveNote(uploadOptions.source, uploadOptions.userId, 'Cloud note', 0);
  const snapshot = await backup.upload(uploadOptions);
  const local = await create(options, 'Local task');
  await db.saveNote(options.source, options.userId, 'Local note', 0);
  const other = await db.registerUser(options.source, { username: 'other', password: 'secret' });
  const otherBefore = await db.loadBoard(options.source, other.id);
  const cloudBefore = await db.loadBoard(options.cloud, account.id);
  const proposal = await restore.preview(options, { snapshotId: snapshot.id });
  assert.equal(proposal.local.tasks, 1); assert.equal(proposal.cloud.tasks, 2);
  const result = await restore.apply(options, proposal.token);
  const current = await db.loadBoard(options.source, options.userId);
  assert.deepEqual(current.tasks.map((row) => row.title).sort(), ['Child', 'Cloud task']);
  assert.equal(current.tasks.find((row) => row.title === 'Child').parent_id, current.tasks.find((row) => row.title === 'Cloud task').id);
  assert.ok(current.tasks.every((row) => row.user_id === options.userId && current.columns.some((column) => column.id === row.column_id)));
  assert.ok(current.movements.every((row) => current.tasks.some((task) => task.id === row.task_id)));
  const cascade = current.movements.find((row) => JSON.parse(row.details).causeTaskId);
  assert.equal(JSON.parse(cascade.details).causeTaskId, current.tasks.find((row) => row.title === 'Cloud task').id);
  assert.equal((await db.loadNote(options.source, options.userId)).content, 'Cloud note');
  await assert.rejects(db.saveNote(options.source, options.userId, 'stale', 1), { code: 'VERSION_CONFLICT' });
  await assert.rejects(db.updateTask(options.source, options.userId, { ...local.tasks[0], title: 'stale' }), { code: 'NOT_FOUND' });
  assert.deepEqual(await db.loadBoard(options.source, other.id), otherBefore);
  assert.deepEqual(await db.loadBoard(options.cloud, account.id), cloudBefore);
  assert.equal((await sync.getLink(options.source, options.userId, options.linkId)).cloudUserId, account.id);
  const safety = new (require('node:sqlite').DatabaseSync)(path.join(directory, 'restore-backups', result.safetyBackup));
  try {
    assert.equal(safety.prepare('SELECT title FROM scrum_tasks WHERE user_id = ?').get(options.userId).title, 'Local task');
    assert.equal(safety.prepare('SELECT content FROM scrum_notes WHERE user_id = ?').get(options.userId).content, 'Local note');
  } finally { safety.close(); }
  await assert.rejects(restore.apply(options, proposal.token), /失效/);
});

test('restore rejects changed local drafts, changed accounts, corrupt backups and rolls back SQL failures', async () => {
  const { options, uploadOptions } = await setup();
  await create(uploadOptions, 'Remote');
  const snapshot = await backup.upload(uploadOptions);
  const first = await restore.preview(options, { snapshotId: snapshot.id });
  await db.saveNote(options.source, options.userId, 'New local note', 0);
  await assert.rejects(restore.apply(options, first.token), /本地数据已改变/);
  const second = await restore.preview(options, { snapshotId: snapshot.id });
  const before = await backup.capture(options.source, options.userId);
  await assert.rejects(restore.apply({ ...options, linkId: randomUUID() }, second.token), /失效/);
  const connection = await db.connect(options.source);
  try { await connection.query("CREATE TRIGGER fail_restore BEFORE INSERT ON scrum_tasks BEGIN SELECT RAISE(ABORT, 'restore failure'); END"); }
  finally { await connection.close(); }
  await assert.rejects(restore.apply(options, second.token), /restore failure/);
  assert.deepEqual(await backup.capture(options.source, options.userId), before);
  const cloud = await db.connect(options.cloud);
  try { await cloud.query('UPDATE scrum_backups SET payload = ? WHERE id = ?', ['{}', snapshot.id]); }
  finally { await cloud.close(); }
  await assert.rejects(restore.preview(options, { snapshotId: snapshot.id }), /校验失败/);
  assert.deepEqual(await backup.capture(options.source, options.userId), before);
});

test('legacy cloud board imports only the linked account and clears absent notes with a new version', async () => {
  const { options, account } = await setup();
  await create({ source: options.cloud, userId: account.id }, 'Legacy cloud task');
  const other = await db.registerUser(options.cloud, { username: 'other', password: 'secret' });
  await create({ source: options.cloud, userId: other.id }, 'Private other task');
  await db.saveNote(options.source, options.userId, 'Old local', 0);
  // MySQL/PostgreSQL return Date objects, unlike SQLite's ISO strings.
  const originalRemote = backup.remote;
  backup.remote = (source, userId, cloud, linkId, callback) => originalRemote(source, userId, cloud, linkId, (connection, cloudUser) => callback({
    ...connection,
    query: async (...args) => (await connection.query(...args)).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, key.endsWith('_at') && value ? new Date(value) : value]))),
  }, cloudUser));
  let preview;
  try { preview = await restore.preview(options, { kind: 'board' }); }
  finally { backup.remote = originalRemote; }
  assert.equal(preview.cloud.tasks, 1);
  await restore.apply(options, preview.token);
  assert.equal((await db.loadBoard(options.source, options.userId)).tasks[0].title, 'Legacy cloud task');
  const note = await db.loadNote(options.source, options.userId);
  assert.equal(note.content, ''); assert.equal(note.version, 2);
  await assert.rejects(db.saveNote(options.source, options.userId, 'stale', 1), { code: 'VERSION_CONFLICT' });
});

test('backup scheduler excludes uploads during restore', async () => {
  let state = { mode: 'change', pending: true, linkId: 'link' }, calls = 0, release;
  const scheduler = backup.createScheduler({ read: () => state, save: (value) => { state = value; }, perform: async () => { calls++; } });
  const restoring = scheduler.exclusive(() => new Promise((resolve) => { release = resolve; }));
  await scheduler.tick(); assert.equal(calls, 0);
  await assert.rejects(scheduler.run(), /正在恢复/);
  release(); await restoring;
  await scheduler.tick(); assert.equal(calls, 1);
});
