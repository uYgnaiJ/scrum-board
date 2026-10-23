#!/bin/sh
set -eu

# Run from the project directory, even when invoked from elsewhere.
cd -- "$(dirname -- "$0")"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  printf '%s\n' '请先安装 Node.js 22.16+（22.x）或 24+（包含 npm）。' >&2
  exit 1
fi

if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit((major === 22 && minor >= 16) || major >= 24 ? 0 : 1)'; then
  printf '%s\n' 'Node.js 版本不支持，请使用 22.16+（22.x）或 24+。' >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  npm ci
fi

npm run build
exec node server/index.cjs
