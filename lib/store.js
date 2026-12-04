'use strict';
// Config y estado persistidos en ~/.panel-agentes (o PANEL_AGENTES_HOME).
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DIR = process.env.PANEL_AGENTES_HOME || path.join(os.homedir(), '.panel-agentes');
const CONFIG_FILE = path.join(DIR, 'config.json');
const STATE_FILE = path.join(DIR, 'state.json');
const HOOKS_FILE = path.join(DIR, 'hooks-settings.json');

// El token da acceso a terminales: carpeta y archivos solo para el dueño.
// (En Windows el modo POSIX casi no aplica; ahí protege la ACL de la carpeta de usuario.)
fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
try { fs.chmodSync(DIR, 0o700); } catch { /* sin soporte de chmod */ }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* sin soporte de chmod */ }
}

const config = Object.assign(
  { port: 4317, token: null, roots: [], claudePath: null },
  readJson(CONFIG_FILE, {})
);
if (!config.token) config.token = crypto.randomBytes(24).toString('hex');
writeJson(CONFIG_FILE, config);

const state = Object.assign({ features: [], agents: [] }, readJson(STATE_FILE, {}));

let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => writeJson(STATE_FILE, state), 200);
}
function saveStateNow() {
  clearTimeout(saveTimer);
  writeJson(STATE_FILE, state);
}
function saveConfig() { writeJson(CONFIG_FILE, config); }

// Settings que se le pasan a cada claude lanzado desde el panel (--settings).
// Solo agregan hooks que avisan el estado; no tocan ~/.claude/settings.json.
function writeHookSettings(hookScript) {
  const cmd = `node "${hookScript.replace(/\\/g, '/')}"`;
  const entry = (matcher) => [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: cmd, timeout: 5 }] }];
  const settings = {
    hooks: {
      SessionStart: entry(),
      UserPromptSubmit: entry(),
      PostToolUse: entry('*'),
      Notification: entry(),
      Stop: entry(),
      SessionEnd: entry(),
    },
  };
  writeJson(HOOKS_FILE, settings);
  return HOOKS_FILE;
}

module.exports = { DIR, config, state, saveState, saveStateNow, saveConfig, writeHookSettings };
