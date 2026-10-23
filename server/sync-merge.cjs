const { OWNED_TABLES: TABLES, TABLE_DEFINITIONS } = require('./database.cjs');
const fields = (table) => TABLE_DEFINITIONS[table].filter((field) => !['user_id', 'version', 'created_at', 'updated_at', 'deleted_at'].includes(field));
const empty = () => Object.fromEntries(TABLES.map((table) => [table, Object.create(null)]));
const alive = (row) => Boolean(row && !row.deleted_at);
const equal = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const same = (table, a, b) => !alive(a) || !alive(b) ? alive(a) === alive(b) : fields(table).every((field) => equal(a[field], b[field]));
const keyFor = (table, id, field) => JSON.stringify([table, id, field]);

// Store separate observed snapshots and the last merged result: an upload only
// writes cloud, so its untouched local snapshot must not be mistaken for a new
// edit during the next download/upload.
function merge(local, remote, state, choices = {}) {
  const result = empty(), conflicts = [], automatic = [];
  function pick(conflict, fallback) {
    const choice = choices[conflict.key];
    const resolved = ['local', 'remote'].includes(choice?.side) || (conflict.editable && choice?.side === 'custom' && typeof choice.value === 'string');
    conflicts.push({ ...conflict, resolved });
    return !resolved ? fallback : choice.side === 'custom' ? choice.value : conflict[choice.side];
  }
  for (const table of TABLES) {
    const ids = new Set([...Object.keys(local[table]), ...Object.keys(remote[table]), ...Object.keys(state?.merged[table] || {})]);
    for (const id of ids) {
      const l = local[table][id] || null, r = remote[table][id] || null;
      const bl = state?.local[table][id] || null, br = state?.remote[table][id] || null, base = state?.merged[table][id] || null;
      const lc = !same(table, l, bl) || (!state && Boolean(l?.deleted_at));
      const rc = !same(table, r, br) || (!state && Boolean(r?.deleted_at));
      const label = l?.title || l?.name || r?.title || r?.name || (table === 'scrum_notes' ? '个人便签' : id);
      let row;
      if (same(table, l, r)) row = l || r;
      else if (!lc && !rc) row = base;
      else if (lc && !rc) row = l;
      else if (!lc && rc) row = r;
      else if (!alive(l) || !alive(r)) row = pick({ key: keyFor(table, id, '$row'), table, id, label, field: '$row', kind: 'delete-edit', base, local: l, remote: r }, l);
      else {
        row = { ...l };
        let combined = false;
        for (const field of fields(table).filter((field) => field !== 'id')) {
          const lf = !equal(l[field], bl?.[field]), rf = !equal(r[field], br?.[field]);
          if (equal(l[field], r[field])) row[field] = l[field];
          else if (!lf && !rf) row[field] = base?.[field] ?? null;
          else if (lf && !rf) { row[field] = l[field]; combined = true; }
          else if (!lf && rf) { row[field] = r[field]; combined = true; }
          else row[field] = pick({ key: keyFor(table, id, field), table, id, label, field, kind: 'field', base: base?.[field] ?? null, local: l[field], remote: r[field], editable: ['title', 'content', 'name', 'requester'].includes(field) }, l[field]);
        }
        if (combined) automatic.push({ table, id, label });
      }
      if (row) result[table][id] = { ...row };
    }
  }
  const relations = { scrum_tasks: { parent_id: 'scrum_tasks', project_id: 'scrum_projects', priority_id: 'scrum_priorities', column_id: 'scrum_columns' }, scrum_projects: { parent_id: 'scrum_projects' } };
  const dependencies = new Map();
  const limit = TABLES.reduce((count, table) => count + Object.keys(result[table]).length, 0) + 1;
  for (let pass = 0; pass < limit; pass++) {
    let changed = false;
    for (const [table, refs] of Object.entries(relations)) {
      for (const [id, row] of Object.entries(result[table])) {
        if (!alive(row)) continue;
        for (const [field, targetTable] of Object.entries(refs)) {
          const targetId = row[field];
          if (!targetId || alive(result[targetTable][targetId])) continue;
          const restore = [local, remote, state?.merged].map((s) => s?.[targetTable][targetId]).find(alive);
          const key = keyFor(table, id, `$reference:${field}`), side = choices[key]?.side;
          const resolved = side === 'delete' || (side === 'restore' && Boolean(restore));
          dependencies.set(key, { key, table, id, label: row.title || row.name || id, field, kind: 'reference', targetId, targetTable, targetLabel: restore?.title || restore?.name || targetId, canRestore: Boolean(restore), resolved });
          if (side === 'restore' && restore) { result[targetTable][targetId] = { ...restore }; changed = true; }
          else if (side === 'delete') {
            if (table === 'scrum_tasks') result[table][id] = { ...row, deleted_at: '1970-01-01T00:00:00.000Z' };
            else delete result[table][id];
            changed = true; break;
          }
        }
      }
    }
    if (!changed) break;
  }
  conflicts.push(...dependencies.values());
  // Multiple default columns can occur when independently initialized boards
  // meet for the first time. Choosing one never silently deletes either board.
  const columns = Object.values(result.scrum_columns).filter(alive);
  if (columns.length && columns.filter((row) => Number(row.is_todo)).length !== 1) {
    const key = 'default-column', id = choices[key]?.value, resolved = columns.some((row) => row.id === id);
    conflicts.push({ key, kind: 'default-column', label: '选择默认待办列', resolved, options: columns.map((row) => ({ id: row.id, name: row.name })) });
    if (resolved) for (const row of columns) row.is_todo = row.id === id ? 1 : 0;
  }
  const issues = [];
  if (!columns.length) issues.push('合并后至少需要一个看板列，请保留一端的列。');
  for (const [table, refs] of Object.entries(relations)) for (const row of Object.values(result[table]).filter(alive)) {
    for (const [field, target] of Object.entries(refs)) if ((field === 'column_id' && !row[field]) || (row[field] && !alive(result[target][row[field]]))) issues.push(`${row.title || row.name} 的 ${field} 关联缺失，请处理关联冲突。`);
    if (row.parent_id && (row.parent_id === row.id || result[table][row.parent_id]?.parent_id)) issues.push(`${row.title || row.name} 的父子层级无效，请调整两端数据后重新预览。`);
  }
  for (const table of TABLES) for (const row of Object.values(result[table]).filter(alive)) {
    const limits = table === 'scrum_tasks' ? { title: 240, requester: 160 } : table === 'scrum_projects' ? { name: 160 } : table === 'scrum_columns' ? { name: 100 } : table === 'scrum_priorities' ? { name: 80 } : {};
    for (const [field, max] of Object.entries(limits)) if (typeof row[field] !== 'string' || !row[field].trim() || row[field].length > max) issues.push(`${row.title || row.name || row.id} 的 ${field} 必填且最多 ${max} 字符。`);
  }
  return { merged: result, conflicts, automatic, issues: [...new Set(issues)] };
}

function changes(before, after) {
  const result = [];
  for (const table of TABLES) for (const id of new Set([...Object.keys(before[table]), ...Object.keys(after[table])])) {
    const old = before[table][id], row = after[table][id];
    if (same(table, old, row) && !(table === 'scrum_tasks' && row?.deleted_at && !old)) continue;
    result.push({ table, id, label: row?.title || row?.name || old?.title || old?.name || id, kind: !alive(row) ? 'delete' : !alive(old) ? 'add' : 'update', before: old || null, after: row || null });
  }
  return result;
}
module.exports = { TABLES, fields, empty, alive, same, merge, changes };
