const path = require('node:path');

const DATA_DIR = path.resolve(process.env.SCRUM_CANVAS_DATA_DIR || path.join(__dirname, 'data'));

function sqlitePath(source) {
  const filename = source.database || 'scrum-canvas.sqlite';
  if (typeof filename !== 'string' || !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\.(sqlite|sqlite3|db)$/u.test(filename)) {
    const error = new Error('Use a SQLite filename ending in .sqlite, .sqlite3 or .db, without a directory path.');
    error.status = 400;
    throw error;
  }
  return path.join(DATA_DIR, filename);
}

module.exports = { DATA_DIR, sqlitePath };
