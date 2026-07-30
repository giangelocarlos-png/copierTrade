'use strict';

require('dotenv').config();
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { Store } = require('./store');
const { CopierEngine } = require('./copier');
const { DEFAULT_ROOT_MAP } = require('./symbols');

const PORT = Number(process.env.PORT || 8420);
const PASSCODE = process.env.UI_PASSCODE || '';

if (!PASSCODE) {
  console.warn('\n  WARNING: UI_PASSCODE is not set. Anyone who can reach this server can trade.');
  console.warn('  Set UI_PASSCODE in .env before exposing this beyond localhost.\n');
}

const store = new Store();
const engine = new CopierEngine(store);

const app = express();
// TradingView posts alerts as text/plain as often as application/json.
app.use(express.json({ limit: '64kb' }));
app.use(express.text({ type: ['text/*'], limit: '64kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- auth (simple bearer sessions) ----------

const sessions = new Map(); // token -> expiry ms
const SESSION_TTL = 12 * 60 * 60 * 1000;

function issueToken() {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, Date.now() + SESSION_TTL);
  return token;
}

function validToken(token) {
  const exp = sessions.get(token);
  if (!exp) return false;
  if (Date.now() > exp) { sessions.delete(token); return false; }
  return true;
}

let lastLoginAttempt = 0;
app.post('/api/login', (req, res) => {
  const now = Date.now();
  if (now - lastLoginAttempt < 750) return res.status(429).json({ error: 'slow down' });
  lastLoginAttempt = now;
  const pass = String(req.body?.passcode ?? '');
  const expected = Buffer.from(PASSCODE);
  const given = Buffer.from(pass);
  const ok = PASSCODE === ''
    ? true
    : expected.length === given.length && crypto.timingSafeEqual(expected, given);
  if (!ok) return res.status(401).json({ error: 'wrong passcode' });
  res.json({ token: issueToken() });
});

// ---------- inbound alerts ----------
//
// Declared before the bearer-token gate: TradingView cannot send an
// Authorization header, so the unguessable secret in the path IS the
// credential. It only accepts orders the risk panel already permits, and is
// off until you enable it.

app.post('/api/hook/:secret', async (req, res) => {
  const { enabled, secret } = store.state.webhook;
  if (!enabled) return res.status(404).json({ error: 'webhook disabled' });

  const given = Buffer.from(String(req.params.secret || ''));
  const expected = Buffer.from(secret);
  const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected);
  if (!ok) return res.status(401).json({ error: 'bad webhook secret' });

  try {
    res.json({ ok: true, ...(await engine.handleWebhook(req.body)) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.use('/api', (req, res, next) => {
  if (req.path === '/login') return next();
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!validToken(token)) return res.status(401).json({ error: 'unauthorized' });
  next();
});

// ---------- REST API ----------

const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((err) => res.status(400).json({ error: err.message }));

app.get('/api/state', wrap((req, res) => res.json(engine.publicState())));

app.post('/api/connections', wrap(async (req, res) => {
  const { label, broker, env, credentials } = req.body || {};
  const id = await engine.addConnection({ label, broker, env, credentials });
  res.json({ ok: true, id });
}));

app.post('/api/connections/:id/connect', wrap(async (req, res) => {
  await engine.connectConnection(req.params.id);
  res.json({ ok: true });
}));

app.post('/api/connections/:id/disconnect', wrap(async (req, res) => {
  await engine.disconnectConnection(req.params.id);
  res.json({ ok: true });
}));

app.delete('/api/connections/:id', wrap(async (req, res) => {
  await engine.removeConnection(req.params.id);
  res.json({ ok: true });
}));

app.patch('/api/connections/:id/accounts/:accountId', wrap((req, res) => {
  engine.updateAccount(req.params.id, req.params.accountId, req.body || {});
  res.json({ ok: true });
}));

app.patch('/api/risk', wrap((req, res) => {
  engine.updateRisk(req.body || {});
  res.json({ ok: true });
}));

app.get('/api/symbols', wrap((req, res) => {
  res.json({
    brokers: ['cqg', 'tradovate', 'projectx'],
    defaults: DEFAULT_ROOT_MAP,
    overrides: store.state.symbols,
  });
}));

app.patch('/api/symbols', wrap((req, res) => {
  engine.updateSymbolMapping(req.body || {});
  res.json({ ok: true });
}));

/** The full webhook URL is only ever shown to an authenticated UI session. */
app.get('/api/webhook', wrap((req, res) => {
  const { enabled, secret } = store.state.webhook;
  res.json({ enabled, path: `/api/hook/${secret}` });
}));

app.patch('/api/webhook', wrap((req, res) => {
  const w = store.state.webhook;
  if (req.body?.enabled != null) w.enabled = !!req.body.enabled;
  if (req.body?.rotate) w.secret = crypto.randomBytes(24).toString('base64url');
  store.save();
  engine.emit('state');
  res.json({ enabled: w.enabled, path: `/api/hook/${w.secret}` });
}));

app.post('/api/order', wrap(async (req, res) => {
  const results = await engine.placeMasterOrder(req.body || {});
  res.json({ ok: true, results });
}));

app.post('/api/flatten', wrap(async (req, res) => {
  const results = await engine.flattenAll();
  res.json({ ok: true, results });
}));

app.get('/api/positions', wrap(async (req, res) => {
  res.json(await engine.allPositions());
}));

// ---------- WebSocket push to the UI ----------

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws' || !validToken(url.searchParams.get('token') || '')) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

function broadcast(type, data) {
  const msg = JSON.stringify({ type, data });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(msg);
  }
}

engine.on('state', () => broadcast('state', engine.publicState()));
engine.on('activity', (item) => broadcast('activity', item));
engine.on('fill', (fill) => broadcast('fill', fill));

// ---------- boot ----------

server.listen(PORT, () => {
  console.log(`Lucid Trade Copier listening on http://localhost:${PORT}`);
  engine.connectAll();
});

process.on('SIGINT', async () => {
  console.log('\nshutting down…');
  for (const id of [...engine.adapters.keys()]) await engine.disconnectConnection(id).catch(() => {});
  process.exit(0);
});
