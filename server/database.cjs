const mysql = require('mysql2/promise');
const pg = require('pg');
const { Client } = pg;
const { randomUUID } = require('crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR, sqlitePath } = require('./storage.cjs');

// TIMESTAMP (without time zone) columns are written as UTC wall-clock strings.
// pg-types would parse them in the process-local timezone by default, shifting
// every value; interpret them as UTC instead.
pg.types.setTypeParser(1114, (value) => (value === null ? value : new Date(`${value.replace(' ', 'T')}Z`)));

const TABLE_DEFINITIONS = {
  scrum_meta: ['schema_version', 'updated_at'],
  scrum_users: ['id', 'username', 'password', 'created_at', 'board_version'],
  scrum_columns: ['id', 'name', 'color', 'position', 'is_todo', 'created_at'],
  scrum_projects: ['id', 'parent_id', 'name', 'created_at'],
  scrum_priorities: ['id', 'name', 'color', 'position', 'created_at'],
  scrum_tasks: ['id', 'parent_id', 'title', 'content', 'requester', 'expected_finish', 'requested_at', 'project_id', 'priority_id', 'column_id', 'created_at', 'updated_at', 'deleted_at'],
  scrum_task_movements: ['id', 'task_id', 'from_column_id', 'to_column_id', 'moved_at', 'event_type', 'task_title', 'details'],
  scrum_notes: ['id', 'content', 'updated_at'],
};
const OWNED_TABLES = Object.keys(TABLE_DEFINITIONS).filter((name) => !['scrum_meta', 'scrum_users'].includes(name));
for (const table of OWNED_TABLES) TABLE_DEFINITIONS[table].push('user_id');
TABLE_DEFINITIONS.scrum_tasks.push('version');
TABLE_DEFINITIONS.scrum_notes.push('version');

function sqlTimestamp(value = new Date()) {
  return new Date(value).toISOString().slice(0, 19).replace('T', ' ');
}

async function connect(source) {
  if (source.type === 'sqlite') {
    const filename = sqlitePath(source);
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const client = new DatabaseSync(filename);
    try {
      client.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    } catch (error) {
      client.close();
      throw error;
    }
    return {
      type: 'sqlite',
      raw: client,
      query: async (text, params = []) => {
        const statement = client.prepare(text);
        if (!statement.columns().length) { statement.run(...params); return []; }
        return statement.all(...params).map((row) => {
          // SQLite returns text timestamps; expose the same UTC instants as pg/mysql.
          for (const key of Object.keys(row)) {
            if ((key.endsWith('_at') || key === 'expected_finish') && typeof row[key] === 'string') {
              const value = row[key].replace(' ', 'T');
              row[key] = new Date(/[zZ]$|[+-]\d{2}:\d{2}$/.test(value) ? value : `${value}Z`).toISOString();
            }
          }
          return row;
        });
      },
      close: () => client.close(),
    };
  }
  if (!['mysql', 'postgres'].includes(source.type)) {
    const error = new Error('Unsupported database engine');
    error.status = 400;
    throw error;
  }
  if (source.type === 'postgres') {
    const client = new Client({
      host: source.host,
      port: Number(source.port || 5432),
      database: source.database,
      user: source.user,
      password: source.password,
      ssl: source.ssl ? { rejectUnauthorized: false } : false,
      connectionTimeoutMillis: 7000,
    });
    await client.connect();
    return {
      type: 'postgres',
      raw: client,
      query: async (text, params = []) => (await client.query(text, params)).rows,
      close: () => client.end(),
    };
  }

  const client = await mysql.createConnection({
    host: source.host,
    port: Number(source.port || 3306),
    database: source.database,
    user: source.user,
    password: source.password,
    ssl: source.ssl ? {} : undefined,
    connectTimeout: 7000,
    // Timestamps are written as UTC wall-clock strings (sqlTimestamp). Tell the
    // driver to read them back as UTC too, so JS Dates keep the true instant
    // regardless of the server's local timezone.
    timezone: '+00:00',
  });
  return {
    type: 'mysql',
    raw: client,
    query: async (text, params = []) => {
      // Use MySQL's text protocol. Some older MySQL releases and compatible
      // proxies reject transaction/DDL commands sent through prepared
      // statements with ER_UNSUPPORTED_PS. mysql2 still escapes all `?`
      // placeholders when using query().
      const [rows] = await client.query(text, params);
      return rows;
    },
    close: () => client.end(),
  };
}

function placeholders(type, count, start = 1) {
  return Array.from({ length: count }, (_, index) => type === 'postgres' ? `$${start + index}` : '?').join(', ');
}

async function inspectSchema(db, source) {
  const tableNames = Object.keys(TABLE_DEFINITIONS);
  const marks = placeholders(db.type, tableNames.length);
  const scope = db.type === 'postgres' ? "table_schema = 'public'" : 'table_schema = ?';
  const params = db.type === 'postgres' ? tableNames : [source.database, ...tableNames];
  const offsetMarks = db.type === 'postgres' ? marks : placeholders(db.type, tableNames.length, 2);
  const query = `SELECT table_name, column_name FROM information_schema.columns WHERE ${scope} AND table_name IN (${offsetMarks})`;
  const rows = db.type === 'sqlite'
    ? (await Promise.all(tableNames.map(async (table) =>
      (await db.query(`PRAGMA table_info(${table})`)).map((column) => ({ table_name: table, column_name: column.name }))
    ))).flat()
    : await db.query(query, params);
  const found = new Map();
  rows.forEach((row) => {
    const table = row.table_name || row.TABLE_NAME;
    const column = row.column_name || row.COLUMN_NAME;
    if (!found.has(table)) found.set(table, new Set());
    found.get(table).add(column);
  });
  const missingTables = tableNames.filter((name) => !found.has(name));
  const missingColumns = [];
  for (const [table, columns] of Object.entries(TABLE_DEFINITIONS)) {
    if (!found.has(table)) continue;
    for (const column of columns) if (!found.get(table).has(column)) missingColumns.push(`${table}.${column}`);
  }
  return { valid: !missingTables.length && !missingColumns.length, missingTables, missingColumns };
}

async function createSchema(db) {
  // Older MySQL releases can assign implicit defaults to TIMESTAMP columns and
  // then reject additional NOT NULL timestamps. DATETIME avoids that behavior;
  // PostgreSQL continues to use its native TIMESTAMP type.
  const dateTimeType = db.type === 'mysql' ? 'DATETIME' : 'TIMESTAMP';
  const statements = [
    `CREATE TABLE IF NOT EXISTS scrum_meta (schema_version VARCHAR(20) PRIMARY KEY, updated_at ${dateTimeType} NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS scrum_columns (id VARCHAR(36) PRIMARY KEY, name VARCHAR(100) NOT NULL, color VARCHAR(20) NOT NULL, position INTEGER NOT NULL, is_todo INTEGER NOT NULL DEFAULT 0, created_at ${dateTimeType} NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS scrum_projects (id VARCHAR(36) PRIMARY KEY, parent_id VARCHAR(36) NULL, name VARCHAR(160) NOT NULL, created_at ${dateTimeType} NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS scrum_priorities (id VARCHAR(36) PRIMARY KEY, name VARCHAR(80) NOT NULL, color VARCHAR(20) NOT NULL, position INTEGER NOT NULL, created_at ${dateTimeType} NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS scrum_tasks (id VARCHAR(36) PRIMARY KEY, parent_id VARCHAR(36) NULL, title VARCHAR(240) NOT NULL, content TEXT NULL, requester VARCHAR(160) NOT NULL, expected_finish ${dateTimeType} NULL, requested_at ${dateTimeType} NULL, project_id VARCHAR(36) NULL, priority_id VARCHAR(36) NULL, column_id VARCHAR(36) NOT NULL, created_at ${dateTimeType} NOT NULL, updated_at ${dateTimeType} NOT NULL, deleted_at ${dateTimeType} NULL)`,
    `CREATE TABLE IF NOT EXISTS scrum_task_movements (id VARCHAR(36) PRIMARY KEY, task_id VARCHAR(36) NOT NULL, from_column_id VARCHAR(36) NULL, to_column_id VARCHAR(36) NOT NULL, moved_at ${dateTimeType} NOT NULL, event_type VARCHAR(20) NULL, task_title VARCHAR(240) NULL, details ${db.type === 'mysql' ? 'LONGTEXT' : 'TEXT'} NULL)`,
    `CREATE TABLE IF NOT EXISTS scrum_notes (id VARCHAR(36) PRIMARY KEY, content TEXT NOT NULL, updated_at ${dateTimeType} NOT NULL)`,
  ];
  statements.push(`CREATE TABLE IF NOT EXISTS scrum_users (id VARCHAR(36) PRIMARY KEY, username VARCHAR(80) NOT NULL UNIQUE, password VARCHAR(200) NOT NULL, created_at ${dateTimeType} NOT NULL, board_version INTEGER NOT NULL DEFAULT 0)`);
  for (let statement of statements) {
    if (OWNED_TABLES.some((table) => statement.startsWith('CREATE TABLE IF NOT EXISTS ' + table + ' '))) {
      const version = /scrum_tasks |scrum_notes /.test(statement) ? ', version INTEGER NOT NULL DEFAULT 1' : '';
      statement = statement.slice(0, -1) + ', user_id VARCHAR(36) NULL' + version + ')';
    }
    await db.query(statement + (db.type === 'mysql' ? ' ENGINE=InnoDB' : ''));
  }

}

async function migrateSchema(db, missingColumns) {
  const dateTimeType = db.type === 'mysql' ? 'DATETIME' : 'TIMESTAMP';
  const migrations = { 'scrum_tasks.requested_at': dateTimeType + ' NULL', 'scrum_tasks.version': 'INTEGER NOT NULL DEFAULT 1', 'scrum_notes.version': 'INTEGER NOT NULL DEFAULT 1' };
  Object.assign(migrations, { 'scrum_task_movements.event_type': 'VARCHAR(20) NULL', 'scrum_task_movements.task_title': 'VARCHAR(240) NULL', 'scrum_task_movements.details': (db.type === 'mysql' ? 'LONGTEXT' : 'TEXT') + ' NULL' });
  for (const table of OWNED_TABLES) migrations[`${table}.user_id`] = 'VARCHAR(36) NULL';
  for (const key of missingColumns) {
    if (!migrations[key]) {
      const error = new Error(`Existing Scrum tables are incompatible: ${key}`);
      error.code = 'INCOMPATIBLE_SCHEMA';
      throw error;
    }
    const [table, column] = key.split('.');
    await db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${migrations[key]}`);
  }
}

async function ensureSchema(source) {
  const db = await connect(source);
  try {
    if (db.type === 'mysql') {
      const tables = await db.query('SELECT table_name, engine FROM information_schema.tables WHERE table_schema = ?', [source.database]);
      if (tables.some((row) => TABLE_DEFINITIONS[row.table_name || row.TABLE_NAME] && String(row.engine || row.ENGINE).toLowerCase() !== 'innodb')) {
        throw Object.assign(new Error('账号隔离和并发保护要求 Scrum 表使用 InnoDB。请先备份并转换表引擎后升级。'), { status: 409, code: 'TRANSACTIONAL_ENGINE_REQUIRED' });
      }
    }
    let inspection = await inspectSchema(db, source);
    if (!inspection.valid) {
      // Take a consistent backup (including WAL contents) before touching an
      // existing SQLite schema. A failed backup aborts migration.
      if (db.type === 'sqlite' && inspection.missingTables.length < Object.keys(TABLE_DEFINITIONS).length) {
        const { backup } = require('node:sqlite');
        const directory = path.join(DATA_DIR, 'backups');
        fs.mkdirSync(directory, { recursive: true });
        const filename = `${path.basename(sqlitePath(source))}.before-users-${Date.now()}-${randomUUID()}.sqlite`;
        await backup(db.raw, path.join(directory, filename));
      }
      if (inspection.missingTables.length) await createSchema(db);
      if (inspection.missingColumns.length) await migrateSchema(db, inspection.missingColumns);
      inspection = await inspectSchema(db, source);
    }
    for (const table of OWNED_TABLES) {
      const name = `${table}_user_idx`;
      if (db.type === 'mysql') {
        const found = await db.query('SELECT index_name FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? AND index_name = ?', [source.database, table, name]);
        if (!found.length) await db.query(`CREATE INDEX ${name} ON ${table} (user_id)`);
      } else await db.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} (user_id)`);
    }
    const now = sqlTimestamp();
    const suffix = db.type === 'mysql' ? 'ON DUPLICATE KEY UPDATE schema_version=VALUES(schema_version)' : 'ON CONFLICT (schema_version) DO NOTHING';
    await db.query(`INSERT INTO scrum_meta (schema_version,updated_at) VALUES (${placeholders(db.type, 2)}) ${suffix}`, ['users-v1', now]);
    return inspection;
  } finally {
    await db.close();
  }
}

const infrastructure = { connect, inspectSchema, ensureSchema, TABLE_DEFINITIONS, OWNED_TABLES, placeholders, sqlTimestamp };
module.exports = { ...infrastructure, ...require('./user-data.cjs')(infrastructure) };
