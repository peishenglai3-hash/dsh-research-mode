# Start N isolated hosts that share one workspace and one wall-clock instant for the W07 probe.
#
# Usage:
#   & .\run-race.ps1 -Mode h1-raw -Ports 5221,5222 -Tags a,b
#   & .\run-race.ps1 -Mode h1     -Ports 5223,5224 -Tags a,b
#
# Everything is passed through the child environment; nothing writes to a profile.
# Each invocation gets its own run directory, so a previous run's JSON can never be mistaken
# for this run's result.
param(
  [Parameter(Mandatory = $true)][string]$Mode,
  [int[]]$Ports = @(5221, 5222),
  [string[]]$Tags = @('a', 'b'),
  [string]$Workspace = 'D:\DSH-Projects\dsh-research-mode-w07-runtime\.dsh-scratch\w07\race',
  [string]$OutDir = 'D:\DSH-Projects\dsh-research-mode-w07-runtime\.dsh-scratch\w07\probe',
  [hashtable]$Extra = @{},
  # Per-port modes, e.g. -Mode export -Modes export,writer. Falls back to $Mode for every port.
  [string[]]$Modes = @(),
  [int]$LeadMs = 30000,
  [int]$WaitSeconds = 150
)

$repo = 'D:\DSH-Projects\dsh-research-mode-w07-runtime'
$patch = Join-Path $repo 'tools\w07\runtime\w07-probe.patch.yml'
$stamp = Get-Date -Format 'HHmmss'
$runLabel = if ($Modes.Count -gt 0) { ($Modes -join '+') } else { $Mode }
$runDir = Join-Path $OutDir ("run-$runLabel-$stamp")
New-Item -ItemType Directory -Force -Path $Workspace, $runDir | Out-Null
Write-Output "runDir = $runDir"

# A race must start from a known state: drop the scratch project this probe owns.
$projectDir = Join-Path $Workspace '.research\projects\w07-race'
if (Test-Path $projectDir) { Remove-Item $projectDir -Recurse -Force; Write-Output "cleared $projectDir" }

$at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $LeadMs
$started = @()
for ($i = 0; $i -lt $Ports.Count; $i++) {
  $port = $Ports[$i]
  $tag = if ($i -lt $Tags.Count) { $Tags[$i] } else { "p$i" }
  $out = Join-Path $runDir "host-$port"
  New-Item -ItemType Directory -Force -Path $out | Out-Null
  $portMode = if ($Modes.Count -gt $i) { $Modes[$i] } else { $Mode }
  $envArgs = @(
    '--env', "W07_MODE=$portMode",
    '--env', "W07_WS=$Workspace",
    '--env', "W07_OUT=$runDir",
    '--env', "W07_AT=$at",
    '--env', "W07_TAG=$tag",
    '--env', 'W07_HOST_PKG=C:\Users\35636\.dsh\profiles\w05test\node_modules\@peisheng_lai\dsh-research-host'
  )
  foreach ($key in $Extra.Keys) { $envArgs += @('--env', "$key=$($Extra[$key])") }
  $launch = & node (Join-Path $repo 'tools\w07\runtime\spawn-host.mjs') --port $port --patch $patch --out $out @envArgs
  Write-Output "launch[$tag]: $launch"
  $started += [pscustomobject]@{ tag = $tag; port = $port; pid = (($launch | ConvertFrom-Json).pid); out = $out }
}

Write-Output "race instant = $at ; waiting for probe results in $runDir ..."
$deadline = (Get-Date).AddSeconds($WaitSeconds)
$results = @{}
while ((Get-Date) -lt $deadline) {
  $files = Get-ChildItem $runDir -Filter 'probe-*.json' -ErrorAction SilentlyContinue
  foreach ($file in $files) {
    if ($results.ContainsKey($file.Name)) { continue }
    try {
      $json = Get-Content $file.FullName -Raw -ErrorAction Stop | ConvertFrom-Json
      if ($null -ne $json.verdict) { $results[$file.Name] = $file.FullName }
    } catch { }
  }
  if ($results.Count -ge $Ports.Count) { break }
  Start-Sleep -Milliseconds 700
}

Write-Output "--- probe results ($($results.Count)/$($Ports.Count)) ---"
$summary = @()
foreach ($name in ($results.Keys | Sort-Object)) {
  $json = Get-Content $results[$name] -Raw | ConvertFrom-Json
  $summary += [pscustomobject]@{ file = $name; tag = $json.tag; verdict = $json.verdict; pid = $json.pid }
  Write-Output "== $name (tag=$($json.tag) pid=$($json.pid) verdict=$($json.verdict))"
  if ($json.PSObject.Properties.Name -contains 'error') { Write-Output ("   ERROR {0}: {1}" -f $json.error.code, $json.error.message) }
  foreach ($case in $json.cases) {
    Write-Output ("   {0,-18} {1}" -f $case.status, ($case | ConvertTo-Json -Compress -Depth 6))
  }
}
$summary | Format-Table -AutoSize

# Stop the hosts this run started (never anything else).
foreach ($entry in $started) {
  try {
    $proc = Get-Process -Id $entry.pid -ErrorAction SilentlyContinue
    if ($proc) { Stop-Process -Id $entry.pid -Force; Write-Output "stopped pid=$($entry.pid) tag=$($entry.tag)" }
  } catch { Write-Output "stop failed pid=$($entry.pid): $_" }
}


