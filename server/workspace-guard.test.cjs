const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkWorkspace } = require('./workspace-guard.cjs');

test('existing workspaces cannot silently create or select another SQLite database', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'scrum-guard-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const source = { id: 'fixed', type: 'sqlite', database: 'board.sqlite' };
  const config = { localDatasourceId: 'fixed', datasources: [source] };
  assert.doesNotThrow(() => checkWorkspace({ datasources: [] }, source, directory));
  assert.throws(() => checkWorkspace(config, source, directory), /数据库文件缺失/);
  assert.equal(fs.existsSync(path.join(directory, source.database)), false);
  fs.writeFileSync(path.join(directory, source.database), 'existing data');
  assert.doesNotThrow(() => checkWorkspace(config, source, directory));
  assert.throws(() => checkWorkspace(config, { ...source, id: 'other', database: 'new.sqlite' }, directory), /配置缺失/);
  assert.throws(() => checkWorkspace({ datasources: [] }, source, directory), /配置缺失/);
  fs.truncateSync(path.join(directory, source.database));
  assert.throws(() => checkWorkspace(config, source, directory), /数据库文件缺失/);
  assert.throws(() => checkWorkspace(config, { ...source, database: '../outside.sqlite' }, directory), /文件名不正确/);
});
