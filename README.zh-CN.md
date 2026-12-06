# Gemini-to-Gemini

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

> [!WARNING]
> **免责声明**：本项目仅供个人学习、技术研究与自托管折腾交流使用。**不能保证项目在实际使用中不出问题，也不能保证所登录的 Google 账号不会因为违反 Google 使用条例而导致 AI 功能受限或被封禁。** 请谨慎评估风险后再使用，因使用本项目引发的任何账号封禁、数据异常或其他后果均由使用者自行承担。

---

> [!CAUTION]
> $$\color{#d93025}\LARGE\text{严重安全提醒：默认管理员账号为 user，默认密码为 password！}$$
>
> $$\color{#d93025}\LARGE\text{部署完成后，一定、一定要第一时间修改默认用户名和密码！}$$
>
> 首次启动未自定义环境变量时，系统默认初始化管理员为 **`user` / `password`**。**请务必在首次登录后立即进入「管理控制台 → 用户管理」修改管理员用户名与强密码**（或在启动前通过 `-e ADMIN_INIT_USER=... -e ADMIN_INIT_PASSWORD=...` 覆盖），严禁在公网保留默认账密！

> **1:1 复刻 Google Gemini 官方网页版体验的自托管多用户代理与多机集群账号管理平台**  
> 基于真实浏览器自动化操控（支持 **Docker 一键部署**、**Master/Slave 主从多机分布式集群**、**Linux 原生桌面 Google Chrome + X11 真实输入与剪贴板上传**、**Windows / Linux Playwright Chromium**），内置多槽位账号池、**多槽位对话无感懒迁移**、单槽位多标签页并发隔离、原生云端浏览器（Computer Use）安全直连与接管、**原生 Windows 桌面客户端（`desktop/`，支持 DPAPI 加密本机桥接与双模式访问令牌）**、跨用户会话强隔离、管理员版本更新提示、后台可视化远程登录、零媒体落盘流式中转、可选本地纯文本缓存加速，以及支持微信/相册直接分享的原生 Android 客户端。

<p align="center">
  <img src="./docs/assets/preview-home.jpg" alt="Gemini-to-Gemini 界面预览" width="100%" />
</p>

---

## 目录

1. [项目简介与适用范围](#1-项目简介与适用范围)
2. [账户管理机制的特点与优势](#2-账户管理机制的特点与优势)
3. [架构与核心特性一览](#3-架构与核心特性一览)
4. [Docker 一键部署与多机主从集群教程（推荐）](#4-docker-一键部署与多机主从集群教程推荐)
5. [环境要求与前置依赖（源码部署）](#5-环境要求与前置依赖源码部署)
6. [Windows 源码部署与使用指南（完整命令）](#6-windows-源码部署与使用指南完整命令)
7. [Linux（Ubuntu / Debian）源码部署与使用指南（完整命令）](#7-linuxubuntu--debian源码部署与使用指南完整命令)
8. [Android 客户端与系统直接分享指南](#8-android-客户端与系统直接分享指南)
9. [Windows 桌面端、本机桥接与多槽位无感迁移指南](#9-windows-桌面端本机桥接与多槽位无感迁移指南)
10. [首次启动与 Web 管理后台使用说明](#10-首次启动与-web-管理后台使用说明)
11. [环境变量完整参考](#11-环境变量完整参考)
12. [反向代理与内网穿透建议](#12-反向代理与内网穿透建议)
13. [自动化测试与本地开发](#13-自动化测试与本地开发)
14. [常见问题排查（FAQ）](#14-常见问题排查faq)
15. [安全、隐私与合规声明](#15-安全隐私与合规声明)
16. [友情链接](#16-友情链接)

---

## 1. 项目简介与适用范围

### 1.1 项目定位

**Gemini-to-Gemini** 是一个运行在你自己的电脑或服务器上的自托管 Web 平台。后端通过真实操控桌面 Chrome / Chromium 访问官方 `https://gemini.google.com`，前端以 **1:1 还原 Google Gemini 官方桌面端与移动端 UI** 的方式向终端用户提供服务，所有请求与大文件均由服务端统一中转，终端浏览器无需直接连接 Google，也不需要暴露 Google 账号密码或 Cookie。

### 1.2 支持的核心功能

- **完整对话体验（Chat）**：流式输出、Markdown / 代码高亮 / KaTeX 数学公式渲染、思考过程（Thinking）展开、多草稿切换、编辑重试、联网搜索引用卡片、自定义模型切换（Auto / Hydrogen / Neon / Carbon 等，按实际账号订阅自动识别）。
- **图像创作（Create images / Nano Banana）**：同时支持左侧「图像创作」入口（官方风格模板 + 比例 `1:1` / `9:16` / `3:4` / `4:3` / `16:9` + `Image` / `GIF` 格式，提交后直入对话页呈现）以及对话内开启「生成图像」工具出图、以图改图（Remix）与原图无损流式下载。
- **原生云端浏览器安全直连与接管（Task / Computer Use）**：直接裁剪并对接 Gemini 官方云端浏览器（`<vnc-viewer>`），严格隔离宿主机 Google 浏览器界面防越权操作；支持按 `(slotId, cid)` 独立标签页多会话并行观看/接管（含已结束历史任务的 `Computer` 回看），交还 AI 继续后自动低开销实时同步后续输出，关闭面板自动回收标签页。
- **工作区全模块**：Canvas 交互式分屏编辑与预览、我的内容（Library 媒体库）、定时任务（Scheduled）、每日简报（Daily brief）、Gems 助手管理、已保存信息（Saved Info）、扩展与笔记本（Notebooks）、临时对话（Temporary Chat）。
- **Windows 本地桥接桌面端 EXE 与双模式访问令牌（`desktop/`）**：基于 Tauri 2 的原生 Windows `.exe` 客户端，直连您的公网部署地址并复用常规登录；`HOST_SECRET` 严格经由 Windows DPAPI（`CryptProtectData`）加密落盘，后台以 HTTP 长轮询（内置 30s FIFO 防断档队列，WSS 不通自动回退）常驻系统托盘持续守护；支持 PowerShell UTF-8 执行、超时整棵进程树清理（`taskkill /T /F`）、16KB 输出截断与 100 条 `call_id` 幂等缓存；提供临时令牌（`g2g_tmp_`，≤30 天）与永久令牌（`g2g_perm_`，一次性明文弹窗、库内仅存加盐哈希），以及一键「全权限免审批」「允许跨账号/任意机器凭令牌访问」「一键暂停接入」开关。
- **多槽位对话无感懒迁移**：采用 `local_conv_id` 与 `(active_slot_id, upstream_conv_id)` 解耦架构，维护纯净 `conversation_turns` 真相源时间线与 ≤20KB 三段式扁平打包器，内置单会话并发互斥锁、在途桥接排空锁、两阶段原子提交/失败零污染回滚与容灾切换；对话顶栏直观展示当前槽位路由徽标，点击可展开完整迁移链（如 `槽位 A:#1 → 槽位 B:#11 → 槽位 C:#23`）。
- **管理员端静默版本检查**：仅在管理员账号登录且上游存在新版本时，在左上角品牌标识旁显示温和的黄色版本胶囊提示（无弹窗打扰，普通用户组完全不可见）。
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
- **平台认证安全**：平台用户密码使用 Node.js 原生 `crypto.scryptSync` 加随机盐哈希存储 + `crypto.timingSafeEqual` 恒定时间比对；内置登录失败速率限制、HttpOnly 会话 Cookie 与启动安全告警提示。

### 2.3 后台可视化远程登录向导（零手动导 Cookie）

- **告别繁琐抓包**：无需安装浏览器插件，也不需要手动复制 `__Secure-1PSID` 等敏感 Cookie；管理员只需在 Web 管理后台点击槽位的「远程登录」，即可在弹窗中看到服务端真实浏览器画面，直接输入 Google 账号密码、完成短信 / 认证器 2FA 或 Passkey 验证。
- **原子排空与热切换**：触发重新登录时，后端自动执行「锁定槽位 → 拒绝新请求 → 排空活跃流 → 释放旧浏览器锁 → 启动隔离登录会话 → 登录成功后热恢复槽位」的完整原子流程，不产生僵尸进程或 Profile 文件锁冲突。

### 2.4 原生浏览器引擎 + 单槽位多标签并发（免排队）

- **真实操控而非脆弱逆向**：通过真实浏览器会话操作官方页面；在 Linux 生产环境下支持 **`CHROME_NATIVE_X11=1`** 模式，直接启动官方桌面版 `google-chrome-stable` 配合 Xvfb 虚拟显示与 `xdotool` / `xclip` 真实键鼠输入，**零 JS 原型篡改**，兼容 `Auto / Hydrogen / Neon / Carbon` 与图像创作全功能一次直出。
- **单槽位多标签并发（免排队）与任务浏览器按会话隔离**：单槽位默认维护最多 **6 个并发页面（`SLOT_MAX_CONCURRENT_TABS=6`）**，多名用户或同一用户的多个会话同时发送消息、生图或打开不同任务的 `Computer` 云端浏览器均在各自独立标签页中并行处理，互不干扰。
- **任务发布即常驻服务端，关闭浏览器绝不中断**：提交 Chat / Task / 图像创作后左侧栏即时显示新会话与实时进度转圈，且任务与客户端连接完全解耦——即使立即关闭或刷新浏览器，服务端仍完整跑完并持久化结果，重新打开页面即可自动重连续收或查看完整答复。

### 2.5 数据落盘策略说明：媒体零落盘、迁移文本记录与可选文本缓存

- **大文件与媒体零落盘**：用户上传的图片/文件与 Gemini 生成的高清图片/音视频/附件均在内存中以流式通道直传或中转，服务端采用 **AES-256-GCM 加密 + 短期过期** 的 `/api/gemini/media/:token` 令牌进行权限与用户绑定校验，**不在硬盘残留任何图片、视频或附件正文**。
- **跨槽位迁移所需的逻辑会话文本（SQLite）**：即便关闭 `LOCAL_TEXT_CACHE=0`，普通非临时对话的纯文本轮次与附件元数据（不含附件文件内容）仍会保存在 `control.db`（`logical_conversations` / `conversation_turns`）以支持多槽位无感迁移；删除对话时同步清理本地记录，**临时对话绝不落盘也不写浏览器存储**。
- **可选纯文本秒开缓存（`LOCAL_TEXT_CACHE=1`）**：开启后服务端在后台定期增量同步上游会话标题与纯文本记录，大幅降低每次打开历史对话的等待时间，而图片与大文件仍严格走服务端中转流式下载。

### 2.6 网络默认直连 + 后台随时热配代理

- **零侵入默认配置**：项目默认**不包含任何写死的代理 IP 或端口**，未配置代理时默认使用 **`direct`（宿主机原始网络环境）**，如果你的服务器/电脑本身就可以直接访问 Google，开箱即用。
- **全局与单槽位代理热切换**：若宿主机需要通过代理访问 Google，可在管理控制台随时配置 `http://`、`https://` 或 `socks5h://` 代理（支持带用户名/密码鉴权，界面自动脱敏隐藏密码），支持一键探测连通性与延迟，并可为单个槽位单独覆盖代理地址。

### 2.7 多机主从集群调度（Master / Slave 分布式扩展）

- **单入口聚合多机算力与多地域账号**：通过环境变量 `NODE_TYPE` 即可将任意一台主机切换为 **主节点（`master`，默认）** 或 **从节点（`slave`）**。
- **从节点极简安全隔离**：`NODE_TYPE=slave` 仅保留服务器后台管理端，直接拒绝普通用户的对话访问（`403`），只在校验主节点颁发的 SHA-256 哈希连接密钥（`X-Cluster-Key`）后才放行内部集群调度与流式代理。
- **跨机透明零缓冲流式代理**：主节点管理员可按 `IP + 端口 + 连接密钥` 一键挂载多台从节点、实时同步从节点的 Google 槽位，并直接在主节点完成从节点账号的远程登录与用户分配。当用户发消息、传图片或生成高清图像时，请求从 `用户 → 主节点 → 从节点` 全程零缓冲流式透传，且同一从节点槽位下依然保持严格的跨用户会话隔离。

---

## 3. 架构与核心特性一览

```text
终端浏览器（PC / 手机 / Android App，零直连 Google）
   │  HTTPS / SSE / 流式上传下载（统一访问主节点地址）
   ▼
主节点 Master（NODE_TYPE=master，默认监听 :18848）
   ├── 完整 Gemini Web 前端 + 管理员控制台 + 多机集群管理 + 管理员静默版本检查
   ├── 认证与权限控制（Admin / User 角色、Session Cookie、限流）
   ├── 本机浏览器引擎池（可选，支持直接挂载本机 Google 账号槽位）
   └── 零缓冲集群透明代理层（X-Cluster-Key + X-Cluster-User-Id / Slot-Id）
        │
        ├──▶ 从节点 Slave A（NODE_TYPE=slave，仅后台端）
        │      ├── 连接密钥签发与吊销（SHA-256 哈希 + 恒定时间校验）
        │      ├── 跨用户会话隔离（user_conversations）与纯流式媒体/上传中转
        │      └── 原生 google-chrome-stable + Xvfb(:77) + xdotool/xclip 真实输入
        │            └──▶ Google Gemini（槽位 A1 / A2 ...）
        │
        └──▶ 从节点 Slave B（NODE_TYPE=slave，仅后台端）
               └── 原生 google-chrome-stable + Xvfb(:77) + xdotool/xclip 真实输入
                     └──▶ Google Gemini（槽位 B1 / B2 ...）
```

### 目录结构说明

```text
gemini-to-gemini/
├── Dockerfile                    # 生产级多阶段多架构镜像（amd64/arm64：Node 22 + Chrome/Chromium + Xvfb/X11 + Playwright）
├── docker-entrypoint.sh          # 自动拉起 Xvfb :77、初始化权限并以非 root 用户启动服务
├── docker-compose.yml            # Docker 单机一键启动配置
├── docker-compose.cluster.yml    # Docker 主从多机集群（Master + Slave）编排参考模板
├── package.json                  # 根目录快捷脚本与版本号定义
├── README.md                     # 默认英文文档（带中文切换链接）
├── README.zh-CN.md               # 中文完整文档
├── .env.example                  # 环境变量配置模板（默认全部空值/直连）
├── .gitignore                    # 严格忽略 data/、*.db、.env、profile/ 等敏感运行文件
├── deploy/
│   └── systemd/                  # Linux systemd 服务配置模板（Xvfb + 主服务）
├── docs/
│   └── assets/                   # README 展示截图资源
├── android/                      # 原生 Android 客户端源码（支持微信/相册直接分享到 Gemini）
├── desktop/                      # 原生 Tauri 2 Windows 桌面客户端与 DPAPI 本机桥接守护（安装包 + 免安装 ZIP）
│   ├── src-tauri/                # Rust 核心（Windows DPAPI、HMAC-SHA256、PowerShell UTF-8 执行器、托盘守护）
│   ├── ui/                       # 桌面端外壳界面（遵循 Gemini Luminous 黑白灰单色体系）
│   └── scripts/                  # Windows 发布打包脚本（NSIS 安装包 .exe + 免安装压缩包 .zip）
├── server/
│   ├── package.json              # 后端依赖（Express / Playwright / Proxy Agents / Undici）
│   ├── src/                      # 后端核心源码（SlotPool、BridgeStore/Gateway/Protocol、ConversationMigration、ClusterManager 等）
│   └── test/                     # 后端单元测试（node:test，134+ 项用例）
└── web/
    ├── package.json              # 前端依赖（Vite / Marked / KaTeX / Highlight.js / DOMPurify）
    ├── src/                      # 前端 1:1 官网 UI、本地桥接管理（#/bridge）、管理控制台与主从集群界面源码
    └── test/                     # 前端单元测试（node:test，89+ 项用例）
```

---

## 4. Docker 一键部署与多机主从集群教程（推荐）

官方已构建包含完整运行环境（Node.js 22 + 原生桌面浏览器 `google-chrome-stable` [amd64] / Debian 原生 `chromium` [arm64] + `Xvfb` + `xdotool` + `xclip` + 中文字体 + Playwright Chromium + 已构建前端产物）的开箱即用镜像，支持 **x86_64（amd64）** 与 **ARM64（aarch64）** 双架构（含 4KB / 64KB 页大小 ARM64 Linux 内核自动适配）：

| CPU 架构 | Docker Hub 镜像标签 | 适用机器 | 内置桌面浏览器 |
| :--- | :--- | :--- | :--- |
| **x86_64 / amd64** | `mumuemhaha/gemini-to-gemini:latest` | 常规 Intel / AMD 云服务器、x86 VPS、PC | 官方 `google-chrome-stable` + Playwright |
| **ARM64 / aarch64** | `mumuemhaha/gemini-to-gemini:latest-arm64` | Oracle Cloud ARM、树莓派 5、Apple Silicon Linux VM、鲲鹏/倚天 ARM VPS | Debian 原生 `chromium` + Playwright（自动兼容 64KB 页大小） |

- **默认网络配置**：镜像内不内置任何代理配置，默认使用 `DEFAULT_PROXY=""`（即 `direct`，直接使用容器所在宿主机网络环境）；需要代理时可通过环境变量或 Web 后台随时热配置。
- **跨架构混部支持**：主节点与从节点可自由混用架构（例如 `amd64` 主节点挂载 `arm64` 从节点，或反之），通信协议完全一致。

### 4.1 Docker 单机快速部署（方式 A：`docker run`）

> [!CAUTION]
> $$\color{#d93025}\LARGE\text{一定、一定要修改默认用户名（user）和密码（password）！}$$
>
> 下方命令中的 `ADMIN_INIT_USER=user` 与 `ADMIN_INIT_PASSWORD=password` 为镜像默认值（即使省略这两个 `-e` 参数也会使用该默认账密）。**部署到公网或局域网前请务必替换为你的专属用户名与强密码，或首次登录后立即在管理后台修改！**

**x86_64（amd64）主机**：

```bash
# 1. 拉取最新 amd64 镜像
docker pull mumuemhaha/gemini-to-gemini:latest

# 2. 启动单机容器（默认 NODE_TYPE=master，同时包含用户端与管理后台）
docker run -d \
  --name gemini-to-gemini \
  --restart unless-stopped \
  --shm-size=1g \
  -p 18848:18848 \
  -v $(pwd)/gemini-data:/app/data \
  -e NODE_TYPE=master \
  -e ADMIN_INIT_USER=user \
  -e ADMIN_INIT_PASSWORD=password \
  mumuemhaha/gemini-to-gemini:latest

# 3. 查看启动日志（默认登录账号：user，默认密码：password，请登录后立即修改！）
docker logs -f gemini-to-gemini
```

**ARM64（aarch64）主机**（Oracle ARM / 树莓派 5 / 鲲鹏 ARM / Apple Silicon Linux）：

```bash
# 1. 拉取最新 arm64 镜像
docker pull mumuemhaha/gemini-to-gemini:latest-arm64

# 2. 启动 ARM64 单机容器（全部依赖内置，无需宿主机安装任何组件）
docker run -d \
  --name gemini-to-gemini \
  --restart unless-stopped \
  --shm-size=1g \
  -p 18848:18848 \
  -v $(pwd)/gemini-data:/app/data \
  -e NODE_TYPE=master \
  -e ADMIN_INIT_USER=user \
  -e ADMIN_INIT_PASSWORD=password \
  mumuemhaha/gemini-to-gemini:latest-arm64

# 3. 查看启动日志（默认登录账号：user，默认密码：password，请登录后立即修改！）
docker logs -f gemini-to-gemini
```

> **重要参数说明**：
> - `--shm-size=1g`：**强烈建议必加**！Chrome 浏览器多标签渲染与共享内存依赖 `/dev/shm`，Docker 默认仅 64MB 极易导致页面崩溃。
> - `-v $(pwd)/gemini-data:/app/data`：持久化保存 `control.db`（用户、槽位、集群配置）及 Google 浏览器登录态 `Profile`，重建或升级镜像不丢登录状态。
> - 若容器需要走宿主机上的代理（例如宿主机 `7890` 端口），在 Linux 上加上 `--add-host=host.docker.internal:host-gateway` 并传 `-e DEFAULT_PROXY=http://host.docker.internal:7890`（也可留空，进入 Web 后台再配置并一键测速）。

### 4.2 Docker 单机快速部署（方式 B：`docker compose`）

```bash
git clone https://github.com/mumuhaha487/gemini-to-gemini.git
cd gemini-to-gemini

# 启动前请务必编辑 docker-compose.yml 修改默认的 ADMIN_INIT_USER / ADMIN_INIT_PASSWORD，然后一键启动
docker compose up -d

# 查看状态与日志
docker compose logs -f
```

#### 单机首次登录与必做安全配置（图文步骤）

1. 容器启动后，在浏览器打开 `http://<服务器IP>:18848`，使用默认管理员账号 **`user`** 与默认密码 **`password`** 登录（若启动时通过 `-e ADMIN_INIT_USER=... -e ADMIN_INIT_PASSWORD=...` 自定义过则使用你填写的值）：

<p align="center">
  <img src="./docs/assets/tutorial-1-first-login.png" alt="步骤 1：使用默认管理员账号首次登录主节点" width="92%" />
</p>

2. **第一步必做（安全强提醒）**：登录后立即点击左侧栏 **「管理控制台」 → 「用户管理」 → 点击当前管理员右侧的「编辑」**，将默认用户名 `user` 和默认密码 `password` 改为你自己的专属管理员名与高强度密码并点击 **「保存」**：

<p align="center">
  <img src="./docs/assets/tutorial-2-change-password.png" alt="步骤 2：立即修改默认管理员用户名与密码" width="92%" />
</p>

3. 修改完账密重新登录后，在 **「管理控制台 → 账号槽位」** 点击 **「远程登录」** 登录你的 Google 账号即可开始对话与图像创作（如宿主机需要代理访问 Google，请先到「代理与中转」页签配置代理并点击测速）。

### 4.3 多机主从集群部署教程（Master + Slave）

当你有多台服务器（例如：一台国内/低延迟中转机作为统一入口，另有多台不同地区或高内存主机分别挂载不同的 Google Ultra/Pro 账号）时，可通过 **`NODE_TYPE`** 环境变量搭建 **主从集群**：

| 节点类型 | 环境变量 | 开放页面与职责 |
| :--- | :--- | :--- |
| **主节点（Master）** | `NODE_TYPE=master`（默认） | 提供完整的用户对话前端 + 管理员控制台 + 可选本机槽位 + **添加/管理多个从节点并把用户绑定到从节点槽位**。 |
| **从节点（Slave）** | `NODE_TYPE=slave` | **仅保留服务器后台管理端**（登录页自动显示「从节点后台管理端」，禁止普通用户登录与直接访问对话）；负责运行本机 Google Chrome 槽位并签发连接密钥供主节点接入。 |

#### 第 1 步：在从节点服务器（机器 B）启动 `NODE_TYPE=slave` 容器

```bash
docker run -d \
  --name gemini-slave \
  --restart unless-stopped \
  --shm-size=1g \
  -p 18849:18848 \
  -v $(pwd)/data-slave:/app/data \
  -e NODE_TYPE=slave \
  -e ADMIN_INIT_USER=user \
  -e ADMIN_INIT_PASSWORD=password \
  mumuemhaha/gemini-to-gemini:latest
```

*(⚠️ 启动前请务必将上述默认 `user` / `password` 修改为强密码，或首次登录从节点后台后立即修改！如需自动化编排免手动点击创建密钥，也可在首次启动时附带 `-e SLAVE_INIT_KEY="g2g_sk_自定义高强度随机密钥"`。)*

#### 第 2 步：登录从节点后台并生成「连接密钥」

1. 浏览器打开从节点管理端：`http://<从节点IP>:18849`。你会看到登录页自动标识为 **「从节点后台管理端（SLAVE）」**，此时仅允许管理员登录，不对外提供普通用户对话前端：

<p align="center">
  <img src="./docs/assets/tutorial-3-slave-login.png" alt="步骤 3：从节点登录界面（SLAVE 仅后台端）" width="92%" />
</p>

2. 登录后会直接进入无聊天侧栏的纯后台管理界面（顶部显示 `SLAVE · 仅后台` 徽章；同样请先到「用户管理」修改从节点的默认 `user` / `password`）。随后点击 **「连接密钥」** 页签 → 填写备注名称 → 点击 **「生成新连接密钥」**，并立即点击 **「一键复制密钥」** 保存 `g2g_sk_...`（明文仅展示一次，库内仅存 SHA-256 哈希，后续可随时停用或吊销）：

<p align="center">
  <img src="./docs/assets/tutorial-4-slave-create-key.png" alt="步骤 4：在从节点后台生成并复制主节点连接密钥" width="92%" />
</p>

3. *(可选)* 你可以现在就在从节点的「账号槽位」里先完成 Google 远程登录，或者稍后直接从主节点后台一键远程登录从节点的 Google 账号。

#### 第 3 步：在主节点服务器（机器 A）启动 `NODE_TYPE=master` 容器

```bash
docker run -d \
  --name gemini-master \
  --restart unless-stopped \
  --shm-size=1g \
  -p 18848:18848 \
  -v $(pwd)/data-master:/app/data \
  -e NODE_TYPE=master \
  -e ADMIN_INIT_USER=user \
  -e ADMIN_INIT_PASSWORD=password \
  mumuemhaha/gemini-to-gemini:latest
```

> [!CAUTION]
> $$\color{#d93025}\LARGE\text{主节点与从节点的默认账密均为 user / password，上线后一定一定要分别修改！}$$

#### 第 4 步：在主节点后台接入从节点并测试连通性

1. 登录主节点 `http://<主节点IP>:18848` → 进入左侧 **「管理控制台」** → 点击 **「多机集群」** 页签 → 点击右上角 **「+ 添加从节点」**。
2. 在弹窗中依次填写：
   - **从节点名称**：例如 `Docker-Slave-01`（或 `US-Slave-01`）
   - **协议**：`HTTP` 或 `HTTPS`（跨公网强烈建议给从节点套 HTTPS 反代）
   - **从节点 IP / 域名**：跨机部署填从节点 IP / 域名；若使用同一 Docker 网络（如 `docker-compose.cluster.yml`）可直接填从节点容器名 `gemini-slave`
   - **端口**：跨机部署填映射端口（如 `18849` / `443`）；同 Docker 内网填容器内端口 `18848`
   - **从节点连接密钥**：粘贴第 2 步在从节点生成的 `g2g_sk_...` 密钥
3. 先点击 **「测试连接」**，确认弹出绿色成功提示（如 `连接成功（延迟 13ms），发现 1 个从节点账号槽位`）后，点击 **「验证并添加从节点」**：

<p align="center">
  <img src="./docs/assets/tutorial-5-master-add-slave-modal.png" alt="步骤 5：在主节点填写从节点 IP、端口与密钥并测试连接" width="92%" />
</p>

4. 添加成功后，从节点卡片立即显示 **`● 在线`** 与同步到的从节点 Google 账号槽位列表。你可以直接在这里点击 **「同步槽位」**、**「+ 在从节点新增槽位」**，或者直接点击槽位右侧的 **「远程登录」** 在主节点浏览器里代理完成从节点 Google 账号登录：

<p align="center">
  <img src="./docs/assets/tutorial-6-master-cluster-online.png" alt="步骤 6：主节点成功接入从节点并展示可管理的远程槽位" width="92%" />
</p>

#### 第 5 步：将主节点用户分配到从节点账号槽位

1. 切换到主节点的 **「用户管理」** 页签 → 点击 **「+ 新建用户」**（或编辑已有用户）。
2. 在 **「绑定账号槽位（支持本机与从节点槽位）」** 下拉菜单中，直接选择 **`[Docker-Slave-01] Gemini-Slot-1`** 并保存：

<p align="center">
  <img src="./docs/assets/tutorial-7-master-bind-user-modal.png" alt="步骤 7：创建用户并绑定至从节点的远程账号槽位" width="92%" />
</p>

3. 保存后，用户列表会清晰标注该用户绑定在哪个从节点的哪个槽位（琥珀色徽章 **`从节点 · Docker-Slave-01`**）。此后该用户在主节点发起的所有对话、图片上传、图像创作与历史记录读写，均由主节点透明零缓冲流式代理至目标从节点执行，且多人共用同一从节点槽位时依然保持严格会话隔离：

<p align="center">
  <img src="./docs/assets/tutorial-8-master-users-list.png" alt="步骤 8：用户管理列表清晰展示本机与从节点槽位绑定关系" width="92%" />
</p>

#### 同机快速体验主从集群（`docker-compose.cluster.yml`）

仓库提供了开箱即用的 [`docker-compose.cluster.yml`](./docker-compose.cluster.yml)，执行：

```bash
docker compose -f docker-compose.cluster.yml up -d
```

即可同时拉起主节点（`:18848`）与从节点（`:18849`）；在主节点添加从节点时，主机名直接填容器服务名 `gemini-slave`、端口填 `18848` 即可完成容器内网互联。

#### 本地自行构建 Docker 镜像

```bash
git clone https://github.com/mumuhaha487/gemini-to-gemini.git
cd gemini-to-gemini
docker build -t gemini-to-gemini:latest .
```

> **跨公网主从通信安全建议**：若主节点与从节点不在同一局域网/VPC 内，强烈建议通过 **WireGuard / Tailscale 内网组网** 或在从节点前置 **Nginx/Caddy HTTPS 反向代理**（配合 IP 白名单，仅放行主节点 IP 访问从节点端口），避免明文 HTTP 在公网传输密钥与会话流。

---

## 5. 环境要求与前置依赖（源码部署）

### 5.1 硬件建议

- **最低配置**：2 核 CPU / 2 GB 内存（2 GB 内存建议开启 `SHARED_BROWSER=1` 低内存共享浏览器模式）/ 5 GB 可用磁盘空间。
- **推荐配置**：4 核 CPU / 4~8 GB 内存（支持原生多标签并发与顺畅生图）/ 10 GB+ 可用磁盘空间。

### 5.2 软件依赖清单（仅源码部署需要，Docker 部署无需安装）

> [!TIP]
> **使用第 4 节的 Docker 部署时，宿主机只需要安装 Docker 即可，下表所有依赖（Node.js 22、npm、Git、官方桌面 Google Chrome [amd64] / Debian 原生 Chromium [arm64]、Playwright Chromium、Xvfb、xdotool、xclip、中文字体 `fonts-noto-cjk` 以及已打包好的前端产物）已 100% 内置在 `mumuemhaha/gemini-to-gemini:latest`（amd64）与 `mumuemhaha/gemini-to-gemini:latest-arm64`（arm64）镜像中，无需在宿主机安装任何一项！**

| 依赖项 | 最低版本要求 | 必需性（仅源码部署） | 说明 |
| :--- | :--- | :--- | :--- |
| **Node.js** | **>= 22.12.0**（推荐 22 LTS 或 24） | **必需** | 后端使用 Node.js 内置的 `node:sqlite` 模块，低于 22.12 会报模块不存在。 |
| **npm** | >= 10.x（随 Node.js 自带） | **必需** | 用于安装前后端依赖并执行 Vite 前端打包。 |
| **Git** | 任意现代版本 | **必需** | 用于克隆仓库源码。 |
| **Chromium / Google Chrome** | 现代稳定版 | **必需** | Windows / Linux 默认模式通过 `npx playwright install chromium` 自动安装；Linux 原生 X11 模式需安装官方 `google-chrome-stable`。 |
| **Xvfb + xdotool + xclip** | 系统仓库版 | **仅 Linux 原生 X11 模式必需** | 用于 Linux 下 `CHROME_NATIVE_X11=1` 模式提供虚拟屏幕与真实键鼠/剪贴板操作。 |
| **中文字体（fonts-noto-cjk）** | 系统仓库版 | **Linux 强烈推荐** | 避免 Linux 远程登录弹窗与 Task 截屏中中文显示为方块乱码。 |

> **网络说明**：运行本服务的宿主机需要能够访问 `https://gemini.google.com` 与 `https://accounts.google.com`（无论是宿主机本身具备直连能力，还是你在宿主机/管理后台配置了可用的 HTTP/SOCKS5h 代理）。

---

## 6. Windows 源码部署与使用指南（完整命令）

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

**方式 A：直接启动（默认直连本机网络，默认管理员账号 `user`，默认密码 `password`）**

```powershell
npm start
```

或直接运行 Node 命令：

```powershell
node --max-http-header-size=131072 server/src/server.mjs
```

**方式 B：在启动前自定义端口、管理员密码或本地文本缓存（PowerShell）**

```powershell
# 强烈建议：在首次创建数据库前覆盖默认的 user / password！
$env:ADMIN_INIT_USER = "user"
$env:ADMIN_INIT_PASSWORD = "password"

# 可选：监听端口（默认 18848）
$env:PORT = "18848"

# 可选：开启本地纯文本会话缓存加速（0=关闭，1=开启；图片与大文件仍零落盘）
$env:LOCAL_TEXT_CACHE = "1"

# 可选：若本机需要通过代理访问 Google，可在此设置；留空则默认使用本机原始网络环境（direct）
# $env:DEFAULT_PROXY = "http://127.0.0.1:7890"

# 启动服务
node --max-http-header-size=131072 server/src/server.mjs
```

### 第 5 步：首次登录并立即修改默认账密

1. 首次启动且未覆盖环境变量时，系统默认初始化管理员账号为 **`user`**、密码为 **`password`**，并在终端输出安全告警日志：
   ```text
   [DB Bootstrap] [SECURITY WARNING] Initialized admin account "user" with default password "password". PLEASE CHANGE BOTH USERNAME AND PASSWORD IMMEDIATELY!
   [Server] Gemini Native Relay Platform listening on http://[::]:18848 ...
   ```
2. 打开浏览器访问：`http://localhost:18848`，使用默认账号 `user` / 密码 `password` 登录。
3. **请务必第一时间进入左侧「管理控制台 → 用户管理」修改管理员用户名和密码**，然后再完成 Google 槽位远程登录（详见 [第 10 节](#10-首次启动与-web-管理后台使用说明)）。

> **Windows 后台常驻运行建议**：可使用 [PM2](https://pm2.keymetrics.io/)（`npm i -g pm2 && pm2 start server/src/server.mjs --name gemini-to-gemini --node-args="--max-http-header-size=131072"`）或使用 NSSM 注册为 Windows 服务。

---

## 7. Linux（Ubuntu / Debian）源码部署与使用指南（完整命令）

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

# 4. 查看运行状态与实时日志（默认初始化管理员账号 user / 密码 password，请登录后第一时间修改！）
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

## 8. Android 客户端与系统直接分享指南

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

## 9. Windows 桌面端、本机桥接与多槽位无感迁移指南

### 9.1 Windows 桌面客户端（`desktop/`）— 下载与三种发行形态

[`desktop/`](./desktop) 目录提供了基于 **Tauri 2（Rust + Microsoft Edge WebView2）** 构建的原生 Windows x64 桌面端，可在 [**GitHub Releases 页面**](https://github.com/mumuhaha487/gemini-to-gemini/releases) 直接下载以下三种发行形态（由 GitHub Actions `windows-latest` MSVC x64 自动测试并构建）：

| 发行形态 | 文件名 | 特点说明 |
| :--- | :--- | :--- |
| **单文件可执行程序** | `Gemini-Desktop-1.5.2-x64.exe` | MSVC 静态链接 WebView2 Loader，下载后直接双击即可运行，无需安装，无需任何外部 DLL。 |
| **Windows 安装包版** | `Gemini-Desktop-1.5.2-x64-setup.exe` | 中英文向导式 NSIS 安装器，默认安装到当前用户目录 `%LOCALAPPDATA%\GeminiDesktop`（无需管理员 UAC 弹窗），自动创建桌面与开始菜单快捷方式及系统卸载入口，覆盖升级/卸载仅按目标安装路径安全退出对应实例（绝不误杀其他便携版）。 |
| **免安装压缩包版** | `Gemini-Desktop-1.5.2-x64-portable.zip` | 解压到任意目录后直接双击 `gemini-desktop.exe` 即可运行，绿色便携（附 `README.txt` 使用说明）。 |

**核心特性**：
- **按服务器来源隔离凭据与写盘先行事务提交**：支持随时切换自托管公网域名或内网 IP；主机根密钥（`HOST_SECRET`）经 Windows DPAPI 加密并与 `bound_server_origin` 强绑定，切换服务器时自动清空旧服务器凭据（绝不跨源串用）；采用 Win32 `MoveFileExW` 先原子写盘再提交运行态，并在界面中独立展示「本地保存结果」与「远端同步结果」。
- **导入后手工编辑优先（最后编辑为准）**：既支持粘贴绑定配置 JSON 后直接点击保存，也支持在自动填充后继续手工修改设备名、工作目录或权限档位，保存时绝不被导入框残留文本覆盖。
- **区分首次启动 / 配置不可读 / 配置损坏（原样保留损坏文件）**：首次启动、文件不可读与 JSON 损坏严格区分；遇到损坏配置绝不自动覆盖，原样保留并支持一键「备份为 `.corrupt-<时间戳>.bak` 并重置 / 重新读取配置 / 打开配置目录」。
- **设置入口始终打开、非重叠双 WebView 与内置排障诊断**：点击「本机桥接设置」或顶栏状态徽标始终打开设置（重复点击不会关闭）；无可用工作台时前后端双重禁止关闭唯一配置页；`shell` 与远程工作台采用物理像素对齐的非重叠布局（100% / 125% / 150% / 200% `PerMonitorV2` 高分屏零裁切、零遮挡），初始化 / IPC / 原生窗口隐藏失败均在抽屉外（及顶栏）给出错误提示与一键重试入口，并内置点击链路与 Win32 原生窗口状态诊断面板。
- **系统托盘守护与单实例可靠唤醒**：关闭窗口最小化至 Windows 系统托盘（右键支持打开主界面 / 打开设置 / 暂停 / 恢复 / 完全退出）；再次双击图标通过带随机令牌鉴权的本机回环通道（`127.0.0.1` + `AllowSetForegroundWindow`）可靠唤起已有窗口（无存活实例时绝不静默退出）。
- **高可靠本地执行引擎与 Codex 风格工作目录沙箱**：PowerShell 通过 UTF-16LE Base64 `-EncodedCommand` 强制 UTF-8 执行（超过 2.5 KB 自动落地临时 UTF-8 BOM `.ps1` 文件并以 `-File` 执行后即时销毁，彻底突破 Windows `CreateProcessW` 32 KB 命令行长度上限）、编译命令支持最高 300 秒 `timeout_sec`、管道有界读取防内存膨胀、超时自动 `taskkill /T /F` 清理整棵子进程树、16KB UTF-8 截断、使用 Win32 `ShellExecuteW` 安全实现 `open_app`（杜绝 `cmd.exe` 命令注入）、`fs_read` 自动识别二进制 NUL 字节保护、`workspace_standard` 严格限制所有读写与命令在授权工作目录内执行（支持 Gemini 通过 `set_workspace` 在授权根目录内动态创建/切换子工作目录，严禁越界逃逸），以及 100 条 `dispatch_id` 幂等缓存。
- **CDN 友好 HTTP 长轮询通道（与实际能力一致）**：桌面端唯一内置非幂等 `POST /api/bridge/poll` 长轮询（10 秒持连 + 15 秒心跳），100% 穿透 Tencent EdgeOne / Cloudflare / Nginx；界面中明确标示 WSS 当前未内置且不可选，历史配置中的 `wss` 会自动规范为 `http_poll` 并给出提示。

**本地自行编译安装包与免安装 ZIP（Windows x64）**：

```powershell
# 需提前安装 Rust 工具链（x86_64-pc-windows-gnu 或 msvc）与 NSIS（makensis.exe）
powershell -ExecutionPolicy Bypass -File desktop/scripts/build-windows-exe.ps1 -OutDir .\desktop\release
```

### 9.2 Windows 电脑端图文连接教程（从下载到在线协作）

> **前置条件**：请先按第 4 节（Docker）或第 6/7 节部署好 Gemini-to-Gemini 服务端并完成账号登录；所有截图均采用示例地址 `https://gemini.example.com`，实际使用时请替换为你自己的公网域名或内网 IP 地址。

#### 第 1 步：下载并启动客户端，填写服务器地址

从 [GitHub Releases](https://github.com/mumuhaha487/gemini-to-gemini/releases) 下载 `Gemini-Desktop-1.5.2-x64.exe`（或安装包 / 便携压缩包）并运行。首次启动会自动停留在基础配置页：

1. **① 填写服务器地址**：在「1. 公网服务器地址」中输入你的自托管地址（如 `https://gemini.example.com` 或内网 `http://192.168.1.100:18848`）。
2. **② 保存并进入工作台**：无需提前手填 `Host ID / Host Secret`，直接点击左下角黑色按钮 **「保存并加密应用」**，随后点击右上角 **「进入工作台」** 并使用你的平台账号密码登录。

<p align="center">
  <img src="./docs/assets/desktop-tutorial-1-first-launch.png" alt="第 1 步：首次启动填写服务器地址并保存" width="92%" />
</p>

#### 第 2 步：打开「本地桥接与令牌」管理页

登录工作台后，可通过以下**任意一种入口**进入本机桥接管理页（注：该入口仅在 Windows 桌面客户端内显示，普通网页浏览器会自动隐藏）：

- **① 推荐入口**：直接点击窗口顶部右侧的 **「令牌管理」** 按钮一步直达。
- **② 备用入口**：点击左侧栏左下角 **「设置（⚙）」→「本地桥接与令牌」**。

<p align="center">
  <img src="./docs/assets/desktop-tutorial-2-open-bridge.png" alt="第 2 步：在桌面端打开令牌管理或本地桥接与令牌" width="92%" />
</p>

#### 第 3 步：一键绑定当前 Windows 电脑（免手动复制密钥）

在「本地桥接与访问令牌」页面点击右上角 **「+ 绑定本机」**（或空态卡片中的「立即绑定一台 Windows 主机」），在弹出的绑定窗口中：

1. **① 填写设备名称**：例如 `My-Windows-PC`（便于多台电脑区分）。
2. **② 填写默认授权工作目录**：例如 `D:\workspace`（在默认「工作区标准」档位下，Gemini 仅能读写和操作该目录及其子目录，严禁越界）。
3. **③ 点击「创建主机并生成根密钥」**：桌面端会自动通过本地安全回环通道接收根密钥、调用 Windows DPAPI 加密保存并自动发起心跳上线，**全程无需手动复制粘贴密钥**。

<p align="center">
  <img src="./docs/assets/desktop-tutorial-3-bind-modal.png" alt="第 3 步：填写设备名称与授权工作目录并一键自动绑定" width="92%" />
</p>

#### 第 4 步：确认绿色在线状态并生成接入提示词

绑定完成后，界面会自动同步上线：

1. **① 确认顶栏状态变绿**：窗口顶部状态徽标变为绿色 **「桥接在线 · HTTP长轮询」**，即表示电脑已与服务端建立稳定连接。
2. **② 确认主机在线并按需调整权限**：左侧主机卡片显示 **`在线`**；你可随时在右侧切换权限档位（`仅只读` / `工作区标准` / `全权限免审批`）或访问范围。
3. **③ 生成并复制连接提示词**：在下方「访问令牌管理」单卡中选择有效期（如 `24 小时`、`7 天` 或 `永久有效`，可选限定专属目录），点击黑色按钮 **「生成密钥并复制提示词」**，系统会自动将包含你当前实时服务器地址的 `[LOCAL_BRIDGE_INIT]` 连接提示词复制到剪贴板。

<p align="center">
  <img src="./docs/assets/desktop-tutorial-4-host-online-token.png" alt="第 4 步：确认主机绿色在线并一键生成复制连接提示词" width="92%" />
</p>

#### 第 5 步：回到对话页粘贴提示词，开始让 Gemini 操作本机

点击页面右上角 **「返回对话」**（或左侧 **「发起新对话」**）：

1. **① 保持桌面端绿色在线**（关闭窗口时程序会最小化到 Windows 右下角系统托盘继续在后台运行，不会断连）。
2. **② 粘贴提示词与需求**：在输入框中 `Ctrl+V` 粘贴刚才复制的 `[LOCAL_BRIDGE_INIT]` 提示词，紧接着写下你想让 Gemini 完成的任务（例如检查代码、编写脚本或运行测试）。
3. **③ 点击发送按钮（↑）**：Gemini 即会在授权目录内自动读写文件并执行命令。涉及多步编码、编译排错等复杂长任务时，强烈建议选中输入框下方的 **「任务模式」**。

<p align="center">
  <img src="./docs/assets/desktop-tutorial-5-send-prompt.png" alt="第 5 步：粘贴连接提示词与任务需求并发送" width="92%" />
</p>

#### 第 6 步：日常暂停、切换服务器与跨机手动导入

随时点击顶栏右上角 **「本机桥接设置」**（或系统托盘右键菜单）即可管理本机桥接：

1. **① 一键暂停 / 恢复接入**：点击顶栏 **「暂停接入」**（或托盘右键）可立即暂停所有远端指令执行，再次点击即可恢复。
2. **② 随时切换服务器**：修改「1. 公网服务器地址」并保存即可切换新部署实例；主机根密钥按服务器来源隔离，切换时自动清空旧源密钥，绝不串用。
3. **③ 跨机手动导入**：如需在另一台机器上导入已有主机配置，将绑定 JSON 粘贴到「2. 本机桥接绑定」输入框即可自动解析填充，并支持继续手工微调任意字段后再保存。
4. **④ 随时调整本机权限档位**：在桌面端本地即可直接修改执行权限档位与默认工作目录并保存生效。

<p align="center">
  <img src="./docs/assets/desktop-tutorial-6-settings-drawer.png" alt="第 6 步：本机桥接设置抽屉（暂停、切服、手动导入与权限管理）" width="92%" />
</p>

### 9.3 本地桥接与双模式访问令牌架构详情（`#/bridge` · 仅桌面客户端显示）

在 **Windows 桌面客户端（`gemini-desktop.exe`）** 内进入 **「设置 → 本地桥接与令牌（`#/bridge`）」** 或点击顶栏 **「令牌管理」**（普通桌面/手机 Web 浏览器无法连接本机桥接，自动隐藏该入口并拦截 `#/bridge`；集群模式下所有 `/api/bridge/*` 桥接网关统一收口至 **Master 主节点**，Slave 从节点直接拒绝返回 `400`）：

1. **绑定 Windows 主机（仅在桌面客户端内免复制自动绑定）**：在 `gemini-desktop.exe` 内点击顶栏 **「令牌管理」**（或左下角 **「设置 → 本地桥接与令牌（`#/bridge`）」**，普通浏览器不显示此入口），点击 **「+ 绑定本机」** 填写设备名称与默认授权工作目录并提交，桌面端即通过带随机 Nonce 鉴权的本地 `127.0.0.1` 回环通道自动接收根密钥、调用 Windows DPAPI 加密落盘并立即心跳上线（**全程无需手动复制粘贴**）。如需跨机手动导入，也可将导出的 **绑定配置 JSON**（或 `Host ID / Host Secret` 文本）粘贴至桌面端右上角 **「本机桥接设置」** 自动填充并保存。
2. **双层密钥分离与按令牌指定工作目录**：
   - **主机根密钥（`HOST_SECRET`）**：仅用于桌面端 EXE 与 Master 节点间身份认证（CDN 安全 `POST /api/bridge/poll` 长轮询 + 15 秒心跳 + WSS 失败自动回退）及派生双向 **HMAC-SHA256** 验签密钥（配合 ±30 秒时间窗与防重放 Nonce）。
   - **双模式访问密钥（极简单卡创建 + 彻底删除无残留）**：
     - 统一在单张精简卡片内选择有效期（`2 小时` / `24 小时` / `7 天` / `30 天` / `永久有效` / `自定义`），可选填写专属 **「限定工作目录」** 与备注后一键生成；
     - 自动生成的 `[LOCAL_BRIDGE_INIT]` 提示词顶部包含 **Public Server（公网地址）**、**Public IP（公网 IP）** 与 **Bridge Gateway**，临时密钥自动复制提示词到剪贴板，永久密钥仅在不可误触关闭的一次性弹窗中展示明文（库内仅存加盐 SHA-256 哈希）；
     - 删除密钥默认执行物理硬删除并即时中止在途调用，列表中绝不残留灰色“已删除/已吊销”记录。
3. **实用优先的权限、动态切换工作目录与范围一键开关**：支持在线即时切换 `read_only`（仅只读）、`workspace_standard`（工作区标准：常规文件仅在授权工作目录内创建与修改，同时允许 Gemini 通过 `set_workspace` 在授权根目录内动态新建并切换子目录，严禁越界逃逸）与 **`full_unrestricted`（全权限免审批）**，以及 `owner_only`（仅限本人）与 **`any_caller`（允许跨账号/任意机器凭令牌访问）**；配合醒目风险提示、网页端与 Windows 托盘 **「一键暂停接入」**，以及吊销令牌/禁用用户即刻取消在途与排队指令。
4. **严格防误触协议拦截（全面兼容长对话与长任务模式）**：同时支持常规对话与 **Gemini Task 模式**（复杂多步编码/编译打包任务强烈推荐使用 Task 模式，长链路更稳定）；仅拦截 `assistant` 回复中闭合且携带有效已验证令牌的 `<local_bridge_call>...</local_bridge_call>` 块（含代码块包裹与 HTML 实体转义形态，用户输入、`[LOCAL_BRIDGE_RESULT]` 回传内容与教程示例绝不触发）；`fs_write` 支持免 JSON 转义的 `<file_content>...</file_content>` 原始多行源码写入，彻底避免千行代码转义出错；自动修复 Windows 单反斜杠路径（含 `\t`/`\n` 静默转义损坏，如 `D:\temp\new.txt`）；单轮严格限执行 1 块（单任务支持最多 30 步连续自动执行与 15 分钟 / 2400 帧 SSE 断线续传缓冲）；配备智能熔断器（拒绝/超时/重复失败指令严格 2 次熔断，同时允许正常编译排错的差异化命令迭代）。

### 9.4 多槽位对话无感懒迁移

当管理员在后台将用户绑定的 Google 槽位从 **槽位 A** 切换至 **槽位 B**（甚至连续多跳 `槽位 A → 槽位 B → 槽位 C → 槽位 A`）时，已有历史对话无需重开或手工复述：

- **逻辑 ID 与底层槽位解耦**：前端始终持有稳定的 `local_conv_id`，后端动态维护 `(active_slot_id, upstream_conv_id)`，在用户发送下一条消息时按需触发 **懒迁移**。
- **纯净时间线与 ≤20KB 三段式打包**：`conversation_turns` 仅存纯净问答记录（刷新历史页面绝不泄露 `[SLOT_MIGRATION_CONTEXT]` 包装文本）；迁移时自动将历史压缩打包在 20KB 以内（早期单层摘要 + 跨槽位云端附件占位提示 + 最近 4~6 轮原文 + 当前活跃本机桥接锚点）。
- **并发互斥与原子回滚**：内置单会话并发互斥锁（防双击产生重复上游会话）、在途桥接排空锁，以及两阶段原子提交/失败零污染回滚与管理员容灾切换。
- **顶栏槽位路由徽标**：对话顶栏实时展示当前承载槽位与最新官网会话 ID（例如 `槽位 B · 官网 ID: 11（已接续 1 次）`），点击展开 **迁移链路浮层** 查看完整跳数（`槽位 A:#1 → 槽位 B:#11`）并支持一键复制。

---

## 10. 首次启动与 Web 管理后台使用说明

### 10.1 管理员首次登录

1. 在浏览器打开 `http://<服务器IP或localhost>:18848`。
2. 输入初始化管理员账号（默认 **`user`**）与密码（默认 **`password`**，若启动前通过 `ADMIN_INIT_USER` / `ADMIN_INIT_PASSWORD` 自定义过则使用你设置的值）。
3. **⚠️ 一定一定要第一时间进入「管理控制台 → 用户管理 → 编辑当前管理员账号」修改默认用户名和强密码！**

### 10.2（可选）配置网络代理

- **默认状态**：系统初始默认配置为 **`直连模式（direct）`**，即直接使用宿主机本机原始网络环境。
- **如需配置代理**：点击左侧栏 **`管理控制台`** → **`代理与中转`** → 选择协议（`HTTP` / `HTTPS` / `SOCKS5h`）→ 填入代理主机、端口及可选用户名密码 → 点击 **`测试当前代理连通性`**（向 Google 探测 `204` 响应与延迟）→ **`保存代理与中转配置`**。配置热生效，无需重启服务。

### 10.3 远程可视化登录 Google 账号槽位

1. 在 **`管理控制台`** → **`账号槽位`** 中，找到默认创建的 `Gemini-Slot-1`（或点击「新建槽位」添加更多槽位）。
2. 点击该槽位右侧的 **`远程登录`** 按钮，弹出实时交互式浏览器窗口。
3. 在窗口中正常完成 Google 账号密码登录、二次验证（2FA）或 Passkey 验证，直至看到 Gemini 官网对话主界面。
4. 系统会自动检测登录成功、持久化保存浏览器 Profile 并自动恢复槽位在线状态（状态变为「在线 / 已登录」）。

### 10.4 创建普通用户并分配槽位（支持本机或从节点槽位）

1. 在 **`管理控制台`** → **`用户管理`** 中点击 **`新建用户`**。
2. 填写用户名、初始密码、角色（`普通用户` 或 `管理员`），并在下拉框中为该用户绑定目标 Google 账号槽位（支持选择本机槽位或任意已接入从节点的远程槽位）。
3. 将访问地址与该用户的平台账号密码分发给成员即可使用。所有用户的历史会话严格隔离，互不可见。

---

## 11. 环境变量完整参考

所有环境变量均为**可选配置**，完整模板见 [`.env.example`](./.env.example)。

| 变量名 | 默认值 | 适用平台 | 说明 |
| :--- | :--- | :--- | :--- |
| `NODE_TYPE` | `master` | 全平台 / Docker | 节点角色：`master`（默认，主节点，完整前端+后台+集群调度）或 `slave`（从节点，仅后台端，通过连接密钥供主节点接入）。 |
| `SLAVE_INIT_KEY` | `""` | 全平台 / Docker | 可选（仅 `NODE_TYPE=slave` 首次建库时生效）：预设一把初始主节点连接密钥（长度 >= 8）；留空也可进后台随时创建。 |
| `PORT` | `18848` | 全平台 | HTTP 服务监听端口。 |
| `HOST` | `::` | 全平台 | 监听地址；`::` 默认同时监听 IPv4 + IPv6（dual-stack），可改为 `127.0.0.1` 仅本地监听。 |
| `DATA_DIR` | `<仓库根目录>/data` | 全平台 | 数据持久化目录，存放 `control.db` 与各槽位 `slots/<slotId>/profile/`（Docker 镜像默认为 `/app/data`）。 |
| `DEFAULT_PROXY` | `""`（即 `direct`） | 全平台 | 首次初始化时的上游代理地址；**留空默认直连本机原始网络**。支持 `http://`、`https://`、`socks5h://`（别名：`DEFAULT_PROXY_URL`、`PROXY_URL`）。 |
| `ADMIN_INIT_USER` | `user` | 全平台 / Docker | 首次空库初始化时的管理员用户名（默认 `user`，**部署后请务必修改**）。 |
| `ADMIN_INIT_PASSWORD` | `password` | 全平台 / Docker | 首次空库初始化时的管理员密码（默认 `password`，**部署后一定一定要立即修改**）。 |
| `SITE_DOMAIN` | `""` | 全平台 | 可选，仅用于管理控制台界面展示站点域名。 |
| `CHROME_NATIVE_X11` | `0`（Docker 默认 `1`） | Linux / Docker | 设为 `1` 启用原生桌面 Chrome + X11 真实输入与剪贴板上传引擎；默认 `0` 使用 Playwright Chromium。 |
| `CHROME_NO_SANDBOX` | 容器内自动启用 | Linux / Docker | 检测到 Docker 环境（`/.dockerenv`）时自动附加 `--no-sandbox`；若在容器外或配置了 `--security-opt seccomp=unconfined` 可显式设为 `0`。 |
| `DISPLAY` | `:77` | Linux / Docker | 当 `CHROME_NATIVE_X11=1` 时，Chrome 挂载的 Xvfb 显示编号。 |
| `CHROME_EXECUTABLE_PATH` | 自动探测 | 全平台 | 自定义桌面 Chrome 可执行路径（Linux/Docker 默认 `/usr/bin/google-chrome-stable`，Windows 自动探测默认安装目录）。 |
| `SLOT_MAX_CONCURRENT_TABS` | `6` | 全平台 | 单个槽位最大并发页面数，控制多用户并发免排队上限。 |
| `LOCAL_TEXT_CACHE` | `0`（Docker 默认 `1`） | 全平台 | 设为 `1` 开启纯文本会话本地缓存与后台增量同步（秒开历史记录，零媒体/大文件落盘）。 |
| `LOCAL_TEXT_SYNC_INTERVAL_MS` | `90000` | 全平台 | `LOCAL_TEXT_CACHE=1` 时的后台同步周期（毫秒，最低 `15000`）。 |
| `SHARED_BROWSER` | `0` | 全平台 | 设为 `1` 开启低内存共享浏览器进程模式（适合 2C2G 小内存服务器）。 |
| `SLOT_IDLE_HIBERNATE_MS` | `0` | 全平台 | 低内存模式下槽位空闲自动休眠毫秒数（`0` 表示不休眠）。 |
| `PROXY_WAIT_MAX_MS` | `90000` | 全平台 | 启动阶段等待代理就绪的最长超时毫秒数（直连模式下为快速探测，不阻塞管理后台启动）。 |
| `SKIP_SLOT_WARMUP` | `0` | 全平台 | 设为 `1` 时服务启动后不立即拉起槽位浏览器，改为首次请求按需冷启动。 |
| `UPDATE_CHECK_DISABLED` | `0` | 全平台 | 设为 `1` 可关闭管理员端后台静默版本更新检查。 |
| `UPDATE_CHECK_REPO` | `mumuhaha487/gemini-to-gemini` | 全平台 | 可选，自定义检查更新的目标 GitHub 仓库（`owner/repo`）。 |
| `WEB_DIST_DIR` | `<仓库根目录>/web/dist` | 全平台 | 自定义前端构建产物目录路径。 |

---

## 12. 反向代理与内网穿透建议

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

## 13. 自动化测试与本地开发

项目自带 **230+ 项前后端与桌面端自动化测试**（后端 134+ 项，覆盖本地桥接双模式令牌/HMAC/协议可靠性、多槽位无感迁移、多机主从集群、多标签页并发隔离与管理员版本检查；前端 89+ 项；Windows 桌面端 Rust 核心 9 项，覆盖 DPAPI 加密、跨语言规范化 HMAC、沙箱防穿越、二进制保护、PowerShell UTF-8 与进程树超时清理），全部使用隔离临时目录，不触碰生产数据：

```bash
# 运行前端单元测试
npm run test:web

# 运行后端单元测试（建议使用独立临时 DATA_DIR）
# Linux / macOS:
DATA_DIR=$(mktemp -d) npm run test:server

# Windows PowerShell:
$env:DATA_DIR = "$env:TEMP\gemini-test-data"; npm run test:server

# 运行 Windows 桌面端 Rust 核心单元测试
cargo test --manifest-path desktop/src-tauri/Cargo.toml
```

前端开发热更新（Vite 开发服务器，默认代理 API 至本地后端）：

```bash
npm run dev:web
```

---

## 14. 常见问题排查（FAQ）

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
- 所有运行期数据都保存在 `DATA_DIR`（默认 `./data/`）中。若需彻底清空重装，停止服务后删除 `data/control.db`（或整个 `data/`）再启动即可重置为默认管理员 `user` / `password`（重新登录后请立即修改）。

---

## 15. 安全、隐私与合规声明

1. **严禁提交运行期敏感目录**：`data/`（含 `control.db` 与各槽位浏览器登录态 `profile/`）、`.env` 等文件均已列入 `.gitignore`，请勿手动强制提交到任何公开代码仓库。
2. **公网暴露务必启用 HTTPS**：如果在公网部署，请务必在反代层或隧道层启用 HTTPS，并及时修改初始管理员密码。
3. **合规使用**：本项目仅作为技术架构与自托管界面复刻工具开源提供，使用者应自行遵守所在地区法律法规及 Google Gemini 的服务条款。

---

## 16. 友情链接

- **[LINUX DO](https://linux.do/)** — 真诚、友善、团结、专业的开发者与技术交流社区
