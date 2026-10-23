const { randomUUID, createHash } = require('node:crypto');
const database = require('./database.cjs');
const sync = require('./sync.cjs');
const { sqlitePath } = require('./storage.cjs');
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message) => Object.assign(new Error(message), { status: 409 });

// Read and release SQLite before any network work. A failed backup never rolls
// back or delays a committed local edit.
async function capture(source, userId) {
  return database.withUser(source, userId, async (db) => {
    const tables = {};
    for (const table of database.OWNED_TABLES) tables[table] = await database.query(db, `SELECT * FROM ${table} WHERE user_id = ? ORDER BY id`, [userId]);
    return { format: 1, tables };
  });
}
async function remote(source, userId, cloud, linkId, callback) {
  const binding = await sync.getLink(source, userId, linkId);
  if (binding.cloudSourceId !== cloud.id) throw fail('备份云数据源不匹配。');
  const endpoint = cloud.type === 'sqlite' ? ['sqlite', sqlitePath(cloud)] : [cloud.type, cloud.host, Number(cloud.port || (cloud.type === 'mysql' ? 3306 : 5432)), cloud.database, cloud.user, Boolean(cloud.ssl)];
  if (hash(endpoint) !== hash(binding.cloudEndpoint)) throw fail('云数据库地址已改变，请重新关联账号。');
  const account = await database.loginUser(cloud, { username: binding.username, password: binding.password });
  if (account.id !== binding.cloudUserId) throw fail('云端账号已改变，请重新关联。');
  const db = await database.connect(cloud);
  try {
    await db.query(`CREATE TABLE IF NOT EXISTS scrum_backups (id VARCHAR(36) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, device_id VARCHAR(36) NOT NULL, created_at VARCHAR(30) NOT NULL, checksum VARCHAR(64) NOT NULL, payload ${db.type === 'mysql' ? 'LONGTEXT' : 'TEXT'} NOT NULL)${db.type === 'mysql' ? ' ENGINE=InnoDB' : ''}`);
  } finally { await db.close(); }
  return database.withUser(cloud, account.id, (db) => callback(db, account));
}
async function upload({ source, userId, cloud, linkId, deviceId }) {
  const data = await capture(source, userId), checksum = hash(data);
  return remote(source, userId, cloud, linkId, async (db, account) => {
    const rows = await database.query(db, 'SELECT id,checksum,created_at FROM scrum_backups WHERE user_id = ? AND device_id = ? ORDER BY created_at DESC', [account.id, deviceId]);
    if (rows[0]?.checksum === checksum) return { id: rows[0].id, at: rows[0].created_at, checksum, unchanged: true };
    const id = randomUUID(), at = new Date().toISOString();
    await database.query(db, 'INSERT INTO scrum_backups (id,user_id,device_id,created_at,checksum,payload) VALUES (?,?,?,?,?,?)', [id, account.id, deviceId, at, checksum, JSON.stringify(data)]);
    // Retention is per device, so another client's snapshots are never removed.
    for (const old of rows.slice(19)) await database.query(db, 'DELETE FROM scrum_backups WHERE id = ? AND user_id = ? AND device_id = ?', [old.id, account.id, deviceId]);
    return { id, at, checksum, unchanged: false };
  });
}
async function list(options) {
  return remote(options.source, options.userId, options.cloud, options.linkId, (db, account) => database.query(db, 'SELECT id,device_id,created_at,checksum FROM scrum_backups WHERE user_id = ? ORDER BY created_at DESC', [account.id]));
}
async function download(options, id) {
  return remote(options.source, options.userId, options.cloud, options.linkId, async (db, account) => {
    const [row] = await database.query(db, 'SELECT payload,checksum FROM scrum_backups WHERE id = ? AND user_id = ?', [id, account.id]);
    if (!row) throw fail('备份不存在或不属于当前账号。');
    const data = JSON.parse(row.payload);
    if (hash(data) !== row.checksum) throw fail('备份校验失败。');
    return data;
  });
}

function createScheduler({ read, save, perform }) {
  let running = null, stopped = false, held = false;
  const status = () => ({ ...read(), running: Boolean(running) });
  function dirty() { const state = read(); save({ ...state, revision: (state.revision || 0) + 1, pending: true }); }
  async function run() {
    if (held) throw fail('正在恢复本地数据，请稍后重试。');
    if (running) return running;
    const state = read();
    if (!state.linkId) throw fail('请先关联并选择云端备份账号。');
    const revision = state.revision || 0;
    running = (async () => {
      try {
        const result = await perform(state);
        const current = read();
        const sameTarget = current.linkId === state.linkId;
        save({ ...current, pending: !sameTarget || (current.revision || 0) !== revision, lastSuccess: new Date().toISOString(), lastAttempt: Date.now(), error: '' });
        return result;
      } catch (error) {
        save({ ...read(), pending: true, lastAttempt: Date.now(), error: error.message });
        throw error;
      } finally { running = null; }
    })();
    return running;
  }
  async function tick(now = Date.now()) {
    const state = read();
    if (stopped || held || running || !state.pending || !state.linkId) return;
    const delay = state.error ? 60000 : state.mode === 'interval' ? (state.minutes || 5) * 60000 : 0;
    if (!['change', 'interval'].includes(state.mode) || now - (state.lastAttempt || 0) < delay) return;
    try { await run(); } catch { /* visible in persisted status; retry next time */ }
  }
  async function flush() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await run();
      if (!read().pending) return result;
    }
    throw fail('备份期间仍有新修改，请停止编辑后重试。');
  }
  async function exclusive(callback) {
    if (held) throw fail('正在恢复本地数据，请稍后重试。');
    held = true;
    try { if (running) await running.catch(() => {}); return await callback(); }
    finally { held = false; }
  }
  return { status, dirty, run, flush, tick, exclusive, stop: () => { stopped = true; }, closing: async () => { if (read().mode === 'close' && read().pending) return flush(); if (running) return running; } };
}
module.exports = { capture, upload, list, download, remote, createScheduler };
