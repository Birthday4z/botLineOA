param(
  [string]$ServiceName = 'LinePhotoBot'
)

$ErrorActionPreference = 'Stop'

$appDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $appDir

if (-not (Test-Path (Join-Path $appDir '.git'))) {
  Write-Error "Folder '$appDir' is not a Git repository. Clone the repo from GitHub once first (keep your existing .env and data/ folder)."
  exit 1
}

$gitCmd = Get-Command git -ErrorAction SilentlyContinue
if (-not $gitCmd) {
  Write-Error 'Git not found in PATH. Install Git for Windows and try again.'
  exit 1
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error 'Node.js not found in PATH. Install Node.js 20+ and try again.'
  exit 1
}

Write-Host "1/4 Pulling latest code from GitHub..."
git pull --ff-only
if ($LASTEXITCODE -ne 0) {
  throw "git pull failed (exit code $LASTEXITCODE). Check your network, GitHub login, or local edits."
}

Write-Host "2/4 Checking JavaScript syntax..."
node --check (Join-Path $appDir 'server.js')
if ($LASTEXITCODE -ne 0) { throw 'Syntax check failed for server.js' }

$libDir = Join-Path $appDir 'lib'
if (Test-Path $libDir) {
  Get-ChildItem -Path $libDir -Filter '*.js' | ForEach-Object {
    node --check $_.FullName
    if ($LASTEXITCODE -ne 0) { throw "Syntax check failed for $($_.Name)" }
  }
}

$appJs = Join-Path $appDir 'public\app.js'
if (Test-Path $appJs) {
  node --check $appJs
  if ($LASTEXITCODE -ne 0) { throw 'Syntax check failed for public\app.js' }
}
$galleryJs = Join-Path $appDir 'public\gallery.js'
if (Test-Path $galleryJs) {
  node --check $galleryJs
  if ($LASTEXITCODE -ne 0) { throw 'Syntax check failed for public\gallery.js' }
}
Write-Host 'Syntax OK.'

Write-Host "3/4 Restarting Windows Service '$ServiceName'..."
$svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if (-not $svc) {
  Write-Warning "Service '$ServiceName' is not installed yet. Code was updated."
  Write-Warning "Run install-service.bat as Administrator to install and start the service."
  exit 0
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Error 'Please right-click update.bat and choose "Run as administrator" so it can restart the Windows Service.'
  exit 1
}

$nssmPath = $null
$nssmCmd = Get-Command nssm -ErrorAction SilentlyContinue
if ($nssmCmd) {
  $nssmPath = $nssmCmd.Source
} elseif (Test-Path 'C:\nssm\nssm.exe') {
  $nssmPath = 'C:\nssm\nssm.exe'
}

if ($nssmPath) {
  & $nssmPath restart $ServiceName
  if ($LASTEXITCODE -ne 0) {
    throw "NSSM restart failed with exit code $LASTEXITCODE"
  }
} else {
  Restart-Service -Name $ServiceName -Force -ErrorAction Stop
}

Write-Host '4/4 Checking /health endpoint...'
$port = '3000'
$hostAddr = '127.0.0.1'
$envFile = Join-Path $appDir '.env'
if (Test-Path $envFile) {
  foreach ($rawLine in Get-Content $envFile -Encoding UTF8) {
    $line = $rawLine.Trim()
    if ($line -match '^PORT\s*=\s*"?(\d+)"?\s*$') {
      $port = $Matches[1]
    } elseif ($line -match '^HOST\s*=\s*"?([^"\s]+)"?\s*$') {
      $hostAddr = $Matches[1]
    }
  }
}
if ($hostAddr -eq '0.0.0.0' -or $hostAddr -eq '::') {
  $hostAddr = '127.0.0.1'
}

$healthUrl = "http://${hostAddr}:${port}/health"
$healthy = $false
for ($i = 1; $i -le 6; $i++) {
  Start-Sleep -Seconds 2
  try {
    $res = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 5
    if ($res.ok -eq $true) {
      Write-Host "Update completed! Health check passed ($healthUrl)."
      $healthy = $true
      break
    }
  } catch {
    Write-Host "Waiting for service... attempt $i"
  }
}

if (-not $healthy) {
  throw "Service restarted, but health check failed at $healthUrl. Check logs\bot.log and logs\service-err.log."
}
