// Yuri IDE agent control: a stdio MCP server (name `yuri-ide`) that forwards tool calls to Yuri IDE's
// control socket. It is only a pipe: the tool list, descriptions and behaviour come from Yuri, so they can
// change without this file changing. Each call carries this session's id and bearer, both from the
// environment Yuri gave the session; outside Yuri IDE (no env) it serves no tools at all.
'use strict';

const net = require('node:net');

const SOCK = process.env.YURI_IDE_CONTROL_SOCK;
const SESSION = process.env.YURI_IDE_SESSION_ID;
const TOKEN = process.env.YURI_IDE_CONTROL_TOKEN;
const FALLBACK_PROTOCOL = '2025-06-18';
// An unexpanded `${VAR}` placeholder means the session was not started by Yuri IDE.
const usable = (v) => typeof v === 'string' && v.length > 0 && !v.startsWith('${');

let socket = null;
let connecting = null;
let rx = '';
const pending = new Map();
let nextId = 0;

function drop(reason) {
  socket = null;
  connecting = null;
  rx = '';
  for (const settle of pending.values()) settle({ ok: false, error: reason });
  pending.clear();
}

function connect() {
  if (socket) return Promise.resolve(socket);
  if (connecting) return connecting;
  connecting = new Promise((resolve) => {
    const s = net.createConnection(SOCK);
    s.setEncoding('utf8');
    const failed = () => { drop('Yuri IDE is not reachable.'); resolve(null); };
    s.once('error', failed);
    s.once('connect', () => {
      s.removeListener('error', failed);
      s.on('error', () => drop('The connection to Yuri IDE dropped.'));
      s.on('close', () => drop('The connection to Yuri IDE closed.'));
      s.on('data', (chunk) => {
        rx += chunk;
        let i;
        while ((i = rx.indexOf('\n')) !== -1) {
          const line = rx.slice(0, i).trim();
          rx = rx.slice(i + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            const settle = pending.get(msg.id);
            if (settle) { pending.delete(msg.id); settle(msg); }
          } catch { /* not ours */ }
        }
      });
      socket = s;
      connecting = null;
      resolve(s);
    });
  });
  return connecting;
}

// One round trip; never rejects (a transport failure reads like a tool error).
async function call(tool, args) {
  if (!usable(SOCK) || !usable(SESSION) || !usable(TOKEN)) return { ok: false, error: 'This session was not started by Yuri IDE.' };
  const s = await connect();
  if (!s) return { ok: false, error: 'Yuri IDE is not running.' };
  const id = String(nextId++);
  return new Promise((resolve) => {
    pending.set(id, resolve);
    s.write(`${JSON.stringify({ id, tool, args, sessionId: SESSION, token: TOKEN })}\n`);
  });
}

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const toolResult = (id, payload, isError) => reply(id, {
  content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case 'initialize': {
      if (!isRequest) return;
      const v = params && params.protocolVersion;
      reply(id, { protocolVersion: typeof v === 'string' ? v : FALLBACK_PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'yuri-ide', version: '1.0.0' } });
      return;
    }
    case 'notifications/initialized': return;
    case 'ping': if (isRequest) reply(id, {}); return;
    case 'tools/list': {
      if (!isRequest) return;
      const r = await call('__list__', {});
      reply(id, { tools: r.ok && Array.isArray(r.result) ? r.result : [] });
      return;
    }
    case 'tools/call': {
      if (!isRequest) return;
      const name = params && params.name;
      if (typeof name !== 'string') { toolResult(id, 'No tool name given.', true); return; }
      const r = await call(name, (params && params.arguments) || {});
      if (r.ok) toolResult(id, r.result, false); else toolResult(id, r.error, true);
      return;
    }
    default:
      if (isRequest) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } });
  }
}

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdin += chunk;
  let i;
  while ((i = stdin.indexOf('\n')) !== -1) {
    const line = stdin.slice(0, i).trim();
    stdin = stdin.slice(i + 1);
    if (!line) continue;
    try { void handle(JSON.parse(line)); } catch { /* no id to answer */ }
  }
});
process.stdin.on('end', () => process.exit(0));
