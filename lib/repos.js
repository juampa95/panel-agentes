'use strict';
// Repos, ramas, worktrees y resolución del ejecutable de claude.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, execFileSync } = require('child_process');

const SKIP = new Set(['node_modules', '$RECYCLE.BIN', 'System Volume Information']);

function git(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout.trim());
    });
  });
}

function isRepo(dir) {
  try { return fs.existsSync(path.join(dir, '.git')); } catch { return false; }
}

// Rama actual leyendo .git/HEAD (rápido, sin lanzar git por cada repo).
function headBranch(dir) {
  try {
    let gitDir = path.join(dir, '.git');
    if (fs.statSync(gitDir).isFile()) {
      const m = fs.readFileSync(gitDir, 'utf8').match(/gitdir:\s*(.+)/);
      if (!m) return null;
      gitDir = path.resolve(dir, m[1].trim());
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const m = head.match(/^ref: refs\/heads\/(.+)$/);
    return m ? m[1] : head.slice(0, 8);
  } catch { return null; }
}

function scan(roots) {
  const out = [];
  const seen = new Set();
  for (const root of roots) {
    const add = (p) => {
      const key = p.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ name: path.basename(p), path: p, root, branch: headBranch(p) });
    };
    if (isRepo(root)) add(root);
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP.has(e.name)) continue;
      const p = path.join(root, e.name);
      if (isRepo(p)) add(p);
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
}

async function branches(repo) {
  const [list, current] = await Promise.all([
    git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], repo),
    git(['branch', '--show-current'], repo).catch(() => ''),
  ]);
  return { current, branches: list ? list.split(/\r?\n/) : [] };
}

function worktreePath(repo, branch) {
  const safe = branch.replace(/[^\w.-]+/g, '-');
  return path.join(path.dirname(repo), '.worktrees', `${path.basename(repo)}__${safe}`);
}

// Deja lista la carpeta donde va a correr el agente. Devuelve { cwd, branch, worktree }.
async function prepare(repo, { mode, branch, worktree }) {
  if (!isRepo(repo)) throw new Error('La carpeta no es un repo git: ' + repo);
  if (mode === 'current') return { cwd: repo, branch: headBranch(repo), worktree: false };
  if (!branch) throw new Error('Falta el nombre de la rama');
  if (mode === 'new') await git(['check-ref-format', '--branch', branch], repo);

  if (worktree) {
    const wt = worktreePath(repo, branch);
    if (fs.existsSync(wt)) return { cwd: wt, branch: headBranch(wt), worktree: true };
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    if (mode === 'new') await git(['worktree', 'add', '-b', branch, wt], repo);
    else await git(['worktree', 'add', wt, branch], repo);
    return { cwd: wt, branch, worktree: true };
  }

  if (mode === 'new') await git(['checkout', '-b', branch], repo);
  else await git(['checkout', branch], repo);
  return { cwd: repo, branch, worktree: false };
}

// Explorador de carpetas para elegir dónde están los repos.
function listDir(p) {
  if (!p) {
    const dirs = [{ name: 'Carpeta de usuario', path: os.homedir(), isRepo: false }];
    if (process.platform === 'win32') {
      for (const l of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
        const d = `${l}:\\`;
        if (fs.existsSync(d)) dirs.push({ name: `Disco ${l}:`, path: d, isRepo: false });
      }
    } else {
      dirs.push({ name: '/', path: '/', isRepo: false });
    }
    return { path: '', parent: null, dirs };
  }
  const full = path.resolve(p);
  const entries = fs.readdirSync(full, { withFileTypes: true });
  const dirs = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name.startsWith('$') || SKIP.has(e.name)) continue;
    const child = path.join(full, e.name);
    dirs.push({ name: e.name, path: child, isRepo: isRepo(child) });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  const parent = path.dirname(full);
  return { path: full, parent: parent === full ? '' : parent, dirs, repoCount: dirs.filter((d) => d.isRepo).length };
}

// Devuelve [ejecutable, argsPrevios]. En Windows evita pasar por claude.cmd (cmd.exe rompe comillas).
function resolveClaude(custom) {
  if (custom) {
    return /\.(cmd|bat)$/i.test(custom) ? ['cmd.exe', ['/d', '/c', custom]] : [custom, []];
  }
  if (process.platform !== 'win32') return ['claude', []];
  const candidates = [
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return [c, []];
  try {
    const found = execFileSync('where', ['claude'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).filter(Boolean);
    const exe = found.find((f) => /\.exe$/i.test(f));
    if (exe) return [exe, []];
    const cmd = found.find((f) => /\.cmd$/i.test(f));
    if (cmd) {
      const m = fs.readFileSync(cmd, 'utf8').match(/"%dp0%\\?([^"]+\.exe)"/i);
      if (m) {
        const exePath = path.join(path.dirname(cmd), m[1]);
        if (fs.existsSync(exePath)) return [exePath, []];
      }
      return ['cmd.exe', ['/d', '/c', cmd]];
    }
  } catch { /* sin claude en el PATH */ }
  return ['cmd.exe', ['/d', '/c', 'claude']];
}

module.exports = { scan, branches, prepare, listDir, resolveClaude, headBranch, isRepo };
