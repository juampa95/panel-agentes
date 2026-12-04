#!/usr/bin/env node
'use strict';
// Hook de Claude Code: le avisa al panel en qué estado está el agente.
// Solo actúa en sesiones lanzadas por el panel (PANEL_AGENT_ID) y siempre sale con 0.
// Lo que imprime en stdout (SessionStart / UserPromptSubmit) Claude lo suma a su contexto:
// se usa solo para decirle quiénes son sus compañeros de feature.
const http = require('http');

const agentId = process.env.PANEL_AGENT_ID;
if (!agentId) process.exit(0);
setTimeout(() => process.exit(0), 3000).unref();

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  let p = {};
  try { p = JSON.parse(raw); } catch { /* payload vacío */ }
  const body = JSON.stringify({
    agentId,
    event: p.hook_event_name,
    payload: {
      session_id: p.session_id,
      source: p.source,
      prompt: typeof p.prompt === 'string' ? p.prompt.slice(0, 300) : undefined,
      message: p.message,
      tool_name: p.tool_name,
      transcript_path: p.transcript_path,
      last_assistant_message: typeof p.last_assistant_message === 'string' ? p.last_assistant_message.slice(0, 2000) : undefined,
    },
  });
  const req = http.request({
    host: '127.0.0.1',
    port: Number(process.env.PANEL_PORT || 4317),
    path: '/api/hook',
    method: 'POST',
    timeout: 1500,
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      'x-panel-token': process.env.PANEL_TOKEN || '',
    },
  }, (res) => {
    let out = '';
    res.setEncoding('utf8');
    res.on('data', (d) => { out += d; });
    res.on('end', () => {
      // Lo único que se imprime: la lista de compañeros de feature, que Claude suma a su contexto.
      try { const r = JSON.parse(out); if (r.context) process.stdout.write(r.context); } catch { /* sin contexto */ }
      process.exit(0);
    });
  });
  req.on('error', () => process.exit(0));
  req.on('timeout', () => { req.destroy(); process.exit(0); });
  req.end(body);
});
