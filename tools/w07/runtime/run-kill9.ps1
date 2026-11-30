# W07 D1-02: real kill -9 inside the (payload, sidecar) transaction.
#
# Each attempt boots ONE isolated host that calls the shipped `recordArtifact` with a payload large
# enough to keep the publish window open, waits for the probe's own "armed" flag, then terminates
# that process with TerminateProcess (the Windows equivalent of kill -9: no handlers, no flush).
# A SECOND isolated host then reads the project with the shipped listing function, so the verdict
# is "does the product recognise the torn state", not "did a file look odd to the operator".
#
# Usage:
#   & .\run-kill9.ps1                       # 6 attempts, delays 60..900 ms
#   & .\run-kill9.ps1 -Delays 120,300 -Bytes 33554432
param(
  [int[]]$Delays = @(60, 150, 260, 380, 520, 900),
  [int]$Bytes = 50331648,
  [string]$Workspace = 'D:\DSH-Projects\dsh-research-mode-w07-runtime\.dsh-scratch\w07\race',
  [string]$OutRoot = 'D:\DSH-Projects\dsh-research-mode-w07-runtime\.dsh-scratch\w07\kill9',
  [int]$PortBase = 5231
)

$repo = 'D:\DSH-Projects\dsh-research-mode-w07-runtime'
$patch = Join-Path $repo 'tools\w07\runtime\w07-probe.patch.yml'
$stamp = Get-Date -Format 'HHmmss'
$runDir = Join-Path $OutRoot "run-$stamp"
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
$projectDir = Join-Path $Workspace '.research\projects\w07-race'
if (Test-Path $projectDir) { Remove-Item $projectDir -Recurse -Force }
$results = @()

for ($index = 0; $index -lt $Delays.Count; $index++) {
  $delay = $Delays[$index]
  $tag = "k$index"
  $fill = 97 + $index
  $port = $PortBase + $index
  $attemptDir = Join-Path $runDir "attempt-$index-$delay"
  New-Item -ItemType Directory -Force -Path $attemptDir | Out-Null

  # 1. Boot the victim host (mode kill9) and wait for its own armed flag.
  $victim = & node (Join-Path $repo 'tools\w07\runtime\spawn-host.mjs') --port $port --patch $patch --out (Join-Path $attemptDir 'victim') `
    --env 'W07_MODE=kill9' --env "W07_WS=$Workspace" --env "W07_OUT=$attemptDir" --env "W07_TAG=$tag" `
    --env 'W07_HOST_PKG=C:\Users\35636\.dsh\profiles\w05test\node_modules\@peisheng_lai\dsh-research-host' `
    --env "W07_KILL_BYTES=$Bytes" --env "W07_KILL_FILL=$fill" | ConvertFrom-Json
  $victimPid = $victim.pid
  $flag = Join-Path $attemptDir "kill9-armed-$victimPid.flag"
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $deadline -and -not (Test-Path $flag)) { Start-Sleep -Milliseconds 120 }
  $armed = Test-Path $flag

  # 2. Terminate hard, mid-transaction.
  $killedAt = Get-Date
  $killOk = $false
  if ($armed) {
    Start-Sleep -Milliseconds $delay
    try {
      Stop-Process -Id $victimPid -Force -ErrorAction Stop
      $killOk = $true
    } catch { }
  }
  Start-Sleep -Milliseconds 600
  $victimAlive = $null -ne (Get-Process -Id $victimPid -ErrorAction SilentlyContinue)

  # 3. Look at the bytes that survived.
  $artifactsDir = Join-Path $projectDir 'artifacts'
  $files = @()
  if (Test-Path $artifactsDir) {
    $files = Get-ChildItem $artifactsDir -File | Select-Object Name, Length
  }
  $payloads = @($files | Where-Object { $_.Name -match '^[0-9a-fA-F]{64}$' })
  $sidecars = @($files | Where-Object { $_.Name -match '^[0-9a-fA-F]{64}\.json$' })
  $temps = @($files | Where-Object { $_.Name -match '\.tmp$' })

  # 4. A second, fresh host reads the project through the shipped listing function.
  $readPort = $port + 100
  $readResult = $null
  $reader = & node (Join-Path $repo 'tools\w07\runtime\spawn-host.mjs') --port $readPort --patch $patch --out (Join-Path $attemptDir 'reader') `
    --env 'W07_MODE=read' --env "W07_WS=$Workspace" --env "W07_OUT=$attemptDir" --env "W07_TAG=read-$tag" `
    --env 'W07_PROJECT_READ=w07-race' `
    --env 'W07_HOST_PKG=C:\Users\35636\.dsh\profiles\w05test\node_modules\@peisheng_lai\dsh-research-host' | ConvertFrom-Json
  $readFile = Join-Path $attemptDir "probe-read-$($reader.pid).json"
  $deadline = (Get-Date).AddSeconds(70)
  while ((Get-Date) -lt $deadline -and -not (Test-Path $readFile)) { Start-Sleep -Milliseconds 250 }
  if (Test-Path $readFile) { $readResult = Get-Content $readFile -Raw | ConvertFrom-Json }
  try { Stop-Process -Id $reader.pid -Force -ErrorAction SilentlyContinue } catch { }

  $readCases = @()
  if ($readResult) { $readCases = $readResult.cases }
  $artifactCase = $readCases | Where-Object { $_.name -eq 'read-artifacts' } | Select-Object -First 1
  $problems = @()
  if ($artifactCase -and $artifactCase.PSObject.Properties.Name -contains 'problems') { $problems = $artifactCase.problems }

  $results += [pscustomobject]@{
    attempt = $index
    delayMs = $delay
    victimPid = $victimPid
    armed = $armed
    killed = $killOk
    victimStillAlive = $victimAlive
    killedAt = $killedAt.ToString('o')
    payloads = $payloads.Count
    sidecars = $sidecars.Count
    strayTemps = $temps.Count
    tempNames = ($temps.Name -join ';')
    problems = ($problems | ConvertTo-Json -Compress -Depth 5)
    readableArtifacts = if ($artifactCase) { ($artifactCase.artifacts | Measure-Object).Count } else { $null }
  }
  Write-Output ("attempt {0} delay={1}ms armed={2} killed={3} payloads={4} sidecars={5} temps={6} problems={7}" -f `
    $index, $delay, $armed, $killOk, $payloads.Count, $sidecars.Count, $temps.Count, ($problems | ConvertTo-Json -Compress -Depth 5))
}

$results | Format-Table -AutoSize | Out-String -Width 250
$results | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $runDir 'kill9-summary.json') -Encoding UTF8
Write-Output "summary: $(Join-Path $runDir 'kill9-summary.json')"
