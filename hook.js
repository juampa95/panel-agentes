#!/usr/bin/env node
'use strict';
// Hook de Claude Code: le avisa al panel en qué estado está el agente.
// Solo actúa en sesiones lanzadas por el panel (PANEL_AGENT_ID). Nunca escribe en stdout
// (en UserPromptSubmit eso se sumaría al contexto) y siempre sale con 0.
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
  }, (res) => { res.resume(); res.on('end', () => process.exit(0)); });
  req.on('error', () => process.exit(0));
  req.on('timeout', () => { req.destroy(); process.exit(0); });
  req.end(body);
});
