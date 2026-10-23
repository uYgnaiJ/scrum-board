const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'scrum-cloud-import-test-'));
process.env.SCRUM_CANVAS_DATA_DIR = directory;
const database = require('./database.cjs');
const { readCloudSnapshot, createLocalCopy } = require('./cloud-import.cjs');
after(() => fs.rmSync(directory, { recursive: true, force: true }));

function fixture() {
  const time = new Date('2026-10-23T02:03:04.123Z');
  const rows = {
    scrum_columns: [{ id: 'c1', name: '待办', color: '#123456', position: 0, is_todo: 1, created_at: time }],
    scrum_projects: [{ id: 'p1', parent_id: null, name: '我的项目', created_at: time }],
    scrum_priorities: [{ id: 'u1', name: '普通', color: '#123456', position: 0, created_at: time }],
    scrum_tasks: [{ id: 't1', parent_id: null, title: "Task ' 中文", content: 'Keep full content\nand newlines', requester: 'Me', expected_finish: time, requested_at: time, project_id: 'p1', priority_id: 'u1', column_id: 'c1', created_at: time, updated_at: time, deleted_at: null }],
    scrum_task_movements: [{ id: 'm1', task_id: 't1', from_column_id: null, to_column_id: 'c1', moved_at: time }],
    scrum_notes: [{ id: 'workspace-note', content: 'Important note', updated_at: time }],
  };
  rows.scrum_tasks.push({ ...rows.scrum_tasks[0], id: 't2', parent_id: 't1', title: 'Deleted child', deleted_at: time });
  return rows;
}
function cloud(type, rows = fixture(), { missingRequestedAt = false, missingNotes = false, users = [], owned = false, failTable = '' } = {}) {
  const queries = [];
  let closed = false;
  const schema = Object.entries(rows).flatMap(([table, data]) => {
    if (missingNotes && table === 'scrum_notes') return [];
    return Object.keys(data[0]).filter((field) => !(missingRequestedAt && field === 'requested_at')).map((field) => ({ table_name: table, column_name: field }));
  });
  if (users.length) schema.push({ table_name: 'scrum_users', column_name: 'id' });
  if (owned) schema.push({ table_name: 'scrum_tasks', column_name: 'user_id' });
  return {
    queries, get closed() { return closed; },
    connect: async () => ({
      type, close: async () => { closed = true; },
      query: async (sql) => {
        queries.push(sql);
        assert.match(sql, /^(SELECT|BEGIN|SET TRANSACTION|START TRANSACTION|COMMIT|ROLLBACK)\b/);
        assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|REPLACE|TRUNCATE)\b/);
        if (sql.includes('information_schema.columns')) return schema;
        if (sql.includes('information_schema.tables')) return Object.keys(rows).map((table_name) => ({ table_name, engine: 'InnoDB' }));
        if (/FROM (public\.)?scrum_users/.test(sql)) return users;
        const table = sql.match(/ FROM (?:public\.)?(scrum_\w+)/)?.[1];
        if (table === failTable) throw new Error('Simulated network failure');
        if (table) return rows[table].map((row) => ({ ...row, ...(missingRequestedAt ? { requested_at: undefined } : {}), ...(owned ? { user_id: 'existing-user' } : {}) }));
        return [];
      },
    }),
  };
}

for (const type of ['mysql', 'postgres']) {
  test(`${type} source uses only read-only snapshot statements; real SQLite preserves all rows`, async () => {
    const source = { type, database: 'legacy' }, mock = cloud(type);
    const snapshot = await readCloudSnapshot(source, mock.connect);
    assert.equal(mock.closed, true);
    assert.ok(mock.queries.some((sql) => sql.includes('READ ONLY')));
    assert.equal(mock.queries.at(-1), 'COMMIT');
    const result = await createLocalCopy(snapshot, { username: `local-${type}`, password: 'test-password' });
    assert.equal(result.source.type, 'sqlite'); assert.equal(result.user.password, undefined);
    for (const item of result.summary) { assert.equal(item.cloudCount, snapshot[item.table].length); assert.equal(item.localCount, item.cloudCount); assert.equal(item.verified, true); }
    const board = await database.loadBoard(result.source, result.user.id);
    assert.equal(board.tasks.length, 1); assert.equal(board.tasks[0].id, 't1');
    assert.equal(board.tasks[0].requested_at, '2026-10-23T02:03:04.123Z');
    assert.equal(board.movements[0].task_id, 't1');
    assert.equal((await database.loadNote(result.source, result.user.id)).content, 'Important note');
    const db = await database.connect(result.source);
    try {
      const tasks = await db.query('SELECT * FROM scrum_tasks ORDER BY id');
      assert.equal(tasks.length, 2); assert.equal(tasks[1].parent_id, 't1'); assert.ok(tasks[1].deleted_at);
      assert.ok(tasks.every((task) => task.user_id === result.user.id && task.version === 1));
    } finally { await db.close(); }
    assert.equal((await database.loginUser(result.source, { username: `local-${type}`, password: 'test-password' })).id, result.user.id);
  });
}

test('older missing note table and requested_at are handled locally without changing source', async () => {
  const mock = cloud('postgres', fixture(), { missingRequestedAt: true, missingNotes: true });
  const snapshot = await readCloudSnapshot({ type: 'postgres' }, mock.connect);
  assert.equal(snapshot.scrum_tasks[0].requested_at, null); assert.deepEqual(snapshot.scrum_notes, []);
  const result = await createLocalCopy(snapshot, { username: 'older', password: 'test' });
  assert.equal((await database.loadNote(result.source, result.user.id)).content, '');
  assert.ok(mock.queries.every((sql) => !/CREATE|ALTER/.test(sql)));
});

test('owned data and existing cloud accounts are not mixed into a new personal account', async () => {
  for (const options of [{ users: [{ id: 'user' }] }, { owned: true }]) {
    const mock = cloud('mysql', fixture(), options);
    await assert.rejects(readCloudSnapshot({ type: 'mysql' }, mock.connect), { code: 'CLOUD_IMPORT_FAILED' });
    assert.equal(mock.closed, true); assert.equal(mock.queries.at(-1), 'ROLLBACK');
  }
});

test('cloud read failures close the transaction and no source writes are attempted', async () => {
  const mock = cloud('postgres', fixture(), { failTable: 'scrum_tasks' });
  await assert.rejects(readCloudSnapshot({ type: 'postgres' }, mock.connect), /Simulated network failure/);
  assert.equal(mock.closed, true); assert.equal(mock.queries.at(-1), 'ROLLBACK');
});

test('failed local imports remove only the new file; successful imports always use distinct files', async () => {
  const mock = cloud('mysql'), snapshot = await readCloudSnapshot({ type: 'mysql' }, mock.connect);
  const first = await createLocalCopy(snapshot, { username: 'first', password: 'test' });
  const filesBefore = fs.readdirSync(directory).sort();
  const broken = structuredClone(snapshot); broken.scrum_tasks.push({ ...broken.scrum_tasks[0] });
  await assert.rejects(createLocalCopy(broken, { username: 'broken', password: 'test' }));
  assert.deepEqual(fs.readdirSync(directory).sort(), filesBefore);
  const second = await createLocalCopy(snapshot, { username: 'second', password: 'test' });
  assert.notEqual(first.source.database, second.source.database);
  assert.equal((await database.loadBoard(first.source, first.user.id)).tasks[0].title, "Task ' 中文");
});
