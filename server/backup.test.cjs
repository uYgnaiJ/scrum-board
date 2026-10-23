const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'scrum-backup-test-'));
process.env.SCRUM_CANVAS_DATA_DIR = directory;
const db = require('./database.cjs');
const sync = require('./sync.cjs');
const backup = require('./backup.cjs');
after(() => fs.rmSync(directory, { recursive: true, force: true }));
const source = () => ({ id: randomUUID(), type: 'sqlite', database: `${randomUUID()}.sqlite` });

test('cloud backups preserve local and cloud boards, deduplicate, isolate devices and accounts', async () => {
  const local = source(), cloud = source();
  const user = (await db.openLocalWorkspace(local)).user;
  const account = await db.registerUser(cloud, { username: 'backup', password: 'secret' });
  const other = await db.registerUser(cloud, { username: 'other', password: 'secret' });
  const link = await sync.link(local, user.id, cloud, { username: 'backup', password: 'secret' });
  const options = { source: local, userId: user.id, cloud, linkId: link.id, deviceId: randomUUID() };
  const cloudBefore = await db.loadBoard(cloud, account.id);
  const board = await db.loadBoard(local, user.id);
  await db.createTask(local, user.id, { title: 'Local only', requester: 'Me', column_id: board.columns[0].id });
  await db.saveNote(local, user.id, 'Private note', 0);
  const localBefore = await backup.capture(local, user.id);
  const first = await backup.upload(options);
  assert.equal((await backup.upload(options)).unchanged, true);
  assert.deepEqual(await backup.download(options, first.id), JSON.parse(JSON.stringify(localBefore)));
  assert.deepEqual(await db.loadBoard(cloud, account.id), cloudBefore);
  assert.deepEqual(await backup.capture(local, user.id), localBefore);
  await backup.upload({ ...options, deviceId: randomUUID() });
  assert.equal((await backup.list(options)).length, 2);
  const foreign = await sync.link(local, user.id, cloud, { username: 'other', password: 'secret' });
  await assert.rejects(backup.download({ ...options, linkId: foreign.id }, first.id), /不存在/);
  assert.equal((await db.loadBoard(cloud, other.id)).tasks.length, 0);
  for (let index = 1; index <= 21; index++) {
    await db.saveNote(local, user.id, `Note ${index}`, index);
    await backup.upload(options);
  }
  const retained = await backup.list(options);
  assert.equal(retained.filter((item) => item.device_id === options.deviceId).length, 20);
  assert.equal(retained.length, 21);
});

function scheduler(initial, perform) {
  let state = { mode: 'change', minutes: 5, pending: true, revision: 1, linkId: 'link', ...initial };
  return backup.createScheduler({ read: () => state, save: (next) => { state = next; }, perform });
}
test('backup does not lose edits made while uploading, and flush waits for latest revision', async () => {
  let release, calls = 0;
  const job = scheduler({}, async () => { calls++; if (calls === 1) await new Promise((resolve) => { release = resolve; }); return {}; });
  const pending = job.flush(); job.dirty(); release(); await pending;
  assert.equal(calls, 2); assert.equal(job.status().pending, false);
});
test('failed backup stays pending, reports error and retries after backoff', async () => {
  let calls = 0;
  const job = scheduler({}, async () => { if (++calls === 1) throw new Error('offline'); return {}; });
  await job.tick(); assert.equal(job.status().error, 'offline'); assert.equal(job.status().pending, true);
  await job.tick(); assert.equal(calls, 1);
  await job.tick(Date.now() + 61000); assert.equal(calls, 2); assert.equal(job.status().pending, false);
});
test('manual, timed and closing strategies only run at intended triggers', async () => {
  let calls = 0;
  const perform = async () => { calls++; return {}; };
  const manual = scheduler({ mode: 'manual' }, perform);
  await manual.tick(); await manual.closing(); assert.equal(calls, 0);
  const now = Date.now();
  const timed = scheduler({ mode: 'interval', lastAttempt: now }, perform);
  await timed.tick(now + 299000); assert.equal(calls, 0);
  await timed.tick(now + 300000); assert.equal(calls, 1);
  const close = scheduler({ mode: 'close' }, perform);
  await close.tick(); assert.equal(calls, 1);
  await close.closing(); assert.equal(calls, 2); assert.equal(close.status().pending, false);
});
