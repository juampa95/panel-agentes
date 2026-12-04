'use strict';
/* global Terminal, FitAddon */

// ---------- estado ----------
let S = { features: [], agents: [], config: { roots: [] } };
let selectedId = (location.hash.match(/^#a=(\w+)/) || [])[1] || localStorage.getItem('pa.selected') || null;
const collapsed = new Set(JSON.parse(localStorage.getItem('pa.collapsed') || '[]'));
const unseen = new Set();
const terms = new Map(); // agentId -> { term, fit, ws, el, banner }
let reposCache = null;
let firstState = true;
let apagado = false;
const FONT_DEFAULT = 14;
let fontSize = Number(localStorage.getItem('pa.fontSize')) || FONT_DEFAULT;

const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k === 'style') n.style.cssText = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) n.append(k.nodeType ? k : document.createTextNode(String(k)));
  return n;
};

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.add('hidden'), err ? 6000 : 2500);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

function ago(ts) {
  if (!ts) return '';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'recién';
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86400) return `hace ${Math.floor(s / 3600)} h`;
  return `hace ${Math.floor(s / 86400)} d`;
}
const STATUS_LABEL = { working: 'trabajando', waiting: 'esperándote', closed: 'cerrada' };
const STATUS_LINE = { working: 'Trabajando…', waiting: 'Esperándote', closed: 'Cerrada' };

// ---------- eventos en vivo ----------
function connectEvents() {
  const ws = new WebSocket(`ws://${location.host}/ws/events`);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type !== 'state') return;
    const prev = new Map(S.agents.map((a) => [a.id, a.status]));
    S = msg;
    if (!firstState) {
      for (const a of S.agents) {
        if (a.status === 'waiting' && prev.get(a.id) === 'working') onWaiting(a);
      }
    }
    firstState = false;
    render();
    if (!S.config.roots.length && !document.querySelector('.backdrop')) openRootsModal(true);
  };
  ws.onclose = () => { if (!apagado) setTimeout(connectEvents, 1500); };
}

function onWaiting(a) {
  if (a.id !== selectedId || document.hidden) unseen.add(a.id);
  if ((document.hidden || a.id !== selectedId) && 'Notification' in window && Notification.permission === 'granted') {
    const f = S.features.find((x) => x.id === a.featureId);
    const n = new Notification(`${a.name} te espera`, { body: `${f ? f.name + ' · ' : ''}${a.detail || ''}`, tag: a.id });
    n.onclick = () => { window.focus(); select(a.id); n.close(); };
  }
}

// ---------- render ----------
let overviewFeature = null; // null = todas las features

function showOverview(featureId = null) {
  overviewFeature = featureId;
  select(null);
}

const changesLabel = (a) => {
  const parts = [];
  if (a.changed) parts.push(`${a.changed} archivo${a.changed > 1 ? 's' : ''} sin commitear`);
  if (a.commits) parts.push(`${a.commits} commit${a.commits > 1 ? 's' : ''}`);
  return parts.join(' · ');
};

// Resumen: de un vistazo, qué le pediste a cada agente, en qué quedó y cuánto cambió.
function renderOverview() {
  const box = $('#overview');
  if (selectedId && S.agents.some((a) => a.id === selectedId)) return;
  const feats = [...S.features].filter((f) => !overviewFeature || f.id === overviewFeature)
    .sort((a, b) => featureRank(a) - featureRank(b) || b.createdAt - a.createdAt);
  const nodes = [];
  if (!S.features.length) {
    nodes.push(
      el('h1', {}, '¿En qué están tus agentes?'),
      el('p', { class: 'lead' }, 'Cada trabajo agrupa los agentes que están en lo mismo, aunque sea en repos distintos. Creá el primero con “+ Trabajo”, elegí un repo y listo: el panel le arma a cada agente su carpeta, y la rama la crea el agente.'),
    );
  } else {
    nodes.push(
      el('h1', {}, overviewFeature && feats[0] ? feats[0].name : 'Resumen'),
      el('p', { class: 'lead' }, overviewFeature
        ? el('span', {}, 'Agentes de este trabajo. ', el('a', { href: '#', style: 'color:#d6c2ff', onclick: (e) => { e.preventDefault(); showOverview(null); } }, 'Ver todos los trabajos'))
        : 'Qué le pediste a cada agente, en qué quedó y cuánto cambió. Tocá una tarjeta para abrir su terminal.'),
    );
  }
  for (const f of feats) {
    const agents = featureAgents(f.id);
    const cards = agents.map((a) => el('div', { class: `card ${a.status}`, onclick: () => select(a.id) },
      el('div', { class: 'card-top' },
        el('span', { class: `dot ${a.status}` }),
        el('div', { style: 'min-width:0;flex:1' },
          el('div', { class: 'a-name' }, a.repoName),
          el('div', { class: 'card-meta' }, `${a.branch || '?'}${a.worktree ? ' · carpeta aparte' : ' · carpeta principal'}`)),
        el('span', { class: `pill ${a.status}` }, STATUS_LABEL[a.status]),
      ),
      el('div', { class: 'card-block' }, el('span', { class: 'k' }, 'Objetivo'),
        el('span', { class: 'v goal' + (a.goal ? '' : ' empty-v') }, a.goal || 'Sin objetivo todavía')),
      a.lastPrompt && a.lastPrompt !== a.goal ? el('div', { class: 'card-block' }, el('span', { class: 'k' }, 'Último pedido'), el('span', { class: 'v' }, a.lastPrompt)) : null,
      a.lastReply ? el('div', { class: 'card-block' }, el('span', { class: 'k' }, 'Última respuesta'), el('span', { class: 'v' }, a.lastReply)) : null,
      el('div', { class: 'card-foot' },
        changesLabel(a) ? el('span', { class: 'pill closed' }, changesLabel(a)) : null,
        el('span', { class: 'pill closed' }, ago(a.statusSince)),
        a.status === 'working' && a.activity ? el('span', { class: 'pill working' }, a.activity) : null,
      ),
    ));
    cards.push(el('div', { class: 'card add', onclick: () => openNewAgentModal(f.id) }, '+ agente en otro repo'));
    nodes.push(el('div', { class: 'ov-feature' },
      overviewFeature ? null : el('div', { class: 'ov-head' },
        el('span', { class: 'f-color', style: `background:${f.color}` }),
        el('h2', {}, f.name),
        el('span', { class: 'muted' }, `${agents.length} agente${agents.length === 1 ? '' : 's'}`)),
      el('div', { class: 'cards' }, cards)));
  }
  box.replaceChildren(...nodes);
}

function render() {
  renderSummary();
  renderFeatures();
  renderOverview();
  renderAgentView();
  const waiting = S.agents.filter((a) => a.status === 'waiting').length;
  document.title = (waiting ? `(${waiting}) ` : '') + 'Panel de agentes';
}

function renderSummary() {
  const working = S.agents.filter((a) => a.status === 'working').length;
  const waiting = S.agents.filter((a) => a.status === 'waiting').length;
  $('#summary').replaceChildren(
    el('span', { class: 'pill waiting' }, `${waiting} esperándote`),
    el('span', { class: 'pill working' }, `${working} trabajando`),
    el('span', { class: 'pill closed' }, `${S.features.length} trabajo${S.features.length === 1 ? '' : 's'}`),
  );
}

function featureAgents(fid) {
  const order = { waiting: 0, working: 1, closed: 2 };
  return S.agents.filter((a) => a.featureId === fid)
    .sort((a, b) => order[a.status] - order[b.status] || (b.statusSince || 0) - (a.statusSince || 0));
}

function renderFeatures() {
  const q = $('#filter').value.trim().toLowerCase();
  const box = $('#features');
  const blocks = [];
  if (!S.features.length) {
    blocks.push(el('div', { class: 'muted', style: 'padding:4px 16px' }, 'Todavía no hay trabajos. Creá el primero con “+ Trabajo”.'));
  }
  const features = [...S.features].sort((a, b) => featureRank(a) - featureRank(b) || b.createdAt - a.createdAt);
  for (const f of features) {
    let agents = featureAgents(f.id);
    const fMatch = f.name.toLowerCase().includes(q);
    if (q && !fMatch) agents = agents.filter((a) => [a.name, a.repoName, a.branch].join(' ').toLowerCase().includes(q));
    if (q && !fMatch && !agents.length) continue;

    const counts = { working: 0, waiting: 0, closed: 0 };
    featureAgents(f.id).forEach((a) => counts[a.status]++);
    const isOpen = !collapsed.has(f.id) || !!q;
    const repoNames = [...new Set(featureAgents(f.id).map((a) => a.repoName))];

    const head = el('div', { class: 'f-head', onclick: () => toggle(f.id) },
      el('span', { class: 'f-chev' }, isOpen ? '▾' : '▸'),
      el('span', { class: 'f-color', style: `background:${f.color}` }),
      el('span', { class: 'f-name', title: 'Ver el resumen de este trabajo', onclick: (e) => { e.stopPropagation(); showOverview(f.id); } }, f.name),
      el('button', { class: 'ghost small', title: 'Nuevo agente en este trabajo', onclick: (e) => { e.stopPropagation(); openNewAgentModal(f.id); } }, '+ agente'),
      el('button', { class: 'ghost small', title: 'Opciones', onclick: (e) => { e.stopPropagation(); featureMenu(e, f); } }, '⋯'),
    );
    const sub = el('div', { class: 'f-sub', onclick: () => toggle(f.id) },
      counts.waiting ? el('span', { class: 'pill waiting' }, `${counts.waiting} esperándote`) : null,
      counts.working ? el('span', { class: 'pill working' }, `${counts.working} trabajando`) : null,
      !counts.waiting && !counts.working ? el('span', { class: 'pill closed' }, agents.length ? 'inactiva' : 'sin agentes') : null,
      repoNames.length ? el('span', { class: 'pill closed', title: repoNames.join(', ') }, `${repoNames.length} repo${repoNames.length > 1 ? 's' : ''}`) : null,
    );
    const block = el('div', { class: 'feature' + (counts.waiting ? ' has-waiting' : '') }, head, sub);
    if (isOpen) {
      const body = el('div', { class: 'f-body' });
      for (const a of agents) body.append(agentRow(a));
      if (!agents.length) body.append(el('div', { class: 'f-foot' }, el('button', { class: 'small', onclick: () => openNewAgentModal(f.id) }, '+ Lanzar el primer agente')));
      block.append(body);
    }
    blocks.push(block);
  }
  box.replaceChildren(...blocks);
}

function featureRank(f) {
  const ag = S.agents.filter((a) => a.featureId === f.id);
  if (ag.some((a) => a.status === 'waiting')) return 0;
  if (ag.some((a) => a.status === 'working')) return 1;
  return 2;
}

function agentRow(a) {
  return el('div', {
    class: `agent${a.id === selectedId ? ' selected' : ''}${unseen.has(a.id) ? ' unseen' : ''}`,
    onclick: () => select(a.id),
    title: [a.goal, a.branch, a.cwd].filter(Boolean).join('\n'),
  },
  el('span', { class: `dot ${a.status}` }),
  el('div', { style: 'min-width:0' },
    el('div', { class: 'a-name' }, a.repoName),
    el('div', { class: `a-status ${a.status}` }, STATUS_LINE[a.status]),
  ),
  el('span', { class: 'a-time' }, ago(a.statusSince)),
  );
}

function toggle(fid) {
  collapsed.has(fid) ? collapsed.delete(fid) : collapsed.add(fid);
  localStorage.setItem('pa.collapsed', JSON.stringify([...collapsed]));
  renderFeatures();
}

// ---------- vista de un agente ----------
function select(id) {
  selectedId = id;
  localStorage.setItem('pa.selected', id || '');
  unseen.delete(id);
  render();
}

function renderAgentView() {
  const a = S.agents.find((x) => x.id === selectedId);
  $('#overview').classList.toggle('hidden', !!a);
  $('#agent-view').classList.toggle('hidden', !a);
  for (const [id, t] of terms) t.el.classList.toggle('hidden', id !== selectedId);
  if (!a) return;

  $('#av-dot').className = `dot ${a.status}`;
  $('#av-name').textContent = a.repoName;
  $('#av-name').title = [a.goal, a.branch, a.cwd].filter(Boolean).join('\n');
  $('#av-meta').textContent = STATUS_LINE[a.status];
  $('#av-meta').className = `av-meta a-status ${a.status}`;
  $('#av-resume').classList.toggle('hidden', a.live);
  $('#av-stop').classList.toggle('hidden', !a.live);
  const sel = $('#av-feature');
  sel.replaceChildren(...S.features.map((x) => el('option', { value: x.id, selected: x.id === a.featureId }, '↪ ' + x.name)));

  const t = ensureTerminal(a.id);
  t.banner.classList.toggle('hidden', a.live);
  t.banner.querySelector('span').textContent = a.hasConversation ? 'La sesión está cerrada. Podés reanudarla con todo su historial.' : 'La sesión está cerrada.';
  requestAnimationFrame(() => { fitTerm(a.id); if (a.live) t.term.focus(); });
}

function ensureTerminal(id) {
  if (terms.has(id)) return terms.get(id);
  const wrap = el('div', { class: 'term-wrap' });
  const banner = el('div', { class: 'closed-banner hidden' },
    el('span', {}, ''),
    el('button', { class: 'primary', onclick: guard(() => api('POST', `/api/agents/${id}/resume`)) }, 'Reanudar'));
  const host = el('div', { style: 'position:relative;height:100%' }, wrap, banner);
  $('#terminals').append(host);

  const term = new Terminal({
    fontFamily: '"Cascadia Mono", Consolas, "Courier New", monospace',
    fontSize,
    cursorBlink: true,
    scrollback: 5000,
    allowProposedApi: true,
    // Paleta "Campbell": la que usa PowerShell en Windows Terminal.
    theme: {
      background: '#0C0C0C', foreground: '#CCCCCC', cursor: '#FFFFFF', cursorAccent: '#0C0C0C', selectionBackground: '#FFFFFF40',
      black: '#0C0C0C', red: '#C50F1F', green: '#13A10E', yellow: '#C19C00', blue: '#0037DA', magenta: '#881798', cyan: '#3A96DD', white: '#CCCCCC',
      brightBlack: '#767676', brightRed: '#E74856', brightGreen: '#16C60C', brightYellow: '#F9F1A5', brightBlue: '#3B78FF', brightMagenta: '#B4009E', brightCyan: '#61D6D6', brightWhite: '#F2F2F2',
    },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(wrap);

  const t = { term, fit, ws: null, el: host, banner };
  terms.set(id, t);

  // Ctrl+C con selección copia; Ctrl+V pega; Shift+Enter = salto de línea en Claude Code.
  term.attachCustomKeyEventHandler((e) => {
    // Shift+Enter se frena en todos los eventos (keydown y keypress): si no, el keypress
    // manda además un Enter común y el mensaje se envía en vez de saltar de línea.
    if (e.shiftKey && e.key === 'Enter') { if (e.type === 'keydown') sendInput(id, '\x1b\r'); return false; }
    if (zoomKey(e)) return false; // lo maneja el listener de la ventana: tamaño de letra, no zoom del navegador
    if (e.type !== 'keydown') return true;
    if (e.ctrlKey && e.key === 'c' && term.hasSelection()) { navigator.clipboard.writeText(term.getSelection()); term.clearSelection(); return false; }
    if (e.ctrlKey && e.key === 'v') return false;
    return true;
  });
  term.onData((d) => sendInput(id, d));
  new ResizeObserver(() => fitTerm(id)).observe(wrap);
  // Clic simple dentro de la caja de texto de Claude: mueve el cursor ahí (con flechas).
  // Arrastrar para seleccionar sigue funcionando igual.
  let down = null;
  wrap.addEventListener('mousedown', (e) => { down = e.button === 0 && !e.shiftKey && !e.ctrlKey && !e.altKey ? { x: e.clientX, y: e.clientY } : null; });
  // Copiar al seleccionar (como en la terminal de Claude Code): al soltar el mouse, si quedó
  // texto seleccionado (arrastre, doble o triple clic) va directo al portapapeles. Se escucha en
  // el documento para que también copie si soltás fuera de la terminal.
  wrap.addEventListener('mousedown', () => {
    document.addEventListener('mouseup', () => setTimeout(() => {
      if (term.hasSelection()) navigator.clipboard.writeText(term.getSelection()).catch(() => {});
    }, 0), { once: true });
  });
  wrap.addEventListener('mouseup', (e) => {
    const d = down; down = null;
    if (!d || Math.abs(e.clientX - d.x) > 3 || Math.abs(e.clientY - d.y) > 3) return;
    const screen = wrap.querySelector('.xterm-screen');
    if (!screen) return;
    const r = screen.getBoundingClientRect();
    const col = Math.floor((e.clientX - r.left) / (r.width / term.cols));
    const row = Math.floor((e.clientY - r.top) / (r.height / term.rows));
    if (col < 0 || row < 0 || col >= term.cols || row >= term.rows) return;
    setTimeout(() => { if (!term.hasSelection()) clickToCaret(id, row, col); }, 60);
  });
  connectTerm(id);
  return t;
}

// ---------- clic para mover el cursor en la caja de texto de Claude ----------
// Claude no recibe clics (no pide eventos de mouse). Deja el cursor de la terminal en el caret de su
// caja de texto, que está entre dos líneas horizontales (────). Se ubica ese
// cursor y se mandan las flechas necesarias hasta donde hiciste clic.
const TEXT_START = 2; // las líneas de la caja arrancan después de "❯ " o de dos espacios
function rowText(term, row) {
  const line = term.buffer.active.getLine(term.buffer.active.viewportY + row);
  return line ? line.translateToString(true) : '';
}
const isBorder = (term, row) => { const s = rowText(term, row).trim(); return s.startsWith('─') && (s.match(/─/g) || []).length >= 10; };
function findCaret(term) {
  const buf = term.buffer.active;
  // Claude deja el cursor real de la terminal donde está el caret de su caja de texto.
  const cy = buf.baseY + buf.cursorY - buf.viewportY;
  if (cy >= 0 && cy < term.rows && buf.cursorX >= TEXT_START && inputBox(term, cy)) return { row: cy, col: buf.cursorX };
  const cell = buf.getNullCell();
  for (let row = term.rows - 1; row >= 0; row--) {
    const line = buf.getLine(buf.viewportY + row);
    if (!line) continue;
    for (let x = TEXT_START; x < term.cols; x++) {
      if (line.getCell(x, cell) && cell.isInverse() && inputBox(term, row)) return { row, col: x };
    }
  }
  return null;
}
function inputBox(term, row) {
  let top = row - 1; while (top >= 0 && !isBorder(term, top)) top--;
  let bottom = row + 1; while (bottom < term.rows && !isBorder(term, bottom)) bottom++;
  if (top < 0 || bottom >= term.rows || bottom - top > 40) return null;
  return { top, bottom };
}
// Cuántos caracteres hay en la fila antes de la columna x (los anchos dobles cuentan uno).
function charIndex(term, row, x, caretCol) {
  const buf = term.buffer.active;
  const line = buf.getLine(buf.viewportY + row);
  if (!line) return 0;
  const cell = buf.getNullCell();
  let last = TEXT_START - 1; // última columna con texto
  for (let c = TEXT_START; c < term.cols; c++) if (line.getCell(c, cell) && cell.getChars().trim()) last = c;
  if (caretCol != null) last = Math.max(last, caretCol);
  let n = 0;
  for (let c = TEXT_START; c < Math.min(x, last + 1); c++) if (line.getCell(c, cell) && cell.getWidth() > 0) n++;
  return n;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function clickToCaret(id, row, col) {
  const t = terms.get(id);
  const a = S.agents.find((x) => x.id === id);
  if (!t || !a || !a.live) return;
  const term = t.term;
  let caret = findCaret(term);
  if (!caret) return;
  const box = inputBox(term, caret.row);
  if (!box || row <= box.top || row >= box.bottom) return; // el clic no fue en la caja de texto
  if (row !== caret.row) {
    // Primero la fila (sin salir de la caja: arriba de la primera línea, Claude cambia al historial).
    sendInput(id, (row < caret.row ? '\x1b[A' : '\x1b[B').repeat(Math.abs(row - caret.row)));
    await sleep(150);
    caret = findCaret(term);
    if (!caret || caret.row !== row) return;
  }
  const delta = charIndex(term, row, col) - charIndex(term, row, caret.col, caret.col);
  if (delta) sendInput(id, (delta > 0 ? '\x1b[C' : '\x1b[D').repeat(Math.abs(delta)));
}

function connectTerm(id) {
  const t = terms.get(id);
  if (!t) return;
  const ws = new WebSocket(`ws://${location.host}/ws/term?id=${encodeURIComponent(id)}`);
  t.ws = ws;
  ws.onopen = () => { t.term.reset(); fitTerm(id, true); };
  ws.onmessage = (ev) => t.term.write(ev.data);
  ws.onclose = () => { if (terms.has(id) && S.agents.some((a) => a.id === id)) setTimeout(() => connectTerm(id), 1500); };
}

function sendInput(id, d) {
  const t = terms.get(id);
  if (t && t.ws && t.ws.readyState === 1) t.ws.send(JSON.stringify({ t: 'i', d }));
}

// El tamaño de la terminal de claude lo dicta UNA vista: la pestaña que estás mirando, y recién
// cuando el tamaño se estabiliza. Claude redibuja su caja de entrada según el ancho: si cambia en
// plena sesión (dos pestañas peleándose el tamaño, o un ancho provisorio al recargar) deja renglones
// encimados y barras de estado repetidas.
function fitTerm(id, force = false) {
  const t = terms.get(id);
  if (!t || t.el.classList.contains('hidden')) return;
  try { t.fit.fit(); } catch { return; }
  if (document.hidden) return;
  clearTimeout(t.sizeTimer);
  t.sizeTimer = setTimeout(() => {
    if (document.hidden || t.el.classList.contains('hidden')) return;
    const { cols, rows } = t.term;
    if (!force && cols === t.cols && rows === t.rows) return;
    t.cols = cols; t.rows = rows;
    if (t.ws && t.ws.readyState === 1) t.ws.send(JSON.stringify({ t: 'r', c: cols, r: rows }));
  }, 250);
}
// Tamaño de letra de las terminales: Ctrl + / Ctrl - / Ctrl 0, Ctrl + ruedita o los botones A− A+.
// Reemplaza al zoom del navegador mientras mirás una terminal; queda guardado en este navegador.
function zoomKey(e) {
  if (!e.ctrlKey || e.altKey || e.metaKey) return 0;
  if (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd') return 1;
  if (e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract') return -1;
  if (e.key === '0' || e.code === 'Numpad0') return 'reset';
  return 0;
}
function setFontSize(n) {
  n = Math.max(9, Math.min(28, n));
  if (n === fontSize) return;
  fontSize = n;
  localStorage.setItem('pa.fontSize', String(n));
  for (const t of terms.values()) t.term.options.fontSize = n;
  if (selectedId) fitTerm(selectedId);
  toast(`Letra ${n}${n === FONT_DEFAULT ? ' (normal)' : ''}`);
}
window.addEventListener('keydown', (e) => {
  const z = zoomKey(e);
  if (!z || !current()) return; // en el resumen, Ctrl +/- sigue siendo el zoom del navegador
  e.preventDefault();
  setFontSize(z === 'reset' ? FONT_DEFAULT : fontSize + z);
}, true);
$('#terminals').addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  setFontSize(fontSize + (e.deltaY < 0 ? 1 : -1));
}, { passive: false, capture: true });
$('#av-font-down').onclick = () => setFontSize(fontSize - 1);
$('#av-font-up').onclick = () => setFontSize(fontSize + 1);

// Al volver a esta pestaña o ventana, su tamaño pasa a mandar (el servidor ignora si no cambió).
const reclaimSize = () => { if (!document.hidden && selectedId) fitTerm(selectedId, true); };
window.addEventListener('focus', reclaimSize);
document.addEventListener('visibilitychange', reclaimSize);

function disposeTerminal(id) {
  const t = terms.get(id);
  if (!t) return;
  terms.delete(id);
  try { t.ws && t.ws.close(); } catch { /* ya cerrado */ }
  t.term.dispose();
  t.el.remove();
}

// ---------- acciones de la barra ----------
const current = () => S.agents.find((a) => a.id === selectedId);
$('#av-resume').onclick = guard(() => api('POST', `/api/agents/${selectedId}/resume`));
$('#av-stop').onclick = guard(async () => {
  if (!confirm('¿Detener este agente? Después lo podés reanudar.')) return;
  await api('POST', `/api/agents/${selectedId}/stop`);
});
$('#av-open').onclick = guard(() => api('POST', `/api/agents/${selectedId}/open`));
$('#av-remove').onclick = guard(async () => {
  const a = current();
  const msg = a.live
    ? `¿Quitar "${a.repoName}" del panel? Se detiene su sesión. No borra la rama ni la carpeta.`
    : `¿Quitar "${a.repoName}" del panel? No borra la rama ni la carpeta.`;
  if (!confirm(msg)) return;
  await api('DELETE', `/api/agents/${a.id}?stop=1`);
  disposeTerminal(a.id);
  select(null);
});
$('#av-rename').onclick = guard(async () => {
  const a = current();
  const goal = prompt('¿Cuál es el objetivo de este agente? (es lo que ves en el resumen)', a.goal || '');
  if (goal !== null) await api('PATCH', `/api/agents/${a.id}`, { goal });
});
$('#av-back').onclick = () => { const a = current(); showOverview(a ? a.featureId : null); };
$('#brand').onclick = () => showOverview(null);
$('#av-feature').onchange = guard(async (e) => { await api('PATCH', `/api/agents/${selectedId}`, { featureId: e.target.value }); toast('Agente movido'); });

$('#filter').oninput = () => renderFeatures();
$('#btn-feature').onclick = () => openFeatureModal();
$('#btn-adopt').onclick = () => openAdoptModal();
$('#btn-off').onclick = guard(async () => {
  const live = S.agents.filter((x) => x.live).length;
  if (!confirm(live ? `Hay ${live} agente(s) abiertos. Si apagás el panel se cierran y quedan para reanudar. ¿Apagar?` : '¿Apagar el panel?')) return;
  await api('POST', '/api/shutdown');
  apagado = true;
  document.body.innerHTML = '<div style="margin:80px auto;max-width:520px;font-family:Arial,sans-serif;color:#ecebf3;line-height:1.6"><h2>Panel apagado</h2><p>Para volver a abrirlo usá el acceso directo «Panel de agentes» del escritorio.</p></div>';
});
$('#btn-roots').onclick = () => openRootsModal(false);
$('#btn-notify').onclick = async () => {
  if (!('Notification' in window)) return toast('Este navegador no soporta avisos', true);
  const p = await Notification.requestPermission();
  toast(p === 'granted' ? 'Listo: te aviso cuando un agente te espere' : 'Los avisos quedaron bloqueados en el navegador', p !== 'granted');
};
if ('Notification' in window && Notification.permission === 'granted') $('#btn-notify').textContent = '🔔 Avisos activos';

function featureMenu(e, f) {
  closeMenu();
  const m = el('div', { class: 'menu', style: `left:${e.clientX}px;top:${e.clientY}px` },
    el('div', { onclick: () => { closeMenu(); openNewAgentModal(f.id); } }, '+ Nuevo agente'),
    el('div', { onclick: guard(async () => { closeMenu(); const n = prompt('Nombre del trabajo', f.name); if (n && n.trim()) await api('PATCH', `/api/features/${f.id}`, { name: n }); }) }, 'Renombrar'),
    el('div', { onclick: guard(async () => { closeMenu(); await openCloseFeatureModal(f); }) }, 'Cerrar trabajo (limpia carpetas)…'),
    el('div', { class: 'danger', onclick: guard(async () => {
      closeMenu();
      const n = S.agents.filter((a) => a.featureId === f.id).length;
      const open = S.agents.filter((a) => a.featureId === f.id && a.live).length;
      if (!confirm(`¿Quitar el trabajo "${f.name}"${n ? ` y sus ${n} agentes` : ''} del panel?${open ? ` Se detienen las ${open} sesiones abiertas.` : ''} No toca repos, ramas ni carpetas.`)) return;
      await api('DELETE', `/api/features/${f.id}?stop=1`);
      S.agents.filter((a) => a.featureId === f.id).forEach((a) => disposeTerminal(a.id));
    }) }, 'Solo quitar del panel'),
  );
  document.body.append(m);
  setTimeout(() => document.addEventListener('click', closeMenu, { once: true }));
}
function closeMenu() { document.querySelectorAll('.menu').forEach((m) => m.remove()); }

// Cerrar feature: muestra qué carpetas se limpian y cuáles quedan porque tienen algo pendiente.
async function openCloseFeatureModal(f) {
  const check = await api('GET', `/api/features/${f.id}/close`);
  const row = (fo) => {
    let what; let cls = 'pill closed';
    if (!fo.panelWt) what = 'no se toca (carpeta principal o worktree tuyo)';
    else if (!fo.exists) what = 'la carpeta ya no existe';
    else if (fo.pending) {
      cls = 'pill waiting';
      const gen = fo.generated.length;
      what = 'se conserva: ' + [
        fo.dirty ? `${fo.dirty} archivo${fo.dirty > 1 ? 's' : ''} sin commitear` : '',
        fo.unpushed ? `${fo.unpushed} commit${fo.unpushed > 1 ? 's' : ''} sin subir` : '',
        gen ? `${gen} archivo${gen > 1 ? 's' : ''} generado${gen > 1 ? 's' : ''} que git ignora` : '',
      ].filter(Boolean).join(', ');
    } else if (fo.own) what = `se borra la carpeta: sus ${fo.own} commit${fo.own > 1 ? 's' : ''} ya están subidos o en otra rama`;
    else what = 'se borra la carpeta: el agente no dejó cambios';
    return el('div', { class: 'root-item', style: 'font-family:inherit;font-size:13px;flex-direction:column;align-items:flex-start;gap:4px' },
      el('div', { style: 'display:flex;justify-content:space-between;gap:10px;width:100%' },
        el('span', {}, el('b', {}, fo.repoName), ` · ${fo.branch || 'sin rama'}`), el('span', { class: cls }, what)),
      fo.generated && fo.generated.length ? el('div', { class: 'muted', style: 'font-size:12px' }, fo.generated.slice(0, 5).join(', ') + (fo.generated.length > 5 ? '…' : '')) : null);
  };
  const pending = check.folders.filter((x) => x.pending).length;
  const label = check.live ? 'Detener y cerrar' : 'Cerrar trabajo';
  const btn = el('button', { class: 'primary', onclick: guard(async () => {
    btn.disabled = true; btn.textContent = check.live ? 'Deteniendo y cerrando…' : 'Cerrando…';
    try {
      const res = await api('POST', `/api/features/${f.id}/close`, { stop: true });
      res.removedAgents.forEach((id) => disposeTerminal(id));
      back.remove();
      if (selectedId && res.removedAgents.includes(selectedId)) showOverview(null);
      toast(res.closed ? `Trabajo "${f.name}" cerrado` : `Quedaron ${res.kept.length} carpeta(s) con cambios pendientes; el trabajo sigue abierto`, !res.closed);
    } finally { btn.disabled = false; btn.textContent = label; }
  }) }, label);
  const back = modal([
    el('h2', {}, `Cerrar "${f.name}"`),
    el('p', { class: 'sub' }, 'Borra las carpetas que creó el panel solo si no tienen nada que se pierda: ni cambios sin commitear, ni commits sin subir, ni archivos generados que git ignora. Las ramas subidas y las conversaciones no se tocan.'),
    check.live ? el('div', { class: 'notice warn', style: 'margin-bottom:12px' }, `${check.live} agente${check.live > 1 ? 's tienen' : ' tiene'} la terminal abierta: se detiene${check.live > 1 ? 'n' : ''} al cerrar.`) : null,
    el('div', { class: 'roots' }, check.folders.length ? check.folders.map(row) : el('div', { class: 'muted' }, 'Este trabajo no tiene carpetas propias.')),
    pending ? el('div', { class: 'notice' }, `${pending} carpeta(s) tienen algo que se perdería: no se borran, y el trabajo queda abierto con esos agentes hasta que lo resuelvas.`) : null,
    el('div', { class: 'modal-foot' }, el('button', { onclick: () => back.remove() }, 'Cancelar'), btn),
  ]);
}

// ---------- modales ----------
function modal(content, { closable = true } = {}) {
  const back = el('div', { class: 'backdrop' }, el('div', { class: 'modal' }, ...content));
  if (closable) back.addEventListener('mousedown', (e) => { if (e.target === back) back.remove(); });
  $('#modal-root').append(back);
  const first = back.querySelector('input[type=text], textarea');
  if (first) setTimeout(() => first.focus(), 30);
  return back;
}

function openFeatureModal() {
  const input = el('input', { type: 'text', placeholder: 'ej. control de horas: formato de fecha, facturación por API…' });
  const create = guard(async () => {
    const f = await api('POST', '/api/features', { name: input.value });
    // El estado nuevo llega por websocket un instante después: sin esto, el modal de agente
    // se arma sin la feature recién creada y el lanzamiento falla con "Elegí una feature".
    if (!S.features.some((x) => x.id === f.id)) S.features = [...S.features, f];
    back.remove();
    toast(`Trabajo "${f.name}" creado`);
    openNewAgentModal(f.id);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
  const back = modal([
    el('h2', {}, 'Nuevo trabajo'),
    el('p', { class: 'sub' }, 'Agrupa a los agentes que están en lo mismo, aunque sea en repos distintos. Es solo un nombre para ordenarte: no crea ramas.'),
    el('div', { class: 'field' }, el('label', {}, 'Nombre'), input),
    el('div', { class: 'modal-foot' }, el('button', { onclick: () => back.remove() }, 'Cancelar'), el('button', { class: 'primary', onclick: create }, 'Crear y lanzar agente')),
  ]);
}

// Traer sesión: una sesión de Claude abierta en otra terminal se cierra allá y se reanuda acá.
async function openAdoptModal() {
  let list = [];
  let picked = null;
  const NEW = '__new';
  const featureSel = el('select', {},
    ...S.features.map((f) => el('option', { value: f.id }, f.name)),
    el('option', { value: NEW, selected: !S.features.length }, '＋ Nuevo trabajo…'));
  const newName = el('input', { type: 'text', placeholder: 'Nombre del trabajo nuevo' });
  const newBox = el('div', { class: 'hidden', style: 'margin-top:6px' }, newName);
  const syncNew = () => newBox.classList.toggle('hidden', featureSel.value !== NEW);
  featureSel.addEventListener('change', syncNew);
  const closeTerm = el('input', { type: 'checkbox', checked: true });
  const box = el('div', { class: 'repo-list', style: 'max-height:320px' }, el('div', { class: 'repo-item muted' }, 'Buscando sesiones abiertas…'));
  const SLABEL = { idle: ['esperando', 'waiting'], busy: ['trabajando', 'working'], shell: ['corriendo un comando', 'working'] };

  function draw() {
    const items = list.map((x) => {
      const [label, cls] = SLABEL[x.status] || [x.status || '?', 'closed'];
      const folder = x.cwd.split(/[\\/]/).filter(Boolean).pop();
      return el('div', { class: 'repo-item session-item' + (picked === x ? ' sel' : ''), title: x.cwd, onclick: () => { picked = x; draw(); } },
        el('div', { style: 'min-width:0;flex:1' },
          el('div', {}, el('b', {}, folder), x.name && x.name !== folder ? el('span', { class: 'muted' }, '  ·  ' + x.name) : null),
          el('div', { class: 'muted s-prompt' }, x.firstPrompt || (x.hasTranscript ? 'Sin pedidos todavía' : 'Sin conversación guardada todavía'))),
        el('span', { class: `pill ${cls}` }, label));
    });
    box.replaceChildren(...(items.length ? items : [el('div', { class: 'repo-item muted' }, 'No hay sesiones de Claude abiertas fuera del panel.')]));
  }
  async function load() {
    try { list = await api('GET', '/api/sessions'); } catch (e) { return toast(e.message, true); }
    if (picked) picked = list.find((x) => x.sessionId === picked.sessionId) || null;
    draw();
  }

  const go = guard(async () => {
    if (!picked) throw new Error('Elegí una sesión');
    if (picked.status && picked.status !== 'idle' && !confirm('Esa sesión está trabajando. Si la traés ahora se corta lo que está haciendo. ¿Traerla igual?')) return;
    let featureId = featureSel.value;
    btn.disabled = true; btn.textContent = 'Trayendo…';
    try {
      if (featureId === NEW) {
        const f = await api('POST', '/api/features', { name: newName.value });
        if (!S.features.some((x) => x.id === f.id)) S.features = [...S.features, f];
        featureId = f.id;
      }
      const a = await api('POST', '/api/sessions/adopt', { sessionId: picked.sessionId, featureId, closeTerminal: closeTerm.checked });
      back.remove();
      collapsed.delete(a.featureId);
      select(a.id);
      toast('Sesión traída al panel');
    } finally { btn.disabled = false; btn.textContent = 'Traer'; }
  });
  const btn = el('button', { class: 'primary', onclick: go }, 'Traer');
  const back = modal([
    el('h2', {}, 'Traer sesión'),
    el('p', { class: 'sub' }, 'Sesiones de Claude abiertas en otras terminales. La elegida se cierra allá y sigue acá con toda su conversación, en la misma carpeta.'),
    el('div', { class: 'field' }, el('label', {}, 'Sesión ', el('a', { href: '#', style: 'color:#d6c2ff;font-weight:normal', onclick: (e) => { e.preventDefault(); load(); } }, '↻ actualizar')), box),
    el('div', { class: 'field' }, el('label', {}, 'Trabajo'), featureSel, newBox),
    el('label', { class: 'radio' }, closeTerm, 'Cerrar también la ventana de la terminal'),
    el('div', { class: 'modal-foot' }, el('button', { onclick: () => back.remove() }, 'Cancelar'), btn),
  ]);
  syncNew();
  load();
}

async function openNewAgentModal(featureId) {
  if (!S.config.roots.length) return openRootsModal(true);
  let repos = [];
  try { repos = reposCache = await api('GET', '/api/repos'); } catch (e) { return toast(e.message, true); }

  let repo = null;
  const usedHere = new Set(S.agents.filter((a) => a.featureId === featureId).map((a) => a.repoPath.toLowerCase()));
  // La feature viene dada (desde "+ Feature" o "+ agente" de una feature): no se vuelve a elegir.
  const feature = S.features.find((f) => f.id === featureId);
  if (!feature) return toast('No encontré el trabajo. Recargá la página.', true);
  const search = el('input', { type: 'text', placeholder: `Buscar entre ${repos.length} repos…` });
  const list = el('div', { class: 'repo-list' });
  const notice = el('div', { class: 'notice hidden' });
  const useMain = el('input', { type: 'checkbox' });
  const promptInput = el('textarea', { placeholder: 'Opcional. Lo que querés que haga: queda como objetivo del agente en el resumen.' });

  const visible = () => {
    const q = search.value.trim().toLowerCase();
    return repos.filter((r) => r.name.toLowerCase().includes(q));
  };
  function drawList() {
    const items = visible().map((r) =>
      el('div', { class: 'repo-item' + (repo && repo.path === r.path ? ' sel' : ''), onclick: () => pickRepo(r) },
        el('span', {}, r.name),
        el('small', {}, [usedHere.has(r.path.toLowerCase()) ? 'ya en este trabajo' : '', r.worktreeOf ? `carpeta de ${r.worktreeOf}` : '', r.branch || ''].filter(Boolean).join(' · '))));
    list.replaceChildren(...(items.length ? items : [el('div', { class: 'repo-item muted' }, 'Ningún repo coincide. Revisá las carpetas en 📁 Carpetas.')]));
  }

  async function pickRepo(r) {
    repo = r;
    drawList();
    useMain.checked = false;
    let info = { dirty: 0, branch: r.branch };
    try { info = await api('GET', `/api/repo-info?repo=${encodeURIComponent(r.path)}`); } catch { /* se lanza igual */ }
    if (repo !== r) return;
    notice.classList.remove('hidden');
    if (info.worktreeOf) {
      notice.className = 'notice';
      notice.replaceChildren(`Esta carpeta ya es un worktree. El agente trabaja ahí mismo, en la rama `, el('code', {}, info.branch || '?'), '.');
    } else if (info.dirty) {
      notice.className = 'notice warn';
      notice.replaceChildren(
        `Este repo tiene ${info.dirty} cambio${info.dirty > 1 ? 's' : ''} sin commitear. El agente arranca en una carpeta aparte desde el último commit, así que no los va a ver. `,
        el('label', { class: 'radio' }, useMain, 'Trabajar en la carpeta principal, con esos cambios'));
    } else {
      notice.className = 'notice';
      notice.replaceChildren('Trabaja en una carpeta aparte, partiendo del último commit de ', el('code', {}, info.branch || 'la rama actual'), '. No crea ninguna rama: la crea el agente cuando sepa qué va a hacer. Si este trabajo ya tiene carpeta en el repo, continúa ahí.');
    }
    promptInput.focus();
  }

  const launch = guard(async () => {
    if (!repo) throw new Error('Elegí un repo');
    btn.disabled = true; btn.textContent = 'Preparando la carpeta…';
    try {
      const a = await api('POST', '/api/agents', { featureId: feature.id, repoPath: repo.path, useMain: useMain.checked, prompt: promptInput.value });
      back.remove();
      collapsed.delete(a.featureId);
      select(a.id);
      if (a.copied) toast(`Carpeta lista: copié ${a.copied} archivo${a.copied > 1 ? 's' : ''} de configuración (.env, credenciales)`);
    } finally { btn.disabled = false; btn.textContent = 'Lanzar agente'; }
  });
  const btn = el('button', { class: 'primary', onclick: launch }, 'Lanzar agente');

  search.addEventListener('input', drawList);
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const v = visible(); if (v.length) pickRepo(v[0]); } });
  promptInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) launch(); });
  drawList();

  const back = modal([
    el('h2', {}, 'Nuevo agente en ', el('span', { style: `color:${feature.color}` }, feature.name)),
    el('p', { class: 'sub' }, 'Elegí el repo y listo. El panel le arma su carpeta y su rama; vos no configurás nada.'),
    el('div', { class: 'field' }, el('label', {}, 'Repo'), search, el('div', { style: 'height:6px' }), list, el('div', { style: 'height:8px' }), notice),
    el('div', { class: 'field' }, el('label', {}, '¿Qué tiene que hacer?'), promptInput, el('div', { class: 'hint' }, 'Ctrl+Enter para lanzar.')),
    el('div', { class: 'modal-foot' }, el('button', { onclick: () => back.remove() }, 'Cancelar'), btn),
  ]);
  setTimeout(() => search.focus(), 30);
}

async function openRootsModal(required) {
  document.querySelectorAll('.backdrop').forEach((b) => b.remove());
  let roots = [...S.config.roots];
  let cwd = roots[0] || '';
  const rootsBox = el('div', { class: 'roots' });
  const pathBox = el('div', { class: 'fs-path' });
  const fsList = el('div', { class: 'fs-list' });
  const addBtn = el('button', { class: 'primary', onclick: () => { if (cwd && !roots.includes(cwd)) { roots.push(cwd); drawRoots(); } } }, '+ Usar esta carpeta');

  function drawRoots() {
    rootsBox.replaceChildren(...(roots.length ? roots.map((r) => el('div', { class: 'root-item' },
      el('span', {}, r), el('button', { class: 'ghost small', onclick: () => { roots = roots.filter((x) => x !== r); drawRoots(); } }, 'Quitar')))
      : [el('div', { class: 'muted' }, 'Todavía no elegiste ninguna carpeta.')]));
    saveBtn.disabled = !roots.length;
  }

  async function browse(p) {
    let data;
    try { data = await api('GET', `/api/fs?path=${encodeURIComponent(p || '')}`); } catch (e) { return toast(e.message, true); }
    cwd = data.path;
    pathBox.textContent = data.path ? `${data.path}${data.repoCount ? `  —  ${data.repoCount} repos adentro` : ''}` : 'Elegí un disco o tu carpeta de usuario';
    addBtn.disabled = !data.path;
    const items = [];
    if (data.parent !== null) items.push(el('div', { class: 'fs-item', onclick: () => browse(data.parent) }, el('span', {}, '⬆ ..'), ''));
    for (const d of data.dirs) {
      items.push(el('div', { class: 'fs-item', onclick: () => browse(d.path) }, el('span', {}, (d.isRepo ? '📦 ' : '📁 ') + d.name), el('small', { class: 'muted' }, d.isRepo ? 'repo' : '')));
    }
    fsList.replaceChildren(...items);
  }

  const save = guard(async () => {
    await api('POST', '/api/config', { roots });
    reposCache = null;
    back.remove();
    toast('Carpetas guardadas');
  });
  const saveBtn = el('button', { class: 'primary', onclick: save }, 'Guardar');

  const back = modal([
    el('h2', {}, '¿Dónde tenés tus repos?'),
    el('p', { class: 'sub' }, 'Elegí una o más carpetas que contengan tus repos (por ejemplo Documents\\GitHub). El panel lista los repos que haya adentro. Queda guardado en esta máquina.'),
    el('div', { class: 'field' }, el('label', {}, 'Carpetas elegidas'), rootsBox),
    el('div', { class: 'field' }, el('label', {}, 'Explorar'), pathBox, fsList, el('div', { class: 'row', style: 'margin-top:8px' }, addBtn)),
    el('div', { class: 'modal-foot' }, required ? null : el('button', { onclick: () => back.remove() }, 'Cancelar'), saveBtn),
  ], { closable: !required });
  drawRoots();
  browse(cwd);
}

// refresco de los "hace X min"
setInterval(() => renderFeatures(), 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && selectedId) { unseen.delete(selectedId); renderFeatures(); } });

connectEvents();
