$ErrorActionPreference = 'SilentlyContinue'
$root = 'V:\zjunzhang'
if ($env:ZJZ_HOME) { $root = $env:ZJZ_HOME }
$log = "$root\.work\launch-installed.log"
function Log($m) { Add-Content -Path $log -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8 }
Log '--- launch begin ---'

$node = 'C:\Users\Administrator\AppData\Local\hermes\node\node.exe'
if (-not (Test-Path $node)) { $node = (Get-Command node.exe).Source }
Log "node=$node"

# find installed client exe (ASCII auto-detect, no Chinese literals)
$dirs = @('D:\zjz\zjunzhang-desktop', "$env:LOCALAPPDATA\Programs\zjunzhang-desktop", $PSScriptRoot)
$dir = $null
$exe = $null
foreach ($candidate in $dirs) {
  if (-not (Test-Path $candidate)) { continue }
  $c = Get-ChildItem $candidate -Filter '*.exe' -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch 'uninstall|update|elevate' } | Sort-Object Length -Descending | Select-Object -First 1
  if ($c -and $c.Length -gt 1000000) { $dir = $candidate; $exe = $c.FullName; break }
}
Log "exe=$exe"

function Test-Backend {
  try { $h = Invoke-RestMethod -Uri 'http://127.0.0.1:8888/api/health' -TimeoutSec 2; return [bool]$h.ok } catch { return $false }
}

if (-not (Test-Backend)) {
  Log 'backend down, starting'
  Start-Process -FilePath $node -ArgumentList "$root\bin\zjz.mjs", '--home', $root, 'serve', '--port', '8888' -WindowStyle Hidden
  for ($i = 0; $i -lt 24; $i++) { Start-Sleep -Milliseconds 500; if (Test-Backend) { break } }
}
Log ("backend_up=" + (Test-Backend))

if (-not $exe) { Log 'NO-EXE-FOUND'; exit 1 }
$env:ZJZ_HOME = $root
$env:ZJZ_API = 'http://127.0.0.1:8888'
Log 'starting client'
Start-Process -FilePath $exe -WorkingDirectory $dir -WindowStyle Normal
Log 'client started'
