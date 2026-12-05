# Build script for Gemini Desktop (Tauri 2 Windows .exe + optional NSIS installer)
param(
  [switch]$Installer
)

$ErrorActionPreference = "Stop"
$DesktopDir = Split-Path -Parent $PSScriptRoot
$CargoToml = Join-Path $DesktopDir "src-tauri\Cargo.toml"

$ToolchainArgs = @()
if (-not (Get-Command link.exe -ErrorAction SilentlyContinue) -and (Get-Command gcc.exe -ErrorAction SilentlyContinue)) {
  Write-Host "[Gemini Desktop] Using installed MinGW-w64 GNU toolchain (+stable-x86_64-pc-windows-gnu)"
  $ToolchainArgs = @("+stable-x86_64-pc-windows-gnu")
}

Write-Host "[Gemini Desktop] Running Rust unit tests..."
cargo @ToolchainArgs test --manifest-path $CargoToml
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "[Gemini Desktop] Building release Windows .exe..."
cargo @ToolchainArgs build --release --manifest-path $CargoToml
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$ExePath = Join-Path $DesktopDir "src-tauri\target\release\gemini-desktop.exe"
if (-not (Test-Path $ExePath)) {
  throw "Expected binary not found at $ExePath"
}

$SizeMb = [Math]::Round((Get-Item $ExePath).Length / 1MB, 2)
Write-Host "[Gemini Desktop] Standalone Windows EXE ready: $ExePath ($SizeMb MB)"

if ($Installer) {
  $TauriCli = Get-Command cargo-tauri -ErrorAction SilentlyContinue
  $Makensis = Get-Command makensis -ErrorAction SilentlyContinue
  if ($TauriCli -and $Makensis) {
    Write-Host "[Gemini Desktop] Building NSIS installer via cargo tauri build --bundles nsis..."
    Push-Location $DesktopDir
    try {
      cargo tauri build --bundles nsis
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
      Pop-Location
    }
  } else {
    Write-Warning "NSIS installer skipped (requires cargo-tauri and makensis in PATH). Standalone EXE is already built at $ExePath."
  }
}
