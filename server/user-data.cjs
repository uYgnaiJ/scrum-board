const { randomUUID } = require('node:crypto');

module.exports = ({ connect, ensureSchema, OWNED_TABLES, TABLE_DEFINITIONS, sqlTimestamp }) => {
  const queues = new Map();
  const fail = (message, status = 400, code = 'INVALID_REQUEST') => Object.assign(new Error(message), { status, code });
  const query = (db, sql, values = []) => {
    let n = 0;
    return db.query(db.type === 'postgres' ? sql.replace(/\?/g, () => `$${++n}`) : sql, values);
  };
  // Serialize this client's SQLite transactions; database row locks serialize
  // different clients sharing a MySQL/PostgreSQL account.
  async function transaction(source, callback, prepare = false) {
    const key = JSON.stringify([source.type, source.host, source.port, source.database]);
    const previous = queues.get(key) || Promise.resolve();
    const work = previous.catch(() => {}).then(async () => {
      if (prepare) await ensureSchema(source);
      const db = await connect(source);
      try {
        await db.query(db.type === 'sqlite' ? 'BEGIN IMMEDIATE' : 'BEGIN');
        const result = await callback(db);
        await db.query('COMMIT');
        return result;
      } catch (error) {
        try { await db.query('ROLLBACK'); } catch {}
        throw error;
      } finally { await db.close(); }
    });
    queues.set(key, work);
    try { return await work; } finally { if (queues.get(key) === work) queues.delete(key); }
  }
  const lock = (db) => db.type === 'sqlite' ? '' : ' FOR UPDATE';
  async function withUser(source, userId, callback) {
    if (typeof userId !== 'string' || !userId) throw fail('请先登录。', 401, 'LOGIN_REQUIRED');
    return transaction(source, async (db) => {
      const [user] = await query(db, `SELECT id, username, board_version FROM scrum_users WHERE id = ?${lock(db)}`, [userId]);
      if (!user) throw fail('当前用户不存在，请重新登录。', 401, 'LOGIN_REQUIRED');
      return callback(db, user);
    });
  }
  function version(actual, expected) {
    if (!Number.isInteger(expected) || expected < 0) throw fail('缺少有效的数据版本，请重新加载。');
    if (Number(actual) !== expected) throw fail('另一客户端已修改这些数据。请重新加载后再编辑；本次修改未保存。', 409, 'VERSION_CONFLICT');
  }
  async function bump(db, user) {
    await query(db, 'UPDATE scrum_users SET board_version = board_version + 1 WHERE id = ?', [user.id]);
    user.board_version = Number(user.board_version) + 1;
  }
  async function insert(db, table, row) {
    const fields = Object.keys(row);
    await query(db, `INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`, fields.map((field) => row[field]));
  }
  async function own(db, table, id, userId, active = false) {
    const [row] = await query(db, `SELECT * FROM ${table} WHERE id = ? AND user_id = ?${active ? ' AND deleted_at IS NULL' : ''}`, [id, userId]);
    if (!row) throw fail('记录不存在或不属于当前用户。', 404, 'NOT_FOUND');
    return row;
  }
  function credentials(input) {
    if (!input || typeof input !== 'object') throw fail('请输入用户名和密码。');
    const username = typeof input.username === 'string' ? input.username.normalize('NFKC').trim().toLowerCase() : '';
    if (!username || username.length > 80 || typeof input.password !== 'string' || !input.password || input.password.length > 200) throw fail('请输入用户名（最多 80 字符）和密码（最多 200 字符）。');
    return { username, password: input.password };
  }
  async function seed(db, userId) {
    const now = sqlTimestamp();
    const rows = await query(db, 'SELECT id FROM scrum_columns WHERE user_id = ?', [userId]);
    if (!rows.length) {
      for (const [position, [name, color]] of [['待办', '#6c63ff'], ['进行中', '#e9a23b'], ['待检查', '#3b82f6'], ['已完成', '#31a66a']].entries()) {
        await insert(db, 'scrum_columns', { id: randomUUID(), user_id: userId, name, color, position, is_todo: position === 0 ? 1 : 0, created_at: now });
      }
    }
    if (!(await query(db, 'SELECT id FROM scrum_priorities WHERE user_id = ?', [userId])).length) {
      for (const [position, [name, color]] of [['低', '#78a88b'], ['普通', '#d09b36'], ['高', '#de6a4c'], ['紧急', '#c94b6d']].entries()) {
        await insert(db, 'scrum_priorities', { id: randomUUID(), user_id: userId, name, color, position, created_at: now });
      }
    }
    if (!(await query(db, 'SELECT id FROM scrum_projects WHERE user_id = ?', [userId])).length) {
      const id = randomUUID();
      await insert(db, 'scrum_projects', { id, user_id: userId, name: '个人项目', parent_id: null, created_at: now });
      await insert(db, 'scrum_projects', { id: randomUUID(), user_id: userId, name: '主分支', parent_id: id, created_at: now });
    }
  }
  async function registerUser(source, input) {
    const value = credentials(input);
    return transaction(source, async (db) => {
      await query(db, `SELECT schema_version FROM scrum_meta WHERE schema_version = ?${lock(db)}`, ['users-v1']);
      if ((await query(db, 'SELECT id FROM scrum_users WHERE username = ?', [value.username])).length) throw fail('用户名已存在。', 409, 'USERNAME_EXISTS');
      const first = !(await query(db, 'SELECT id FROM scrum_users')).length;
      const user = { id: randomUUID(), ...value, created_at: sqlTimestamp(), board_version: 0 };
      await insert(db, 'scrum_users', user);
      if (first) {
        for (const table of OWNED_TABLES) await query(db, `UPDATE ${table} SET user_id = ? WHERE user_id IS NULL`, [user.id]);
        // The old singleton note becomes this user's note without losing content.
        await query(db, 'UPDATE scrum_notes SET id = ? WHERE id = ? AND user_id = ?', [user.id, 'workspace-note', user.id]);
      }
      await seed(db, user.id);
      return { id: user.id, username: user.username, claimedLegacyData: first };
    }, true);
  }
  async function loginUser(source, input) {
    const value = credentials(input);
    return transaction(source, async (db) => {
      const [user] = await query(db, 'SELECT id, username, password FROM scrum_users WHERE username = ?', [value.username]);
      if (!user || user.password !== value.password) throw fail('用户名或密码错误。', 401, 'INVALID_CREDENTIALS');
      return { id: user.id, username: user.username };
    }, true);
  }
  async function readBoard(db, user) {
    const result = { version: Number(user.board_version) };
    for (const [name, table, suffix] of [
      ['columns', 'scrum_columns', 'ORDER BY position'], ['projects', 'scrum_projects', 'ORDER BY created_at'],
      ['priorities', 'scrum_priorities', 'ORDER BY position'], ['tasks', 'scrum_tasks', 'AND deleted_at IS NULL ORDER BY updated_at DESC'],
      ['movements', 'scrum_task_movements', 'ORDER BY moved_at DESC'],
    ]) result[name] = await query(db, `SELECT * FROM ${table} WHERE user_id = ? ${suffix}`, [user.id]);
    // Legacy events had no title snapshot; recover names from soft-deleted rows too.
    if (result.movements.some((event) => !event.task_title)) {
      const titles = new Map((await query(db, 'SELECT id,title FROM scrum_tasks WHERE user_id = ?', [user.id])).map((task) => [task.id, task.title]));
      for (const event of result.movements) if (!event.task_title) event.task_title = titles.get(event.task_id) || null;
    }
    return result;
  }
  const loadBoard = (source, userId) => withUser(source, userId, readBoard);
  async function validateTask(db, userId, task, id) {
    if (typeof task.title !== 'string' || !task.title.trim() || task.title.length > 240 || typeof task.requester !== 'string' || !task.requester.trim() || task.requester.length > 160) throw fail('请填写任务标题和需求提出人。');
    await own(db, 'scrum_columns', task.column_id, userId);
    if (task.project_id) await own(db, 'scrum_projects', task.project_id, userId);
    if (task.priority_id) await own(db, 'scrum_priorities', task.priority_id, userId);
    if (task.parent_id) {
      const parent = await own(db, 'scrum_tasks', task.parent_id, userId, true);
      if (parent.id === id || parent.parent_id) throw fail('子任务只能关联当前用户的主任务。');
      if (id && (await query(db, 'SELECT id FROM scrum_tasks WHERE parent_id = ? AND user_id = ? AND deleted_at IS NULL', [id, userId])).length) throw fail('含有子任务的主任务不能转换为子任务。');
    }
  }
  const taskFields = ['parent_id', 'title', 'content', 'requester', 'expected_finish', 'requested_at', 'project_id', 'priority_id', 'column_id'];
  function taskValues(task) {
    return Object.fromEntries(taskFields.map((key) => [key, ['expected_finish', 'requested_at'].includes(key) && task[key] ? sqlTimestamp(task[key]) : task[key] || null]));
  }
  function normalizedTaskValue(field, value) {
    if (!value) return null;
    if (['expected_finish', 'requested_at'].includes(field)) {
      const text = value instanceof Date ? value.toISOString() : String(value).replace(' ', 'T');
      return new Date(/[zZ]$|[+-]\d{2}:\d{2}$/.test(text) ? text : `${text}Z`).toISOString();
    }
    return value;
  }
  async function taskSnapshot(db, userId, task) {
    if (!task) return null;
    const result = {};
    const references = { column_id: 'scrum_columns', project_id: 'scrum_projects', priority_id: 'scrum_priorities', parent_id: 'scrum_tasks' };
    for (const field of taskFields) {
      const value = normalizedTaskValue(field, task[field]);
      if (value && references[field]) {
        const [row] = await query(db, `SELECT ${field === 'parent_id' ? 'title' : 'name'} AS name FROM ${references[field]} WHERE id = ? AND user_id = ?`, [value, userId]);
        result[field] = { id: value, name: row?.name || value };
      } else result[field] = value;
    }
    return result;
  }
  async function recordTaskEvent(db, userId, eventType, before, after, now, causeTaskId = null) {
    const task = after || before;
    const details = { recordedAt: new Date().toISOString(), before: await taskSnapshot(db, userId, before), after: await taskSnapshot(db, userId, after), causeTaskId };
    await insert(db, 'scrum_task_movements', { id: randomUUID(), user_id: userId, task_id: task.id,
      from_column_id: before?.column_id || null, to_column_id: task.column_id,
      moved_at: now, event_type: eventType, task_title: task.title, details: JSON.stringify(details) });
  }
  const createTask = (source, userId, task) => withUser(source, userId, async (db, user) => {
    await validateTask(db, userId, task);
    const now = sqlTimestamp();
    const row = { id: randomUUID(), user_id: userId, ...taskValues(task), created_at: now, updated_at: now, deleted_at: null, version: 1 };
    await insert(db, 'scrum_tasks', row);
    await recordTaskEvent(db, userId, 'create', null, row, now);
    await bump(db, user);
    return readBoard(db, user);
  });
  async function moveRows(db, userId, id, columnId, now) {
    await own(db, 'scrum_columns', columnId, userId);
    const rows = await query(db, 'SELECT * FROM scrum_tasks WHERE user_id = ? AND (id = ? OR parent_id = ?) AND deleted_at IS NULL', [userId, id, id]);
    for (const row of rows) {
      if (row.column_id === columnId) continue;
      await query(db, 'UPDATE scrum_tasks SET column_id = ?, updated_at = ?, version = version + 1 WHERE id = ? AND user_id = ?', [columnId, now, row.id, userId]);
      await recordTaskEvent(db, userId, 'move', row, { ...row, column_id: columnId }, now, row.id === id ? null : id);
    }
  }
  const updateTask = (source, userId, task) => withUser(source, userId, async (db, user) => {
    const old = await own(db, 'scrum_tasks', task.id, userId, true);
    version(old.version, task.version);
    if (old.column_id !== task.column_id) version(user.board_version, task.boardVersion);
    await validateTask(db, userId, task, task.id);
    const now = sqlTimestamp();
    if (old.column_id !== task.column_id) await moveRows(db, userId, task.id, task.column_id, now);
    const values = taskValues(task);
    await query(db, `UPDATE scrum_tasks SET ${taskFields.map((field) => `${field} = ?`).join(',')}, updated_at = ?, version = version + 1 WHERE id = ? AND user_id = ?`, [...Object.values(values), now, task.id, userId]);
    if (taskFields.some((field) => field !== 'column_id' && normalizedTaskValue(field, old[field]) !== normalizedTaskValue(field, values[field]))) {
      await recordTaskEvent(db, userId, 'edit', { ...old, column_id: values.column_id }, { ...old, ...values }, now);
    }
    await bump(db, user);
    return readBoard(db, user);
  });
  const moveTask = (source, userId, id, columnId, expected) => withUser(source, userId, async (db, user) => {
    await own(db, 'scrum_tasks', id, userId, true);
    version(user.board_version, expected);
    await moveRows(db, userId, id, columnId, sqlTimestamp());
    await bump(db, user);
    return readBoard(db, user);
  });
  const softDeleteTask = (source, userId, id, expected) => withUser(source, userId, async (db, user) => {
    await own(db, 'scrum_tasks', id, userId, true);
    version(user.board_version, expected);
    const now = sqlTimestamp();
    const deleted = await query(db, 'SELECT * FROM scrum_tasks WHERE user_id = ? AND (id = ? OR parent_id = ?) AND deleted_at IS NULL', [userId, id, id]);
    for (const row of deleted) await recordTaskEvent(db, userId, 'delete', row, null, now, row.id === id ? null : id);
    await query(db, 'UPDATE scrum_tasks SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE user_id = ? AND (id = ? OR parent_id = ?) AND deleted_at IS NULL', [now, now, userId, id, id]);
    await bump(db, user);
    return readBoard(db, user);
  });

  const saveBoardConfig = (source, userId, config) => withUser(source, userId, async (db, user) => {
    version(user.board_version, config.version);
    for (const name of ['columns', 'projects', 'priorities']) if (!Array.isArray(config[name])) throw fail('看板配置格式不正确。');
    if (!config.columns.length || config.columns.filter((item) => Number(item.is_todo)).length !== 1) throw fail('需要保留一个默认待办列。');
    const sets = {};
    for (const name of ['columns', 'projects', 'priorities']) {
      sets[name] = new Set();
      for (const item of config[name]) {
        if (typeof item.id !== 'string' || !item.id || item.id.length > 36 || sets[name].has(item.id) || typeof item.name !== 'string' || !item.name.trim()) throw fail('配置名称或 ID 不正确。');
        sets[name].add(item.id);
      }
    }
    for (const project of config.projects) {
      if (project.parent_id && (!sets.projects.has(project.parent_id) || config.projects.find((item) => item.id === project.parent_id)?.parent_id)) throw fail('分支必须关联当前用户的主项目。');
    }
    const tasks = await query(db, 'SELECT * FROM scrum_tasks WHERE user_id = ? AND deleted_at IS NULL', [userId]);
    for (const task of tasks) {
      if (!sets.columns.has(task.column_id) || (task.project_id && !sets.projects.has(task.project_id)) || (task.priority_id && !sets.priorities.has(task.priority_id))) throw fail('不能删除正在被任务使用的项目、列或紧急度。');
    }
    for (const [name, table, fields] of [
      ['columns', 'scrum_columns', ['name', 'color', 'position', 'is_todo']],
      ['projects', 'scrum_projects', ['name', 'parent_id']],
      ['priorities', 'scrum_priorities', ['name', 'color', 'position']],
    ]) {
      for (const [position, item] of config[name].entries()) {
        const [existing] = await query(db, `SELECT user_id FROM ${table} WHERE id = ?`, [item.id]);
        if (existing && existing.user_id !== userId) throw fail('配置 ID 已被占用。', 409, 'ID_CONFLICT');
        const values = fields.map((field) => field === 'position' ? position : field === 'is_todo' ? Number(Boolean(Number(item.is_todo))) : item[field] || null);
        if (existing) await query(db, `UPDATE ${table} SET ${fields.map((field) => `${field} = ?`).join(',')} WHERE id = ? AND user_id = ?`, [...values, item.id, userId]);
        else await insert(db, table, { id: item.id, user_id: userId, ...Object.fromEntries(fields.map((field, i) => [field, values[i]])), created_at: sqlTimestamp() });
      }
      const ids = [...sets[name]];
      await query(db, `DELETE FROM ${table} WHERE user_id = ?${ids.length ? ` AND id NOT IN (${ids.map(() => '?').join(',')})` : ''}`, [userId, ...ids]);
    }
    await bump(db, user);
    return readBoard(db, user);
  });
  const loadNote = (source, userId) => withUser(source, userId, async (db) => {
    const [row] = await query(db, 'SELECT * FROM scrum_notes WHERE id = ? AND user_id = ?', [userId, userId]);
    return row || { id: userId, user_id: userId, content: '', updated_at: null, version: 0 };
  });
  const saveNote = (source, userId, content, expected) => withUser(source, userId, async (db) => {
    const [old] = await query(db, 'SELECT version FROM scrum_notes WHERE id = ? AND user_id = ?', [userId, userId]);
    version(old?.version || 0, expected);
    const now = sqlTimestamp();
    if (old) await query(db, 'UPDATE scrum_notes SET content = ?, updated_at = ?, version = version + 1 WHERE id = ? AND user_id = ?', [content, now, userId, userId]);
    else await insert(db, 'scrum_notes', { id: userId, user_id: userId, content, updated_at: now, version: 1 });
    return { id: userId, user_id: userId, content, updated_at: new Date(now.replace(' ', 'T') + 'Z').toISOString(), version: Number(old?.version || 0) + 1 };
  });
  const importLegacy = (source, userId, input) => withUser(source, userId, async (db, user) => {
    version(user.board_version, input.version);
    const current = await readBoard(db, user);
    const notes = await query(db, 'SELECT content FROM scrum_notes WHERE user_id = ?', [userId]);
    if (current.tasks.length || current.movements.length || notes.some((note) => note.content)) throw fail('只允许导入到没有任务、历史和便签的工作空间，现有数据未改变。', 409);
    const legacy = input.board;
    if (legacy) {
      const names = { columns: 'scrum_columns', projects: 'scrum_projects', priorities: 'scrum_priorities', tasks: 'scrum_tasks', movements: 'scrum_task_movements' };
      const maps = {};
      for (const name of Object.keys(names)) {
        if (!Array.isArray(legacy[name]) || legacy[name].length > 10000) throw fail('浏览器旧数据格式不正确。');
        maps[name] = new Map();
        for (const row of legacy[name]) {
          if (!row || typeof row.id !== 'string' || maps[name].has(row.id)) throw fail('浏览器旧数据包含无效或重复 ID。');
          maps[name].set(row.id, randomUUID());
        }
      }
      if (!legacy.columns.length || legacy.columns.filter((row) => Number(row.is_todo)).length !== 1) throw fail('旧看板需要一个默认待办列。');
      const ref = (name, id) => {
        if (!id) return null;
        if (!maps[name].has(id)) throw fail('浏览器旧数据包含缺失的关联记录。');
        return maps[name].get(id);
      };
      for (const name of ['columns', 'projects', 'priorities']) await query(db, `DELETE FROM ${names[name]} WHERE user_id = ?`, [userId]);
      const now = sqlTimestamp();
      const importedTasks = [];
      for (const [name, table] of Object.entries(names)) {
        for (const [position, old] of legacy[name].entries()) {
          const row = Object.fromEntries(TABLE_DEFINITIONS[table].map((field) => [field, old[field] ?? null]));
          Object.assign(row, { id: maps[name].get(old.id), user_id: userId });
          for (const field of ['created_at', 'updated_at', 'moved_at']) if (field in row) row[field] = old[field] ? sqlTimestamp(old[field]) : now;
          for (const field of ['requested_at', 'expected_finish', 'deleted_at']) if (field in row) row[field] = old[field] ? sqlTimestamp(old[field]) : null;
          if ('version' in row) row.version = 1;
          if ('position' in row) row.position = position;
          if ('is_todo' in row) row.is_todo = Number(Boolean(Number(old.is_todo)));
          if (name === 'projects') {
            row.parent_id = ref('projects', old.parent_id);
            if (old.parent_id && legacy.projects.find((parent) => parent.id === old.parent_id)?.parent_id) throw fail('项目父子关系无效。');
          }
          if (name === 'tasks') {
            for (const [field, target] of Object.entries({ parent_id: 'tasks', project_id: 'projects', priority_id: 'priorities', column_id: 'columns' })) row[field] = ref(target, old[field]);
            importedTasks.push(row);
          }
          if (name === 'movements') {
            if (old.task_id && !maps.tasks.has(old.task_id)) maps.tasks.set(old.task_id, randomUUID());
            row.task_id = ref('tasks', old.task_id);
            // Historical columns may have been removed in the old browser board.
            row.from_column_id = maps.columns.get(old.from_column_id) || null;
            row.to_column_id = maps.columns.get(old.to_column_id) || old.to_column_id;
          }
          await insert(db, table, row);
        }
      }
      for (const row of importedTasks) await validateTask(db, userId, row, row.id);
    }
    if (typeof input.note === 'string' && input.note) {
      await query(db, 'DELETE FROM scrum_notes WHERE user_id = ?', [userId]);
      await insert(db, 'scrum_notes', { id: userId, user_id: userId, content: input.note, updated_at: sqlTimestamp(), version: 1 });
    }
    await bump(db, user);
    return readBoard(db, user);
  });
  async function openLocalWorkspace(source, selectedId) {
    if (source.type !== 'sqlite') throw fail('仅本地 SQLite 支持免登录打开。');
    await transaction(source, async () => {}, true);
    let users = await transaction(source, (db) => db.query('SELECT id, username FROM scrum_users ORDER BY created_at, id'));
    if (!users.length) {
      try {
        const user = await registerUser(source, { username: 'local', password: randomUUID() });
        users = [{ id: user.id, username: user.username }];
      } catch (error) {
        if (error.code !== 'USERNAME_EXISTS') throw error;
        users = await transaction(source, (db) => db.query('SELECT id, username FROM scrum_users ORDER BY created_at, id'));
      }
    }
    const selected = users.find((user) => user.id === selectedId) || (users.length === 1 ? users[0] : null);
    return selected ? { user: selected } : { users, requiresSelection: true };
  }
  return { registerUser, loginUser, openLocalWorkspace, loadBoard, createTask, updateTask, moveTask, softDeleteTask, saveBoardConfig, loadNote, saveNote, importLegacy, withUser, transaction, query };
};
