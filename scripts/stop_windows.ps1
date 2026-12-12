# Stops the Cold-Chain Twin processes of THIS project folder (called by stop.bat).
# Matches by path, so other Python/Node programs are never touched. If a process was started by
# start.bat (a "cmd /k" window), that window is closed too.
$ErrorActionPreference = 'SilentlyContinue'
$root     = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path.ToLower()
$backend  = Join-Path $root 'backend'
$frontend = Join-Path $root 'frontend'
$all  = Get-CimInstance Win32_Process
$byId = @{}; foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }

function Get-Text($p) { ("" + $p.ExecutablePath + " " + $p.CommandLine).ToLower() }

$targets = $all | Where-Object {
  $t = Get-Text $_
  ($_.Name -eq 'python.exe' -and $t.Contains($backend) -and $t -match 'edge_service|api\.py|simulate_esp') -or
  ($_.Name -eq 'node.exe'   -and $t.Contains($frontend) -and $t -match 'vite')
}

$killed = @{}
foreach ($p in $targets) {
  # walk up to the "cmd /k ..." window that start.bat opened (if any)
  $top = $p; $cur = $p
  for ($i = 0; $i -lt 4; $i++) {
    $par = $byId[[int]$cur.ParentProcessId]
    if (-not $par) { break }
    if ($par.Name -eq 'cmd.exe' -and ("" + $par.CommandLine) -match '/k .*(edge_service|api\.py|simulate_esp|npm run dev)') { $top = $par; break }
    if ($par.Name -notin @('cmd.exe', 'node.exe', 'python.exe')) { break }
    $cur = $par
  }
  if ($killed.ContainsKey([int]$top.ProcessId)) { continue }
  & taskkill.exe /PID $top.ProcessId /T /F *> $null
  $killed[[int]$top.ProcessId] = $true
  $what = if ($p.CommandLine -match '(edge_service|api\.py|simulate_esp|vite)') { $Matches[1] } else { $p.Name }
  Write-Host "  stopped $what (pid $($p.ProcessId))"
}

# broker window that start.bat may have opened (only when the Mosquitto service was unavailable)
$all | Where-Object { $_.Name -eq 'mosquitto.exe' -and ("" + $_.CommandLine) -match 'cct_mosquitto\.conf' } |
  ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F *> $null; Write-Host "  stopped broker window (pid $($_.ProcessId))" }

if ($killed.Count -eq 0) { Write-Host "  nothing was running" }
