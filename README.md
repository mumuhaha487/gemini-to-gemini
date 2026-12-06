# Gemini-to-Gemini

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

> [!WARNING]
> **Disclaimer**: This project is provided strictly for personal learning, technical research, and self-hosted experimentation. **There is no guarantee that the software will operate without issues, nor that any signed-in Google account will be free from AI feature restrictions or suspension under Google's Terms of Service.** Please evaluate the risks carefully before use. Any account restriction, data issue, or other consequence arising from using this project is solely the user's responsibility.

---

> [!CAUTION]
> $$\color{#d93025}\LARGE\text{CRITICAL SECURITY WARNING: Default admin is user / password!}$$
>
> $$\color{#d93025}\LARGE\text{Change both the default username and password IMMEDIATELY after deployment!}$$
>
> On first launch without custom environment overrides, the platform initializes the administrator account as **`user` / `password`**. **Sign in and immediately navigate to Admin Console → Users to change both the admin username and set a strong password** (or override them before first launch via `-e ADMIN_INIT_USER=... -e ADMIN_INIT_PASSWORD=...`). Never expose default credentials on a public network!

> **A self-hosted multi-user proxy & distributed multi-node account platform that recreates the official Google Gemini Web experience 1:1.**  
> Powered by real browser automation (**one-command Docker deployment**, **Master/Slave distributed clustering**, **Linux native desktop Google Chrome + X11 genuine input & clipboard paste**, and **Windows / Linux Playwright Chromium**), featuring multi-slot account pooling, **multi-slot seamless lazy conversation migration**, per-conversation multi-tab concurrency, direct sandboxed cloud Chrome (Computer Use) takeover, **native Windows Desktop EXE (`desktop/`) with DPAPI-encrypted Local Bridge & dual-mode access tokens**, strict cross-user isolation, silent admin version update notifications, visual remote Google sign-in, zero-disk streaming media relay, optional local plain-text cache acceleration, and a lightweight native Android client with direct system sharing.

<p align="center">
  <img src="./docs/assets/preview-home.jpg" alt="Gemini-to-Gemini Interface Preview" width="100%" />
</p>

---

## Table of Contents

1. [Overview & Use Cases](#1-overview--use-cases)
2. [Account Pool & Isolation Architecture](#2-account-pool--isolation-architecture)
3. [Architecture & Repository Layout](#3-architecture--repository-layout)
4. [Docker Quick Start & Master/Slave Cluster Guide (Recommended)](#4-docker-quick-start--masterslave-cluster-guide-recommended)
5. [Requirements & Prerequisites (Source Install)](#5-requirements--prerequisites-source-install)
6. [Windows Source Deployment Guide](#6-windows-source-deployment-guide)
7. [Linux (Ubuntu / Debian) Source Deployment Guide](#7-linux-ubuntu--debian-source-deployment-guide)
8. [Android Client & Direct System Share Guide](#8-android-client--direct-system-share-guide)
9. [Windows Desktop Client, Local Bridge & Multi-Slot Seamless Migration](#9-windows-desktop-client-local-bridge--multi-slot-seamless-migration)
10. [First Launch & Web Admin Console Walkthrough](#10-first-launch--web-admin-console-walkthrough)
11. [Environment Variables Reference](#11-environment-variables-reference)
12. [Reverse Proxy & Tunnel Configuration](#12-reverse-proxy--tunnel-configuration)
13. [Automated Tests & Local Development](#13-automated-tests--local-development)
14. [Troubleshooting (FAQ)](#14-troubleshooting-faq)
15. [Security, Privacy & Compliance](#15-security-privacy--compliance)
16. [Community Links](#16-community-links)

---

## 1. Overview & Use Cases

### 1.1 What Is Gemini-to-Gemini?

**Gemini-to-Gemini** is a self-hosted web platform that runs on your own machine or server. The backend automates a real desktop Chrome / Chromium instance connected to `https://gemini.google.com`, while the frontend faithfully replicates the official Google Gemini desktop and mobile UI 1:1. All requests, streaming responses, and large files are relayed through your server—end-user browsers never connect directly to Google domains and never see Google account credentials or cookies.

### 1.2 Key Features

- **Full Chat Experience**: Real-time SSE streaming, Markdown / syntax highlighting / KaTeX math rendering, collapsible Thinking steps, multi-draft switching, prompt editing & regeneration, grounded search citations, and model selection (Auto / Hydrogen / Neon / Carbon, automatically synced from the bound subscription).
- **Image Creation (Create Images / Nano Banana)**: Supports both the dedicated sidebar Images Studio (official style templates, `1:1` / `9:16` / `3:4` / `4:3` / `16:9` aspect ratios, `Image` / `GIF` output) and in-chat image generation, image remixing, and lossless streaming downloads.
- **Direct Native Cloud Browser Takeover (Task / Computer Use)**: Streams and crops strictly Gemini's sandboxed cloud Chrome (`<vnc-viewer>`), isolating the host Google Chrome UI to prevent privilege escalation. Supports per-`(slotId, cid)` independent tabs so multiple conversations and completed-task `Computer` views run concurrently without conflict, automatically syncing resumed AI turns after handback and cleaning up tabs on close.
- **Complete Workspace Modules**: Split-screen interactive Canvas editor & preview, Library ("My Stuff"), Scheduled Tasks, Daily Brief, Gems manager, Saved Info, Extensions, Notebooks, and Temporary Chat.
- **Windows Desktop EXE Local Bridge & Dual-Mode Access Tokens (`desktop/`)**: Native Tauri 2 Windows `.exe` client wrapping your self-hosted public URL with Windows DPAPI (`CryptProtectData`) encrypted `HOST_SECRET`, resilient HTTP Long-Polling (with optional WSS auto-fallback) running continuously in the system tray, PowerShell UTF-8 execution with `taskkill /T /F` process-tree cleanup and 16KB output truncation, 100-entry `call_id` idempotency cache, temporary (`g2g_tmp_`, up to 30 days) & permanent (`g2g_perm_`, one-time plaintext modal, salted hash only in SQLite) tokens, plus one-click `full_unrestricted` and `any_caller` switches with instant pause/revocation.
- **Multi-Slot Seamless Lazy Migration**: Decouples stable `local_conv_id` from `(active_slot_id, upstream_conv_id)` with a clean `conversation_turns` timeline, 20KB 3-section flat context packer, per-conversation mutex & in-flight bridge drain lock, atomic two-phase commit/rollback with failover, and a clickable top-bar Route Badge displaying the latest upstream ID and full migration chain (`Slot A:#1 → Slot B:#11 → Slot C:#23`).
- **Admin-Only Silent Version Check**: Displays a subtle amber version badge next to the top-left brand icon exclusively for signed-in `admin` accounts when a newer upstream release is available (no popups or modals; completely hidden from regular users).
- **Responsive Desktop & Mobile UI**: Tailored for both `1280px+` desktop displays and `390px` mobile viewports with Light / Dark / System themes.

### 1.3 Typical Use Cases

| Scenario | Description |
| :--- | :--- |
| **Personal Multi-Device Access** | Host on a home PC, NAS, LAN Ubuntu server, or VPS so phones, tablets, and work laptops access your Gemini workspace from any browser without re-authenticating Google on each device. |
| **Family / Small Team Shared Subscription** | Host one or more Gemini Pro / Ultra accounts in server-managed slots and assign separate platform accounts to each member with strict per-user conversation isolation. |
| **LAN Server + Lightweight Tunnel** | Keep heavy browser rendering and text caching on a high-memory home/LAN host while exposing a low-overhead HTTPS endpoint via Cloudflare Tunnel, FRP, or reverse proxy. |
| **Zero Direct Google Connectivity on Clients** | Client devices only talk to your self-hosted domain; all images, audio/video, PDFs, and generated files flow through short-lived encrypted server media relay tokens. |

> **Scope Notice**: Designed for personal learning, research, and small-scale self-hosted collaboration—not for commercial resale, automated scraping, or violating upstream terms of service.

---

## 2. Account Pool & Isolation Architecture

Instead of fragile cookie-scraping scripts or whole-site reverse proxies, Gemini-to-Gemini implements a **Multi-Slot Pool + Independent Platform User System**:

### 2.1 Multi-Slot Pooling & Flexible User Binding

- **Decoupled Accounts & Users**: Administrators can create any number of **Google Account Slots**, each with its own persistent Chromium profile (`data/slots/<slotId>/profile/`), login state, enable toggle, and optional per-slot proxy override.
- **Flexible Assignment**: Bind multiple platform users to a shared Gemini Pro/Ultra slot or dedicate a 1:1 slot to specific members. Reassign slots or disable users live without restarting.

### 2.2 Strict Cross-User Conversation Isolation

- **Database Ownership Guard**: `control.db` maintains `user_conversations(slot_id, cid, user_id)`. Even when multiple users share the same Google slot, User A can **only view and interact with their own conversations**; accessing another user's `cid` is rejected with `403 Forbidden`.
- **Stream Triplet Guard**: Every SSE frame validates `{ userId, cid, requestId }` to eliminate cross-talk during rapid conversation switching or concurrent requests.
- **Platform Auth Hardening**: Passwords are stored using Node.js native `crypto.scryptSync` with random per-user salts and constant-time `crypto.timingSafeEqual` verification, backed by login rate-limiting and `HttpOnly` session cookies.

### 2.3 Visual Remote Sign-In Wizard (Zero Manual Cookie Export)

- **No Browser Extensions Needed**: Click **Remote Login** on any slot in the Admin Console to interact with the live server browser window—enter Google credentials, 2FA codes, or Passkeys directly.
- **Atomic Drain & Hot Recovery**: Triggering remote sign-in atomically locks the slot, rejects new requests, drains active streams, releases profile locks, launches the isolated login wizard, and hot-resumes the slot upon sign-in.

### 2.4 Native Browser Engine + Multi-Tab Concurrency

- **Genuine Browser Automation**: On Linux production hosts, `CHROME_NATIVE_X11=1` runs official desktop `google-chrome-stable` on `Xvfb` with `xdotool` / `xclip` native OS input and clipboard paste—**zero JS prototype tampering** and full compatibility with `Auto / Hydrogen / Neon / Carbon` and image generation.
- **Per-Slot Multi-Tab Pool & Isolated Task Browsers**: Each slot defaults to up to **6 concurrent tabs (`SLOT_MAX_CONCURRENT_TABS=6`)**, enabling parallel chats, image generation, and independent per-conversation `Computer` remote browser views without head-of-line blocking.
- **Server-Persistent Execution**: Active generations are decoupled from client sockets—closing or refreshing the browser never cancels a running task; returning reconnects cleanly to the live stream or completed output.

### 2.5 Storage Policy: Zero-Disk Media Streaming, Optional Text Cache & Migration History

- **Zero Media on Disk**: Uploaded attachments and generated images/videos/files stream purely through RAM via **AES-256-GCM encrypted, short-lived, user-bound** `/api/gemini/media/:token` URLs—zero media files remain on server disk.
- **Logical Conversation Text for Multi-Slot Migration (`control.db`)**: Standard (non-temporary) conversations store clean turn text and attachment metadata (never attachment binary contents) in SQLite (`logical_conversations` / `conversation_turns`) so chats survive seamless cross-slot migration even when `LOCAL_TEXT_CACHE=0`. Deleting a conversation purges its local logical turns; **Temporary Chats** are never written to SQLite or browser storage.
- **Optional Plain-Text Cache (`LOCAL_TEXT_CACHE=1`)**: Incrementally syncs upstream conversation titles and plain text in the background for instant history loading while keeping all binary media strictly streamed on demand.

### 2.6 Direct Network by Default + Hot-Swappable Proxy

- **Zero Hardcoded Proxies**: Defaults to **`direct`** (the host's native network). Works out of the box on any server that can reach Google directly.
- **Global & Per-Slot Proxy Overrides**: Configure `http://`, `https://`, or `socks5h://` proxies (with masked credentials) live in the Admin Console with built-in latency probing.

### 2.7 Distributed Master / Slave Clustering

- **Aggregate Multi-Region Nodes Under One Domain**: Switch any instance between **`NODE_TYPE=master`** (default) and **`NODE_TYPE=slave`**.
- **Hardened Slave Mode**: `NODE_TYPE=slave` exposes only the admin console (blocking regular user logins with `403`) and serves internal cluster traffic only after validating SHA-256 hashed cluster keys (`X-Cluster-Key`).
- **Zero-Buffer Transparent Streaming Proxy**: Mount multiple slave nodes from the master admin UI, remotely sign into slave Google slots from the master browser, and assign master users directly to remote slave slots with full streaming and per-user isolation.

---

## 3. Architecture & Repository Layout

```text
Client Browser (Desktop / Mobile / Android App — zero direct Google traffic)
   │  HTTPS / SSE / Streaming Upload & Download (single Master endpoint)
   ▼
Master Node (NODE_TYPE=master, default :18848)
   ├── Full Gemini Web UI + Admin Console + Cluster Manager + Admin Version Checker
   ├── Auth & RBAC (Admin / User roles, Session Cookies, Rate Limiting)
   ├── Local Slot Pool (optional local Google Chrome slots)
   └── Zero-Buffer Cluster Proxy (X-Cluster-Key + X-Cluster-User-Id / Slot-Id)
        │
        ├──▶ Slave Node A (NODE_TYPE=slave, Admin-only)
        │      ├── Cluster Key Issuance & Revocation (SHA-256 + timing-safe compare)
        │      ├── Per-User Isolation (user_conversations) & Streaming Media Relay
        │      └── Native google-chrome-stable + Xvfb(:77) + xdotool/xclip
        │            └──▶ Google Gemini (Slots A1 / A2 ...)
        │
        └──▶ Slave Node B (NODE_TYPE=slave, Admin-only)
               └── Native google-chrome-stable + Xvfb(:77) + xdotool/xclip
                     └──▶ Google Gemini (Slots B1 / B2 ...)
```

### Repository Structure

```text
gemini-to-gemini/
├── Dockerfile                    # Production multi-stage amd64/arm64 image (Node 22 + Chrome/Chromium + Xvfb/X11 + Playwright)
├── docker-entrypoint.sh          # Launches Xvfb :77, fixes permissions, and drops to non-root node user
├── docker-compose.yml            # Single-node Docker Compose setup
├── docker-compose.cluster.yml    # Master + Slave cluster Compose reference
├── package.json                  # Root helper scripts & app version
├── README.md                     # Default English documentation
├── README.zh-CN.md               # Simplified Chinese documentation
├── .env.example                  # Environment variable template (direct network by default)
├── .gitignore                    # Ignores data/, *.db, .env, profile/, and runtime secrets
├── deploy/
│   └── systemd/                  # Linux systemd service templates (Xvfb + main server)
├── docs/
│   └── assets/                   # README screenshots
├── android/                      # Lightweight native Android client (direct system Share to Gemini)
├── desktop/                      # Native Tauri 2 Windows Desktop client & DPAPI Local Bridge agent (.exe + NSIS/ZIP)
│   ├── src-tauri/                # Rust core (DPAPI, HMAC-SHA256, PowerShell UTF-8 executor, tray daemon)
│   ├── ui/                       # Local shell UI (Gemini Luminous monochrome topbar & settings drawer)
│   └── scripts/                  # Windows release packaging scripts (NSIS setup .exe + portable .zip)
├── server/
│   ├── package.json              # Backend dependencies (Express / Playwright / Proxy Agents / Undici)
│   ├── src/                      # Backend core (SlotPool, BridgeStore/Gateway/Protocol, ConversationMigration, ClusterManager, etc.)
│   └── test/                     # Backend unit tests (node:test, 134+ tests)
└── web/
    ├── package.json              # Frontend dependencies (Vite / Marked / KaTeX / Highlight.js / DOMPurify)
    ├── src/                      # 1:1 Gemini Web UI, Bridge & Token Manager (#/bridge), Admin Console, Cluster UI
    └── test/                     # Frontend unit tests (node:test, 89+ tests)
```

---

## 4. Docker Quick Start & Master/Slave Cluster Guide (Recommended)

Pre-built images bundle the entire runtime stack (Node.js 22 + native desktop `google-chrome-stable` [amd64] / Debian `chromium` [arm64] + `Xvfb` + `xdotool` + `xclip` + CJK fonts + Playwright Chromium + pre-built frontend bundle) for both **x86_64 (amd64)** and **ARM64 (aarch64)** (including automatic compatibility with 4KB and 64KB page-size ARM64 kernels):

| CPU Architecture | Docker Hub Tag | Target Hardware | Bundled Browser |
| :--- | :--- | :--- | :--- |
| **x86_64 / amd64** | `mumuemhaha/gemini-to-gemini:latest` | Standard Intel / AMD servers, x86 VPS, PC | Official `google-chrome-stable` + Playwright |
| **ARM64 / aarch64** | `mumuemhaha/gemini-to-gemini:latest-arm64` | Oracle Cloud ARM, Raspberry Pi 5, Apple Silicon Linux VM, ARM VPS | Debian `chromium` + Playwright (64KB-page safe) |

- **Default Network**: No proxy is hardcoded (`DEFAULT_PROXY=""` / `direct`). Configure proxies anytime via environment variables or the Web Admin Console.
- **Mixed-Architecture Clusters**: Master and Slave nodes freely mix `amd64` and `arm64` hosts over the same cluster protocol.

### 4.1 Single-Node Deployment (Option A: `docker run`)

> [!CAUTION]
> $$\color{#d93025}\LARGE\text{Always change the default username (user) and password (password)!}$$
>
> `ADMIN_INIT_USER=user` and `ADMIN_INIT_PASSWORD=password` are the image defaults. **Replace them with your own strong credentials before exposing the server, or change them immediately after your first login!**

**x86_64 (amd64) hosts**:

```bash
# 1. Pull latest amd64 image
docker pull mumuemhaha/gemini-to-gemini:latest

# 2. Start single-node container (NODE_TYPE=master includes both Web UI and Admin Console)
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

# 3. Inspect startup logs (default login: user / password — change immediately!)
docker logs -f gemini-to-gemini
```

**ARM64 (aarch64) hosts** (Oracle ARM / Raspberry Pi 5 / Apple Silicon Linux):

```bash
# 1. Pull latest arm64 image
docker pull mumuemhaha/gemini-to-gemini:latest-arm64

# 2. Start ARM64 single-node container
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

# 3. Inspect startup logs
docker logs -f gemini-to-gemini
```

> **Important Flags**:
> - `--shm-size=1g`: **Strongly recommended**! Chrome multi-tab rendering relies on `/dev/shm`; Docker's 64MB default can cause tab crashes.
> - `-v $(pwd)/gemini-data:/app/data`: Persists `control.db` (users, slots, cluster config) and Google Chrome `profile/` login state across container upgrades.
> - To use a proxy running on the Docker host (e.g., port `7890`), add `--add-host=host.docker.internal:host-gateway` and `-e DEFAULT_PROXY=http://host.docker.internal:7890` (or configure it later in the Admin Console).

### 4.2 Single-Node Deployment (Option B: `docker compose`)

```bash
git clone https://github.com/mumuhaha487/gemini-to-gemini.git
cd gemini-to-gemini

# Edit docker-compose.yml first to customize ADMIN_INIT_USER / ADMIN_INIT_PASSWORD
docker compose up -d

# View logs
docker compose logs -f
```

#### First Sign-In & Essential Security Setup

1. Open `http://<SERVER_IP>:18848` and sign in with the initialized admin account (`user` / `password`, or your custom `ADMIN_INIT_*` credentials):

<p align="center">
  <img src="./docs/assets/tutorial-1-first-login.png" alt="Step 1: First admin login on Master node" width="92%" />
</p>

2. **Mandatory First Step**: Go to **Admin Console → Users → Edit** on the admin user, update both the username and password to strong custom values, and click **Save**:

<p align="center">
  <img src="./docs/assets/tutorial-2-change-password.png" alt="Step 2: Immediately change default admin username and password" width="92%" />
</p>

3. Re-login with your new credentials, then open **Admin Console → Slots → Remote Login** to sign into your Google account (if your server requires a proxy to reach Google, configure and test it under the **Proxy & Relay** tab first).

### 4.3 Multi-Node Master / Slave Cluster Deployment

Use `NODE_TYPE` to build a distributed cluster (for example, a low-latency entry node as Master plus multiple regional/high-RAM hosts as Slaves):

| Node Role | Env Var | Capabilities |
| :--- | :--- | :--- |
| **Master** | `NODE_TYPE=master` (default) | Full user chat frontend + Admin Console + optional local slots + **manages multiple Slave nodes and assigns users to remote Slave slots**. |
| **Slave** | `NODE_TYPE=slave` | **Admin-only backend** (regular user login blocked with `403`); runs local Chrome slots and issues SHA-256 cluster keys for Master connections. |

#### Step 1: Launch a `NODE_TYPE=slave` Container on Host B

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

*(⚠️ Replace `user` / `password` with strong credentials! For automated deployments, you can pre-seed an initial key with `-e SLAVE_INIT_KEY="g2g_sk_your_random_secret_key"`.)*

#### Step 2: Sign Into the Slave Admin Console & Generate a Cluster Key

1. Open `http://<SLAVE_IP>:18849`. The login screen automatically indicates **Slave Admin Console (`SLAVE`)** and restricts access to administrators only:

<p align="center">
  <img src="./docs/assets/tutorial-3-slave-login.png" alt="Step 3: Slave node admin-only login screen" width="92%" />
</p>

2. Change the slave's default admin credentials under **Users**, then open **Cluster Keys**, enter a label, click **Generate New Key**, and copy the `g2g_sk_...` secret (displayed once; stored only as a SHA-256 hash):

<p align="center">
  <img src="./docs/assets/tutorial-4-slave-create-key.png" alt="Step 4: Create and copy cluster key on Slave node" width="92%" />
</p>

3. *(Optional)* Complete Google Remote Login on the slave now, or trigger it directly from the Master Admin Console later.

#### Step 3: Launch a `NODE_TYPE=master` Container on Host A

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
> $$\color{#d93025}\LARGE\text{Change default user / password on BOTH Master and Slave nodes!}$$

#### Step 4: Attach the Slave Node in the Master Admin Console

1. Open `http://<MASTER_IP>:18848` → **Admin Console → Cluster → + Add Slave Node**.
2. Fill in the Slave name, protocol (`HTTP`/`HTTPS`), host/IP (or `gemini-slave` inside a shared Docker network), port (`18849` / `443` externally, or `18848` inside Docker), and paste the `g2g_sk_...` key.
3. Click **Test Connection**, confirm the latency & slot discovery message, and click **Verify & Add Slave**:

<p align="center">
  <img src="./docs/assets/tutorial-5-master-add-slave-modal.png" alt="Step 5: Add and test Slave node connection from Master" width="92%" />
</p>

4. The slave card displays **`● Online`** alongside its discovered Google slots. You can sync slots, add new remote slots, or click **Remote Login** right from the Master browser:

<p align="center">
  <img src="./docs/assets/tutorial-6-master-cluster-online.png" alt="Step 6: Online Slave node with manageable remote slots" width="92%" />
</p>

#### Step 5: Bind Master Users to Remote Slave Slots

1. Open **Admin Console → Users → + Create User** (or edit an existing user).
2. Under **Assigned Account Slot**, choose **`[Docker-Slave-01] Gemini-Slot-1`** and save:

<p align="center">
  <img src="./docs/assets/tutorial-7-master-bind-user-modal.png" alt="Step 7: Bind user to a remote Slave slot" width="92%" />
</p>

3. The user list clearly highlights remote slot bindings. All chat turns, image uploads, image generation, and history queries for that user stream transparently through Master → Slave with full per-user isolation:

<p align="center">
  <img src="./docs/assets/tutorial-8-master-users-list.png" alt="Step 8: User list showing local and remote Slave slot bindings" width="92%" />
</p>

#### Single-Host Cluster Demo (`docker-compose.cluster.yml`)

```bash
docker compose -f docker-compose.cluster.yml up -d
```

Starts Master on `:18848` and Slave on `:18849`. Connect them from Master using host `gemini-slave` and port `18848`.

#### Building the Docker Image Locally

```bash
git clone https://github.com/mumuhaha487/gemini-to-gemini.git
cd gemini-to-gemini
docker build -t gemini-to-gemini:latest .
```

> **Cross-Internet Cluster Security Tip**: When Master and Slave communicate across the public Internet, place the Slave behind **WireGuard / Tailscale** or an **Nginx/Caddy HTTPS reverse proxy** with IP allowlisting restricted to the Master's IP.

---

## 5. Requirements & Prerequisites (Source Install)

### 5.1 Hardware Recommendations

- **Minimum**: 2 vCPU / 2 GB RAM (enable `SHARED_BROWSER=1` on 2 GB hosts) / 5 GB free disk.
- **Recommended**: 4 vCPU / 4–8 GB RAM (smooth multi-tab concurrency & image generation) / 10 GB+ free disk.

### 5.2 Software Dependencies (Source Install Only — Not Needed for Docker)

> [!TIP]
> **If you use Docker (Section 4), you only need Docker installed on the host.** Node.js 22, Chrome/Chromium, Playwright, Xvfb, xdotool, xclip, CJK fonts, and the compiled frontend bundle are all pre-installed inside the official `latest` (amd64) and `latest-arm64` (arm64) images.

| Dependency | Minimum Version | Required (Source Only) | Notes |
| :--- | :--- | :--- | :--- |
| **Node.js** | **>= 22.12.0** (22 LTS or 24 recommended) | **Required** | Backend uses built-in `node:sqlite` (requires Node >= 22.12). |
| **npm** | >= 10.x (bundled with Node.js) | **Required** | Installs packages and builds the Vite frontend. |
| **Git** | Any modern version | **Required** | Clones the repository. |
| **Chromium / Google Chrome** | Modern stable | **Required** | Default mode installs via `npx playwright install chromium`; Linux X11 mode uses official `google-chrome-stable`. |
| **Xvfb + xdotool + xclip** | Distro packages | **Linux X11 mode only** | Virtual display + genuine OS mouse/keyboard/clipboard for `CHROME_NATIVE_X11=1`. |
| **CJK Fonts (`fonts-noto-cjk`)** | Distro package | **Recommended on Linux** | Prevents missing CJK glyphs in remote login & cloud browser views. |

---

## 6. Windows Source Deployment Guide

Verified on **Windows 10 / 11 (64-bit)** using **PowerShell**.

### Step 1: Install Node.js & Git

1. Install **Node.js 22 LTS+** from [nodejs.org](https://nodejs.org/) and **Git for Windows** from [git-scm.com](https://git-scm.com/download/win).
2. Verify in PowerShell:

```powershell
node -v
git --version
```

> **PowerShell Execution Policy Tip**: If `npm` is blocked by script policy, either run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` or invoke `npm.cmd` / `npx.cmd`.

### Step 2: Clone & Build

```powershell
git clone https://github.com/mumuhaha487/gemini-to-gemini.git
cd gemini-to-gemini

# Build frontend to web/dist
npm --prefix web install
npm --prefix web run build

# Install backend dependencies & Playwright Chromium
npm --prefix server install
cd server
npx playwright install chromium
cd ..
```

### Step 3: Start the Server

```powershell
# Recommended: override default credentials before first DB creation
$env:ADMIN_INIT_USER = "myadmin"
$env:ADMIN_INIT_PASSWORD = "ChangeMe_StrongPass!"
$env:PORT = "18848"
$env:LOCAL_TEXT_CACHE = "1"
# Optional proxy (leave unset for direct network):
# $env:DEFAULT_PROXY = "http://127.0.0.1:7890"

node --max-http-header-size=131072 server/src/server.mjs
```

Open `http://localhost:18848`, sign in, and immediately update the admin credentials if you used defaults. For background persistence on Windows, use [PM2](https://pm2.keymetrics.io/) or NSSM.

---

## 7. Linux (Ubuntu / Debian) Source Deployment Guide

Linux supports two browser modes:
- **Mode 1: Native Desktop Chrome + Xvfb X11 (Recommended for production)** — Official `google-chrome-stable` + `:77` virtual display + genuine OS input. Best anti-bot resilience and full model compatibility.
- **Mode 2: Standard Playwright Chromium** — Minimal dependencies, great for quick trials or ARM64 source installs.

> **Security Tip**: Run Node.js and Chrome under a **non-root user** (e.g., `ubuntu`, `debian`, or `gemini`).

### Step 1: Install Node.js 22+ & System Dependencies

```bash
sudo apt-get update
sudo apt-get install -y curl git ca-certificates gnupg

# Install Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v
```

### Step 2: Install Browser & X11 Tools

**Native Desktop Chrome + X11 Mode (Recommended on amd64)**:

```bash
sudo apt-get install -y xvfb xdotool xclip fonts-noto-cjk

curl -fsSL -o /tmp/google-chrome-stable.deb \
  https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt-get install -y /tmp/google-chrome-stable.deb
rm -f /tmp/google-chrome-stable.deb
```

**Standard Playwright Mode (Alternative / ARM64)**:

```bash
sudo apt-get install -y xvfb fonts-noto-cjk
```

### Step 3: Clone, Build & Install Playwright

```bash
git clone https://github.com/mumuhaha487/gemini-to-gemini.git
cd gemini-to-gemini

npm --prefix web install
npm --prefix web run build

npm --prefix server install
cd server
npx playwright install chromium
sudo npx playwright install-deps chromium
cd ..
```

### Step 4: Quick Launch & Verification

```bash
# Start Xvfb on :77
Xvfb :77 -screen 0 1280x800x24 -nolisten tcp -ac >/tmp/xvfb77.log 2>&1 &

# Launch server in Native Chrome X11 mode
CHROME_NATIVE_X11=1 \
DISPLAY=:77 \
CHROME_EXECUTABLE_PATH=/usr/bin/google-chrome-stable \
LOCAL_TEXT_CACHE=1 \
SLOT_MAX_CONCURRENT_TABS=6 \
node --max-http-header-size=131072 server/src/server.mjs
```

Verify health in another terminal:

```bash
curl -s http://127.0.0.1:18848/api/health
```

### Step 5: Production `systemd` Setup (Recommended)

Service templates are included in `deploy/systemd/`:

```bash
sudo cp deploy/systemd/gemini-xvfb.service.example /etc/systemd/system/gemini-xvfb.service
sudo cp deploy/systemd/gemini-platform.service.example /etc/systemd/system/gemini-platform.service

# Update User= and WorkingDirectory= paths to match your host
sudo nano /etc/systemd/system/gemini-xvfb.service
sudo nano /etc/systemd/system/gemini-platform.service

sudo systemctl daemon-reload
sudo systemctl enable --now gemini-xvfb.service gemini-platform.service
sudo systemctl status gemini-xvfb.service gemini-platform.service
```

### Routine Source Upgrade Commands (Linux)

```bash
cd /opt/gemini-to-gemini
git pull
npm --prefix web install && npm --prefix web run build
npm --prefix server install
sudo systemctl restart gemini-platform.service
```

---

## 8. Android Client & Direct System Share Guide

The [`android/`](./android) directory contains a lightweight native Android client (pure Android SDK, supporting Android 7.0 – 15):

- **Direct System Share from Any App**: Registers `ACTION_SEND`, `ACTION_SEND_MULTIPLE`, and `ACTION_VIEW` so images, PDFs, documents, and text from WeChat, Gallery, or File Managers attach directly into the Gemini composer.
- **Custom Server URL**: Enter your self-hosted URL on first launch; long-press the app icon to switch server URLs anytime.
- **Build APK Locally** (JDK 17 + Android SDK 34 + Gradle):
  ```bash
  cd android
  gradle assembleRelease
  # Output: android/app/build/outputs/apk/release/app-release.apk
  ```
  See [`android/README.md`](./android/README.md) for signing and packaging instructions.

---

## 9. Windows Desktop Client, Local Bridge & Multi-Slot Seamless Migration

### 9.1 Windows Desktop Client (`desktop/`) — Downloads & Distribution Formats

The [`desktop/`](./desktop) directory provides a native **Tauri 2 (Rust + Microsoft Edge WebView2)** Windows x64 desktop application. Download any of the **three official release formats** directly from [**GitHub Releases**](https://github.com/mumuhaha487/gemini-to-gemini/releases) (automatically tested and built on GitHub Actions `windows-latest` MSVC x64):

| Format | Artifact Name | Highlights |
| :--- | :--- | :--- |
| **Standalone EXE** | `Gemini-Desktop-1.5.2-x64.exe` | Statically links `WebView2LoaderStatic.lib` (MSVC build)—double-click to run immediately with zero installation and zero external DLLs. |
| **Windows Installer** | `Gemini-Desktop-1.5.2-x64-setup.exe` | Bilingual (Simplified Chinese / English) NSIS wizard installing per-user into `%LOCALAPPDATA%\GeminiDesktop` (zero UAC friction), with Start Menu & Desktop shortcuts, clean Windows Uninstaller, and safe path-scoped upgrade termination. |
| **Portable Archive** | `Gemini-Desktop-1.5.2-x64-portable.zip` | Extract anywhere and double-click `gemini-desktop.exe` directly—no installation required (includes `README.txt`). |

**Key Desktop Capabilities**:
- **Origin-Scoped Server & Credential Isolation**: Enter any self-hosted domain or LAN IP (`https://gemini.example.com`, `192.168.x.x:18848`) on first launch and switch servers anytime. Host credentials (`host_id`, DPAPI-encrypted `HOST_SECRET`, `host_secret_salt`) are bound strictly to `bound_server_origin`—switching servers automatically clears old credentials unless new ones are supplied. Config writes use write-first Win32 `MoveFileExW` atomic replacement (runtime state only updates after disk persistence succeeds), with separate local-save and remote-sync status reporting.
- **Last-Edit-Wins Smart Import**: Pasting binding JSON/KV text supports immediate paste-and-save, while any subsequent manual field edits are preserved on Save (never overwritten by residual textarea text).
- **Resilient Config Recovery (`first_run` / `unreadable` / `corrupt`)**: Strictly distinguishes first launch, unreadable config I/O errors, and corrupt JSON files—preserving corrupt files untouched and offering one-click `.corrupt-<timestamp>.bak` backup & reset plus folder open.
- **Always-Open Settings, Non-Overlapping Dual WebView & Built-In Diagnostics**: Clicking **Bridge Settings** or the status badge always opens settings (repeated clicks never close it); neither frontend nor backend allows closing the sole configuration page when no usable workspace exists. Native `shell` and `remote` child WebViews use pixel-aligned non-overlapping bounds across 100%/125%/150%/200% `PerMonitorV2` HiDPI scaling, surface init/IPC/native-hide failures **outside** the settings drawer with one-click Retry, and include a collapsible click & Win32 window state diagnostics panel.
- **System Tray Daemon & Authenticated Single-Instance Wake**: Closing the window minimizes to the Windows system tray (with Show / Open Settings / Pause / Resume / Quit menu); launching a second copy reliably wakes and focuses the existing window via an authenticated `127.0.0.1` loopback channel (`AllowSetForegroundWindow`) and never silently exits if no live window responds.
- **Hardened Local Execution Engine & Codex-Style Workspace Sandbox**: PowerShell UTF-8 via `-EncodedCommand` (UTF-16LE Base64) with automatic UTF-8 BOM temp `.ps1` file spill for scripts > 2.5 KB (avoiding the Windows `CreateProcessW` 32 KB command-line limit), up to 300s build timeout (`shell_exec` `timeout_sec`), bounded pipe readers, `taskkill /T /F` full process-tree cleanup on timeout, 16KB UTF-8 output truncation, native Win32 `ShellExecuteW` for `open_app` (zero `cmd.exe` injection), binary file NUL guard on `fs_read`, strict workspace containment (`workspace_standard` keeps all `fs_list`/`fs_read`/`fs_write`/`shell_exec`/`set_workspace` operations strictly inside the authorized workspace directory), dynamic `set_workspace` subdirectory switching, and 100-entry `dispatch_id` idempotency cache.
- **CDN-Safe HTTP Long-Polling Transport**: Uses non-idempotent `POST /api/bridge/poll` (10s hold + 15s heartbeat) as the sole built-in transport (WSS option honestly marked unavailable in UI and legacy `wss` configs coerced cleanly to `http_poll`) so reverse proxies and CDNs (such as Tencent EdgeOne, Cloudflare, and Nginx) never cache, prefetch, duplicate-retry, or time out queued bridge commands.

**Build Both Installer & Portable ZIP Locally (Windows x64)**:

```powershell
# Requires Rust toolchain (x86_64-pc-windows-gnu or msvc) + NSIS (makensis.exe)
powershell -ExecutionPolicy Bypass -File desktop/scripts/build-windows-exe.ps1 -OutDir .\desktop\release
```

### 9.2 Step-by-Step Windows Desktop Connection Tutorial (Illustrated)

> **Prerequisites**: Deploy your Gemini-to-Gemini server first (Section 4 Docker or Sections 6–7 Source). All screenshots below use placeholder addresses (`https://gemini.example.com`) and zero real credentials—replace them with your own public domain or LAN IP.

#### Step 1: Download, Launch, and Enter Your Server URL

Download `Gemini-Desktop-1.5.2-x64.exe` (or the NSIS installer / portable ZIP) from [GitHub Releases](https://github.com/mumuhaha487/gemini-to-gemini/releases) and launch it. First run opens the initial configuration page automatically:

1. **① Enter Server URL**: Fill in your self-hosted URL under **1. Public Server URL** (e.g. `https://gemini.example.com` or `http://192.168.1.100:18848`).
2. **② Save & Enter Workspace**: Leave `Host ID / Host Secret` blank for now—click **Save & Encrypt**, then click **Enter Workspace** at top-right and sign in with your platform account.

<p align="center">
  <img src="./docs/assets/desktop-tutorial-1-first-launch.png" alt="Step 1: Enter server URL and save on first launch" width="92%" />
</p>

#### Step 2: Open Local Bridge & Token Manager

Once signed into the workspace, open the Local Bridge manager through **either entry point** (note: this entry is displayed exclusively inside the Windows Desktop App and hidden in regular web browsers):

- **① Recommended**: Click **Token Manager (`令牌管理`)** directly on the desktop top bar.
- **② Alternative**: Click the bottom-left **Settings (`⚙`) → Local Bridge & Tokens (`本地桥接与令牌`)**.

<p align="center">
  <img src="./docs/assets/desktop-tutorial-2-open-bridge.png" alt="Step 2: Open Token Manager from top bar or Settings menu" width="92%" />
</p>

#### Step 3: One-Click Auto-Bind Your Windows PC (Zero Copy-Paste)

On the **Local Bridge & Access Tokens** page, click **+ Bind Local PC (`+ 绑定本机`)**:

1. **① Device Name**: Enter a friendly PC name (e.g. `My-Windows-PC`).
2. **② Authorized Workspace Directory**: Enter the local folder Gemini is allowed to operate in (e.g. `D:\workspace`; under default `workspace_standard`, all file & shell operations stay strictly confined inside this root).
3. **③ Create & Auto-Bind**: Click **Create Host & Generate Root Key (`创建主机并生成根密钥`)**—the Desktop EXE receives the credentials automatically via a nonce-authenticated `127.0.0.1` loopback channel, encrypts `HOST_SECRET` via Windows DPAPI, and brings your PC online immediately.

<p align="center">
  <img src="./docs/assets/desktop-tutorial-3-bind-modal.png" alt="Step 3: Fill device name and workspace directory to auto-bind" width="92%" />
</p>

#### Step 4: Verify Online Status & Generate an Access Token Prompt

After binding finishes, your PC comes online automatically:

1. **① Green Top-Bar Status**: Confirm the top-bar badge turns green (**Bridge Online · HTTP Long-Poll**).
2. **② Verify Host & Permissions**: Confirm your PC card shows **Online (`在线`)**; you can switch permission modes (`read_only` / `workspace_standard` / `full_unrestricted`) or access scope (`owner_only` / `any_caller`) anytime.
3. **③ Generate & Copy Connection Prompt**: Choose a token TTL (`2h` / `24h` / `7d` / `30d` / `Permanent`, with optional per-token workspace directory) and click **Generate Key & Copy Prompt (`生成密钥并复制提示词`)** to copy the ready-to-paste `[LOCAL_BRIDGE_INIT]` block containing your live server address.

<p align="center">
  <img src="./docs/assets/desktop-tutorial-4-host-online-token.png" alt="Step 4: Confirm green online status and generate connection prompt" width="92%" />
</p>

#### Step 5: Paste the Prompt in Chat & Start Collaborating

Return to the main chat workspace (**Back to Chat** or **New Chat**):

1. **① Keep Desktop Online**: Keep the green **Bridge Online** status active (closing the window minimizes Gemini Desktop to the Windows system tray so it stays connected in the background).
2. **② Paste Prompt + Task**: Press `Ctrl+V` to paste the copied `[LOCAL_BRIDGE_INIT]` prompt followed by your task description (e.g., inspect project files, write code, or run tests).
3. **③ Click Send (`↑`)**: Gemini will execute commands safely inside your authorized workspace. For complex multi-step coding/building workflows, select **Task Mode (`任务模式`)** below the input box.

<p align="center">
  <img src="./docs/assets/desktop-tutorial-5-send-prompt.png" alt="Step 5: Paste [LOCAL_BRIDGE_INIT] prompt with your task and send" width="92%" />
</p>

#### Step 6: Pause Anytime, Switch Servers, or Manually Import JSON

Click **Bridge Settings (`本机桥接设置`)** on the top bar (or use the Windows system tray menu) anytime:

1. **① One-Click Pause / Resume**: Click **Pause Bridge (`暂停接入`)** on the top bar (or tray menu) to immediately block remote execution; click again to resume.
2. **② Switch Servers Safely**: Change **1. Public Server URL** and save—host credentials are strictly isolated per server origin so old secrets are never leaked across deployments.
3. **③ Manual Cross-Machine Import**: Paste exported binding JSON into **2. Local Bridge Binding** to auto-fill fields (subsequent manual edits are preserved on Save).
4. **④ Adjust Local Permissions**: Change permission tiers or workspace directories directly from the desktop drawer.

<p align="center">
  <img src="./docs/assets/desktop-tutorial-6-settings-drawer.png" alt="Step 6: Desktop bridge settings drawer for pause, server switch, JSON import, and permissions" width="92%" />
</p>

### 9.3 Local Bridge & Dual-Mode Access Tokens Architecture (`#/bridge` — Desktop App Only)

Inside the **Windows Desktop App (`gemini-desktop.exe`)**, open **Settings → Local Bridge & Tokens (`#/bridge`)** or click the top-bar **Token Manager** button (hidden on regular Web / mobile browsers where no local Windows bridge runtime exists; cluster Master handles all `/api/bridge/*` endpoints and Slave nodes reject with `400`):

1. **Bind Host (Zero-Copy Auto-Bind in Desktop EXE)**: Open **Token Manager** on the top bar (or **Settings → Local Bridge & Tokens (`#/bridge`)**) inside `gemini-desktop.exe` (hidden in regular Web browsers), click **+ Bind Local PC**, enter a device name and default workspace directory, and submit—the desktop client automatically receives the one-time binding credentials over a nonce-authenticated `127.0.0.1` loopback channel, encrypts `HOST_SECRET` with Windows DPAPI, and brings the host online immediately with zero manual copy-paste. (For manual migration/import between Windows machines, you can also paste exported **Host Binding JSON** or `Host ID / Host Secret` text into the desktop app's **Bridge Settings** drawer.)
2. **Two-Layer Key Separation & Per-Token Workspace Scoping**:
   - **Host Root Key (`HOST_SECRET`)**: Authenticates the Windows Desktop EXE ↔ Master (CDN-safe `POST /api/bridge/poll` long-polling + 15s heartbeat + optional WSS with auto-fallback) and derives the bidirectional **HMAC-SHA256** signing key (with ±30s timestamp window & anti-replay nonces).
   - **Dual-Mode Access Tokens (Unified Minimal Creator & Hard Delete)**:
     - Create both **Temporary (`g2g_tmp_...`: `2h` / `24h` / `7d` / `30d` / custom up to 30 days)** and **Permanent (`g2g_perm_...`)** tokens from a single compact card with optional per-token workspace override and label.
     - Generated `[LOCAL_BRIDGE_INIT]` prompts automatically include **Public Server URL**, **Public IP**, and **Bridge Gateway** alongside the Host ID, Session, Token, and Authorized Workspace; permanent tokens are shown **once** in a non-dismissible modal (salted SHA-256 hash only in SQLite).
     - Deleting a token hard-deletes it from SQLite and immediately cancels in-flight/queued calls—leaving zero gray "revoked/deleted" clutter in the token list.
3. **Flexible Permission, Workspace Switching & Scope Controls**: Switch live between `read_only`, `workspace_standard` (files and commands stay confined inside the authorized workspace; Gemini can dynamically create/enter subdirectories via `set_workspace` without escaping the sandbox root), and **`full_unrestricted` (zero-prompt full access)** as well as `owner_only` vs **`any_caller` (cross-account token access)**—paired with clear risk callouts, **One-Click Pause** (web + Windows tray), and instant token revocation that immediately cancels queued/in-flight calls.
4. **Safe Assistant-Only Protocol Interceptor (Chat & Long-Task Modes)**: Works across both standard Chat and **Gemini Task** mode (recommended for long multi-step coding/compiling workflows); only intercepts closed `<local_bridge_call>...</local_bridge_call>` blocks (including fenced / entity-escaped variants) emitted by the `assistant` carrying a genuine verified token (ignoring user messages, `[LOCAL_BRIDGE_RESULT]` echoes, and tutorial examples); supports zero-escape `<file_content>...</file_content>` payloads for writing large multi-hundred-line source files without JSON-escaping errors; auto-repairs unescaped Windows paths (`D:\temp\new.txt`); executes at most 1 block per turn (up to 30 chained steps per task with 15-minute / 2,400-event SSE resume buffer); and enforces a smart 2-consecutive-failure circuit breaker (strict on denied/timeout/identical-command failures while permitting iterative compile-fix steps).

### 9.4 Multi-Slot Seamless Lazy Migration

When an administrator reassigns a user from **Slot A** to **Slot B** (or across multiple hops `Slot A → Slot B → Slot C → Slot A`), existing conversations continue seamlessly without manual re-explanation:

- **Decoupled Identity**: Each conversation keeps a stable `local_conv_id` while dynamically updating `(active_slot_id, upstream_conv_id)` on the first new user message (**lazy migration**).
- **Clean Timeline & 20KB Flat Context Packer**: `conversation_turns` stores only clean user/assistant turns (never leaking `[SLOT_MIGRATION_CONTEXT]` on page reload). On migration, the Master packs a strict `<= 20KB` 3-section context (single-layer early summary + cloud attachment placeholders + recent 4–6 clean turns + active bridge session anchor if bound).
- **Concurrency & Atomic Safety**: Guarded by a per-conversation mutex, an in-flight bridge drain lock, and two-phase atomic commit/rollback so failed migrations never corrupt history or create duplicate upstream threads.
- **Top-Bar Route Badge**: Every active chat shows its current slot and latest upstream Gemini conversation ID (e.g., `Slot B · ID: 11 (Continued 1×)`). Clicking opens the **Migration Chain Popover** showing all hops (`Slot A:#1 → Slot B:#11`) with one-click copy buttons.

---

## 10. First Launch & Web Admin Console Walkthrough

1. **Initial Admin Sign-In**: Open `http://<SERVER_IP>:18848`, sign in with the initialized admin account (`user` / `password` unless overridden), and **immediately change both username and password under Admin Console → Users**.
2. **Optional Proxy Setup**: Defaults to `direct`. If needed, open **Admin Console → Proxy & Relay**, pick `HTTP` / `HTTPS` / `SOCKS5h`, enter host/port/optional auth, test connectivity, and save (takes effect immediately without restart).
3. **Remote Google Account Sign-In**: Open **Admin Console → Slots**, click **Remote Login** on `Gemini-Slot-1` (or create additional slots), and complete Google sign-in + 2FA inside the live browser dialog.
4. **Create Users & Assign Slots**: Open **Admin Console → Users → New User**, set role (`user` or `admin`), and bind a local or remote Slave slot. Every user's conversations are strictly isolated.

---

## 11. Environment Variables Reference

All variables are **optional**; see [`.env.example`](./.env.example) for a clean template.

| Variable | Default | Platform | Description |
| :--- | :--- | :--- | :--- |
| `NODE_TYPE` | `master` | All / Docker | Node role: `master` (full UI + admin + cluster controller) or `slave` (admin-only worker node). |
| `SLAVE_INIT_KEY` | `""` | All / Docker | Optional (`NODE_TYPE=slave` initial DB bootstrap only): pre-seeds an initial cluster key (length >= 8). |
| `PORT` | `18848` | All | HTTP listening port. |
| `HOST` | `::` | All | Bind address (`::` dual-stack IPv4+IPv6; use `127.0.0.1` for loopback only). |
| `DATA_DIR` | `<repo>/data` | All | Persistent data directory storing `control.db` and `slots/<slotId>/profile/` (`/app/data` in Docker). |
| `DEFAULT_PROXY` | `""` (`direct`) | All | Initial upstream proxy (`http://`, `https://`, `socks5h://`). Empty = direct host network. Aliases: `DEFAULT_PROXY_URL`, `PROXY_URL`. |
| `ADMIN_INIT_USER` | `user` | All / Docker | Initial admin username on empty DB (**change immediately after deployment**). |
| `ADMIN_INIT_PASSWORD` | `password` | All / Docker | Initial admin password on empty DB (**change immediately after deployment**). |
| `SITE_DOMAIN` | `""` | All | Optional display domain shown in the Admin Console. |
| `CHROME_NATIVE_X11` | `0` (`1` in Docker) | Linux / Docker | Set `1` for native desktop Chrome + X11 input/clipboard engine; `0` uses Playwright Chromium. |
| `CHROME_NO_SANDBOX` | Auto in Docker | Linux / Docker | Automatically enabled inside containers (`/.dockerenv`); set `0` if using `--security-opt seccomp=unconfined`. |
| `DISPLAY` | `:77` | Linux / Docker | Xvfb display number when `CHROME_NATIVE_X11=1`. |
| `CHROME_EXECUTABLE_PATH` | Auto-detected | All | Custom path to Chrome/Chromium binary. |
| `SLOT_MAX_CONCURRENT_TABS` | `6` | All | Maximum parallel browser tabs per Google slot. |
| `LOCAL_TEXT_CACHE` | `0` (`1` in Docker) | All | Set `1` to enable background plain-text conversation caching (zero binary media stored on disk). |
| `LOCAL_TEXT_SYNC_INTERVAL_MS` | `90000` | All | Background text sync interval in ms (minimum `15000`). |
| `SHARED_BROWSER` | `0` | All | Set `1` to share one Chromium process across slots for low-RAM (2 GB) servers. |
| `SLOT_IDLE_HIBERNATE_MS` | `0` | All | Idle slot hibernation timeout in ms when `SHARED_BROWSER=1` (`0` disables hibernation). |
| `PROXY_WAIT_MAX_MS` | `90000` | All | Max startup wait for proxy readiness (non-blocking in `direct` mode). |
| `SKIP_SLOT_WARMUP` | `0` | All | Set `1` to lazy-start slot browsers on first request instead of at boot. |
| `UPDATE_CHECK_DISABLED` | `0` | All | Set `1` to disable the silent admin-only version update check. |
| `UPDATE_CHECK_REPO` | `mumuhaha487/gemini-to-gemini` | All | Optional custom `owner/repo` target for version update checks. |
| `WEB_DIST_DIR` | `<repo>/web/dist` | All | Custom path to built frontend static assets. |

---

## 12. Reverse Proxy & Tunnel Configuration

When serving HTTPS via **Nginx / Caddy / Cloudflare Tunnel / FRP**, make sure to:

1. **Disable response buffering** so SSE tokens and live remote browser frames stream smoothly.
2. **Increase read/send timeouts** (`>= 300s`, ideally `600s`) for Deep Research, Task mode, and image generation.
3. **Raise upload limits** (`client_max_body_size 200m`) for large images, PDFs, and media attachments.
4. **Forward origin headers** (`X-Forwarded-Proto` and `X-Forwarded-For`) for `Secure` cookies and accurate login rate-limiting.

### Minimal Nginx Example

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

        # Required for SSE streaming & remote browser frames
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }
}
```

---

## 13. Automated Tests & Local Development

Includes **230+ automated unit & integration tests** across backend (134+ tests covering multi-tab concurrency, Local Bridge tokens/HMAC/protocol/reliability, multi-slot lazy migration, cluster proxying, version checks, and isolation), frontend (89+ tests), and Windows Desktop Rust core (9 tests covering DPAPI, cross-language HMAC canonicalization, path sandbox, binary guard, PowerShell UTF-8 `-EncodedCommand`, and process-tree timeout cleanup):

```bash
# Frontend tests
npm run test:web

# Backend tests (Linux / macOS)
DATA_DIR=$(mktemp -d) npm run test:server

# Backend tests (Windows PowerShell)
$env:DATA_DIR = "$env:TEMP\gemini-test-data"; npm run test:server

# Windows Desktop Rust core tests
cargo test --manifest-path desktop/src-tauri/Cargo.toml
```

Frontend Vite dev server with hot module reload:

```bash
npm run dev:web
```

---

## 14. Troubleshooting (FAQ)

### Q1: `Cannot find package 'node:sqlite'` on startup?
- Upgrade to **Node.js >= 22.12.0** (`node -v`).

### Q2: Blank page or missing `web/dist` warning?
- Build the frontend first: `npm --prefix web install && npm --prefix web run build`, then restart the server.

### Q3: Google sign-in says "This browser or app may not be secure" or Neon/Carbon fails to respond?
- Pure headless Chromium is more likely to trigger Google BotGuard checks. On Linux, switch to **Native Desktop Chrome + Xvfb X11 mode** (`CHROME_NATIVE_X11=1`, `DISPLAY=:77`, non-root user) and verify your egress IP has clean reputation.

### Q4: Why does Admin Console show `proxyReachable: false`?
- The host cannot directly reach `https://www.google.com/generate_204`. This does **not** block Admin Console startup—simply open **Proxy & Relay**, enter your proxy, and click **Test Connectivity**.

### Q5: How do I reset local data or recover a forgotten admin password?
- Stop the server and remove `data/control.db` (or the entire `DATA_DIR`), then restart to re-initialize the default `user` / `password` admin account (change immediately after logging in).

---

## 15. Security, Privacy & Compliance

1. **Never commit runtime state**: `data/` (containing `control.db` and browser `profile/` cookies) and `.env` are git-ignored—never force-commit them to any public repository.
2. **Always use HTTPS in production**: Terminate TLS at your reverse proxy or tunnel and replace the default admin credentials immediately.
3. **Responsible Use**: This repository is open-sourced strictly for educational and self-hosted experimentation. Users are responsible for complying with applicable laws and Google Gemini's Terms of Service.

---

## 16. Community Links

- **[LINUX DO](https://linux.do/)** — A sincere, friendly, and professional developer & tech community
