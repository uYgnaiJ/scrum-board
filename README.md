# Scrum Canvas

一款个人工作辅助看板，支持任务、项目与分支、便签和历史记录，数据保存在本地 SQLite，可备份到云端数据库。

## 桌面版

在本仓库的 **Releases** 页面下载 Windows 安装包，安装后打开即可使用。

## 网页版

安装 Node.js 22.16+（22.x）或 24+，下载源码，在项目目录执行：

```bash
npm ci
npm start
```

浏览器打开 http://127.0.0.1:4173。使用期间保持终端运行。

Windows 首次构建完成后，也可双击 `start.bat` 启动。

macOS / Linux 可直接运行 `sh start.sh`，自动安装缺失依赖、构建并启动。
