# 中军帐启动壳（安装版客户端）：确保 8888 后端在线 → 再启动客户端并指定 API
$ErrorActionPreference = 'SilentlyContinue'
$root = 'V:\zjunzhang'
$node = 'C:\Users\Administrator\AppData\Local\hermes\node\node.exe'
if (-not (Test-Path $node)) { $node = (Get-Command node.exe).Source }
$exe = 'D:\zjz\zjunzhang-desktop\中军帐.exe'

function Test-Backend {
  try { $h = Invoke-RestMethod -Uri 'http://127.0.0.1:8888/api/health' -TimeoutSec 2; return $true } catch { return $false }
}

if (-not (Test-Backend)) {
  Start-Process -FilePath $node -ArgumentList "$root\bin\zjz.mjs", '--home', $root, 'serve', '--port', '8888' -WindowStyle Hidden
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; if (Test-Backend) { break } }
}

if (-not (Test-Path $exe)) { [System.Windows.Forms.MessageBox]::Show("找不到客户端：$exe", '中军帐') | Out-Null; exit 1 }
$env:ZJZ_API = 'http://127.0.0.1:8888'
Start-Process -FilePath $exe -WindowStyle Normal
