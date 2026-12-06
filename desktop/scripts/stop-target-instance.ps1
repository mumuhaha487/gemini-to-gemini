# Path-scoped graceful stop helper for Gemini Desktop Windows NSIS Installer / Uninstaller.
# Guarantees:
#   1. ONLY inspects processes whose normalized full ExecutablePath matches -TargetExePath (case-insensitive).
#      NEVER kills portable or other installations in different directories!
#   2. Requests graceful close first (CloseMainWindow) and waits up to -GraceTimeoutMs.
#   3. If still running after grace timeout:
#      - Without -ForceAfterGrace: exits with code 2 so the installer prompts the user to decide (Retry / Abort / Force).
#      - With -ForceAfterGrace: terminates ONLY the verified matching PIDs and exits 0.
param(
  [Parameter(Mandatory = $true)]
  [string]$TargetExePath,
  [int]$GraceTimeoutMs = 4500,
  [switch]$ForceAfterGrace
)

$ErrorActionPreference = "Stop"

try {
  $NormalizedTarget = [System.IO.Path]::GetFullPath($TargetExePath).TrimEnd('\')
} catch {
  Write-Error "Invalid target executable path: $TargetExePath"
  exit 1
}

$TargetFileName = [System.IO.Path]::GetFileName($NormalizedTarget)
if ([string]::IsNullOrWhiteSpace($TargetFileName)) {
  Write-Error "Target executable filename is empty."
  exit 1
}

function Get-MatchingTargetProcesses {
  param([string]$NormPath, [string]$ExeName)
  $matches = @()
  try {
    $escaped = $ExeName.Replace("'", "''")
    $cimProcs = Get-CimInstance Win32_Process -Filter "Name='$escaped'" -ErrorAction SilentlyContinue
    foreach ($cp in $cimProcs) {
      if ([string]::IsNullOrWhiteSpace($cp.ExecutablePath)) { continue }
      try {
        $procPath = [System.IO.Path]::GetFullPath($cp.ExecutablePath).TrimEnd('\')
        if ($procPath.Equals($NormPath, [System.StringComparison]::OrdinalIgnoreCase)) {
          $matches += [int]$cp.ProcessId
        }
      } catch {
        continue
      }
    }
  } catch {
    # Fallback to Get-Process + MainModule.FileName
    $baseName = [System.IO.Path]::GetFileNameWithoutExtension($ExeName)
    foreach ($gp in (Get-Process -Name $baseName -ErrorAction SilentlyContinue)) {
      try {
        $mp = $gp.MainModule.FileName
        if ([string]::IsNullOrWhiteSpace($mp)) { continue }
        $procPath = [System.IO.Path]::GetFullPath($mp).TrimEnd('\')
        if ($procPath.Equals($NormPath, [System.StringComparison]::OrdinalIgnoreCase)) {
          $matches += [int]$gp.Id
        }
      } catch {
        continue
      }
    }
  }
  return @($matches | Select-Object -Unique)
}

$matchedPids = @(Get-MatchingTargetProcesses -NormPath $NormalizedTarget -ExeName $TargetFileName)
if ($matchedPids.Count -eq 0) {
  exit 0
}

# Step 1: Request graceful close ONLY for the verified matching PIDs
foreach ($procId in $matchedPids) {
  try {
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($proc -and -not $proc.HasExited) {
      $null = $proc.CloseMainWindow()
    }
  } catch {
    # Ignore individual close request error; check liveness below
  }
}

$deadline = [DateTime]::UtcNow.AddMilliseconds([Math]::Max(200, $GraceTimeoutMs))
while ([DateTime]::UtcNow -lt $deadline) {
  $still = @(Get-MatchingTargetProcesses -NormPath $NormalizedTarget -ExeName $TargetFileName)
  if ($still.Count -eq 0) {
    exit 0
  }
  Start-Sleep -Milliseconds 150
}

$remaining = @(Get-MatchingTargetProcesses -NormPath $NormalizedTarget -ExeName $TargetFileName)
if ($remaining.Count -eq 0) {
  exit 0
}

if (-not $ForceAfterGrace) {
  Write-Host ("TARGET_STILL_RUNNING:" + ($remaining -join ","))
  exit 2
}

# Step 2 (only after explicit user confirmation / -ForceAfterGrace): terminate ONLY verified matching PIDs!
foreach ($procId in $remaining) {
  try {
    Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
  } catch {
    # continue
  }
}

Start-Sleep -Milliseconds 300
$finalCheck = @(Get-MatchingTargetProcesses -NormPath $NormalizedTarget -ExeName $TargetFileName)
if ($finalCheck.Count -eq 0) {
  exit 0
}

Write-Host ("TARGET_STOP_FAILED:" + ($finalCheck -join ","))
exit 3
