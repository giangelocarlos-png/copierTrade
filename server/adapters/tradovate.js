'use strict';

const WebSocket = require('ws');
const crypto = require('crypto');
const { BrokerAdapter } = require('./base');

const HOSTS = {
  demo: { rest: 'https://demo.tradovateapi.com/v1', ws: 'wss://demo.tradovateapi.com/v1/websocket' },
  live: { rest: 'https://live.tradovateapi.com/v1', ws: 'wss://live.tradovateapi.com/v1/websocket' },
};

/**
 * Tradovate adapter.
 *
 * Credentials: { username, password, cid, secret, deviceId? }
 * cid/secret come from Tradovate -> Application Settings -> API Access.
 * A single login can expose several sub-accounts (typical for prop funding).
 */
class TradovateAdapter extends BrokerAdapter {
  constructor(opts) {
    super(opts);
    this.hosts = HOSTS[opts.env === 'live' ? 'live' : 'demo'];
    this.accessToken = null;
    this.tokenExpiry = 0;
    this.userId = null;
    this.ws = null;
    this.wsReqId = 0;
    this.heartbeatTimer = null;
    this.renewTimer = null;
    this.reconnectDelay = 1000;
    this.closed = false;
    this.contractCache = new Map(); // contractId -> symbol name
    this.orderAccountCache = new Map(); // orderId -> accountId
    this.seenFills = new Set();
  }

  async connect() {
    this.closed = false;
    this._setState('connecting');
    await this._authenticate();
    await this._openSocket();
    this._setState('connected');
  }

  async disconnect() {
    this.closed = true;
    clearTimeout(this.renewTimer);
    clearInterval(this.heartbeatTimer);
    if (this.ws) { try { this.ws.close(); } catch (_) {} this.ws = null; }
    this.accessToken = null;
    this._setState('disconnected');
  }

  // ---------- REST ----------

  async _authenticate() {
    const c = this.opts.credentials;
    const body = {
      name: c.username,
      password: c.password,
      appId: 'LucidCopier',
      appVersion: '1.0.0',
      cid: Number(c.cid || process.env.TRADOVATE_CID),
      sec: c.secret || process.env.TRADOVATE_SECRET,
      deviceId: c.deviceId || crypto.createHash('sha256').update(`lucid-copier:${c.username}`).digest('hex').slice(0, 32),
    };
    if (!body.cid || !body.sec) {
      throw new Error('Tradovate API cid/secret missing. Set TRADOVATE_CID/TRADOVATE_SECRET in .env or enter them on the connection.');
    }
    const res = await fetch(`${this.hosts.rest}/auth/accesstokenrequest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.accessToken) {
      const reason = data.errorText || data['p-ticket'] ? `p-ticket throttle: retry after ${data['p-time']}s` : JSON.stringify(data);
      throw new Error(`Tradovate auth failed: ${data.errorText || reason}`);
    }
    this.accessToken = data.accessToken;
    this.userId = data.userId;
    this.tokenExpiry = new Date(data.expirationTime).getTime();
    this._scheduleRenew();
    this.emit('log', { level: 'info', message: `Tradovate authenticated (userId ${this.userId})` });
  }

  _scheduleRenew() {
    clearTimeout(this.renewTimer);
    const inMs = Math.max(60_000, this.tokenExpiry - Date.now() - 5 * 60_000);
    this.renewTimer = setTimeout(async () => {
      try {
        const data = await this._rest('GET', '/auth/renewaccesstoken');
        if (data.accessToken) {
          this.accessToken = data.accessToken;
          this.tokenExpiry = new Date(data.expirationTime).getTime();
        }
      } catch (err) {
        this.emit('log', { level: 'warn', message: `token renew failed, re-authenticating: ${err.message}` });
        try { await this._authenticate(); } catch (e2) { this._setState('error', e2.message); }
      }
      if (!this.closed) this._scheduleRenew();
    }, inMs);
    if (this.renewTimer.unref) this.renewTimer.unref();
  }

  async _rest(method, path, body) {
    const res = await fetch(`${this.hosts.rest}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.accessToken}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { raw: text }; }
    if (!res.ok) {
      throw new Error(`Tradovate ${method} ${path} -> ${res.status}: ${data.errorText || text}`);
    }
    return data;
  }

  async listAccounts() {
    const accounts = await this._rest('GET', '/account/list');
    return accounts
      .filter((a) => a.active !== false)
      .map((a) => ({ id: a.id, name: a.name, live: this.opts.env === 'live' }));
  }

  async placeOrder(accountId, order) {
    try {
      const accounts = await this._rest('GET', '/account/list');
      const acct = accounts.find((a) => a.id === Number(accountId));
      const body = {
        accountSpec: acct ? acct.name : undefined,
        accountId: Number(accountId),
        action: order.action, // 'Buy' | 'Sell'
        symbol: order.symbol,
        orderQty: order.qty,
        orderType: order.orderType || 'Market',
        isAutomated: true,
      };
      if (order.price != null && order.price !== '') body.price = Number(order.price);
      if (order.stopPrice != null && order.stopPrice !== '') body.stopPrice = Number(order.stopPrice);
      const data = await this._rest('POST', '/order/placeorder', body);
      if (data.failureReason || data.failureText) {
        return { ok: false, error: data.failureText || data.failureReason };
      }
      if (data.orderId) this.orderAccountCache.set(data.orderId, Number(accountId));
      return { ok: true, orderId: data.orderId };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async cancelAllOrders(accountId) {
    const orders = await this._rest('GET', '/order/list');
    const working = orders.filter(
      (o) => o.accountId === Number(accountId) && ['Working', 'Suspended', 'PendingNew', 'PendingReplace'].includes(o.ordStatus)
    );
    const results = await Promise.allSettled(
      working.map((o) => this._rest('POST', '/order/cancelorder', { orderId: o.id, isAutomated: true }))
    );
    return { canceled: results.filter((r) => r.status === 'fulfilled').length, of: working.length };
  }

  async flatten(accountId) {
    const positions = await this._rest('GET', '/position/list');
    const open = positions.filter((p) => p.accountId === Number(accountId) && p.netPos !== 0);
    const results = await Promise.allSettled(
      open.map((p) => this._rest('POST', '/order/liquidateposition', { accountId: Number(accountId), contractId: p.contractId, admin: false }))
    );
    return { flattened: results.filter((r) => r.status === 'fulfilled').length, of: open.length };
  }

  async getPositions(accountId) {
    const positions = await this._rest('GET', '/position/list');
    const mine = positions.filter((p) => p.accountId === Number(accountId) && p.netPos !== 0);
    const out = [];
    for (const p of mine) {
      out.push({
        accountId,
        symbol: await this._contractName(p.contractId),
        netPos: p.netPos,
        avgPrice: p.netPrice ?? p.prevPrice ?? null,
      });
    }
    return out;
  }

  async _contractName(contractId) {
    if (this.contractCache.has(contractId)) return this.contractCache.get(contractId);
    try {
      const c = await this._rest('GET', `/contract/item?id=${contractId}`);
      this.contractCache.set(contractId, c.name);
      return c.name;
    } catch (_) {
      return `#${contractId}`;
    }
  }

  // ---------- WebSocket user sync (fills for leader-follower mirroring) ----------

  _openSocket() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.hosts.ws);
      this.ws = ws;

      ws.on('open', () => {
        // Tradovate SockJS-style framing: wait for 'o' frame, then authorize.
      });

      ws.on('message', async (buf) => {
        const raw = buf.toString();
        const kind = raw[0];
        if (kind === 'o') {
          ws.send(`authorize\n${++this.wsReqId}\n\n${this.accessToken}`);
          const authId = this.wsReqId;
          this._pendingAuthId = authId;
          // heartbeat every 2.5s per protocol
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) ws.send('[]');
          }, 2500);
          return;
        }
        if (kind === 'h') return; // server heartbeat
        if (kind === 'c') { ws.close(); return; }
        if (kind !== 'a') return;
        let frames;
        try { frames = JSON.parse(raw.slice(1)); } catch (_) { return; }
        for (const f of frames) {
          if (f.i === this._pendingAuthId) {
            if (f.s === 200) {
              ws.send(`user/syncrequest\n${++this.wsReqId}\n\n${JSON.stringify({ users: [this.userId] })}`);
              if (!settled) { settled = true; resolve(); }
            } else if (!settled) {
              settled = true; reject(new Error(`ws authorize failed: ${JSON.stringify(f)}`));
            }
            continue;
          }
          if (f.e === 'props' && f.d) await this._handleEntityEvent(f.d).catch(() => {});
          if (f.d && f.d.users) {
            // initial sync snapshot: seed caches so historical fills are not replayed as new
            for (const o of f.d.orders || []) this.orderAccountCache.set(o.id, o.accountId);
            for (const fill of f.d.fills || []) this.seenFills.add(fill.id);
            for (const c of f.d.contracts || []) this.contractCache.set(c.id, c.name);
          }
        }
      });

      ws.on('close', () => {
        clearInterval(this.heartbeatTimer);
        if (this.closed) return;
        this._setState('connecting', 'websocket reconnecting');
        setTimeout(() => {
          this._openSocket().then(() => this._setState('connected')).catch((err) => this._setState('error', err.message));
          this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30_000);
        }, this.reconnectDelay);
      });

      ws.on('error', (err) => {
        this.emit('log', { level: 'warn', message: `ws error: ${err.message}` });
        if (!settled) { settled = true; reject(err); }
      });
    });
  }

  async _handleEntityEvent(d) {
    if (d.entityType === 'order' && d.entity) {
      this.orderAccountCache.set(d.entity.id, d.entity.accountId);
    }
    if (d.entityType === 'fill' && d.eventType === 'Created' && d.entity) {
      const fill = d.entity;
      if (this.seenFills.has(fill.id)) return;
      this.seenFills.add(fill.id);
      if (this.seenFills.size > 5000) this.seenFills = new Set([...this.seenFills].slice(-2000));
      let accountId = this.orderAccountCache.get(fill.orderId);
      if (accountId == null) {
        try {
          const order = await this._rest('GET', `/order/item?id=${fill.orderId}`);
          accountId = order.accountId;
          this.orderAccountCache.set(fill.orderId, accountId);
        } catch (_) { return; }
      }
      this.emit('fill', {
        accountId,
        fillId: `tv-${fill.id}`,
        orderId: fill.orderId,
        symbol: await this._contractName(fill.contractId),
        action: fill.action, // 'Buy' | 'Sell'
        qty: fill.qty,
        price: fill.price,
        timestamp: fill.timestamp,
      });
    }
  }
}

module.exports = { TradovateAdapter };
