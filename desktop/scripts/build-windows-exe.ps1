# Build & Release Packaging Script for Gemini Desktop (Windows x64)
# Produces ALL THREE Windows distribution formats + SHA256SUMS.txt:
#   1. Standalone Executable:  Gemini-Desktop-<ver>-x64.exe (self-contained on MSVC builds)
#   2. Windows NSIS Installer: Gemini-Desktop-<ver>-x64-setup.exe
#   3. Portable Archive:       Gemini-Desktop-<ver>-x64-portable.zip
param(
  [string]$OutDir = "",
  [string]$Version = "",
  [switch]$SkipTests
)

$ErrorActionPreference = "Stop"
$DesktopDir = Split-Path -Parent $PSScriptRoot
$CargoToml = Join-Path $DesktopDir "src-tauri\Cargo.toml"
$IconPath = Join-Path $DesktopDir "src-tauri\icons\icon.ico"
$NsiScript = Join-Path $PSScriptRoot "installer.nsi"
$StopScriptPath = Join-Path $PSScriptRoot "stop-target-instance.ps1"

if ([string]::IsNullOrWhiteSpace($Version)) {
  $CargoContent = Get-Content $CargoToml -Raw
  if ($CargoContent -match '(?m)^version\s*=\s*"([^"]+)"') {
    $Version = $Matches[1]
  } else {
    throw "Could not determine version from $CargoToml; pass -Version explicitly."
  }
}

if ([string]::IsNullOrWhiteSpace($OutDir)) {
  $OutDir = Join-Path $DesktopDir "release"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$ToolchainArgs = @()
if (-not (Get-Command link.exe -ErrorAction SilentlyContinue) -and (Get-Command gcc.exe -ErrorAction SilentlyContinue)) {
  Write-Host "[Gemini Desktop] Using MinGW-w64 GNU toolchain (+stable-x86_64-pc-windows-gnu)"
  $ToolchainArgs = @("+stable-x86_64-pc-windows-gnu")
}

if (-not $SkipTests) {
  Write-Host "[Gemini Desktop] Running Rust unit tests..."
  cargo @ToolchainArgs test --manifest-path $CargoToml
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Host "[Gemini Desktop] Building optimized release Windows .exe..."
cargo @ToolchainArgs build --release --manifest-path $CargoToml
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$ReleaseBinDir = Join-Path $DesktopDir "src-tauri\target\release"
$ExePath = Join-Path $ReleaseBinDir "gemini-desktop.exe"
if (-not (Test-Path $ExePath)) {
  throw "Expected binary not found at $ExePath"
}

$WebView2Dll = Join-Path $ReleaseBinDir "WebView2Loader.dll"
$HasWebView2Dll = Test-Path $WebView2Dll

# Generate user-facing portable / installer usage guide (UTF-8 with BOM for clean Windows Notepad rendering)
$UsageGuidePath = Join-Path $OutDir "README.txt"
$UsageText = @"
Gemini Desktop v$Version (Windows x64) — 使用说明
=================================================

一、版本区别
1. 安装包版本（Gemini-Desktop-$Version-x64-setup.exe）
   - 双击即可向导式安装至 %LOCALAPPDATA%\GeminiDesktop（无需管理员 UAC 权限），自动创建桌面与开始菜单快捷方式及 Windows 卸载入口。
2. 免安装压缩包版本（Gemini-Desktop-$Version-x64-portable.zip）
   - 解压到任意英文或中文目录后，直接双击 gemini-desktop.exe 即可运行。
3. 单文件可执行程序（Gemini-Desktop-$Version-x64.exe）
   - GitHub Actions MSVC 正式构建版本已静态链接 WebView2 Loader，下载后直接双击即可运行，无需安装或额外 DLL。

二、首次使用配置
1. 首次启动后，在「1. 公网服务器地址」输入您部署的 Gemini Web 地址（例如 https://gemini.example.com 或 http://192.168.x.x:18848），点击「保存并加密应用」并进入工作台。
2. 在本桌面客户端顶栏点击「令牌管理」（或工作台左下角「设置 -> 本地桥接与令牌」；该入口仅在桌面客户端内显示，普通浏览器不显示），点击「+ 绑定本机」即可自动加密绑定并上线。
3. 若需手工导入，也可以复制绑定配置 JSON 粘贴至桌面端「本机桥接设置」后直接保存，或在填充后继续手工修改任意字段再保存（以最后编辑的字段为准）。
4. 主机根密钥（Host Secret）按服务器来源隔离，并通过 Windows DPAPI 加密后写入 %APPDATA%\GeminiDesktop\config.json，绝不明文落盘；若配置文件意外损坏，程序会原样保留损坏文件并提示备份恢复。
5. 本机桥接传输通道统一采用 HTTP 长轮询（POST /api/bridge/poll），100% 穿透反向代理与 CDN。

三、托盘后台守护与安全说明
- 点击窗口关闭按钮时，桌面端会最小化到 Windows 系统托盘继续保持本地桥接在线。
- 托盘右键菜单支持随时「一键暂停本地桥接 / 恢复本地桥接接入 / 完全退出」。
- 系统要求：Windows 10 / 11 (x64)，内置或已安装 Microsoft Edge WebView2 Runtime。
"@
[System.IO.File]::WriteAllText($UsageGuidePath, $UsageText, [System.Text.UTF8Encoding]::new($true))

# 0. Copy Standalone Executable (.exe)
$StandaloneExe = Join-Path $OutDir "Gemini-Desktop-$Version-x64.exe"
Copy-Item $ExePath $StandaloneExe -Force
$StandaloneMb = [Math]::Round((Get-Item $StandaloneExe).Length / 1MB, 2)
Write-Host "[Gemini Desktop] Standalone EXE ready: $StandaloneExe ($StandaloneMb MB)"

# 1. Build Portable ZIP package
$PortableStage = Join-Path $env:TEMP ("gemini-desktop-portable-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $PortableStage | Out-Null
try {
  Copy-Item $ExePath (Join-Path $PortableStage "gemini-desktop.exe") -Force
  Copy-Item $UsageGuidePath (Join-Path $PortableStage "README.txt") -Force
  if ($HasWebView2Dll) {
    Copy-Item $WebView2Dll (Join-Path $PortableStage "WebView2Loader.dll") -Force
  }
  $PortableZip = Join-Path $OutDir "Gemini-Desktop-$Version-x64-portable.zip"
  if (Test-Path $PortableZip) { Remove-Item $PortableZip -Force }
  Compress-Archive -Path (Join-Path $PortableStage "*") -DestinationPath $PortableZip -CompressionLevel Optimal
  $ZipMb = [Math]::Round((Get-Item $PortableZip).Length / 1MB, 2)
  Write-Host "[Gemini Desktop] Portable ZIP ready: $PortableZip ($ZipMb MB)"
} finally {
  if (Test-Path $PortableStage) { Remove-Item $PortableStage -Recurse -Force }
}

# 2. Build Windows NSIS Installer (.exe)
$MakensisCmd = Get-Command makensis -ErrorAction SilentlyContinue
$MakensisPath = if ($MakensisCmd) {
  $MakensisCmd.Source
} elseif (Test-Path "$env:LOCALAPPDATA\tauri\NSIS\makensis.exe") {
  "$env:LOCALAPPDATA\tauri\NSIS\makensis.exe"
} elseif (Test-Path "C:\Program Files (x86)\NSIS\makensis.exe") {
  "C:\Program Files (x86)\NSIS\makensis.exe"
} elseif (Test-Path "C:\Program Files\NSIS\makensis.exe") {
  "C:\Program Files\NSIS\makensis.exe"
} else {
  ""
}

if ([string]::IsNullOrWhiteSpace($MakensisPath)) {
  throw "makensis.exe not found! Install NSIS or ensure %LOCALAPPDATA%\tauri\NSIS\makensis.exe exists."
}

$InstallerExe = Join-Path $OutDir "Gemini-Desktop-$Version-x64-setup.exe"
if (Test-Path $InstallerExe) { Remove-Item $InstallerExe -Force }

$NsisArgs = @(
  "/INPUTCHARSET", "UTF8",
  "/DAPP_VERSION=$Version",
  "/DEXE_PATH=$ExePath",
  "/DICON_PATH=$IconPath",
  "/DREADME_PATH=$UsageGuidePath",
  "/DSTOP_SCRIPT_PATH=$StopScriptPath",
  "/DOUT_FILE=$InstallerExe"
)
if ($HasWebView2Dll) {
  $NsisArgs += "/DWEBVIEW2_DLL=$WebView2Dll"
}
$NsisArgs += $NsiScript

Write-Host "[Gemini Desktop] Building NSIS Windows installer with $MakensisPath..."
& $MakensisPath @NsisArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Remove-Item $UsageGuidePath -Force -ErrorAction SilentlyContinue

$SetupMb = [Math]::Round((Get-Item $InstallerExe).Length / 1MB, 2)
Write-Host "[Gemini Desktop] Windows NSIS Installer ready: $InstallerExe ($SetupMb MB)"

# 3. Generate SHA256SUMS.txt for all produced artifacts
$ArtifactFiles = @(
  $StandaloneExe,
  $InstallerExe,
  $PortableZip
)
$ChecksumLines = foreach ($f in $ArtifactFiles) {
  $hash = (Get-FileHash -Path $f -Algorithm SHA256).Hash.ToLowerInvariant()
  "$hash  $(Split-Path -Leaf $f)"
}
$ChecksumPath = Join-Path $OutDir "SHA256SUMS.txt"
[System.IO.File]::WriteAllText($ChecksumPath, ($ChecksumLines -join "`n") + "`n", [System.Text.UTF8Encoding]::new($false))
Write-Host "[Gemini Desktop] Checksums ready: $ChecksumPath"

Get-ChildItem $OutDir | Select-Object Name, Length, LastWriteTime
