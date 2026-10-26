const fs = require('node:fs');
const path = require('node:path');

function checkWorkspace(config, source, directory) {
  if (config.localDatasourceId && source.id !== config.localDatasourceId) {
    throw new Error('固定的本地数据库配置缺失，已停止启动，请恢复原配置。');
  }
  const filename = source.database;
  if (typeof filename !== 'string' || path.basename(filename) !== filename || !/\.(sqlite|sqlite3|db)$/i.test(filename)) {
    throw new Error('本地数据库文件名不正确，已停止启动。');
  }
  const target = path.join(directory, filename);
  const registered = config.datasources?.some((item) => item.type === 'sqlite' && item.id === source.id);
  if (registered && (!fs.existsSync(target) || fs.statSync(target).size === 0)) {
    throw new Error('原本地数据库文件缺失或为空，已停止启动以避免创建空看板。请恢复原数据库文件。');
  }
  if (!registered && fs.existsSync(directory) && fs.readdirSync(directory).some((name) => /\.(sqlite|sqlite3|db)(-wal|-shm)?$/i.test(name))) {
    throw new Error('发现已有本地数据库但配置缺失，已停止启动，请恢复原 config.json。');
  }
}

module.exports = { checkWorkspace };
