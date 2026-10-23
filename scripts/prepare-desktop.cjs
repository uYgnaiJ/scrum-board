const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'src-tauri', 'runtime');
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Desktop packaging currently requires Windows x64.');
const [major, minor] = process.versions.node.split('.').map(Number);
if (!((major === 22 && minor >= 16) || major >= 24)) throw new Error('Node.js 22.16+ (22.x) or 24+ is required.');
// Generated output only. Never include server/data or local credentials.
fs.rmSync(output, { recursive: true, force: true });
fs.mkdirSync(output, { recursive: true });
fs.copyFileSync(process.execPath, path.join(output, 'node.exe'));
fs.copyFileSync(path.join(path.dirname(process.execPath), 'LICENSE'), path.join(output, 'NODE-LICENSE'));
fs.cpSync(path.join(root, 'dist'), path.join(output, 'dist'), { recursive: true });
fs.mkdirSync(path.join(output, 'server'));
for (const name of fs.readdirSync(path.join(root, 'server'))) {
  if (name.endsWith('.cjs') && !name.endsWith('.test.cjs')) fs.copyFileSync(path.join(root, 'server', name), path.join(output, 'server', name));
}
const copied = new Set();
function copyPackage(name, from, optional = false) {
  const search = createRequire(path.join(from, 'package.json')).resolve.paths(name) || [];
  const directory = search.map((base) => path.join(base, name)).find((candidate) => fs.existsSync(path.join(candidate, 'package.json')));
  if (!directory) { if (optional) return; throw new Error(`Cannot locate package ${name}`); }
  const pkg = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  if (copied.has(directory)) return;
  copied.add(directory);
  const relative = path.relative(path.join(root, 'node_modules'), directory);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Dependencies must be installed inside this project.');
  fs.cpSync(directory, path.join(output, 'node_modules', relative), { recursive: true, filter: (file) => file === directory || path.basename(file) !== 'node_modules' });
  for (const dependency of Object.keys(pkg.dependencies || {})) copyPackage(dependency, directory);
  for (const dependency of Object.keys(pkg.optionalDependencies || {})) copyPackage(dependency, directory, true);
}
for (const name of ['express', 'mysql2', 'pg']) copyPackage(name, root);
console.log(`Desktop runtime prepared: Node ${process.versions.node}, ${copied.size} backend packages.`);
