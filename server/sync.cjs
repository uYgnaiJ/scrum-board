const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const database = require('./database.cjs');
const { DATA_DIR, sqlitePath } = require('./storage.cjs');
const { TABLES, empty, alive, same, merge, changes } = require('./sync-merge.cjs');
const q = database.query;
const fail = (message, code = 'SYNC_ERROR', status = 409) => Object.assign(new Error(message), { code, status });
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const endpoint = (source) => source.type === 'sqlite' ? ['sqlite', sqlitePath(source)] : [source.type, source.host, Number(source.port || (source.type === 'mysql' ? 3306 : 5432)), source.database, source.user, Boolean(source.ssl)];
const previews = new Map();
const clean = (field, value) => value instanceof Date ? value.toISOString() : ['position', 'is_todo', 'version'].includes(field) && value != null ? Number(value) : value;
const toSql = (field, value) => value && (field.endsWith('_at') || field === 'expected_finish') ? new Date(value).toISOString().replace('T', ' ').replace(/Z$/, '') : value;

async function localTables(source) {
  if (source.type !== 'sqlite') throw fail('请先打开本地 SQLite 工作空间。');
  await database.transaction(source, async (db) => {
    await db.query('CREATE TABLE IF NOT EXISTS scrum_sync_links (pair_id VARCHAR(64) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, settings TEXT NOT NULL)');
    await stateTable(db);
  });
}
async function stateTable(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS scrum_sync_state (pair_id VARCHAR(64) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, generation INTEGER NOT NULL, payload ${db.type === 'mysql' ? 'LONGTEXT' : 'TEXT'} NOT NULL)${db.type === 'mysql' ? ' ENGINE=InnoDB' : ''}`);
}
function publicLink(link) {
  return { id: link.pairId, cloudSourceId: link.cloudSourceId, cloudUserId: link.cloudUserId, username: link.username };
}
async function links(source, userId) {
  await localTables(source);
  return database.withUser(source, userId, async (db) => (await q(db, 'SELECT settings FROM scrum_sync_links WHERE user_id = ?', [userId])).map((row) => publicLink(JSON.parse(row.settings))));
}
async function link(source, userId, cloud, credentials, createAccount = false) {
  await localTables(source);
  await database.withUser(source, userId, async () => {});
  const remote = createAccount ? await database.registerUser(cloud, credentials) : await database.loginUser(cloud, credentials);
  const db = await database.connect(cloud);
  try { await stateTable(db); } finally { await db.close(); }
  const pairId = digest([source.id || sqlitePath(source), userId, endpoint(cloud), remote.id]);
  const value = { pairId, cloudSourceId: cloud.id, cloudEndpoint: endpoint(cloud), cloudUserId: remote.id, username: remote.username, password: credentials.password };
  await database.withUser(source, userId, (db) => q(db, 'INSERT INTO scrum_sync_links (pair_id,user_id,settings) VALUES (?,?,?) ON CONFLICT (pair_id) DO UPDATE SET settings=EXCLUDED.settings', [pairId, userId, JSON.stringify(value)]));
  return publicLink(value);
}
async function getLink(source, userId, pairId) {
  await localTables(source);
  return database.withUser(source, userId, async (db) => {
    const [row] = await q(db, 'SELECT settings FROM scrum_sync_links WHERE pair_id = ? AND user_id = ?', [pairId, userId]);
    if (!row) throw fail('请先关联云端账号。');
    return JSON.parse(row.settings);
  });
}
async function snapshot(db, user) {
  const data = empty();
  for (const table of TABLES) {
    const rows = await q(db, `SELECT * FROM ${table} WHERE user_id = ? ORDER BY id`, [user.id]);
    for (const row of rows) {
      const id = table === 'scrum_notes' ? 'note' : row.id;
      data[table][id] = Object.fromEntries(database.TABLE_DEFINITIONS[table].filter((field) => field !== 'user_id').map((field) => [field, field === 'id' ? id : clean(field, row[field])]));
    }
  }
  return { data, stamp: digest([Number(user.board_version), data]) };
}
async function state(db, userId, pairId) {
  const [row] = await q(db, 'SELECT generation,payload FROM scrum_sync_state WHERE pair_id = ? AND user_id = ?', [pairId, userId]);
  return row ? { generation: Number(row.generation), ...JSON.parse(row.payload) } : null;
}
async function together(source, userId, cloud, binding, callback) {
  if (digest(endpoint(cloud)) !== digest(binding.cloudEndpoint)) throw fail('云数据源地址已改变，请重新关联账号。');
  return database.withUser(source, userId, (localDb, localUser) => database.withUser(cloud, binding.cloudUserId, async (remoteDb, remoteUser) => {
    const [account] = await q(remoteDb, 'SELECT password FROM scrum_users WHERE id = ?', [remoteUser.id]);
    if (account.password !== binding.password) throw fail('云端密码已改变，请重新关联账号。', 'CLOUD_CREDENTIALS_CHANGED', 401);
    const local = await snapshot(localDb, localUser), remote = await snapshot(remoteDb, remoteUser);
    const candidates = [await state(localDb, userId, binding.pairId), await state(remoteDb, remoteUser.id, binding.pairId)].filter(Boolean).sort((a, b) => b.generation - a.generation);
    return callback({ localDb, remoteDb, localUser, remoteUser, local, remote, previous: candidates[0] || null });
  }));
}
function view(preview, choices = {}) {
  const plan = merge(preview.local.data, preview.remote.data, preview.previous, choices);
  const target = preview.direction === 'upload' ? preview.remote.data : preview.local.data;
  return { id: preview.id, direction: preview.direction, firstSync: !preview.previous, changes: changes(target, plan.merged), conflicts: plan.conflicts, automatic: plan.automatic, issues: plan.issues, ready: !plan.issues.length && plan.conflicts.every((conflict) => conflict.resolved), expiresAt: preview.expiresAt };
}
async function preview(source, userId, cloud, pairId, direction) {
  if (!['upload', 'download'].includes(direction)) throw fail('请选择上传或下载。');
  const binding = await getLink(source, userId, pairId);
  if (binding.cloudSourceId !== cloud.id) throw fail('数据源与关联账号不匹配。');
  for (const [id, item] of previews) if (item.expiresAt < Date.now()) previews.delete(id);
  if (previews.size >= 30) throw fail('打开的预览过多，请关闭旧预览或稍后重试。');
  return together(source, userId, cloud, binding, ({ local, remote, previous }) => {
    const item = { id: randomUUID(), sourceKey: digest(endpoint(source)), sourceId: source.id, userId, pairId, local, remote, previous, direction, expiresAt: Date.now() + 15 * 60 * 1000 };
    previews.set(item.id, item);
    return view(item);
  });
}
function getPreview(source, userId, id) {
  const item = previews.get(id);
  if (!item || item.expiresAt < Date.now()) throw fail('预览已过期，请重新读取差异。', 'PREVIEW_EXPIRED');
  if (item.userId !== userId || item.sourceId !== source.id || item.sourceKey !== digest(endpoint(source))) throw fail('预览不属于当前工作空间。', 'PREVIEW_MISMATCH');
  return item;
}
function resolve(source, userId, id, choices) { return view(getPreview(source, userId, id), choices); }
function cancel(source, userId, id) { getPreview(source, userId, id); previews.delete(id); return { ok: true }; }

async function write(db, user, before, merged) {
  const now = database.sqlTimestamp();
  // Only rows owned by the linked account can be updated. A global ID collision
  // with another account aborts the entire transaction instead of using upsert.
  for (const table of TABLES) {
    for (const id of new Set([...Object.keys(before[table]), ...Object.keys(merged[table])])) {
      const old = before[table][id]; let row = merged[table][id];
      const newTombstone = table === 'scrum_tasks' && row?.deleted_at && !old;
      if (same(table, old, row) && !newTombstone) continue;
      const realId = table === 'scrum_notes' ? user.id : id;
      const [existing] = await q(db, `SELECT user_id FROM ${table} WHERE id = ?`, [realId]);
      if (existing && existing.user_id !== user.id) throw fail('记录 ID 与其他账号的数据冲突，本次同步未写入。', 'ID_COLLISION');
      if (!alive(row) && !newTombstone) {
        if (table === 'scrum_tasks' && old) await q(db, 'UPDATE scrum_tasks SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ? AND user_id = ?', [now, now, realId, user.id]);
        else if (existing) await q(db, `DELETE FROM ${table} WHERE id = ? AND user_id = ?`, [realId, user.id]);
        continue;
      }
      row = { ...row, id: realId, user_id: user.id };
      if ('version' in row) row.version = Number(old?.version || 0) + 1;
      if ('updated_at' in row) row.updated_at = now;
      if ('deleted_at' in row) row.deleted_at = newTombstone ? row.deleted_at : null;
      const names = database.TABLE_DEFINITIONS[table];
      const values = names.map((field) => toSql(field, row[field] ?? null));
      if (existing) {
        const mutable = names.filter((field) => field !== 'id' && field !== 'user_id');
        await q(db, `UPDATE ${table} SET ${mutable.map((field) => `${field} = ?`).join(',')} WHERE id = ? AND user_id = ?`, [...mutable.map((field) => toSql(field, row[field] ?? null)), realId, user.id]);
      } else await q(db, `INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`, values);
    }
  }
  await q(db, 'UPDATE scrum_users SET board_version = board_version + 1 WHERE id = ?', [user.id]);
  user.board_version = Number(user.board_version) + 1;
}
async function apply(source, userId, cloud, id, choices = {}) {
  const item = getPreview(source, userId, id), binding = await getLink(source, userId, item.pairId);
  if (binding.cloudSourceId !== cloud.id) throw fail('关联数据源不匹配。');
  const outcome = await together(source, userId, cloud, binding, async (context) => {
    const { localDb, remoteDb, localUser, remoteUser, local, remote, previous } = context;
    if (local.stamp !== item.local.stamp || remote.stamp !== item.remote.stamp || (previous?.generation || 0) !== (item.previous?.generation || 0)) throw fail('预览后数据已改变，本次未写入。请重新预览并处理冲突。', 'SYNC_STALE');
    const plan = merge(local.data, remote.data, previous, choices);
    if (plan.issues.length || plan.conflicts.some((conflict) => !conflict.resolved)) throw fail('请处理全部冲突及关联问题，再应用同步。', 'UNRESOLVED_CONFLICTS');
    const upload = item.direction === 'upload';
    const targetDb = upload ? remoteDb : localDb, targetUser = upload ? remoteUser : localUser, target = upload ? remote : local;
    const directory = path.join(DATA_DIR, 'sync-backups'); fs.mkdirSync(directory, { recursive: true });
    const backup = `sync-${Date.now()}-${randomUUID()}.json`;
    fs.writeFileSync(path.join(directory, backup), JSON.stringify({ format: 1, direction: item.direction, pairId: item.pairId, userId: targetUser.id, before: target.data }, null, 2), { flag: 'wx' });
    await write(targetDb, targetUser, target.data, plan.merged);
    const after = await snapshot(targetDb, targetUser);
    const payload = { local: upload ? local.data : after.data, remote: upload ? after.data : remote.data, merged: after.data };
    const suffix = targetDb.type === 'mysql' ? 'ON DUPLICATE KEY UPDATE generation=VALUES(generation), payload=VALUES(payload)' : 'ON CONFLICT (pair_id) DO UPDATE SET generation=EXCLUDED.generation, payload=EXCLUDED.payload';
    await q(targetDb, `INSERT INTO scrum_sync_state (pair_id,user_id,generation,payload) VALUES (?,?,?,?) ${suffix}`, [item.pairId, targetUser.id, (previous?.generation || 0) + 1, JSON.stringify(payload)]);
    return { ok: true, direction: item.direction, changed: changes(target.data, after.data).length, backup };
  });
  previews.delete(id);
  return outcome;
}
module.exports = { links, link, getLink, preview, resolve, cancel, apply };
