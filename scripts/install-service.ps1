param(
  [string]$ServiceName = 'LinePhotoBot'
)

$ErrorActionPreference = 'Stop'

# Ensure running as Administrator
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Error 'Please right-click install-service.bat and choose "Run as administrator".'
  exit 1
}

$appDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$serverJs = Join-Path $appDir 'server.js'
$envFile = Join-Path $appDir '.env'
$logDir = Join-Path $appDir 'logs'

if (-not (Test-Path $serverJs)) {
  Write-Error "Cannot find server.js at $serverJs"
  exit 1
}

if (-not (Test-Path $envFile)) {
  Write-Host 'Note: .env not found (optional). You can configure the bot directly via the Web Setup Wizard on http://127.0.0.1:3001'
}

# Locate Node.js
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error 'Node.js not found in PATH. Install Node.js 20+ and try again.'
  exit 1
}
$nodePath = $nodeCmd.Source

# Locate NSSM
$nssmPath = $null
$nssmCmd = Get-Command nssm -ErrorAction SilentlyContinue
if ($nssmCmd) {
  $nssmPath = $nssmCmd.Source
} elseif (Test-Path 'C:\nssm\nssm.exe') {
  $nssmPath = 'C:\nssm\nssm.exe'
}
if (-not $nssmPath) {
  Write-Error 'NSSM not found. Install via "winget install NSSM.NSSM" or place nssm.exe at C:\nssm\nssm.exe.'
  exit 1
}

New-Item -ItemType Directory -Path $logDir -Force | Out-Null

# Remove existing service cleanly before re-registering
$existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "Stopping and updating existing service '$ServiceName'..."
  & $nssmPath stop $ServiceName | Out-Null
  & $nssmPath remove $ServiceName confirm | Out-Null
}

Write-Host "Installing Windows Service '$ServiceName'..."
& $nssmPath install $ServiceName $nodePath "`"$serverJs`""
if ($LASTEXITCODE -ne 0) { throw "nssm install failed ($LASTEXITCODE)" }

& $nssmPath set $ServiceName AppDirectory $appDir | Out-Null
& $nssmPath set $ServiceName Description 'LINE Group Photo Bot (auto-downloads group chat images)' | Out-Null
& $nssmPath set $ServiceName Start SERVICE_AUTO_START | Out-Null
& $nssmPath set $ServiceName AppStdout (Join-Path $logDir 'service-out.log') | Out-Null
& $nssmPath set $ServiceName AppStderr (Join-Path $logDir 'service-err.log') | Out-Null
& $nssmPath set $ServiceName AppRotateFiles 1 | Out-Null
& $nssmPath set $ServiceName AppRotateOnline 1 | Out-Null
& $nssmPath set $ServiceName AppRotateBytes 5242880 | Out-Null
& $nssmPath set $ServiceName AppRestartDelay 5000 | Out-Null

Write-Host "Starting service '$ServiceName'..."
& $nssmPath start $ServiceName
if ($LASTEXITCODE -ne 0) { throw "nssm start failed ($LASTEXITCODE)" }

Start-Sleep -Seconds 2
$svc = Get-Service -Name $ServiceName
Write-Host "Service '$ServiceName' status: $($svc.Status)"
Write-Host "Logs: $logDir\bot.log and $logDir\service-err.log"
