# 云盘直下盒 · CloudPan Direct

> 多网盘扫码取 Cookie · 分享目录浏览 · 自动带请求头多线程高速下载（Windows 单文件 `.exe` / 零外部依赖）

![License](https://img.shields.io/badge/license-MIT-ff3b00?style=flat-square)
![Node](https://img.shields.io/badge/node-%3E%3D20-161616?style=flat-square)
![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-161616?style=flat-square)

## 核心特性

1. **全自动扫码取 Cookie / Token（支持独立页面 `/cookie` 与终端 CLI）**
   - 覆盖 **9 家扫码登录**：百度（BDUSS / STOKEN）、阿里云盘、夸克、UC、移动云盘、天翼云盘、光鸭、123 云盘、迅雷
   - 覆盖 **小飞机**官方接口账密换取令牌（不保存密码）
   - 凭证直连各网盘官方接口获取，仅落盘于本机 `%LOCALAPPDATA%\CloudPan-Direct\data\creds.json`，不经过任何第三方服务器
   - 自动处理夸克 / UC `__puus` 轮换与阿里 / 迅雷刷新令牌续期；支持一键复制、导出 `JSON` / `.env` / `TXT` 以及一键导入 `ym-pan` 网页版脚本

2. **网盘分享解析与目录浏览**
   - 粘贴整段分享文案自动识别网盘类型与提取码（支持 `Ctrl+K` 快捷聚焦）
   - 支持逐层点击进入子文件夹、面包屑跳转与返回上级
   - 支持单文件直下、勾选批量下载、单夹下载以及**整夹递归下载**（自动保留原目录结构）

3. **Turbo v2 内置多线程高速下载引擎**
   - 自动注入各网盘必需的 `Cookie` / `User-Agent` / `Referer` 请求头（解决浏览器直点 403 拒下问题）
   - **原生独立 TCP 套接字**（绕开连接池复用与 HTTP/2 流争抢）+ **DNS 多 CDN 边缘节点 IP 轮询**
   - **2 / 4 / 8 MB 动态滑窗分片队列**（顺序写入避免 NTFS 大文件零填充卡顿、吃满起步突发带宽）+ **512 KB 写盘缓冲**
   - 支持 **8–64 线程**（默认 24 线程）、断点续传、失败自动重新取链、卡死连接回收、遇到网盘 `HTTP 429/503` 自动平滑降并发防断连
   - 下载完成一键调用资源管理器高亮定位本地文件

4. **真正单文件 `.exe` 绿色分发**
   - 内嵌全部前端资源、核心协议脚本与压缩后的 Node.js 运行时，**可单独拷贝到任意 Windows 10/11 电脑（即使未安装 Node.js）直接双击运行**
   - 无黑框，独立深色桌面窗口打开，常驻 Windows 系统托盘（支持右键切换独立扫码窗口、打开下载目录、重启或退出）

## 快速开始

### 方式一：直接下载单文件版（推荐）
前往本仓库 [**Releases**](../../releases) 下载最新 **`云盘直下盒.exe`**，双击即可运行：
- 双击默认打开完整工作台；右键托盘图标可随时打开「独立扫码取 Cookie 窗口」
- 快捷方式附加 `--cookie` 参数可直进独立扫码页；附加 `--silent` 可静默启动到托盘

### 方式二：源码运行（需 Node.js 20+）
```bash
# 启动主工作台（默认 http://127.0.0.1:3721/）
node server.mjs

# 启动独立扫码取 Cookie 网页
node server.mjs --page=cookie

# 纯命令行扫码取 Cookie（支持指定网盘，如 node core/qr-cli.mjs quark）
node core/qr-cli.mjs
```

### 从源码自行打包单文件 `.exe`（Windows）
无需安装 npm 依赖，利用系统自带 .NET Framework 编译器即可秒级打包：
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native/build.ps1
```

## 项目结构

```text
cloudpan-direct/
├── server.mjs               # 本地 HTTP / SSE 服务与全部 API（仅监听 127.0.0.1）
├── core/
│   ├── downloader.mjs       # Turbo v2 多线程滑窗下载引擎（独立 TCP + 多 IP 轮询 + 自动降并发）
│   ├── store.mjs            # 本地凭证/配置/历史原子存储与多格式导出
│   ├── upstream-bridge.mjs  # 上游官方协议桥接与令牌自动续期回写
│   ├── meta.mjs             # 11 家网盘元数据与提取码识别
│   ├── qrcode.mjs           # 离线二维码渲染封装
│   └── qr-cli.mjs           # 独立命令行扫码取 Cookie 工具
├── upstream/
│   ├── qrlogin.js           # 各网盘官方扫码登录协议（MIT，来自 YiMing918/ym-pan）
│   └── parse.js             # 各网盘分享解析与直链获取协议（MIT，来自 YiMing918/ym-pan）
├── public/                  # 深色蓝图风格前端界面（主工作台 + 独立 /cookie 页 + 离线图标/二维码库）
└── native/
    ├── TrayLauncher.cs      # Windows 托盘宿主持久化与单文件资源释放（Win32 Job Object）
    └── build.ps1            # 一键生成图标并打包单文件 云盘直下盒.exe
```

## 致谢与声明

- 网盘登录与分享解析协议模块基于开源项目 [YiMing918/ym-pan](https://github.com/YiMing918/ym-pan)（MIT License）。
- 本工具仅调用用户本人账号的官方网盘接口进行学习与个人文件管理，所有凭证仅保存在用户本机，严禁用于任何违规用途。
