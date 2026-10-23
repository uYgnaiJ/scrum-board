const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const database = require('./database.cjs');
const backup = require('./backup.cjs');
const { DATA_DIR } = require('./storage.cjs');
const previews = new Map();
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (text) => Object.assign(new Error(text), { status: 409 });
const identity = (options) => hash([options.source, options.userId, options.cloud, options.linkId]);
async function read(db, userId) {
  const tables = {};
  for (const table of database.OWNED_TABLES) tables[table] = await database.query(db, `SELECT * FROM ${table} WHERE user_id = ? ORDER BY id`, [userId]);
  return JSON.parse(JSON.stringify({ format: 1, tables }));
}
function validate(data) {
  if (data?.format !== 1 || !data.tables) throw fail('备份格式不正确。');
  const tables = data.tables, sets = {};
  const owners = new Set();
  for (const table of database.OWNED_TABLES) {
    const rows = tables[table];
    if (!Array.isArray(rows) || rows.length > 100000) throw fail('备份格式不正确。');
    sets[table] = new Map();
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !row.id || sets[table].has(row.id)) throw fail('备份包含无效或重复记录。');
      if (typeof row.user_id !== 'string' || !row.user_id) throw fail('备份账号信息不正确。');
      owners.add(row.user_id);
      for (const field of database.TABLE_DEFINITIONS[table]) {
        const value = row[field];
        if (value != null && !['string', 'number', 'boolean'].includes(typeof value)) throw fail('备份格式不正确。');
        if (typeof value === 'number' && !Number.isFinite(value)) throw fail('备份格式不正确。');
        if ((field.endsWith('_at') || field === 'expected_finish') && value && !Number.isFinite(new Date(value).getTime())) throw fail('备份日期不正确。');
      }
      sets[table].set(row.id, row);
    }
  }
  if (owners.size !== 1 || tables.scrum_notes.length > 1) throw fail('备份账号信息不正确。');
  if (!tables.scrum_columns.length || tables.scrum_columns.filter((row) => Number(row.is_todo) === 1).length !== 1 || tables.scrum_columns.some((row) => ![0, 1].includes(Number(row.is_todo)))) throw fail('备份需要一个默认待办列。');
  for (const table of ['scrum_columns', 'scrum_projects', 'scrum_priorities']) {
    if (tables[table].some((row) => typeof row.name !== 'string' || !row.name.trim())) throw fail('备份包含无效名称。');
  }
  for (const project of tables.scrum_projects) {
    if (project.parent_id && (!sets.scrum_projects.has(project.parent_id) || project.parent_id === project.id || sets.scrum_projects.get(project.parent_id).parent_id)) throw fail('备份项目关系不正确。');
  }
  for (const task of tables.scrum_tasks) {
    if (typeof task.title !== 'string' || !task.title.trim()) throw fail('备份包含无效任务。');
    if (task.deleted_at) continue; // Deleted tasks may refer to settings removed later.
    for (const [field, table] of Object.entries({ column_id: 'scrum_columns', project_id: 'scrum_projects', priority_id: 'scrum_priorities' })) {
      if ((field === 'column_id' || task[field]) && !sets[table].has(task[field])) throw fail('备份任务关联不完整。');
    }
    if (task.parent_id) {
      const parent = sets.scrum_tasks.get(task.parent_id);
      if (!parent || parent.deleted_at || parent.parent_id || parent.id === task.id) throw fail('备份任务关联不完整。');
    }
  }
  return data;
}

async function preview(options, selection) {
  if (options.source.type !== 'sqlite') throw fail('只能恢复到本地 SQLite。');
  for (const [token, item] of previews) if (item.expires <= Date.now()) previews.delete(token);
  if (previews.size >= 20) throw fail('恢复预览过多，请稍后重试。');
  const data = validate(selection?.kind === 'board'
    ? await backup.remote(options.source, options.userId, options.cloud, options.linkId, (db, account) => read(db, account.id))
    : await backup.download(options, selection?.snapshotId));
  const local = await database.withUser(options.source, options.userId, async (db, user) => ({ data: await read(db, user.id), version: Number(user.board_version) }));
  const token = randomUUID();
  previews.set(token, { data, localHash: hash(local), identity: identity(options), expires: Date.now() + 10 * 60000 });
  const count = (value) => ({ tasks: value.tables.scrum_tasks.filter((row) => !row.deleted_at).length, projects: value.tables.scrum_projects.length, history: value.tables.scrum_task_movements.length });
  return { token, local: count(local.data), cloud: count(data) };
}

async function apply(options, token) {
  const item = previews.get(token);
  if (!item || item.expires <= Date.now() || item.identity !== identity(options)) throw fail('恢复预览已失效，请重新选择。');
  // Validate current credentials before consuming an earlier preview.
  await backup.remote(options.source, options.userId, options.cloud, options.linkId, async () => {});
  const result = await database.withUser(options.source, options.userId, async (db, user) => {
    const current = { data: await read(db, user.id), version: Number(user.board_version) };
    if (hash(current) !== item.localHash) throw fail('本地数据已改变，请重新预览后恢复。');
    const directory = path.join(DATA_DIR, 'restore-backups');
    fs.mkdirSync(directory, { recursive: true });
    const filename = `before-restore-${Date.now()}-${randomUUID()}.sqlite`;
    // BEGIN IMMEDIATE above excludes all other writers. A separate reader can
    // back up committed WAL contents without backing up a write transaction.
    const reader = await database.connect(options.source);
    try { await require('node:sqlite').backup(reader.raw, path.join(directory, filename)); }
    finally { await reader.close(); }
    const maps = Object.fromEntries(database.OWNED_TABLES.map((table) => [table, new Map(item.data.tables[table].map((row) => [row.id, table === 'scrum_notes' ? user.id : randomUUID()]))]));
    const ref = (table, id) => id ? maps[table].get(id) || id : null;
    const oldNoteVersion = Number(current.data.tables.scrum_notes[0]?.version || 0);
    for (const table of [...database.OWNED_TABLES].reverse()) await database.query(db, `DELETE FROM ${table} WHERE user_id = ?`, [user.id]);
    for (const table of database.OWNED_TABLES) {
      for (const original of item.data.tables[table]) {
        const row = Object.fromEntries(database.TABLE_DEFINITIONS[table].map((field) => [field, original[field] ?? null]));
        row.id = maps[table].get(original.id); row.user_id = user.id;
        for (const field of Object.keys(row)) if ((field.endsWith('_at') || field === 'expected_finish') && row[field]) row[field] = database.sqlTimestamp(row[field]);
        if (table === 'scrum_projects') row.parent_id = ref(table, row.parent_id);
        if (table === 'scrum_tasks') {
          for (const [field, target] of Object.entries({ parent_id: table, column_id: 'scrum_columns', project_id: 'scrum_projects', priority_id: 'scrum_priorities' })) row[field] = ref(target, row[field]);
          row.version = 1;
        }
        if (table === 'scrum_task_movements') {
          row.task_id = ref('scrum_tasks', row.task_id);
          row.from_column_id = ref('scrum_columns', row.from_column_id); row.to_column_id = ref('scrum_columns', row.to_column_id);
          if (row.details) {
            let details;
            try { details = JSON.parse(row.details); } catch { throw fail('备份历史记录不正确。'); }
            if (details?.causeTaskId) details.causeTaskId = ref('scrum_tasks', details.causeTaskId);
            for (const snapshot of [details?.before, details?.after]) {
              for (const [field, target] of Object.entries({ parent_id: 'scrum_tasks', column_id: 'scrum_columns', project_id: 'scrum_projects', priority_id: 'scrum_priorities' })) {
                if (snapshot?.[field]?.id) snapshot[field].id = ref(target, snapshot[field].id);
              }
            }
            row.details = JSON.stringify(details);
          }
        }
        if (table === 'scrum_notes') row.version = oldNoteVersion + 1;
        const fields = Object.keys(row);
        await database.query(db, `INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`, Object.values(row));
      }
    }
    // Keep a monotonic note version even when the restored snapshot had no note.
    if (!item.data.tables.scrum_notes.length) await database.query(db, 'INSERT INTO scrum_notes (id,user_id,content,updated_at,version) VALUES (?,?,?,?,?)', [user.id, user.id, '', database.sqlTimestamp(), oldNoteVersion + 1]);
    await database.query(db, 'UPDATE scrum_users SET board_version = board_version + 1 WHERE id = ?', [user.id]);
    return { safetyBackup: filename };
  });
  previews.delete(token);
  return result;
}
module.exports = { preview, apply, validate };
