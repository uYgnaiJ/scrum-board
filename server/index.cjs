const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const database = require('./database.cjs');
const sync = require('./sync.cjs');
const backup = require('./backup.cjs');
const restore = require('./restore.cjs');
const { DATA_DIR } = require('./storage.cjs');
const { checkWorkspace } = require('./workspace-guard.cjs');

const app = express();
const PORT = Number(process.env.SCRUM_CANVAS_PORT || 4173);
const HOST = process.env.SCRUM_CANVAS_HOST || '127.0.0.1';
const DESKTOP = process.env.SCRUM_CANVAS_DESKTOP === '1';
let closeDesktop;
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

app.use(express.json({ limit: '1mb' }));

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { activeDatasourceId: null, datasources: [] };
    throw error;
  }
}

function saveConfig(config) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const temporary = `${CONFIG_PATH}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(config, null, 2));
    fs.renameSync(temporary, CONFIG_PATH);
  } finally { fs.rmSync(temporary, { force: true }); }
  return config;
}

function publicConfig(config) {
  return {
    ...config,
    // This app is bound to localhost and the configuration screen explicitly
    // supports viewing/editing saved credentials.
    datasources: config.datasources.map((source) => ({ ...source, hasSavedPassword: Boolean(source.password) })),
  };
}

function resolveSource(id, draft) {
  const config = loadConfig();
  if (draft) {
    const stored = config.datasources.find((item) => item.id === draft.id);
    return { ...stored, ...draft, password: draft.password || stored?.password || '' };
  }
  const source = config.datasources.find((item) => item.id === (id || config.activeDatasourceId));
  if (!source) {
    const error = new Error('No data source is selected. Add one in Configuration.');
    error.status = 409;
    throw error;
  }
  return source;
}

function requestSource(req) {
  const id = req.get('X-Datasource-Id');
  if (!id) throw Object.assign(new Error('请选择数据源。'), { status: 400 });
  const source = resolveSource(id);
  if (source.type !== 'sqlite' || id !== loadConfig().localDatasourceId) throw Object.assign(new Error('看板仅使用固定的本地 SQLite。'), { status: 409 });
  return source;
}
function requestUser(req) { return req.get('X-User-Id'); }
function route(handler) {
  return async (req, res, next) => {
    try { await handler(req, res); } catch (error) { next(error); }
  };
}

app.get('/api/health', (_req, res) => res.json({ ok: true }));
if (DESKTOP) app.post('/api/desktop/close', (req, res) => {
  if (req.get('X-Scrum-Desktop') !== '1') return res.sendStatus(403);
  res.json({ ok: true });
  closeDesktop?.();
});
app.get('/api/config', (_req, res) => res.json(publicConfig(loadConfig())));

app.post('/api/local/open', route(async (req, res) => {
  const source = requestSource(req);
  if (source.localUserId && req.body?.userId && source.localUserId !== req.body.userId) throw Object.assign(new Error('本地工作空间已固定，不支持切换。'), { status: 409 });
  const result = await database.openLocalWorkspace(source, source.localUserId || req.body?.userId);
  if (result.user) {
    const config = loadConfig();
    config.datasources.find((item) => item.id === source.id).localUserId = result.user.id;
    config.activeDatasourceId = source.id;
    saveConfig(config);
    res.json({ ...result, config: publicConfig(config) });
  } else res.json(result);
}));

app.post('/api/datasources/import-cloud', route(async (req, res) => {
  throw Object.assign(new Error('本地 SQLite 已固定，不再创建或切换本地库。'), { status: 409 });
}));

app.post('/api/datasources/test', route(async (req, res) => {
  const source = resolveSource(null, req.body);
  if (!['mysql', 'postgres'].includes(source.type)) throw Object.assign(new Error('这里只能配置云端备份数据库。'), { status: 400 });
  const db = await database.connect(source);
  try {
    const inspection = await database.inspectSchema(db, source);
    res.json({ ok: true, inspection });
  } finally { await db.close(); }
}));

app.post('/api/datasources', route(async (req, res) => {
  const source = resolveSource(null, { ...req.body, id: req.body.id || crypto.randomUUID() });
  if (!['mysql', 'postgres'].includes(source.type)) throw Object.assign(new Error('本地 SQLite 不允许添加或切换。'), { status: 409 });
  const inspection = { valid: true };
  const config = loadConfig();
  if (source.id === config.localDatasourceId) throw Object.assign(new Error('不能替换本地数据源。'), { status: 409 });
  const existing = config.datasources.findIndex((item) => item.id === source.id);
  if (existing >= 0) config.datasources[existing] = source;
  else config.datasources.push(source);
  saveConfig(config);
  res.json({ config: publicConfig(config), inspection, sourceId: source.id });
}));

app.post('/api/datasources/:id/connect', route(async (req, res) => {
  throw Object.assign(new Error('本地 SQLite 已固定，云端仅用于备份。'), { status: 409 });
}));

app.use('/api', (req, res, next) => {
  const mutation = req.method !== 'GET' && /^\/(tasks(?:\/|$)|note$|board-config$|import-legacy$)/.test(req.path);
  if (mutation) res.on('finish', () => { if (res.statusCode < 300) backups.dirty(); });
  next();
});
app.post('/api/users/register', route(async (req, res) => res.status(201).json(await database.registerUser(requestSource(req), req.body))));
app.post('/api/users/login', route(async (req, res) => res.json(await database.loginUser(requestSource(req), req.body))));
app.get('/api/board', route(async (req, res) => res.json(await database.loadBoard(requestSource(req), requestUser(req)))));
app.post('/api/import-legacy', route(async (req, res) => res.json(await database.importLegacy(requestSource(req), requestUser(req), req.body))));
app.put('/api/board-config', route(async (req, res) => res.json(await database.saveBoardConfig(requestSource(req), requestUser(req), req.body))));
app.get('/api/note', route(async (req, res) => res.json(await database.loadNote(requestSource(req), requestUser(req)))));
app.put('/api/note', route(async (req, res) => res.json(await database.saveNote(requestSource(req), requestUser(req), String(req.body.content || ''), req.body.version))));
app.post('/api/tasks', route(async (req, res) => res.status(201).json(await database.createTask(requestSource(req), requestUser(req), req.body))));
app.put('/api/tasks/:id', route(async (req, res) => res.json(await database.updateTask(requestSource(req), requestUser(req), { ...req.body, id: req.params.id }))));
app.post('/api/tasks/:id/move', route(async (req, res) => res.json(await database.moveTask(requestSource(req), requestUser(req), req.params.id, req.body.columnId, req.body.boardVersion))));
app.delete('/api/tasks/:id', route(async (req, res) => res.json(await database.softDeleteTask(requestSource(req), requestUser(req), req.params.id, req.body.boardVersion))));

function cloudSource(id) {
  const source = resolveSource(id);
  if (!id || !['mysql', 'postgres'].includes(source.type)) throw Object.assign(new Error('请选择 MySQL 或 PostgreSQL 云数据源。'), { status: 400 });
  return source;
}
app.get('/api/sync/links', route(async (req, res) => res.json(await sync.links(requestSource(req), requestUser(req)))));
app.post('/api/sync/links', route(async (req, res) => {
  if (req.body.allowCloudPreparation !== true) throw Object.assign(new Error('请确认云端账号准备操作。'), { status: 400 });
  res.json(await sync.link(requestSource(req), requestUser(req), cloudSource(req.body.cloudSourceId), req.body.credentials, req.body.createAccount === true));
}));
app.post(['/api/sync/preview', '/api/sync/resolve', '/api/sync/cancel', '/api/sync/apply'], (_req, res) => res.status(409).json({ error: '云端仅做备份，不再进行双向同步。' }));
const backups = backup.createScheduler({
  read: () => loadConfig().backup || { mode: 'manual', minutes: 5, pending: true },
  save: (state) => { const config = loadConfig(); config.backup = state; saveConfig(config); },
  perform: async (state) => backup.upload(await backupOptions(state.linkId)),
});
async function backupOptions(linkId) {
  const config = loadConfig(), source = resolveSource(config.localDatasourceId);
  if (!source.localUserId) throw Object.assign(new Error('请先打开本地工作空间。'), { status: 409 });
  const binding = await sync.getLink(source, source.localUserId, linkId);
  return { source, userId: source.localUserId, cloud: cloudSource(binding.cloudSourceId), linkId, deviceId: config.deviceId };
}
app.get('/api/backup', (_req, res) => res.json(backups.status()));
app.put('/api/backup', route(async (req, res) => {
  const { mode, minutes, linkId } = req.body;
  if (!['manual', 'change', 'interval', 'close'].includes(mode) || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw Object.assign(new Error('请选择有效策略及 1–1440 分钟间隔。'), { status: 400 });
  if (linkId) await backupOptions(linkId);
  else if (mode !== 'manual') throw Object.assign(new Error('自动备份前请先关联云端账号。'), { status: 400 });
  const config = loadConfig();
  config.backup = { ...config.backup, mode, minutes, linkId, pending: true, lastAttempt: Date.now(), error: '' };
  saveConfig(config); res.json(backups.status());
}));
app.post('/api/backup/run', route(async (_req, res) => res.json(await backups.run())));
app.post('/api/backup/flush', route(async (_req, res) => res.json(await backups.flush())));
app.post('/api/backup/closing', route(async (_req, res) => { await backups.closing(); res.json({ ok: true }); }));
app.get('/api/backup/snapshots', route(async (_req, res) => res.json(await backup.list(await backupOptions(loadConfig().backup?.linkId)))));
app.post('/api/backup/restore/preview', route(async (req, res) => {
  res.json(await restore.preview(await backupOptions(loadConfig().backup?.linkId), req.body));
}));
app.post('/api/backup/restore/apply', route(async (req, res) => {
  if (req.body.confirm !== true) throw Object.assign(new Error('请确认恢复操作。'), { status: 400 });
  const result = await backups.exclusive(async () => {
    const restored = await restore.apply(await backupOptions(loadConfig().backup?.linkId), req.body.token);
    backups.dirty();
    return restored;
  });
  res.json(result);
}));
app.get('/api/backup/snapshots/:id', route(async (req, res) => {
  const data = await backup.download(await backupOptions(loadConfig().backup?.linkId), req.params.id);
  res.setHeader('Content-Disposition', 'attachment; filename="scrum-backup.json"'); res.json(data);
}));

const dist = path.join(__dirname, '..', 'dist');
app.use(express.static(dist, {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
  },
}));
app.get('*path', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(dist, 'index.html'));
});

app.use((error, _req, res, _next) => {
  if (!error.status || error.status >= 500) console.error(error);
  res.status(error.status || 500).json({ error: error.message || 'Unexpected error', code: error.code || 'SERVER_ERROR' });
});

async function start() {
  const config = loadConfig();
  const locals = config.datasources.filter((source) => source.type === 'sqlite');
  const source = locals.find((item) => item.id === config.localDatasourceId)
    || locals.find((item) => item.id === config.activeDatasourceId)
    || locals.find((item) => item.database.startsWith('cloud-import-')) || locals[0]
    || { id: crypto.randomUUID(), name: '本地工作空间', type: 'sqlite', database: 'scrum-canvas.sqlite' };
  checkWorkspace(config, source, DATA_DIR);
  await database.ensureSchema(source);
  if (!config.localDatasourceId && locals.length > 1) fs.writeFileSync(path.join(DATA_DIR, `config-before-single-local-${crypto.randomUUID()}.json`), JSON.stringify(config, null, 2), { flag: 'wx' });
  config.datasources = [source, ...config.datasources.filter((item) => item.type !== 'sqlite')];
  config.localDatasourceId = source.id; config.activeDatasourceId = source.id;
  config.deviceId ||= crypto.randomUUID();
  config.backup ||= { mode: 'manual', minutes: 5, pending: true, revision: 0 };
  config.backup.pending = true;
  saveConfig(config);
  const timer = setInterval(() => backups.tick().catch(console.error), 1000); timer.unref();
  const server = app.listen(PORT, HOST, () => {
    console.log(`Scrum Canvas is ready at http://${HOST}:${server.address().port}`);
    if (DESKTOP) console.log(`SCRUM_DESKTOP_READY=${server.address().port}`);
  });
  let stopping = false;
  const shutdown = () => {
    if (stopping) return; stopping = true;
    clearInterval(timer); backups.stop();
    if (DESKTOP) setTimeout(() => process.exit(1), 30000).unref();
    server.close(async () => {
      try { await backups.closing(); } catch (error) { console.error('关闭时备份失败，已保留待备份状态：', error.message); }
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
  if (DESKTOP) {
    closeDesktop = shutdown;
    const input = require('node:readline').createInterface({ input: process.stdin });
    input.on('line', (line) => { if (line === 'shutdown') shutdown(); });
    input.on('close', shutdown);
  }
}

start().catch((error) => {
  console.error('Unable to start Scrum Canvas:', error);
  process.exitCode = 1;
});
