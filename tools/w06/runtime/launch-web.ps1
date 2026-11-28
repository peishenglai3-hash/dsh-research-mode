# Start an isolated DSH web host (Desktop CLI 0.2.3-alpha.2), detached, stdout/stderr to files.
# Usage: pwsh -File launch-web.ps1 -Profile w05test -Port 5199
# Returns immediately with the child PID; poll <OutDir>\stdout.txt for the entry URL.
param(
  [string]$Profile = 'w05test',
  [int]$Port = 5199,
  [string]$OutDir = 'D:\DSH-Projects\dsh-research-mode-w06-runtime\.dsh-scratch\web'
)

$exe = 'C:\Users\35636\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe'
$bin = 'C:\Users\35636\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$outFile = Join-Path $OutDir 'stdout.txt'
$errFile = Join-Path $OutDir 'stderr.txt'
$pidFile = Join-Path $OutDir 'pid.txt'
Remove-Item $outFile, $errFile, $pidFile -ErrorAction SilentlyContinue

# The child inherits this process environment: force Electron's Node mode and make
# sure no ambient profile selection overrides --profile.
$env:ELECTRON_RUN_AS_NODE = '1'
foreach ($k in @('DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_SESSION_ID', 'DSH_WEB_URL', 'DSH_SHELL')) {
  Remove-Item "env:$k" -ErrorAction SilentlyContinue
}

$p = Start-Process -FilePath $exe -NoNewWindow -PassThru `
  -ArgumentList @("`"$bin`"", '--profile', $Profile, '--host', '127.0.0.1', '--port', $Port, '--no-open') `
  -RedirectStandardOutput $outFile -RedirectStandardError $errFile
Set-Content -Path $pidFile -Value $p.Id -Encoding ASCII
Write-Output "started pid=$($p.Id) profile=$Profile port=$Port out=$outFile"
