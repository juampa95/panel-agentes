# Abre el panel de agentes. Si ya está corriendo, solo abre el navegador; si no, lo levanta.
# Lo lanza abrir-panel.vbs sin ventana: el panel queda en segundo plano y se apaga con el
# botón "Apagar" de la página. La salida va a panel.log en la carpeta de datos.
$port = 4317
$token = $null
$cfgDir = if ($env:PANEL_AGENTES_HOME) { $env:PANEL_AGENTES_HOME } else { Join-Path $env:USERPROFILE '.panel-agentes' }
$cfg = Join-Path $cfgDir 'config.json'
if (Test-Path $cfg) {
  $c = Get-Content $cfg -Raw | ConvertFrom-Json
  if ($c.port) { $port = $c.port }
  $token = $c.token
}

if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
  $url = "http://127.0.0.1:$port/"
  if ($token) { $url += "?t=$token" }
  Start-Process $url
  exit
}

Set-Location $PSScriptRoot
if (-not (Test-Path $cfgDir)) { New-Item -ItemType Directory -Force $cfgDir | Out-Null }
$log = Join-Path $cfgDir 'panel.log'
if (-not (Test-Path (Join-Path $PSScriptRoot 'node_modules'))) { npm install *> $log }
node server.js *> $log
