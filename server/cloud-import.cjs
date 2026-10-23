const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const database = require('./database.cjs');
const { DATA_DIR, sqlitePath } = require('./storage.cjs');

const tables = database.OWNED_TABLES;
const legacyFields = (table) => database.TABLE_DEFINITIONS[table].filter((field) => !['user_id', 'version'].includes(field));
const problem = (message) => Object.assign(new Error(message), { status: 409, code: 'CLOUD_IMPORT_FAILED' });
const dateField = (field) => field.endsWith('_at') || field === 'expected_finish';
function normalize(field, value) {
  if (value == null) return null;
  if (dateField(field)) {
    const input = value instanceof Date ? value : new Date(/[zZ]|[+-]\d\d:\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);
    if (Number.isNaN(input.getTime())) throw problem(`日期字段 ${field} 无法读取，导入已停止。`);
    return input.toISOString();
  }
  if (['position', 'is_todo'].includes(field)) return Number(value);
  return value;
}
const canonical = (rows, fields) => JSON.stringify(rows.map((row) => Object.fromEntries(fields.map((field) => [field, normalize(field, row[field])]))).sort((a, b) => a.id.localeCompare(b.id)));

// This function deliberately never calls ensureSchema on the source. The
// database itself enforces read-only, consistent-snapshot transactions.
async function readCloudSnapshot(source, connect = database.connect) {
  if (!['mysql', 'postgres'].includes(source.type)) throw problem('请选择 MySQL 或 PostgreSQL 云数据源。');
  const db = await connect(source);
  try {
    if (db.type === 'postgres') await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    else {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await db.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    }
    const schema = await db.query(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = ${db.type === 'postgres' ? '$1' : '?'}`, [db.type === 'postgres' ? 'public' : source.database]);
    const found = new Map();
    for (const row of schema) {
      const table = row.table_name || row.TABLE_NAME;
      if (!found.has(table)) found.set(table, new Set());
      found.get(table).add(row.column_name || row.COLUMN_NAME);
    }
    const tableName = (table) => db.type === 'postgres' ? `public.${table}` : table;
    if (found.has('scrum_users') && (await db.query(`SELECT id FROM ${tableName('scrum_users')} LIMIT 1`)).length) {
      throw problem('云库已有账号数据，不能作为旧版个人库整库导入。请使用原账号；按账号下载将在同步功能中提供。');
    }
    if (db.type === 'mysql') {
      const engines = await db.query('SELECT table_name, engine FROM information_schema.tables WHERE table_schema = ?', [source.database]);
      if (engines.some((row) => tables.includes(row.table_name || row.TABLE_NAME) && String(row.engine || row.ENGINE).toLowerCase() !== 'innodb')) throw problem('云端 Scrum 表需要使用 InnoDB 才能进行一致性只读下载；本次未修改云库。');
    }
    const snapshot = {};
    for (const table of tables) {
      const columns = found.get(table);
      if (!columns && table === 'scrum_notes') { snapshot[table] = []; continue; }
      if (!columns) throw problem(`云库缺少 ${table}，请检查是否选中了原工作数据库。`);
      const fields = legacyFields(table);
      const missing = fields.filter((field) => !columns.has(field) && !['requested_at', 'event_type', 'task_title', 'details'].includes(field));
      if (missing.length) throw problem(`${table} 缺少字段：${missing.join(', ')}。云库未做任何修改。`);
      const selectFields = fields.filter((field) => columns.has(field));
      if (columns.has('user_id')) selectFields.push('user_id');
      const rows = await db.query(`SELECT ${selectFields.join(',')} FROM ${tableName(table)}`);
      if (rows.some((row) => row.user_id != null)) throw problem('发现已归属用户的数据，已停止整库导入以避免混合账号。');
      snapshot[table] = rows.map((row) => Object.fromEntries(fields.map((field) => [field, normalize(field, row[field])])));
    }
    if (snapshot.scrum_notes.length > 1 || (snapshot.scrum_notes.length && snapshot.scrum_notes[0].id !== 'workspace-note')) throw problem('旧库便签不是标准的单工作空间格式，导入已停止。');
    if (!snapshot.scrum_columns.length) throw problem('云端没有看板列，请确认选择了正确的旧数据库。');
    await db.query('COMMIT');
    return snapshot;
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch {}
    throw error;
  } finally { await db.close(); }
}

function validateCredentials(credentials) {
  if (typeof credentials?.username !== 'string' || !credentials.username.normalize('NFKC').trim() || credentials.username.normalize('NFKC').trim().length > 80 || typeof credentials.password !== 'string' || !credentials.password || credentials.password.length > 200) {
    throw Object.assign(new Error('请填写本地账号用户名和密码。'), { status: 400 });
  }
}

async function createLocalCopy(snapshot, credentials) {
  validateCredentials(credentials);
  const source = { id: randomUUID(), name: `云端导入 ${new Date().toISOString().slice(0, 10)}`, type: 'sqlite', database: `cloud-import-${randomUUID()}.sqlite` };
  const filename = sqlitePath(source);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // Exclusive creation guarantees this operation cannot overwrite an old file.
  fs.closeSync(fs.openSync(filename, 'wx'));
  let db;
  try {
    const user = await database.registerUser(source, credentials);
    db = await database.connect(source);
    await db.query('BEGIN IMMEDIATE');
    // Only this brand-new, unpublished database is written here.
    for (const table of tables) await db.query(`DELETE FROM ${table}`);
    const summary = [];
    for (const table of tables) {
      const fields = legacyFields(table);
      const expected = snapshot[table].map((row) => ({ ...row, ...(table === 'scrum_notes' ? { id: user.id } : {}) }));
      for (const row of expected) {
        const columns = [...fields, 'user_id'];
        const values = fields.map((field) => dateField(field) && row[field] ? normalize(field, row[field]).replace('T', ' ').replace(/Z$/, '') : row[field] ?? null);
        values.push(user.id);
        await db.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`, values);
      }
      const copied = await db.query(`SELECT ${fields.join(',')} FROM ${table}`);
      if (canonical(copied, fields) !== canonical(expected, fields)) throw problem(`${table} 内容校验失败，本地导入已回滚。`);
      summary.push({ table, cloudCount: snapshot[table].length, localCount: copied.length, verified: true });
    }
    await db.query('COMMIT');
    return { source, user, summary };
  } catch (error) {
    if (db) { try { await db.query('ROLLBACK'); } catch {} }
    if (db) { await db.close(); db = null; }
    // Paths are derived only from the exclusively created filename above.
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(filename + suffix, { force: true });
    throw error;
  } finally { if (db) await db.close(); }
}

async function importCloud(source, credentials) {
  validateCredentials(credentials);
  const snapshot = await readCloudSnapshot(source);
  return createLocalCopy(snapshot, credentials);
}

module.exports = { importCloud, readCloudSnapshot, createLocalCopy };
