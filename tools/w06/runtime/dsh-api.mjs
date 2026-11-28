// Minimal authenticated client for a running DSH web host (host 0.2.3-alpha.2).
// It uses only the public HTTP surfaces:
//   GET  /connect?token=...&interactions=none  -> signed API cookie (302)
//   POST /api/<endpoint>  body {type:'client-request', rpcId, method, payload}
// Endpoint names/args come from the generated descriptors in
// @deepseek-ai/dsh-api-session-controller/lib/typert.host.js.
//
// Usage:
//   node dsh-api.mjs connect --url <printed entry URL> [--state <file>]
//   node dsh-api.mjs call --endpoint <name> --payload <json|@file> [--state <file>]
//   node dsh-api.mjs create --cwd <dir> [--preset <id>] [--state <file>]
//   node dsh-api.mjs prompt --session <id> --text <text> [--mode queue|steer]
//   node dsh-api.mjs wait --session <id> [--timeoutMs 120000] [--afterSeq n]
//   node dsh-api.mjs state --session <id>
//   node dsh-api.mjs page --session <id> [--maxMessages 200]
//   node dsh-api.mjs skills --session <id>
// Global: --state <file> (default <cwd>/.dsh-scratch/api/state.json)
// Every invocation prints the raw JSON response, so callers can archive evidence.

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_STATE = path.resolve('.dsh-scratch', 'api', 'state.json');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i += 1; }
    } else out._.push(token);
  }
  return out;
}

function loadState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error(`no API state at ${file}; run: connect --url <entry URL>`); }
}

function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
}

async function connect(args) {
  if (typeof args.url !== 'string') throw new Error('connect needs --url');
  const stateFile = args.state ?? DEFAULT_STATE;
  const entry = new URL(args.url);
  const token = entry.searchParams.get('token');
  if (!token) throw new Error('entry URL carries no token parameter');
  const base = `${entry.protocol}//${entry.host}`;
  const interactions = args.interactions ?? 'none';
  const response = await fetch(`${base}/connect?token=${encodeURIComponent(token)}&interactions=${interactions}`,
    { redirect: 'manual' });
  const cookieHeader = response.headers.getSetCookie?.() ?? [];
  const rawCookie = cookieHeader.map(value => value.split(';')[0]).join('; ');
  if (rawCookie === '') throw new Error(`connect returned ${response.status} with no Set-Cookie`);
  const state = { base, interactions, cookie: rawCookie, createdAt: new Date().toISOString(), rpcSeq: 0 };
  saveState(stateFile, state);
  return { status: response.status, location: response.headers.get('location'), cookieNames: rawCookie.split(';').map(part => part.split('=')[0]), stateFile };
}

async function callEndpoint(state, endpoint, payload, { timeoutMs = 180000 } = {}) {
  state.rpcSeq = (state.rpcSeq ?? 0) + 1;
  const rpcId = `cli-${Date.now()}-${state.rpcSeq}`;
  // Gateway requires exactly one plain-object `args` field in the Remote payload.
  const body = { type: 'client-request', rpcId, method: endpoint, payload: { args: payload } };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${state.base}/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: state.cookie },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = { unparsed: text.slice(0, 4000) }; }
    return { httpStatus: response.status, rpcId, envelope: parsed };
  } finally {
    clearTimeout(timer);
  }
}

function payloadFrom(arg) {
  if (typeof arg !== 'string') throw new Error('call needs --payload');
  if (arg.startsWith('@')) return JSON.parse(fs.readFileSync(arg.slice(1), 'utf8'));
  return JSON.parse(arg);
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0];
const stateFile = args.state ?? DEFAULT_STATE;

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function requireString(name) {
  const value = args[name];
  if (typeof value !== 'string' || value === '') throw new Error(`${command} needs --${name}`);
  return value;
}

if (command === 'connect') {
  print(await connect(args));
} else {
  const state = loadState(stateFile);
  let result;
  if (command === 'call') {
    const rawPayload = typeof args.payloadFile === 'string' ? '@' + args.payloadFile : args.payload
    result = await callEndpoint(state, requireString('endpoint'), payloadFrom(rawPayload), {
      timeoutMs: Number(args.timeoutMs ?? 180000),
    });
  } else if (command === 'create') {
    const payload = {};
    if (typeof args.cwd === 'string') payload.cwd = args.cwd;
    if (typeof args.workspaceId === 'string') payload.workspaceId = args.workspaceId;
    if (typeof args.preset === 'string') payload.agentPreset = args.preset;
    if (typeof args.sessionId === 'string') payload.sessionId = args.sessionId;
    result = await callEndpoint(state, 'session/create', { request: payload });
  } else if (command === 'prompt') {
    const payload = {
      requestId: `req-${Date.now()}`,
      sessionId: requireString('session'),
      mode: args.mode ?? 'queue',
      content: [{ type: 'text', text: requireString('text') }],
      clientTimeZone: 'Asia/Shanghai',
    };
    result = await callEndpoint(state, 'session/prompt', { request: payload });
  } else if (command === 'wait') {
    const payload = {
      sessionId: requireString('session'),
      timeoutMs: Number(args.timeoutMs ?? 120000),
    };
    if (args.afterSeq !== undefined) payload.afterSeq = Number(args.afterSeq);
    if (args.maxMessages !== undefined) payload.maxMessages = Number(args.maxMessages);
    result = await callEndpoint(state, 'session/wait', { request: payload }, {
      timeoutMs: Number(args.timeoutMs ?? 120000) + 60000,
    });
  } else if (command === 'state') {
    result = await callEndpoint(state, 'session/state', { request: { sessionId: requireString('session') } });
  } else if (command === 'page') {
    const payload = {
      address: { kind: 'session', sessionId: requireString('session') },
      maxMessages: Number(args.maxMessages ?? 200),
    };
    result = await callEndpoint(state, 'session/page', { request: payload });
  } else if (command === 'skills') {
    result = await callEndpoint(state, 'skills/list', { request: { sessionId: requireString('session') } });
  } else if (command === 'catalog') {
    const payload = { sessionId: requireString('session') };
    if (typeof args.provider === 'string') payload.provider = args.provider;
    result = await callEndpoint(state, 'session/modelCatalog', { request: payload });
  } else if (command === 'select') {
    const payload = { sessionId: requireString('session'), provider: requireString('provider'), model: requireString('model') };
    if (args.reasoningEffort !== undefined) payload.reasoningEffort = args.reasoningEffort;
    result = await callEndpoint(state, 'session/selectModel', { request: payload });
  } else {
    throw new Error(`unknown command ${JSON.stringify(command)}`);
  }
  saveState(stateFile, state);
  print(result);
}


