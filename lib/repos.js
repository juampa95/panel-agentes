'use strict';
// Repos, ramas, worktrees y resolución del ejecutable de claude.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, execFileSync } = require('child_process');

const SKIP = new Set(['node_modules', '$RECYCLE.BIN', 'System Volume Information']);

function git(args, cwd, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true, timeout }, (err, stdout, stderr) => {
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
      const main = worktreeMain(p);
      out.push({ name: path.basename(p), path: p, root, branch: headBranch(p), worktreeOf: main ? path.basename(main) : null });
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

const norm = (p) => path.resolve(p).toLowerCase();
// Misma carpeta aunque una ruta venga corta (MARKET~1) y otra larga, o con otras barras.
function samePath(a, b) {
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return p; } };
  return norm(real(a)) === norm(real(b));
}

function slug(s) {
  return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'feature';
}

// Si la carpeta es un worktree, devuelve la carpeta del repo principal; si no, null.
function worktreeMain(dir) {
  try {
    const dotgit = path.join(dir, '.git');
    if (!fs.statSync(dotgit).isFile()) return null;
    const m = fs.readFileSync(dotgit, 'utf8').match(/gitdir:\s*(.+)/);
    if (!m) return null;
    const gitdir = path.resolve(dir, m[1].trim());
    const mm = gitdir.match(/^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/);
    return mm ? mm[1] : null;
  } catch { return null; }
}

async function listWorktrees(main) {
  const out = await git(['worktree', 'list', '--porcelain'], main);
  return out.split(/\r?\n\r?\n/).map((block) => {
    const p = (block.match(/^worktree (.+)$/m) || [])[1];
    const b = (block.match(/^branch refs\/heads\/(.+)$/m) || [])[1];
    return p ? { path: path.resolve(p), branch: b || null } : null;
  }).filter(Boolean);
}

// Lo que git ignora y se regenera: no se copia al worktree.
const HEAVY = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  '.tox', '.cache', 'dist', 'build', 'target', '.next', '.nuxt', '.web', '.states', '.git', '.worktrees', 'logs']);
const MAX_FILE = 20 * 1024 * 1024;
const MAX_TOTAL = 200 * 1024 * 1024;

// Copia al worktree los archivos ignorados por git (.env, credenciales, config local) para que
// el agente no arranque "pelado". Saltea dependencias y cachés.
function copyIgnored(main, wt) {
  const res = { copied: 0, skipped: [] };
  let total = 0;
  let list = '';
  try {
    list = execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
      { cwd: main, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
  } catch { return res; }

  const copyFile = (rel) => {
    const src = path.join(main, rel);
    const st = fs.statSync(src);
    if (!st.isFile()) return;
    if (st.size > MAX_FILE || total + st.size > MAX_TOTAL) { res.skipped.push(rel); return; }
    const dst = path.join(wt, rel);
    if (fs.existsSync(dst)) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    total += st.size;
    res.copied++;
  };
  const walk = (rel) => {
    const abs = path.join(main, rel);
    if (fs.existsSync(path.join(abs, 'pyvenv.cfg'))) return; // entorno virtual con otro nombre
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (HEAVY.has(e.name)) continue;
      const child = path.join(rel, e.name);
      if (e.isDirectory()) walk(child);
      else if (e.isFile()) copyFile(child);
    }
  };

  for (const entry of list.split('\0').filter(Boolean)) {
    const rel = entry.replace(/\/$/, '');
    if (rel.split('/').some((seg) => HEAVY.has(seg)) || rel.startsWith('.claude/worktrees')) continue;
    try { entry.endsWith('/') ? walk(rel) : copyFile(rel); } catch { res.skipped.push(rel); }
  }
  return res;
}

// Decide sola dónde trabaja un agente nuevo. Regla: cada agente en su carpeta aislada (worktree),
// para que no se pisen. La carpeta NO crea rama: arranca con HEAD separado en el último commit de
// la rama actual del repo, y la rama la crea el agente cuando sabe qué va a hacer (fix/..., feat/...).
// El nombre del trabajo solo da nombre a la carpeta.
// `busy` = carpetas (normalizadas) con un agente vivo. Devuelve { cwd, branch, baseBranch, worktree, mainPath, ... }.
async function autoPlace(repoPath, workName, busy, useMain) {
  if (!isRepo(repoPath)) throw new Error('La carpeta no es un repo git: ' + repoPath);
  const parent = worktreeMain(repoPath);
  // Elegiste una carpeta que ya es un worktree, o pediste la carpeta principal: se usa tal cual.
  if (parent || useMain) {
    return { cwd: repoPath, branch: headBranch(repoPath), baseBranch: headBranch(repoPath), worktree: !!parent, mainPath: parent || repoPath, reused: true };
  }
  const main = repoPath;
  const baseBranch = headBranch(main);
  const base = slug(workName);
  const wts = await listWorktrees(main);
  for (let i = 1; i < 50; i++) {
    const wt = path.join(path.dirname(main), '.worktrees', path.basename(main), i === 1 ? base : `${base}-${i}`);
    const existing = fs.existsSync(wt) && wts.find((w) => samePath(w.path, wt));
    if (existing) {
      if (busy.has(norm(wt))) continue; // ya hay un agente vivo ahí: otra carpeta
      // La carpeta del trabajo ya existe: se continúa ahí, en la rama que le haya puesto el agente.
      return { cwd: wt, branch: headBranch(wt), baseBranch, worktree: true, mainPath: main, reused: true };
    }
    if (fs.existsSync(wt) && fs.readdirSync(wt).length) continue; // una carpeta vacía que quedó de una limpieza se reusa
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    await git(['worktree', 'add', '--detach', wt, 'HEAD'], main, 180000);
    const copy = copyIgnored(main, wt);
    return { cwd: wt, branch: null, baseBranch, worktree: true, mainPath: main, reused: false, copy };
  }
  throw new Error('No encontré un nombre de carpeta libre para este trabajo');
}

// Rama actual, o null si la carpeta está con HEAD separado (sin rama todavía).
function currentBranch(dir) {
  const b = headBranch(dir);
  return b && !/^[0-9a-f]{8}$/.test(b) ? b : null;
}

async function repoInfo(repoPath) {
  const dirty = (await git(['status', '--porcelain'], repoPath).catch(() => '')).split(/\r?\n/).filter(Boolean).length;
  return { branch: currentBranch(repoPath), dirty, worktreeOf: worktreeMain(repoPath) };
}

// Cuánto cambió el agente: archivos sin commitear y commits desde que arrancó.
async function gitStat(cwd, baseSha) {
  const [status, commits] = await Promise.all([
    git(['status', '--porcelain'], cwd).catch(() => ''),
    baseSha ? git(['rev-list', '--count', `${baseSha}..HEAD`], cwd).catch(() => '0') : Promise.resolve('0'),
  ]);
  return { branch: currentBranch(cwd), changed: status.split(/\r?\n/).filter(Boolean).length, commits: Number(commits) || 0 };
}

// Archivos que git ignora y que aparecieron o cambiaron en la carpeta del agente respecto de la
// carpeta principal: salidas de datos, reportes, corridas locales. git no los ve, así que sin esto
// se borrarían en silencio al limpiar. Saltea dependencias y cachés (se regeneran).
function generatedIgnored(main, wt) {
  const out = [];
  let list = '';
  try {
    list = execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
      { cwd: wt, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
  } catch { return out; }
  const check = (rel) => {
    const st = fs.statSync(path.join(wt, rel));
    if (!st.isFile()) return;
    let orig = null;
    try { orig = fs.statSync(path.join(main, rel)); } catch { /* no existe en la principal */ }
    if (!orig || orig.size !== st.size) out.push(rel.split(path.sep).join('/'));
  };
  const walk = (rel) => {
    const abs = path.join(wt, rel);
    if (fs.existsSync(path.join(abs, 'pyvenv.cfg'))) return;
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (HEAVY.has(e.name) || out.length > 500) continue;
      const child = path.join(rel, e.name);
      if (e.isDirectory()) walk(child);
      else if (e.isFile()) check(child);
    }
  };
  for (const entry of list.split('\0').filter(Boolean)) {
    const rel = entry.replace(/\/$/, '');
    if (rel.split('/').some((seg) => HEAVY.has(seg)) || rel.startsWith('.claude/')) continue;
    try { entry.endsWith('/') ? walk(rel) : check(rel); } catch { /* ilegible: se ignora */ }
  }
  return out;
}

// Estado de una carpeta de trabajo antes de limpiarla: nada se borra si queda algo sin guardar,
// sin subir, o archivos generados que git ignora.
async function worktreeCheck(cwd, main, baseSha) {
  if (!fs.existsSync(cwd)) return { exists: false, dirty: 0, unpushed: 0, own: 0, generated: [] };
  // "Sin subir" = commits que solo existen en la rama de esta carpeta: ni en un remoto ni en otra
  // rama local. Los commits locales que ya traía la rama de partida no cuentan como trabajo del agente.
  const branch = headBranch(cwd);
  const [status, unpushed, own] = await Promise.all([
    git(['status', '--porcelain'], cwd).catch(() => ''),
    git(['rev-list', '--count', 'HEAD', '--not', '--remotes', `--exclude=${branch}`, '--branches'], cwd).catch(() => '0'),
    baseSha ? git(['rev-list', '--count', `${baseSha}..HEAD`], cwd).catch(() => '0') : Promise.resolve('0'),
  ]);
  const generated = main ? generatedIgnored(main, cwd) : [];
  return { exists: true, dirty: status.split(/\r?\n/).filter(Boolean).length, unpushed: Number(unpushed) || 0, own: Number(own) || 0, generated };
}

// Quita el worktree (git se niega solo si hay cambios) y borra la rama únicamente si no aporta nada.
async function removeWorktree(main, cwd, branch) {
  // En Windows la carpeta puede quedar tomada unos segundos por el proceso recién cerrado: se reintenta.
  // Si git ya vació la carpeta y solo falló al borrar el directorio, cuenta como hecho.
  const emptied = () => !fs.existsSync(cwd) || fs.readdirSync(cwd).length === 0;
  let lastErr = null;
  for (let i = 0; i < 4; i++) {
    lastErr = null;
    if (!emptied()) {
      try { await git(['worktree', 'remove', cwd], main, 120000); } catch (e) { lastErr = e; }
    }
    if (emptied()) {
      try { if (fs.existsSync(cwd)) fs.rmdirSync(cwd); } catch { /* queda una carpeta vacía */ }
      lastErr = null;
      break;
    }
    if (lastErr && /modified or untracked|is dirty|locked/i.test(lastErr.message)) break; // git se niega: no insistir
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (lastErr) throw lastErr;
  if (branch) await git(['branch', '-d', branch], main).catch(() => {});
  await git(['worktree', 'prune'], main).catch(() => {});
}

const headSha = (cwd) => git(['rev-parse', 'HEAD'], cwd).catch(() => null);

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

module.exports = { currentBranch, worktreeMainOf: worktreeMain, worktreeCheck, removeWorktree, scan, branches, autoPlace, repoInfo, gitStat, headSha, slug, norm, listDir, resolveClaude, headBranch, isRepo };
