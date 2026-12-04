# Abre el panel de agentes. Si ya está corriendo, solo abre el navegador; si no, lo levanta.
# Pensado para un acceso directo: powershell -ExecutionPolicy Bypass -File abrir-panel.ps1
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

$host.UI.RawUI.WindowTitle = 'Panel de agentes'
Set-Location $PSScriptRoot
if (-not (Test-Path (Join-Path $PSScriptRoot 'node_modules'))) { npm install }
node server.js
