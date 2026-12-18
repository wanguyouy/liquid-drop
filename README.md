# Liquid Drop

基于 Electron 的多平台内容下载与 B 站批量取关桌面工具，支持 Windows。

## 功能

- **视频下载**：自动识别 B 站、抖音（视频/图集）、微信公众号图集、支付宝生活号/视频号、Telegram 公开帖；支持选择清晰度、保存目录和一起下载封面。复制支持平台的链接后会自动填入输入框（不覆盖正在编辑或下载/解析中的内容）。
- **下载队列**：记录视频与图集下载任务，保存链接、封面和保存位置，支持点封面预览、点「重下」按原链接重新解析；Telegram 任务退出后自动恢复并支持断点续传，最多同时执行 3 个任务。
- **Telegram**：公开频道直接解析；受限内容可通过本机已登录的 Telegram Desktop 会话（MTProto）解析下载；也可离线恢复本机 Telegram Desktop 缓存。
- **B 站批量取关**：应用内登录，读取关注列表，支持保留名单、二次确认、进度日志、失败重试和风控暂停。
- **微信视频号**：通过本地代理捕获并下载视频（实验功能）。
- **微信表情包导出**：导出收藏的自定义表情，支持跳过已存在文件、断点续跑和从本地 zip 安装工具。
- **云更新**：通过公开 Gitee Release 仓库 `wdagr/liquid-drop-releases` 检查并下载新版本安装包，侧边栏「检查更新」即可。

## 运行

要求 Node.js 与 npm，安装依赖后启动：

```bash
npm install
npm start
```

## 打包

```bash
npm run pack   # 免安装目录：dist/win-unpacked
npm run dist   # NSIS 安装包
```

## 发布云更新

应用端只访问公开 Release，不内置任何令牌。发布新版本：

```bash
# 1. 修改 package.json 的 version，例如 1.0.2
npm run dist
GITEE_TOKEN=xxx npm run release:gitee
```

令牌仅从环境变量 `GITEE_TOKEN` 读取，不会写入仓库或安装包。

## 说明

- B 站高清视频需要在应用内登录。
- 视频号捕获会临时使用本地根证书和系统代理，停止捕获或退出应用后会还原；不用时可在高级工具中卸载证书。
- Telegram 私密内容解析及本地缓存恢复依赖本机已登录的 Telegram Desktop，无需重新输入账号。
- 微信表情包导出依赖运行中的微信桌面客户端。
- 请仅下载你有权访问的内容，遵守相关平台规则与法律法规。

## 主要文件

- `main.js`：Electron 主进程与 IPC
- `preload.js`：渲染进程受控接口
- `updater.js`：Gitee Release 云更新检查、下载与安装
- `scripts/release-gitee.js`：打包后发布安装包到 Gitee Release
- `renderer/`：界面与交互
- `download-queue.js`：下载队列
- `telegram-*.js`：Telegram 解析、下载与缓存恢复
- `wxv-*.js`、`wx-proxy.js`：微信视频号捕获与解密
- `emoji-export.js`：微信表情包导出
- `test/`：自动化自检
