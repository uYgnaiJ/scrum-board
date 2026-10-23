const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const portable = path.join(root, '.desktop-build', 'msvc');
const environment = { ...process.env };
const manifest = path.join(portable, 'env.json');
if (fs.existsSync(manifest)) {
  const spec = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const resolve = (value) => path.isAbsolute(value) ? value : path.join(portable, value);
  for (const name of ['PATH', 'INCLUDE', 'LIB', 'LIBPATH']) {
    const inherited = Object.keys(environment).find((key) => key.toUpperCase() === name);
    const previous = inherited ? environment[inherited] : '';
    if (inherited) delete environment[inherited];
    environment[name] = [...(spec[name] || []).map(resolve), previous].filter(Boolean).join(path.delimiter);
  }
  for (const name of ['VSCMD_ARG_HOST_ARCH', 'VSCMD_ARG_TGT_ARCH', 'VCToolsVersion', 'VCToolsInstallDir', 'WindowsSDKVersion', 'WindowsSDKDir', 'VCINSTALLDIR', 'CC', 'CXX', 'AR']) {
    if (spec[name]) environment[name] = Array.isArray(spec[name]) ? spec[name].join(' ') : spec[name];
  }
  console.log('Using project-local portable MSVC / Windows SDK.');
}
const cli = require.resolve('@tauri-apps/cli/tauri.js');
const child = spawn(process.execPath, [cli, ...process.argv.slice(2)], {
  cwd: root, env: environment, stdio: 'inherit', windowsHide: true,
});
child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
child.on('exit', (code) => { process.exitCode = code ?? 1; });
