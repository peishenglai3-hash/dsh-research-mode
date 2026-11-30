# W07 runtime lane: start ONE isolated DSH web host, detached, stdout/stderr to files.
# Nothing here edits a profile: overlays are passed only as --patch at boot.
#
# Usage:
#   pwsh -File launch-web.ps1 -Port 5211 [-Patches a.yml,b.yml] [-OutDir <dir>] [-Profile w05test]
# Prints "started pid=<n>"; poll <OutDir>\stdout.txt for the entry URL (one-time token).
param(
  [int]$Port = 5211,
  [string]$Profile = 'w05test',
  [string[]]$Patches = @(),
  [string]$OutDir = 'D:\DSH-Projects\dsh-research-mode-w07-runtime\.dsh-scratch\w07\web',
  # Extra environment for the child (probe modes read these).
  [hashtable]$Env = @{}
)

$exe = 'C:\Users\35636\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe'
$bin = 'C:\Users\35636\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$outFile = Join-Path $OutDir 'stdout.txt'
$errFile = Join-Path $OutDir 'stderr.txt'
$pidFile = Join-Path $OutDir 'pid.txt'
Remove-Item $outFile, $errFile, $pidFile -ErrorAction SilentlyContinue

# The child inherits this process environment.
$env:ELECTRON_RUN_AS_NODE = '1'
foreach ($k in @('DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_SESSION_ID', 'DSH_WEB_URL', 'DSH_SHELL')) {
  Remove-Item "env:$k" -ErrorAction SilentlyContinue
}
foreach ($k in $Env.Keys) { Set-Item -Path "env:$k" -Value ([string]$Env[$k]) }

$argList = @("`"$bin`"", '--profile', $Profile, '--host', '127.0.0.1', '--port', [string]$Port, '--no-open')
foreach ($p in $Patches) { $argList += @('--patch', "`"$p`"") }

# PowerShell 5.1 Start-Process merges the environment case-insensitively and aborts when the
# parent has case-variant duplicates (e.g. NO_PROXY + no_proxy). Drop the lower-case twins.
foreach ($k in @(Get-ChildItem env: | ForEach-Object { $_.Name })) {
  $twin = $k.ToUpperInvariant()
  if ($k -cne $twin -and (Test-Path "env:$twin")) { Remove-Item "env:$k" -ErrorAction SilentlyContinue }
}

$p = Start-Process -FilePath $exe -NoNewWindow -PassThru `
  -ArgumentList $argList `
  -RedirectStandardOutput $outFile -RedirectStandardError $errFile
Set-Content -Path $pidFile -Value $p.Id -Encoding ASCII
Write-Output "started pid=$($p.Id) profile=$Profile port=$Port patches=$($Patches.Count) out=$outFile"
