'use strict';
// Sesiones de Claude Code abiertas fuera del panel (una terminal de Windows, VS Code, etc.).
// Claude Code deja un registro por proceso vivo en ~/.claude/sessions/<pid>.json con el id de la
// conversación, la carpeta y el estado. Con eso el panel puede "traer" una sesión: cierra el
// proceso de afuera y la reanuda adentro con todo su historial.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Carpeta de transcripts de un cwd: Claude reemplaza todo lo que no es letra o número por "-".
function transcriptPath(sessionId, cwd) {
  const direct = path.join(PROJECTS_DIR, String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
  if (fs.existsSync(direct)) return direct;
  try {
    for (const d of fs.readdirSync(PROJECTS_DIR)) {
      const p = path.join(PROJECTS_DIR, d, `${sessionId}.jsonl`);
      if (fs.existsSync(p)) return p;
    }
  } catch { /* sin carpeta de proyectos */ }
  return null;
}

// Primer pedido de la conversación (es lo que mejor la identifica), leyendo solo el principio.
function firstPrompt(file) {
  if (!file) return null;
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 512 * 1024));
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.includes('"user"')) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row.type !== 'user' || row.isMeta || !row.message) continue;
      const c = row.message.content;
      const text = (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join(' ') : '').trim();
      if (!text || text.startsWith('<')) continue; // comandos, salidas de comandos, recordatorios
      return text.replace(/\s+/g, ' ').slice(0, 200);
    }
  } catch { /* transcript ilegible */ }
  return null;
}

// Sesiones interactivas vivas. `exclude` = ids de conversación que ya maneja el panel.
function listLive(exclude = new Set()) {
  let files = [];
  try { files = fs.readdirSync(SESSIONS_DIR).filter((f) => /^\d+\.json$/.test(f)); } catch { return []; }
  const out = [];
  for (const f of files) {
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8')); } catch { continue; }
    if (!s.pid || !s.sessionId || !s.cwd || exclude.has(s.sessionId)) continue;
    if (s.kind && s.kind !== 'interactive') continue;
    if (!alive(s.pid)) continue;
    const tp = transcriptPath(s.sessionId, s.cwd);
    out.push({
      pid: s.pid,
      sessionId: s.sessionId,
      cwd: s.cwd,
      name: s.name || null,
      status: s.status || null,
      startedAt: s.startedAt || null,
      updatedAt: s.updatedAt || s.statusUpdatedAt || null,
      hasTranscript: !!tp,
      firstPrompt: firstPrompt(tp),
    });
  }
  return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function findLive(sessionId) {
  return listLive().find((s) => s.sessionId === sessionId) || null;
}

// Cierra la sesión de afuera: el proceso de claude con todos sus hijos (servidores MCP, etc.) y,
// si se pide, la consola que la contenía, para que la pestaña de la terminal se cierre sola.
// Se usa código de salida 0 a propósito: Windows Terminal cierra la pestaña ante una salida limpia
// y la deja abierta con un cartel de error si el código es otro.
const KILL_PS = String.raw`
param([int]$Target, [int]$CloseShell)
$ErrorActionPreference = 'Stop'
Add-Type -Namespace PA -Name K -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError=true)] public static extern System.IntPtr OpenProcess(uint a, bool i, int pid);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateProcess(System.IntPtr h, uint code);
[DllImport("kernel32.dll")] public static extern bool CloseHandle(System.IntPtr h);
'@
$all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name
$me = $all | Where-Object ProcessId -eq $Target
if (-not $me) { 'gone'; exit 0 }
if ($me.Name -notmatch '^(claude|node)(\.exe)?$') { throw "El proceso $Target no es claude ($($me.Name))" }
$kill = New-Object System.Collections.Generic.List[int]
function Add-Tree([int]$p) { foreach ($c in ($all | Where-Object ParentProcessId -eq $p)) { Add-Tree $c.ProcessId }; $kill.Add($p) }
Add-Tree $Target
$shell = $null
if ($CloseShell) {
  $parent = $all | Where-Object ProcessId -eq $me.ParentProcessId
  if ($parent -and $parent.Name -match '^(powershell|pwsh|cmd|bash|wsl)\.exe$') {
    $grand = $all | Where-Object ProcessId -eq $parent.ParentProcessId
    # Solo si esa consola es la raíz de la pestaña (la abrió la terminal o el escritorio), no una consola de otro programa.
    if (-not $grand -or $grand.Name -match '^(WindowsTerminal|OpenConsole|conhost|explorer)\.exe$') { $shell = $parent.ProcessId }
  }
}
foreach ($p in $kill) { $h = [PA.K]::OpenProcess(1, $false, $p); if ($h -ne [IntPtr]::Zero) { [void][PA.K]::TerminateProcess($h, 0); [void][PA.K]::CloseHandle($h) } }
if ($shell) { $h = [PA.K]::OpenProcess(1, $false, $shell); if ($h -ne [IntPtr]::Zero) { [void][PA.K]::TerminateProcess($h, 0); [void][PA.K]::CloseHandle($h) }; 'closed-shell' } else { 'closed' }
`;

function closeExternal(pid, closeShell) {
  if (process.platform !== 'win32') {
    return new Promise((resolve, reject) => {
      try { process.kill(pid, 'SIGTERM'); resolve('closed'); } catch (e) { if (e.code === 'ESRCH') resolve('gone'); else reject(e); }
    });
  }
  const script = path.join(os.tmpdir(), 'panel-agentes-close-session.ps1');
  fs.writeFileSync(script, KILL_PS, 'utf8');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Target', String(pid), '-CloseShell', closeShell ? '1' : '0'],
      { windowsHide: true, timeout: 30000 }, (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim().split(/\r?\n/)[0]));
        else resolve(stdout.trim());
      });
  });
}

async function waitGone(pid, ms = 10000) {
  const until = Date.now() + ms;
  while (alive(pid)) {
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
  return true;
}

module.exports = { listLive, findLive, closeExternal, waitGone, transcriptPath, firstPrompt };
