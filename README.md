# Gemini-to-Gemini

> [!WARNING]
> **免责声明**：本项目仅供个人学习、技术研究与自托管折腾交流使用。**不能保证项目在实际使用中不出问题，也不能保证所登录的 Google 账号不会因为违反 Google 使用条例而导致 AI 功能受限或被封禁。** 请谨慎评估风险后再使用，因使用本项目引发的任何账号封禁、数据异常或其他后果均由使用者自行承担。

> **1:1 复刻 Google Gemini 官方网页版体验的自托管多用户代理与账号管理平台**  
> 基于真实浏览器自动化操控（支持 **Linux 原生桌面 Google Chrome + X11 真实输入** 与 **Windows / Linux Playwright Chromium**），内置多槽位账号池、跨用户会话强隔离、后台可视化远程登录、零媒体落盘流式中转、可选本地纯文本缓存加速，以及支持微信/相册直接分享的原生 Android 客户端。

<p align="center">
  <img src="./docs/assets/preview-home.jpg" alt="Gemini-to-Gemini 界面预览" width="100%" />
</p>

---

## 目录

1. [项目简介与适用范围](#1-项目简介与适用范围)
2. [账户管理机制的特点与优势](#2-账户管理机制的特点与优势)
3. [架构与核心特性一览](#3-架构与核心特性一览)
4. [环境要求与前置依赖](#4-环境要求与前置依赖)
5. [Windows 部署与使用指南（完整命令）](#5-windows-部署与使用指南完整命令)
6. [Linux（Ubuntu / Debian）部署与使用指南（完整命令）](#6-linuxubuntu--debian部署与使用指南完整命令)
7. [Android 客户端与系统直接分享指南](#7-android-客户端与系统直接分享指南)
8. [首次启动与 Web 管理后台使用说明](#8-首次启动与-web-管理后台使用说明)
9. [环境变量完整参考](#9-环境变量完整参考)
10. [反向代理与内网穿透建议](#10-反向代理与内网穿透建议)
11. [自动化测试与本地开发](#11-自动化测试与本地开发)
12. [常见问题排查（FAQ）](#12-常见问题排查faq)
13. [安全、隐私与合规声明](#13-安全隐私与合规声明)
14. [友情链接](#14-友情链接)

---

## 1. 项目简介与适用范围

### 1.1 项目定位

**Gemini-to-Gemini** 是一个运行在你自己的电脑或服务器上的自托管 Web 平台。后端通过真实操控桌面 Chrome / Chromium 访问官方 `https://gemini.google.com`，前端以 **1:1 还原 Google Gemini 官方桌面端与移动端 UI** 的方式向终端用户提供服务，所有请求与大文件均由服务端统一中转，终端浏览器无需直接连接 Google，也不需要暴露 Google 账号密码或 Cookie。

### 1.2 支持的核心功能

- **完整对话体验（Chat）**：流式输出、Markdown / 代码高亮 / KaTeX 数学公式渲染、思考过程（Thinking）展开、多草稿切换、编辑重试、联网搜索引用卡片、自定义模型切换（Auto / Hydrogen / Neon / Carbon 等，按实际账号订阅自动识别）。
- **图像创作（Create images / Nano Banana）**：同时支持左侧「图像创作」入口（官方风格模板 + 比例 `1:1` / `9:16` / `3:4` / `4:3` / `16:9` + `Image` / `GIF` 格式，提交后直入对话页呈现）以及对话内开启「生成图像」工具出图、以图改图（Remix）与原图无损流式下载。
- **远程任务接管（Task / Computer Use）**：支持在侧栏实时观看和接管 Gemini 远程浏览器任务执行画面。
- **工作区全模块**：Canvas 交互式分屏编辑与预览、我的内容（Library 媒体库）、定时任务（Scheduled）、每日简报（Daily brief）、Gems 助手管理、已保存信息（Saved Info）、扩展与笔记本（Notebooks）、临时对话（Temporary Chat）。
- **桌面端 & 移动端自适应 UI**：完整适配 `1280px+` 桌面宽屏与 `390px` 手机竖屏，支持浅色 / 深色 / 跟随系统三态主题。

### 1.3 适用范围

| 场景类型 | 适用说明 |
| :--- | :--- |
| **个人多设备统一访问** | 将平台部署在家中主机、NAS、内网 Ubuntu 服务器或云服务器上，手机 / 平板 / 办公电脑通过浏览器随时打开即可秒连自己的 Gemini 账号，无需每台设备单独折腾环境或重复登录 Google。 |
| **家庭 / 小型团队共享订阅** | 将 1 个或多个 Gemini Pro / Ultra 账号集中托管在服务端槽位中，为每位成员分配独立的平台账号密码，共享能力的同时彼此聊天记录严格隔离。 |
| **内网服务器 + 内网穿透部署** | 把重性能消耗（Chrome 渲染、模型流式解析、文本历史同步）放在内网高性能主机上完成，前端与离线大文件通过服务端流式中转下载，公网侧仅需极低负载穿透入口。 |
| **无直连 Google 的终端设备访问** | 终端浏览器只访问你自己的服务地址，全部媒体（图片、音视频、PDF/压缩包等）经由服务端短期加密令牌流式代理，前端零直连 Google 域名。 |

> **边界提示**：本项目面向个人学习、研究与小规模自托管协作场景，不提供、也不鼓励将其用于大规模商业转售、自动化滥刷或违反上游服务条款的用途。

---

## 2. 账户管理机制的特点与优势

与传统的「手动抓 Cookie 脚本」或「反向代理整站」方案相比，本项目内置了一套面向自托管场景设计的 **多槽位（Slot Pool）+ 独立平台用户体系**：

### 2.1 多槽位池化管理与按用户精准绑定

- **账号与用户解耦**：管理员可在后台创建任意数量的 **Google 账号槽位（Gemini Slot）**，每个槽位拥有独立的浏览器持久化目录 `data/slots/<slotId>/profile/`、独立登录态、独立启停开关与独立代理配置。
- **灵活绑定策略**：既可以让多名平台用户共用同一个 Gemini Ultra/Pro 槽位，也可以为特定成员 1:1 绑定专属槽位；支持随时在线切换用户绑定的槽位或禁用账号，无需重启服务。

### 2.2 跨用户会话强隔离（零串台）

- **数据库级所有权隔离**：在 `control.db` 中维护轻量级 `user_conversations(slot_id, cid, user_id)` 归属表。即使多个平台用户共享同一个 Google 账号槽位，A 用户也**只能看到和访问自己创建的对话**，直接拼接 B 用户的 `cid` 访问或操作会被后端直接拦截返回 `403 Forbidden`。
- **流式传输三元组守卫**：每一条 SSE 流式帧都携带并校验 `{ userId, cid, requestId }` 三元组，彻底杜绝高并发切换会话时的回复串台。
- **平台认证安全**：平台用户密码使用 Node.js 原生 `crypto.scryptSync` 加随机盐哈希存储 + `crypto.timingSafeEqual` 恒定时间比对；内置登录失败速率限制、HttpOnly 会话 Cookie 与首次启动自动生成高强度随机管理员密码机制。

### 2.3 后台可视化远程登录向导（零手动导 Cookie）

- **告别繁琐抓包**：无需安装浏览器插件，也不需要手动复制 `__Secure-1PSID` 等敏感 Cookie；管理员只需在 Web 管理后台点击槽位的「远程登录」，即可在弹窗中看到服务端真实浏览器画面，直接输入 Google 账号密码、完成短信 / 认证器 2FA 或 Passkey 验证。
- **原子排空与热切换**：触发重新登录时，后端自动执行「锁定槽位 → 拒绝新请求 → 排空活跃流 → 释放旧浏览器锁 → 启动隔离登录会话 → 登录成功后热恢复槽位」的完整原子流程，不产生僵尸进程或 Profile 文件锁冲突。

### 2.4 原生浏览器引擎 + 单槽位多标签并发（免排队）

- **真实操控而非脆弱逆向**：通过真实浏览器会话操作官方页面；在 Linux 生产环境下支持 **`CHROME_NATIVE_X11=1`** 模式，直接启动官方桌面版 `google-chrome-stable` 配合 Xvfb 虚拟显示与 `xdotool` / `xclip` 真实键鼠输入，**零 JS 原型篡改**，兼容 `Auto / Hydrogen / Neon / Carbon` 与图像创作全功能一次直出。
- **原生浏览器引擎 + 单槽位多标签并发（免排队）**：单槽位默认维护最多 **6 个并发页面（`SLOT_MAX_CONCURRENT_TABS=6`）**，多名用户同时发送消息或生图时并行处理，无需互相排队等待。
- **任务发布即常驻服务端，关闭浏览器绝不中断**：提交 Chat / Task / 图像创作后左侧栏即时显示新会话与实时进度转圈，且任务与客户端连接完全解耦——即使立即关闭或刷新浏览器，服务端仍完整跑完并持久化结果，重新打开页面即可自动重连续收或查看完整答复。

### 2.5 零业务媒体落盘 + 可选本地纯文本缓存加速

- **大文件与媒体零落盘**：用户上传的图片/文件与 Gemini 生成的高清图片/音视频/附件均在内存中以流式通道直传或中转，服务端采用 **AES-256-GCM 加密 + 短期过期** 的 `/api/gemini/media/:token` 令牌进行权限与用户绑定校验，**不在硬盘残留任何图片、视频或附件**。
- **可选纯文本秒开缓存（`LOCAL_TEXT_CACHE=1`）**：开启后服务端在后台定期增量同步会话标题与纯文本记录，将访问链路从 `Gemini → 服务端 → 用户` 变为 `Gemini ⇄ 服务端（后台同步）` + `服务端 → 用户（秒开读取）`，大幅降低每次打开历史对话的等待时间，而图片与大文件仍严格走服务端中转流式下载。

### 2.6 网络默认直连 + 后台随时热配代理

- **零侵入默认配置**：项目默认**不包含任何写死的代理 IP 或端口**，未配置代理时默认使用 **`direct`（宿主机原始网络环境）**，如果你的服务器/电脑本身就可以直接访问 Google，开箱即用。
- **全局与单槽位代理热切换**：若宿主机需要通过代理访问 Google，可在管理控制台随时配置 `http://`、`https://` 或 `socks5h://` 代理（支持带用户名/密码鉴权，界面自动脱敏隐藏密码），支持一键探测连通性与延迟，并可为单个槽位单独覆盖代理地址。

---

## 3. 架构与核心特性一览

```text
终端浏览器（PC / 手机，零直连 Google）
   │  HTTPS / SSE / 流式上传下载（仅访问你自己的服务地址）
   ▼
Gemini-to-Gemini Node.js 服务端（Express + node:sqlite，默认监听 :18848）
   ├── 认证与权限控制（Admin / User 角色、Session Cookie、限流）
   ├── 跨用户会话隔离层（user_conversations 归属表 + SSE 三元组守卫）
   ├── 媒体与上传流式中转层（零媒体落盘 + AES-256-GCM 签名 /api/gemini/media/:token）
   ├── 可选本地纯文本缓存层（LOCAL_TEXT_CACHE=1，后台定时同步会话文本）
   └── 多槽位浏览器引擎池（SlotPool）
        ├── 模式 A（跨平台默认）：Playwright Chromium（Windows / Linux 开箱即用）
        └── 模式 B（Linux 生产推荐）：原生 google-chrome-stable + Xvfb(:77) + xdotool/xclip
             │  直连宿主机原始网络（默认 direct）或用户热配 HTTP/HTTPS/SOCKS5h 代理
             ▼
        Google Gemini 官方网页端（https://gemini.google.com）
```

### 目录结构说明

```text
gemini-to-gemini/
├── package.json                  # 根目录快捷脚本（安装、构建、启动、测试）
├── .env.example                  # 环境变量配置模板（默认全部空值/直连）
├── .gitignore                    # 严格忽略 data/、*.db、.env、profile/ 等敏感运行文件
├── deploy/
│   └── systemd/                  # Linux systemd 服务配置模板（Xvfb + 主服务）
├── docs/
│   └── assets/                   # README 展示截图资源
├── android/                      # 原生 Android 客户端源码（支持微信/相册直接分享到 Gemini）
├── server/
│   ├── package.json              # 后端依赖（Express / Playwright / Proxy Agents / Undici）
│   ├── src/                      # 后端核心源码（SlotPool、流式解析、媒体中转、管理路由等）
│   └── test/                     # 后端单元测试（node:test，98 项用例）
└── web/
    ├── package.json              # 前端依赖（Vite / Marked / KaTeX / Highlight.js / DOMPurify）
    ├── src/                      # 前端 1:1 官网 UI 与状态机源码
    └── test/                     # 前端单元测试（node:test，73 项用例）
```

---

## 4. 环境要求与前置依赖

### 4.1 硬件建议

- **最低配置**：2 核 CPU / 2 GB 内存（2 GB 内存建议开启 `SHARED_BROWSER=1` 低内存共享浏览器模式）/ 5 GB 可用磁盘空间。
- **推荐配置**：4 核 CPU / 4~8 GB 内存（支持原生多标签并发与顺畅生图）/ 10 GB+ 可用磁盘空间。

### 4.2 软件依赖清单

| 依赖项 | 最低版本要求 | 必需性 | 说明 |
| :--- | :--- | :--- | :--- |
| **Node.js** | **>= 22.12.0**（推荐 22 LTS 或 24） | **必需** | 后端使用 Node.js 内置的 `node:sqlite` 模块，低于 22.12 会报模块不存在。 |
| **npm** | >= 10.x（随 Node.js 自带） | **必需** | 用于安装前后端依赖并执行 Vite 前端打包。 |
| **Git** | 任意现代版本 | **必需** | 用于克隆仓库源码。 |
| **Chromium / Google Chrome** | 现代稳定版 | **必需** | Windows / Linux 默认模式通过 `npx playwright install chromium` 自动安装；Linux 原生 X11 模式需安装官方 `google-chrome-stable`。 |
| **Xvfb + xdotool + xclip** | 系统仓库版 | **仅 Linux 原生 X11 模式必需** | 用于 Linux 下 `CHROME_NATIVE_X11=1` 模式提供虚拟屏幕与真实键鼠/剪贴板操作。 |
| **中文字体（fonts-noto-cjk）** | 系统仓库版 | **Linux 强烈推荐** | 避免 Linux 远程登录弹窗与 Task 截屏中中文显示为方块乱码。 |

> **网络说明**：运行本服务的宿主机需要能够访问 `https://gemini.google.com` 与 `https://accounts.google.com`（无论是宿主机本身具备直连能力，还是你在宿主机/管理后台配置了可用的 HTTP/SOCKS5h 代理）。

---

## 5. Windows 部署与使用指南（完整命令）

以下步骤在 **Windows 10 / Windows 11（64 位）** 上使用 **PowerShell** 完成验证。

### 第 1 步：安装 Node.js 与 Git

1. 前往 [Node.js 官网](https://nodejs.org/) 下载并安装 **Node.js 22 LTS（或更高版本）**。
2. 如尚未安装 Git，前往 [Git 官网](https://git-scm.com/download/win) 安装 Git for Windows。
3. 打开 **PowerShell** 验证版本：

```powershell
node -v
git --version
```

> **Windows PowerShell 执行策略提示**：如果运行 `npm -v` 时提示 `无法加载文件 npm.ps1，因为在此系统上禁止运行脚本`，请二选一处理：
> - **方案 A（推荐）**：在 PowerShell 中放行当前用户脚本执行策略：
>   ```powershell
>   Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
>   ```
> - **方案 B**：直接将下方所有命令中的 `npm` / `npx` 替换为 `npm.cmd` / `npx.cmd`（或使用命令提示符 `cmd.exe`）。

### 第 2 步：克隆源码

```powershell
git clone https://github.com/mumuhaha487/gemini-to-gemini.git
cd gemini-to-gemini
```

### 第 3 步：安装前后端依赖并构建前端

```powershell
# 1. 安装前端依赖并打包静态资源到 web/dist
npm --prefix web install
npm --prefix web run build

# 2. 安装后端依赖
npm --prefix server install

# 3. 安装 Playwright Chromium 浏览器内核（默认模式必需）
cd server
npx playwright install chromium
cd ..
```

*(也可以直接使用根目录快捷脚本：`npm run install:all && npm run build`，再进入 `server` 目录执行 `npx playwright install chromium`。)*

### 第 4 步：启动服务

**方式 A：直接启动（默认直连本机网络，首次自动生成随机管理员密码）**

```powershell
npm start
```

或直接运行 Node 命令：

```powershell
node --max-http-header-size=131072 server/src/server.mjs
```

**方式 B：在启动前自定义端口、管理员密码或本地文本缓存（PowerShell）**

```powershell
# 可选：自定义首次初始化的管理员账号密码（仅首次创建数据库时生效）
$env:ADMIN_INIT_USER = "admin"
$env:ADMIN_INIT_PASSWORD = "ChangeMe_StrongPass123!"

# 可选：监听端口（默认 18848）
$env:PORT = "18848"

# 可选：开启本地纯文本会话缓存加速（0=关闭，1=开启；图片与大文件仍零落盘）
$env:LOCAL_TEXT_CACHE = "1"

# 可选：若本机需要通过代理访问 Google，可在此设置；留空则默认使用本机原始网络环境（direct）
# $env:DEFAULT_PROXY = "http://127.0.0.1:7890"

# 启动服务
node --max-http-header-size=131072 server/src/server.mjs
```

### 第 5 步：获取首次登录信息并访问

1. 首次启动且未设置 `ADMIN_INIT_PASSWORD` 时，请留意终端输出中的类似日志，记下一次性管理员密码：
   ```text
   [DB Bootstrap] Initialized admin account "admin" with one-time generated password: xxxxxxxxxxxxxxxxxxxxxxxx
   [Server] Gemini Native Relay Platform listening on http://[::]:18848 ...
   ```
2. 打开浏览器访问：`http://localhost:18848`
3. 使用管理员账号登录后，进入左侧「管理控制台」完成 Google 槽位远程登录即可开始使用（详见 [第 8 节](#8-首次启动与-web-管理后台使用说明)）。

> **Windows 后台常驻运行建议**：可使用 [PM2](https://pm2.keymetrics.io/)（`npm i -g pm2 && pm2 start server/src/server.mjs --name gemini-to-gemini --node-args="--max-http-header-size=131072"`）或使用 NSSM 注册为 Windows 服务。

---

## 6. Linux（Ubuntu / Debian）部署与使用指南（完整命令）

Linux 环境下提供两种运行模式：
- **模式 1：原生桌面 Chrome + Xvfb X11 模式（生产强烈推荐）** — 使用官方 `google-chrome-stable` + 虚拟显示 `:77` + 真实键鼠输入，抗风控与全模型（Neon/Carbon/图像创作）兼容性最佳。
- **模式 2：标准 Playwright Chromium 模式** — 依赖最少，适合快速体验或轻量环境。

> **安全建议**：请使用**非 root 普通用户**（例如 `ubuntu`、`debian` 或新建用户 `gemini`）运行 Node 与 Chrome，避免以 `root` 直接启动桌面 Chrome 带来权限与安全风险。

### 第 1 步：安装系统基础工具与 Node.js 22+

```bash
sudo apt-get update
sudo apt-get install -y curl git ca-certificates gnupg

# 安装 Node.js 22 LTS（如系统自带版本低于 22.12）
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs

# 验证版本（必须 >= v22.12.0）
node -v
npm -v
```

### 第 2 步：安装浏览器与 X11 虚拟显示依赖

#### 若使用「原生桌面 Chrome + X11 模式」（推荐）

```bash
# 1. 安装 Xvfb、真实键鼠/剪贴板工具与中文字体
sudo apt-get install -y xvfb xdotool xclip fonts-noto-cjk

# 2. 安装官方 Google Chrome Stable（amd64）
curl -fsSL -o /tmp/google-chrome-stable.deb \
  https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt-get install -y /tmp/google-chrome-stable.deb
rm -f /tmp/google-chrome-stable.deb

# 验证安装成功
google-chrome-stable --version
which Xvfb xdotool xclip
```

#### 若使用「标准 Playwright Chromium 模式」（备选 / ARM64 服务器）

```bash
# 仅需基础中文字体；后续由 Playwright 自动安装浏览器及系统共享库
sudo apt-get install -y xvfb fonts-noto-cjk
```

### 第 3 步：克隆源码、安装依赖并构建前端

```bash
# 建议放在 /opt/gemini-to-gemini 或当前用户目录下
git clone https://github.com/mumuhaha487/gemini-to-gemini.git
cd gemini-to-gemini

# 1. 安装前端依赖并打包生产构建（产物输出至 web/dist）
npm --prefix web install
npm --prefix web run build

# 2. 安装后端依赖
npm --prefix server install

# 3. 安装 Playwright Chromium（用于后台远程登录向导及标准模式）
cd server
npx playwright install chromium
# 首次在干净 Linux 服务器上运行，建议自动补齐 Chromium 所需系统库：
sudo npx playwright install-deps chromium
cd ..
```

### 第 4 步：前台快速启动与验证

#### 方式 A：原生桌面 Chrome + X11 模式（推荐）

```bash
# 1. 后台启动独立虚拟显示 :77（如已配置 systemd 则跳过此行）
Xvfb :77 -screen 0 1280x800x24 -nolisten tcp -ac >/tmp/xvfb77.log 2>&1 &

# 2. 启动主服务（默认直连本机原始网络环境；如需代理可设置 DEFAULT_PROXY 或进后台配置）
CHROME_NATIVE_X11=1 \
DISPLAY=:77 \
CHROME_EXECUTABLE_PATH=/usr/bin/google-chrome-stable \
LOCAL_TEXT_CACHE=1 \
SLOT_MAX_CONCURRENT_TABS=6 \
node --max-http-header-size=131072 server/src/server.mjs
```

#### 方式 B：标准 Playwright 模式

```bash
LOCAL_TEXT_CACHE=1 \
node --max-http-header-size=131072 server/src/server.mjs
```

启动后在另一个终端验证健康接口：

```bash
curl -s http://127.0.0.1:18848/api/health
```

看到 `{"ok":true,"service":"gemini-native-relay-platform",...}` 即表示启动成功。

### 第 5 步：Linux 生产级 `systemd` 开机自启部署（推荐）

仓库已在 `deploy/systemd/` 目录提供了通用服务模板，按实际路径与用户名修改后启用即可：

```bash
# 1. 复制服务模板到 systemd 目录
sudo cp deploy/systemd/gemini-xvfb.service.example /etc/systemd/system/gemini-xvfb.service
sudo cp deploy/systemd/gemini-platform.service.example /etc/systemd/system/gemini-platform.service

# 2. 按实际部署用户和路径编辑两个文件（例如将 User=gemini 改为你的实际用户名，
#    将 /opt/gemini-to-gemini 改为实际仓库目录，确认 which node 的路径）
sudo nano /etc/systemd/system/gemini-xvfb.service
sudo nano /etc/systemd/system/gemini-platform.service

# 3. 重载 systemd、设置开机自启并立即启动
sudo systemctl daemon-reload
sudo systemctl enable --now gemini-xvfb.service
sudo systemctl enable --now gemini-platform.service

# 4. 查看运行状态与实时日志（首次启动可在此查看自动生成的管理员密码）
sudo systemctl status gemini-xvfb.service gemini-platform.service
sudo journalctl -u gemini-platform.service -f
```

### 日常更新与重启命令（Linux）

```bash
cd /opt/gemini-to-gemini
git pull
npm --prefix web install && npm --prefix web run build
npm --prefix server install
sudo systemctl restart gemini-platform.service
```

---

## 7. Android 客户端与系统直接分享指南

项目在 [`android/`](./android) 目录下提供了原生轻量级 Android 客户端源码（纯 Android SDK，支持 Android 7.0 ~ Android 15）：

- **微信 / 相册 / 任意 App 一键直传**：完整注册了系统 `ACTION_SEND`、`ACTION_SEND_MULTIPLE` 与 `ACTION_VIEW` 入口，在微信看图点击 **「更多打开方式 → 用 Gemini 打开」** 或在系统相册/文件管理器中点击 **「分享 → 发送给 Gemini」**，即可直接把图片、PDF、文档或文字自动附加到 Gemini 输入框，无需手动保存再上传。
- **自定义服务器地址**：首次打开输入你的自托管部署地址（例如 `https://gemini.example.com` 或内网 IP）并持久化保存；长按桌面 `Gemini` 图标点击 **「切换服务器地址」** 可随时修改。
- **自行编译 APK**（需 JDK 17 + Android SDK 34 + Gradle）：
  ```bash
  cd android
  gradle assembleRelease
  # 生成的 APK 位于 android/app/build/outputs/apk/release/app-release.apk
  ```
  详细构建与签名说明请见 [`android/README.md`](./android/README.md)。

---

## 8. 首次启动与 Web 管理后台使用说明

### 7.1 管理员首次登录

1. 在浏览器打开 `http://<服务器IP或localhost>:18848`。
2. 输入初始化管理员账号（默认 `admin`）与密码（若启动前设置了 `ADMIN_INIT_PASSWORD` 则为你设置的密码；否则请查看首次启动终端 / `journalctl` 日志打印的一次性随机密码）。
3. 登录后建议立即在右上角或管理控制台中修改密码。

### 7.2（可选）配置网络代理

- **默认状态**：系统初始默认配置为 **`直连模式（direct）`**，即直接使用宿主机本机原始网络环境。
- **如需配置代理**：点击左侧栏 **`管理控制台`** → **`网络与代理设置`** → 选择协议（`HTTP` / `HTTPS` / `SOCKS5h`）→ 填入代理主机、端口及可选用户名密码 → 点击 **`测试连通性`**（向 Google 探测 `204` 响应与延迟）→ **`保存配置`**。配置热生效，无需重启服务。

### 7.3 远程可视化登录 Google 账号槽位

1. 在 **`管理控制台`** → **`Google 账号槽位`** 中，找到默认创建的 `Gemini-Slot-1`（或点击「新建槽位」添加更多槽位）。
2. 点击该槽位右侧的 **`远程登录`** 按钮，弹出实时交互式浏览器窗口。
3. 在窗口中正常完成 Google 账号密码登录、二次验证（2FA）或 Passkey 验证，直至看到 Gemini 官网对话主界面。
4. 系统会自动检测登录成功、持久化保存浏览器 Profile 并自动恢复槽位在线状态（状态变为「在线 / 已登录」）。

### 7.4 创建普通用户并分配槽位

1. 在 **`管理控制台`** → **`平台用户管理`** 中点击 **`新建用户`**。
2. 填写用户名、初始密码、角色（`普通用户` 或 `管理员`），并在下拉框中为该用户绑定目标 Google 账号槽位。
3. 将访问地址与该用户的平台账号密码分发给成员即可使用。所有用户的历史会话严格隔离，互不可见。

---

## 9. 环境变量完整参考

所有环境变量均为**可选配置**，完整模板见 [`.env.example`](./.env.example)。

| 变量名 | 默认值 | 适用平台 | 说明 |
| :--- | :--- | :--- | :--- |
| `PORT` | `18848` | 全平台 | HTTP 服务监听端口。 |
| `HOST` | `::` | 全平台 | 监听地址；`::` 默认同时监听 IPv4 + IPv6（dual-stack），可改为 `127.0.0.1` 仅本地监听。 |
| `DATA_DIR` | `<仓库根目录>/data` | 全平台 | 数据持久化目录，存放 `control.db` 与各槽位 `slots/<slotId>/profile/`。 |
| `DEFAULT_PROXY` | `""`（即 `direct`） | 全平台 | 首次初始化时的上游代理地址；**留空默认直连本机原始网络**。支持 `http://`、`https://`、`socks5h://`（别名：`DEFAULT_PROXY_URL`、`PROXY_URL`）。 |
| `ADMIN_INIT_USER` | `admin` | 全平台 | 首次空库初始化时的管理员用户名。 |
| `ADMIN_INIT_PASSWORD` | `""`（自动随机生成） | 全平台 | 首次空库初始化时的管理员密码；留空则生成高强度随机密码打印在启动日志。 |
| `SITE_DOMAIN` | `""` | 全平台 | 可选，仅用于管理控制台界面展示站点域名。 |
| `CHROME_NATIVE_X11` | `0` | Linux（推荐） | 设为 `1` 启用原生桌面 Chrome + X11 真实输入引擎；默认 `0` 使用 Playwright Chromium。 |
| `DISPLAY` | `:77` | Linux | 当 `CHROME_NATIVE_X11=1` 时，Chrome 挂载的 Xvfb 显示编号。 |
| `CHROME_EXECUTABLE_PATH` | 自动探测 | 全平台 | 自定义桌面 Chrome 可执行路径（Linux 默认 `/usr/bin/google-chrome-stable`，Windows 自动探测默认安装目录）。 |
| `SLOT_MAX_CONCURRENT_TABS` | `6` | 全平台 | 单个槽位最大并发页面数，控制多用户并发免排队上限。 |
| `LOCAL_TEXT_CACHE` | `0` | 全平台 | 设为 `1` 开启纯文本会话本地缓存与后台增量同步（秒开历史记录，零媒体/大文件落盘）。 |
| `LOCAL_TEXT_SYNC_INTERVAL_MS` | `90000` | 全平台 | `LOCAL_TEXT_CACHE=1` 时的后台同步周期（毫秒，最低 `15000`）。 |
| `SHARED_BROWSER` | `0` | 全平台 | 设为 `1` 开启低内存共享浏览器进程模式（适合 2C2G 小内存服务器）。 |
| `SLOT_IDLE_HIBERNATE_MS` | `0` | 全平台 | 低内存模式下槽位空闲自动休眠毫秒数（`0` 表示不休眠）。 |
| `PROXY_WAIT_MAX_MS` | `90000` | 全平台 | 启动阶段等待代理就绪的最长超时毫秒数（直连模式下为快速探测，不阻塞管理后台启动）。 |
| `SKIP_SLOT_WARMUP` | `0` | 全平台 | 设为 `1` 时服务启动后不立即拉起槽位浏览器，改为首次请求按需冷启动。 |
| `WEB_DIST_DIR` | `<仓库根目录>/web/dist` | 全平台 | 自定义前端构建产物目录路径。 |

---

## 10. 反向代理与内网穿透建议

若通过 **Nginx / Caddy / Cloudflare Tunnel / FRP** 等反代或内网穿透工具对外提供 HTTPS 访问，请特别注意以下配置以保证 SSE 流式输出、远程登录画面和大文件传输稳定不中断：

1. **关闭缓冲（关键）**：SSE 流式接口必须关闭反代缓冲，否则文字不会逐字流出。
2. **放宽超时时间**：长思考模型（如 Deep Research / Task）与图像生成可能耗时 30~180 秒，建议将读写超时设为 `300s` 以上。
3. **放宽上传体积限制**：支持上传大附件（图片 / PDF / 音视频），建议将 `client_max_body_size` 设为 `100M` 或更大。
4. **传递真实来源头**：转发 `X-Forwarded-Proto https` 与 `X-Forwarded-For`，以便服务端自动开启 `Secure` Cookie 与精确登录限流。

### Nginx 最小配置示例

```nginx
server {
    listen 443 ssl http2;
    server_name gemini.example.com;

    # ssl_certificate ...
    # ssl_certificate_key ...

    client_max_body_size 200m;

    location / {
        proxy_pass http://127.0.0.1:18848;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";

        # SSE 流式与远程画面必配：禁用缓冲并延长超时
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }
}
```

---

## 11. 自动化测试与本地开发

项目自带 **171 项前后端单元测试**（后端 98 项 + 前端 73 项），使用隔离临时目录，不触碰生产数据：

```bash
# 运行前端单元测试（73 项）
npm run test:web

# 运行后端单元测试（98 项，建议使用独立临时 DATA_DIR）
# Linux / macOS:
DATA_DIR=$(mktemp -d) npm run test:server

# Windows PowerShell:
$env:DATA_DIR = "$env:TEMP\gemini-test-data"; npm run test:server
```

前端开发热更新（Vite 开发服务器，默认代理 API 至本地后端）：

```bash
npm run dev:web
```

---

## 12. 常见问题排查（FAQ）

### Q1：启动时报错 `Cannot find package 'node:sqlite'`？
- **原因**：当前 Node.js 版本过低。
- **解决**：请升级至 **Node.js >= 22.12.0**（`node -v` 确认），再重新启动。

### Q2：打开页面空白或提示 `web/dist` 未构建？
- **原因**：尚未执行前端打包构建。
- **解决**：在仓库根目录运行 `npm --prefix web install && npm --prefix web run build` 后重启后端。

### Q3：Google 登录提示「此浏览器或应用可能不安全」或高端模型（Neon/Carbon）无响应？
- **原因**：纯无头 Playwright Chromium 容易触发 Google 风控或 BotGuard 校验。
- **解决**：
  - 在 Linux 服务器上强烈建议切换为 **原生桌面 Chrome + Xvfb X11 模式**（`CHROME_NATIVE_X11=1`、`DISPLAY=:77`、安装 `google-chrome-stable` + `xvfb` + `xdotool` + `xclip`），并使用非 root 普通用户运行。
  - 同时确认所用的出口 IP（宿主机直连或代理节点）能够正常访问 Google 且非严重滥用的机房 IP。

### Q4：为什么管理控制台显示 `proxyReachable: false`？
- **说明**：这仅表示宿主机当前网络无法访问 `https://www.google.com/generate_204`，**不会阻塞管理后台启动**。如果你所在网络环境需要代理，直接在管理后台的「网络与代理设置」中填入代理地址并点击「测试连通性」即可恢复，无需重启。

### Q5：如何完全重置本地数据或找回忘记的管理员密码？
- 所有运行期数据都保存在 `DATA_DIR`（默认 `./data/`）中。若需彻底清空重装，停止服务后删除 `data/control.db`（或整个 `data/`）再启动即可重新生成管理员初始密码。

---

## 13. 安全、隐私与合规声明

1. **严禁提交运行期敏感目录**：`data/`（含 `control.db` 与各槽位浏览器登录态 `profile/`）、`.env` 等文件均已列入 `.gitignore`，请勿手动强制提交到任何公开代码仓库。
2. **公网暴露务必启用 HTTPS**：如果在公网部署，请务必在反代层或隧道层启用 HTTPS，并及时修改初始管理员密码。
3. **合规使用**：本项目仅作为技术架构与自托管界面复刻工具开源提供，使用者应自行遵守所在地区法律法规及 Google Gemini 的服务条款。

---

## 14. 友情链接

- **[LINUX DO](https://linux.do/)** — 真诚、友善、团结、专业的开发者与技术交流社区

