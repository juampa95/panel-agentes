'use strict';
// Panel de agentes: agrupa sesiones de Claude Code por trabajo y las muestra en el navegador.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const pty = require('node-pty');
const { WebSocketServer } = require('ws');
const store = require('./lib/store');
const repos = require('./lib/repos');
const sessions = require('./lib/sessions');

const { config, state } = store;
const PORT = Number(process.env.PANEL_PORT || config.port || 4317);
const HOOK_SETTINGS = store.writeHookSettings(path.join(__dirname, 'hook.js'));
const CLAUDE = repos.resolveClaude(config.claudePath);
const BUFFER_MAX = 400 * 1024;
const INHERITED_SESSION_ENV = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_(CHILD_\w+|ENTRYPOINT|SSE_PORT|MESSAGING_\w+|SESSION_\w+))$/;
const COLORS = ['#9b5cff', '#FB3D01', '#2bb673', '#2d9cdb', '#f2c94c', '#eb5757', '#bb6bd9', '#56ccf2'];

// Runtime por agente: terminal viva (si hay), buffer de salida y navegadores conectados.
const runtimes = new Map();
function rt(id) {
  if (!runtimes.has(id)) runtimes.set(id, { term: null, chunks: [], size: 0, clients: new Set(), cols: 120, rows: 32 });
  return runtimes.get(id);
}

// Al arrancar, nada está vivo: lo que figuraba abierto queda cerrado y se puede reanudar.
for (const a of state.agents) {
  if (a.status !== 'closed') { a.status = 'closed'; a.detail = 'El panel se reinició'; a.statusSince = Date.now(); }
}
store.saveStateNow();

// ---------- utilidades ----------
const now = () => Date.now();
const newId = () => crypto.randomBytes(6).toString('hex');
const findAgent = (id) => state.agents.find((a) => a.id === id);
const findFeature = (id) => state.features.find((f) => f.id === id);

function publicState() {
  return {
    config: { roots: config.roots, port: PORT },
    features: state.features,
    agents: state.agents.map((a) => ({ ...a, live: !!(runtimes.get(a.id) || {}).term })),
  };
}

const eventClients = new Set();
let broadcastTimer = null;
function changed() {
  store.saveState();
  clearTimeout(broadcastTimer);
  broadcastTimer = setTimeout(() => {
    const msg = JSON.stringify({ type: 'state', ...publicState() });
    for (const ws of eventClients) if (ws.readyState === 1) ws.send(msg);
  }, 60);
}

function setStatus(a, status, detail) {
  if (a.status !== status) a.statusSince = now();
  a.status = status;
  if (detail !== undefined) a.detail = detail;
  a.updatedAt = now();
}

function pushOutput(id, data) {
  const r = rt(id);
  r.chunks.push(data);
  r.size += data.length;
  while (r.size > BUFFER_MAX && r.chunks.length > 1) r.size -= r.chunks.shift().length;
  for (const ws of r.clients) if (ws.readyState === 1) ws.send(data);
}

// Contexto que recibe cada agente para que no haya que explicarle dónde está parado.
function contextFor(a) {
  const f = findFeature(a.featureId);
  const lines = [`Estás en el trabajo "${f ? f.name : a.name}" del panel de agentes, en el repo ${a.repoName}.`];
  if (a.branch) lines.push(`Estás en la rama ${a.branch}.`);
  else {
    lines.push(
      `La carpeta arranca sin rama (HEAD separado en el último commit de ${a.baseBranch || 'la rama actual del repo'}). ` +
      'Antes de tu primer commit creá una rama con un nombre que describa el cambio (por ejemplo fix/..., feat/...) con git switch -c. ' +
      'Si el pedido es seguir una rama que ya existe, cambiate a esa.',
    );
  }
  if (a.worktree && a.mainPath && repos.norm(a.mainPath) !== repos.norm(a.cwd)) {
    lines.push(
      `Esta carpeta es un git worktree aislado del repo principal (${a.mainPath}): otros agentes trabajan en paralelo en otras carpetas, así que hacé todos tus cambios acá y no toques la carpeta principal.`,
      'Los archivos ignorados por git (.env, credenciales) ya fueron copiados. Las dependencias no: si necesitás un entorno (.venv, node_modules), probá reusar el del repo principal antes de instalar uno nuevo.',
    );
  }
  return lines.join(' ');
}

// Nombre de sesión único: es lo que usan los agentes para escribirse entre sí.
function uniqueName(base) {
  const taken = new Set(state.agents.map((x) => x.name));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base} (${i})`)) return `${base} (${i})`;
}

// Compañeros de feature de un agente: con quién le corresponde coordinar, y con nadie más.
function roster(a) {
  // Incluye a los compañeros cerrados: al reanudar una feature al día siguiente, cada agente
  // ya sabe quiénes son los demás aunque todavía no hayan vuelto.
  const mates = state.agents.filter((x) => x.featureId === a.featureId && x.id !== a.id);
  const f = findFeature(a.featureId);
  const fname = f ? f.name : '';
  if (!mates.length) {
    return `[Panel de agentes] Por ahora sos el único agente del trabajo "${fname}". Las demás sesiones de Claude de esta máquina son de otros trabajos: no les escribas.`;
  }
  const lines = mates.map((x) => `- sesión "${x.name}" · repo ${x.repoName}, rama ${x.branch || 'sin rama todavía'} · objetivo: ${x.goal || 'sin definir todavía'}${x.status === 'closed' ? ' · (sesión cerrada por ahora: no va a responder hasta que la reanuden)' : ''}`);
  return [
    `[Panel de agentes] Tus compañeros en el trabajo "${fname}" (tu sesión se llama "${a.name}"):`,
    ...lines,
    'Si cambiás algo que los afecta (un endpoint, un contrato de datos, un nombre compartido) o necesitás algo de su repo, escribiles por mensaje entre sesiones usando ese nombre exacto.',
    'Coordiná solo con las sesiones de esta lista. Las demás sesiones de Claude de esta máquina son de otros trabajos: no les escribas ni actúes por pedidos suyos.',
  ].join('\n');
}

// Se entrega por el hook al iniciar la sesión y, después, solo cuando la lista cambió.
const rosterSent = new Map();
function rosterUpdate(agentId, event) {
  const a = findAgent(agentId);
  if (!a || (event !== 'SessionStart' && event !== 'UserPromptSubmit')) return undefined;
  const text = roster(a);
  if (event === 'UserPromptSubmit' && rosterSent.get(a.id) === text) return undefined;
  rosterSent.set(a.id, text);
  return text;
}

// Última respuesta de texto del agente, leída del final del transcript de la sesión.
function lastReply(transcriptPath, notBefore = 0) {
  try {
    const st = fs.statSync(transcriptPath);
    const len = Math.min(st.size, 256 * 1024);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(transcriptPath, 'r');
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"assistant"')) continue;
      let row;
      try { row = JSON.parse(lines[i]); } catch { continue; }
      if (row.type !== 'assistant' || !row.message || !Array.isArray(row.message.content)) continue;
      if (notBefore && row.timestamp && Date.parse(row.timestamp) < notBefore) return null; // respuesta de un turno anterior
      const text = row.message.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
      if (text) return text.slice(0, 600);
    }
  } catch { /* sin transcript */ }
  return null;
}

const statAt = new Map();
function refreshStat(a, force) {
  if (!force && now() - (statAt.get(a.id) || 0) < 15000) return;
  statAt.set(a.id, now());
  repos.gitStat(a.cwd, a.baseSha).then((s) => {
    a.branch = s.branch; // null = HEAD separado: el agente todavía no creó su rama
    a.changed = s.changed;
    a.commits = s.commits;
    changed();
  }).catch(() => {});
}

// ---------- terminales ----------
function spawnAgent(a, { resume = false, prompt } = {}) {
  const r = rt(a.id);
  if (r.term) return;
  const args = ['--settings', HOOK_SETTINGS, '-n', a.name, '--append-system-prompt', contextFor(a)];
  if (resume && a.hasConversation && a.sessionId) {
    args.push('--resume', a.sessionId);
  } else {
    a.sessionId = crypto.randomUUID();
    args.push('--session-id', a.sessionId);
  }
  if (prompt) args.push(prompt);

  const env = { ...process.env, PANEL_AGENT_ID: a.id, PANEL_PORT: String(PORT), PANEL_TOKEN: config.token };
  // Si el panel se lanzó desde una sesión de Claude Code, no heredar sus marcas de "sesión hija":
  // con ellas el agente no guarda el transcript y después no se puede reanudar.
  for (const k of Object.keys(env)) if (INHERITED_SESSION_ENV.test(k)) delete env[k];
  // Claude Code pone NO_COLOR=1 en las consolas de sus herramientas: si el panel se arrancó desde
  // una, los agentes salían sin colores (todo blanco). La terminal del panel soporta color real.
  delete env.NO_COLOR;
  env.COLORTERM = 'truecolor';

  if (!fs.existsSync(a.cwd)) {
    setStatus(a, 'closed', 'La carpeta ya no existe: ' + a.cwd);
    changed();
    return;
  }

  const [file, pre] = CLAUDE;
  let term;
  try {
    term = pty.spawn(file, [...pre, ...args], {
      name: 'xterm-256color', cols: r.cols, rows: r.rows, cwd: a.cwd, env,
    });
  } catch (e) {
    setStatus(a, 'closed', 'No se pudo lanzar claude: ' + e.message);
    changed();
    return;
  }
  r.term = term;
  r.stopping = false;
  const startedAt = now();
  const resuming = resume && a.hasConversation;
  if (r.chunks.length) pushOutput(a.id, '\r\n\x1b[90m──────── ' + (resume ? 'reanudada' : 'nueva sesión') + ' ────────\x1b[0m\r\n');
  setStatus(a, 'working', resume ? 'Reanudando…' : 'Arrancando…');
  a.activity = null;
  a.hookSeen = false;
  changed();
  // Antes de que arranque la sesión (y de que corran los hooks) claude puede frenar en una
  // pregunta, como "¿confiás en esta carpeta?". Si no hay señales, es que te está esperando.
  setTimeout(() => {
    if (r.term === term && !a.hookSeen && a.status === 'working') {
      setStatus(a, 'waiting', 'Revisá la terminal: puede estar pidiéndote una confirmación');
      changed();
    }
  }, 8000);

  term.onData((d) => pushOutput(a.id, d));
  term.onExit(({ exitCode }) => {
    r.term = null;
    let detail;
    if (r.stopping) detail = 'Detenida desde el panel';
    else if (exitCode === 0) detail = 'Sesión cerrada';
    else if (resuming && now() - startedAt < 10000) {
      // No encontró la conversación: la próxima vez "Reanudar" abre una sesión nueva.
      a.hasConversation = false;
      detail = 'No se pudo reanudar la conversación; “Reanudar” abre una sesión nueva';
    } else detail = `Terminó con error (${exitCode})`;
    pushOutput(a.id, `\r\n\x1b[90m[claude terminó${exitCode != null ? ' · código ' + exitCode : ''}]\x1b[0m\r\n`);
    setStatus(a, 'closed', detail);
    a.activity = null;
    changed();
  });
}

// Detiene la terminal de un agente y espera a que el proceso termine (como mucho unos segundos).
function stopAndWait(a) {
  const r = runtimes.get(a.id);
  if (!r || !r.term) return Promise.resolve();
  return new Promise((resolve) => {
    const term = r.term;
    const t = setTimeout(resolve, 6000);
    term.onExit(() => { clearTimeout(t); setTimeout(resolve, 300); });
    r.stopping = true;
    try { term.kill(); } catch { clearTimeout(t); resolve(); }
  });
}

function onHook(agentId, event, p = {}) {
  const a = findAgent(agentId);
  if (!a) return;
  a.hookSeen = true;
  switch (event) {
    case 'SessionStart':
      if (p.session_id) a.sessionId = p.session_id;
      if (p.source === 'resume') a.hasConversation = true;
      if (p.source === 'clear') a.hasConversation = false;
      setStatus(a, 'waiting', p.source === 'resume' ? 'Reanudada, esperando tu mensaje' : 'Lista, esperando tu mensaje');
      break;
    case 'UserPromptSubmit':
      a.hasConversation = true;
      a.promptAt = now();
      if (p.prompt) {
        a.lastPrompt = p.prompt.replace(/\s+/g, ' ').slice(0, 200);
        if (!a.goal) a.goal = a.lastPrompt;
        a.prompts = [...(a.prompts || []), { at: now(), text: a.lastPrompt }].slice(-15);
      }
      a.activity = null;
      setStatus(a, 'working', a.lastPrompt || 'Trabajando');
      break;
    case 'PostToolUse':
      a.activity = p.tool_name || null;
      if (a.status !== 'working') setStatus(a, 'working', a.lastPrompt || 'Trabajando');
      else a.updatedAt = now();
      refreshStat(a, false);
      break;
    case 'Notification':
      setStatus(a, 'waiting', p.message || 'Te necesita');
      break;
    case 'Stop': {
      a.activity = null;
      // Claude puede tardar un instante en guardar la respuesta en el transcript: se reintenta.
      const turnStart = (a.promptAt || now() - 600000) - 2000; // solo respuestas de este turno
      const readReply = (tries) => {
        const reply = (typeof p.last_assistant_message === 'string' && p.last_assistant_message.trim().slice(0, 600))
          || (p.transcript_path && lastReply(p.transcript_path, turnStart));
        if (reply) { if (reply !== a.lastReply) { a.lastReply = reply; changed(); } } else if (tries > 0) setTimeout(() => readReply(tries - 1), 1500);
      };
      readReply(4);
      setStatus(a, 'waiting', 'Terminó, te toca');
      refreshStat(a, true);
      break;
    }
    case 'SessionEnd':
      a.activity = null;
      setStatus(a, 'closed', 'Sesión cerrada');
      break;
    default:
      return;
  }
  changed();
}

// ---------- HTTP ----------
function parseCookies(header) {
  const out = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function hostOk(req) {
  const h = (req.headers.host || '').replace(/:\d+$/, '');
  return h === '127.0.0.1' || h === 'localhost';
}
function tokenOk(value) {
  if (typeof value !== 'string') return false;
  const a = Buffer.from(value);
  const b = Buffer.from(config.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function authed(req) {
  return tokenOk(parseCookies(req.headers.cookie).pa_token) || tokenOk(req.headers['x-panel-token']);
}
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (d) => { raw += d; if (raw.length > 1e6) { reject(new Error('Body demasiado grande')); req.destroy(); } });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('JSON inválido')); } });
  });
}

const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['public/style.css', 'text/css; charset=utf-8'],
  '/vendor/xterm.js': ['node_modules/@xterm/xterm/lib/xterm.js', 'text/javascript; charset=utf-8'],
  '/vendor/xterm.css': ['node_modules/@xterm/xterm/css/xterm.css', 'text/css; charset=utf-8'],
  '/vendor/addon-fit.js': ['node_modules/@xterm/addon-fit/lib/addon-fit.js', 'text/javascript; charset=utf-8'],
};

async function api(req, res, url) {
  const m = req.method;
  const p = url.pathname;
  let mm;

  if (p === '/api/hook' && m === 'POST') {
    const b = await readBody(req);
    onHook(b.agentId, b.event, b.payload);
    return send(res, 200, { ok: true, context: rosterUpdate(b.agentId, b.event) });
  }
  if (p === '/api/state' && m === 'GET') return send(res, 200, publicState());
  if (p === '/api/shutdown' && m === 'POST') { send(res, 200, { ok: true }); setTimeout(shutdown, 300); return undefined; }

  if (p === '/api/config' && m === 'POST') {
    const b = await readBody(req);
    if (!Array.isArray(b.roots)) throw new Error('roots tiene que ser una lista');
    config.roots = [...new Set(b.roots.map((r) => path.resolve(String(r))))].filter((r) => fs.existsSync(r));
    store.saveConfig();
    changed();
    return send(res, 200, { roots: config.roots });
  }
  if (p === '/api/fs' && m === 'GET') return send(res, 200, repos.listDir(url.searchParams.get('path') || ''));
  if (p === '/api/repos' && m === 'GET') return send(res, 200, repos.scan(config.roots));
  if (p === '/api/repo-info' && m === 'GET') {
    const repo = path.resolve(url.searchParams.get('repo') || '');
    return send(res, 200, await repos.repoInfo(repo));
  }

  // features
  if (p === '/api/features' && m === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim();
    if (!name) throw new Error('Poné un nombre para el trabajo');
    const f = { id: newId(), name, color: COLORS[state.features.length % COLORS.length], createdAt: now() };
    state.features.push(f);
    changed();
    return send(res, 200, f);
  }
  // Cerrar feature: limpia las carpetas de trabajo que ya no tienen nada pendiente.
  // GET = qué pasaría (no toca nada). POST = lo hace. Nunca borra una carpeta con cambios
  // sin commitear o commits sin subir, y nunca usa --force.
  if ((mm = p.match(/^\/api\/features\/(\w+)\/close$/))) {
    const f = findFeature(mm[1]);
    if (!f) return send(res, 404, { error: 'Trabajo no encontrado' });
    const agents = state.agents.filter((a) => a.featureId === f.id);
    const live = agents.filter((a) => (runtimes.get(a.id) || {}).term);
    const folders = new Map();
    for (const a of agents) {
      // Solo se limpian las carpetas que creó el panel; la carpeta principal y tus worktrees propios no.
      const panelWt = !!(a.worktree && a.mainPath && repos.norm(a.cwd) !== repos.norm(a.mainPath) && /[\\/]\.worktrees[\\/]/.test(a.cwd));
      const key = repos.norm(a.cwd);
      if (!folders.has(key)) folders.set(key, { cwd: a.cwd, repoName: a.repoName, branch: a.branch, mainPath: a.mainPath, baseSha: a.baseSha, panelWt, agents: [] });
      folders.get(key).agents.push(a.id);
    }
    const report = [];
    for (const fo of folders.values()) {
      const c = fo.panelWt ? await repos.worktreeCheck(fo.cwd, fo.mainPath, fo.baseSha) : { exists: true, dirty: 0, unpushed: 0, own: 0, generated: [] };
      const pending = fo.panelWt && c.exists && !!(c.dirty || c.unpushed || c.generated.length);
      report.push({ ...fo, ...c, removable: fo.panelWt && c.exists && !pending, pending });
    }
    if (m === 'GET') return send(res, 200, { live: live.length, folders: report });
    if (m === 'POST') {
      const b = await readBody(req);
      if (live.length && !b.stop) throw new Error('Hay agentes con la terminal abierta en este trabajo.');
      await Promise.all(live.map(stopAndWait));
      const drop = new Set();
      const kept = [];
      for (const fo of report) {
        if (fo.pending) { kept.push(fo); continue; }
        if (fo.removable) {
          try { await repos.removeWorktree(fo.mainPath, fo.cwd, fo.branch); } catch (e) { kept.push({ ...fo, error: e.message }); continue; }
        }
        fo.agents.forEach((id) => drop.add(id));
      }
      state.agents = state.agents.filter((a) => !drop.has(a.id));
      drop.forEach((id) => runtimes.delete(id));
      const closed = !kept.length;
      if (closed) state.features = state.features.filter((x) => x.id !== f.id);
      changed();
      return send(res, 200, { closed, kept, removedAgents: [...drop] });
    }
  }
  if ((mm = p.match(/^\/api\/features\/(\w+)$/))) {
    const f = findFeature(mm[1]);
    if (!f) return send(res, 404, { error: 'Trabajo no encontrado' });
    if (m === 'PATCH') {
      const b = await readBody(req);
      if (b.name) f.name = String(b.name).trim();
      if (b.color) f.color = String(b.color);
      if (typeof b.archived === 'boolean') f.archived = b.archived;
      changed();
      return send(res, 200, f);
    }
    if (m === 'DELETE') {
      const agents = state.agents.filter((a) => a.featureId === f.id);
      const open = agents.filter((a) => (runtimes.get(a.id) || {}).term);
      if (open.length && url.searchParams.get('stop') !== '1') throw new Error('Hay agentes con la terminal abierta en este trabajo.');
      await Promise.all(open.map(stopAndWait));
      state.agents = state.agents.filter((a) => a.featureId !== f.id);
      state.features = state.features.filter((x) => x.id !== f.id);
      agents.forEach((a) => runtimes.delete(a.id));
      changed();
      return send(res, 200, { ok: true });
    }
  }

  // agentes
  if (p === '/api/agents' && m === 'POST') {
    const b = await readBody(req);
    const f = findFeature(b.featureId);
    if (!f) throw new Error('Elegí un trabajo');
    if (!b.repoPath) throw new Error('Elegí un repo');
    const repoPath = path.resolve(b.repoPath);
    const busy = new Set(state.agents.filter((x) => (runtimes.get(x.id) || {}).term).map((x) => repos.norm(x.cwd)));
    const prep = await repos.autoPlace(repoPath, f.name, busy, !!b.useMain);
    const repoName = path.basename(prep.mainPath);
    const firstPrompt = String(b.prompt || '').trim();
    const a = {
      id: newId(),
      featureId: f.id,
      name: uniqueName(String(b.name || '').trim() || `${f.name} · ${repoName}`),
      repoName,
      repoPath: prep.mainPath,
      mainPath: prep.mainPath,
      cwd: prep.cwd,
      branch: prep.branch,
      baseBranch: prep.baseBranch,
      worktree: prep.worktree,
      baseSha: await repos.headSha(prep.cwd),
      goal: firstPrompt.replace(/\s+/g, ' ').slice(0, 200),
      prompts: [],
      copied: prep.copy ? prep.copy.copied : 0,
      sessionId: null,
      hasConversation: false,
      status: 'working',
      detail: 'Arrancando…',
      createdAt: now(),
      statusSince: now(),
      updatedAt: now(),
    };
    state.agents.push(a);
    spawnAgent(a, { prompt: firstPrompt || undefined });
    changed();
    return send(res, 200, a);
  }
  // Traer sesión: sesiones de Claude abiertas fuera del panel, para reanudarlas adentro.
  if (p === '/api/sessions' && m === 'GET') {
    const mine = new Set(state.agents.map((a) => a.sessionId).filter(Boolean));
    return send(res, 200, sessions.listLive(mine));
  }
  if (p === '/api/sessions/adopt' && m === 'POST') {
    const b = await readBody(req);
    const f = findFeature(b.featureId);
    if (!f) throw new Error('Elegí un trabajo');
    if (state.agents.some((a) => a.sessionId === b.sessionId)) throw new Error('Esa sesión ya está en el panel');
    const s = sessions.findLive(String(b.sessionId || ''));
    if (!s) throw new Error('Esa sesión ya no está abierta. Actualizá la lista.');
    if (!s.hasTranscript) throw new Error('Esa sesión todavía no guardó ninguna conversación: no hay nada para reanudar.');
    if (!fs.existsSync(s.cwd)) throw new Error('La carpeta de la sesión ya no existe: ' + s.cwd);
    await sessions.closeExternal(s.pid, b.closeTerminal !== false);
    if (!(await sessions.waitGone(s.pid))) throw new Error('No pude cerrar la sesión de afuera. Cerrala a mano y probá de nuevo.');
    const cwd = path.resolve(s.cwd);
    const parent = repos.isRepo(cwd) ? repos.worktreeMainOf(cwd) : null;
    const mainPath = parent || cwd;
    const repoName = path.basename(mainPath);
    const a = {
      id: newId(),
      featureId: f.id,
      name: uniqueName(`${f.name} · ${repoName}`),
      repoName,
      repoPath: mainPath,
      mainPath,
      cwd,
      branch: repos.currentBranch(cwd),
      worktree: !!parent,
      baseSha: await repos.headSha(cwd),
      goal: s.firstPrompt || '',
      prompts: [],
      copied: 0,
      sessionId: s.sessionId,
      hasConversation: true,
      adopted: true,
      status: 'working',
      detail: 'Trayendo la sesión…',
      createdAt: now(),
      statusSince: now(),
      updatedAt: now(),
    };
    state.agents.push(a);
    spawnAgent(a, { resume: true });
    changed();
    return send(res, 200, a);
  }
  if ((mm = p.match(/^\/api\/agents\/(\w+)(?:\/(\w+))?$/))) {
    const a = findAgent(mm[1]);
    if (!a) return send(res, 404, { error: 'Agente no encontrado' });
    const action = mm[2];
    const r = runtimes.get(a.id);
    if (action === 'resume' && m === 'POST') { spawnAgent(a, { resume: true }); return send(res, 200, { ok: true }); }
    if (action === 'stop' && m === 'POST') { if (r && r.term) { r.stopping = true; r.term.kill(); } return send(res, 200, { ok: true }); }
    if (action === 'open' && m === 'POST') { openFolder(a.cwd); return send(res, 200, { ok: true }); }
    if (!action && m === 'PATCH') {
      const b = await readBody(req);
      if (b.featureId && findFeature(b.featureId)) a.featureId = b.featureId;
      if (b.name) a.name = String(b.name).trim();
      if (typeof b.goal === 'string') a.goal = b.goal.trim().slice(0, 300);
      changed();
      return send(res, 200, a);
    }
    if (!action && m === 'DELETE') {
      if (r && r.term && url.searchParams.get('stop') !== '1') throw new Error('El agente tiene la terminal abierta.');
      await stopAndWait(a);
      state.agents = state.agents.filter((x) => x.id !== a.id);
      runtimes.delete(a.id);
      changed();
      return send(res, 200, { ok: true });
    }
  }
  return send(res, 404, { error: 'No existe' });
}

function openFolder(dir) {
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  spawn(cmd, [dir], { detached: true, stdio: 'ignore' }).unref();
}

const server = http.createServer(async (req, res) => {
  if (!hostOk(req)) return send(res, 403, { error: 'Host no permitido' });
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  // Login con el link que imprime la consola: deja la cookie y limpia la URL.
  if (url.searchParams.get('t')) {
    if (!tokenOk(url.searchParams.get('t'))) return send(res, 403, 'Token inválido', 'text/plain; charset=utf-8');
    res.writeHead(302, { 'set-cookie': `pa_token=${config.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`, location: '/' });
    return res.end();
  }
  if (!authed(req)) {
    return send(res, 401, '<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;background:#111;color:#eee;padding:40px">' +
      '<h2>Panel de agentes</h2><p>Abrí el link con token que muestra la consola al arrancar (<code>npm start</code>).</p></body>', 'text/html; charset=utf-8');
  }

  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    const s = STATIC[url.pathname];
    if (s && req.method === 'GET') return send(res, 200, fs.readFileSync(path.join(__dirname, s[0])), s[1]);
    return send(res, 404, 'No existe', 'text/plain; charset=utf-8');
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
});

// ---------- WebSockets ----------
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin || '';
  const originOk = !origin || /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin);
  if (!hostOk(req) || !originOk || !authed(req)) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (url.pathname === '/ws/events') {
    eventClients.add(ws);
    ws.send(JSON.stringify({ type: 'state', ...publicState() }));
    ws.on('close', () => eventClients.delete(ws));
    return;
  }
  if (url.pathname === '/ws/term') {
    const id = url.searchParams.get('id');
    if (!findAgent(id)) { ws.close(); return; }
    const r = rt(id);
    if (r.chunks.length) ws.send(r.chunks.join(''));
    r.clients.add(ws);
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.t === 'i' && r.term) r.term.write(msg.d);
      if (msg.t === 'r' && msg.c > 10 && msg.r > 4) {
        const cols = Math.min(msg.c, 500); const rows = Math.min(msg.r, 200);
        if (cols === r.cols && rows === r.rows) return; // mismo tamaño: no molestar a claude
        r.cols = cols; r.rows = rows;
        if (r.term) { try { r.term.resize(r.cols, r.rows); } catch { /* terminal cerrándose */ } }
      }
    });
    ws.on('close', () => r.clients.delete(ws));
    return;
  }
  ws.close();
});

server.listen(PORT, '127.0.0.1', () => {
  const link = `http://127.0.0.1:${PORT}/?t=${config.token}`;
  console.log('\n  Panel de agentes listo');
  console.log('  ' + link + '\n');
  console.log('  claude: ' + [CLAUDE[0], ...CLAUDE[1]].join(' '));
  console.log('  datos:  ' + store.DIR + '\n');
  if (!process.argv.includes('--no-open') && !process.env.PANEL_NO_OPEN) {
    if (process.platform === 'win32') spawn('cmd.exe', ['/c', 'start', '', link], { detached: true, stdio: 'ignore' }).unref();
    else openFolder(link);
  }
});

function shutdown() {
  for (const r of runtimes.values()) if (r.term) { try { r.term.kill(); } catch { /* ya cerrada */ } }
  store.saveStateNow();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
