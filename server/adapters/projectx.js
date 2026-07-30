'use strict';

const { BrokerAdapter } = require('./base');
const { SignalRClient } = require('../signalr');

/**
 * ProjectX Gateway adapter — one file that covers a large slate of prop firms.
 *
 * TopstepX, The Futures Desk, Alpha Futures, Blusky, TickTickTrader and others
 * all run the same ProjectX gateway: identical REST surface and identical
 * SignalR hubs, only the hostname changes. Pick a firm below (or type a custom
 * slug/URL) and everything else is the same.
 *
 * Credentials: { username, apiKey, firm?, apiUrl?, rtcUrl? }
 * The API key comes from the firm's dashboard (TopstepX: Settings -> API Key).
 *
 * REST:     POST {apiUrl}/Auth/loginKey, /Account/search, /Contract/search,
 *           /Order/place, /Order/searchOpen, /Order/cancel,
 *           /Position/searchOpen, /Position/closeContract
 * Realtime: {rtcUrl}/user hub -> GatewayUserTrade / GatewayUserPosition
 */

/** Firms with a non-standard hostname; everything else follows the slug pattern. */
const FIRM_PRESETS = {
  topstepx: { api: 'https://api.topstepx.com/api', rtc: 'https://rtc.topstepx.com/hubs' },
};

/** ProjectX enums (see gateway.docs.projectx.com). */
const SIDE = { Buy: 0, Sell: 1 };
const ORDER_TYPE = { Limit: 1, Market: 2, StopLimit: 3, Stop: 4, TrailingStop: 5 };
const POSITION_TYPE = { LONG: 1, SHORT: 2 };

const MONTH_CODES = 'FGHJKMNQUVXZ';

function urlsFor(credentials) {
  const firm = String(credentials.firm || 'topstepx').trim().toLowerCase();
  const preset = FIRM_PRESETS[firm];
  return {
    api: credentials.apiUrl || preset?.api || `https://api.${firm}.projectx.com/api`,
    rtc: credentials.rtcUrl || preset?.rtc || `https://rtc.${firm}.projectx.com/hubs`,
  };
}

/**
 * SignalR payloads arrive in a few shapes depending on hub and firm: the bare
 * entity, an {action, data} wrapper, or either of those inside an array.
 * Dig out the entity objects.
 */
function flattenPayload(args) {
  const out = [];
  const visit = (v, depth = 0) => {
    if (!v || depth > 4) return;
    if (Array.isArray(v)) { v.forEach((x) => visit(x, depth + 1)); return; }
    if (typeof v !== 'object') return;
    if (v.id != null && v.accountId != null) { out.push(v); return; }
    if (v.data != null) { visit(v.data, depth + 1); return; }
    for (const key of ['result', 'payload', 'content', 'message']) {
      if (v[key] != null) visit(v[key], depth + 1);
    }
  };
  visit(args);
  return out;
}

class ProjectXAdapter extends BrokerAdapter {
  constructor(opts) {
    super(opts);
    const c = opts.credentials || {};
    const { api, rtc } = urlsFor(c);
    this.apiUrl = api.replace(/\/+$/, '');
    this.rtcUrl = rtc.replace(/\/+$/, '');
    this.username = c.username;
    this.apiKey = c.apiKey || c.secret; // UI reuses the "secret" field

    this.token = null;
    this.tokenExpiry = 0;
    this.accounts = [];
    this.hub = null;
    this.closed = false;
    this.contractCache = new Map(); // canonical key -> contract {id, name}
    this.positions = new Map();     // `${accountId}:${contractId}` -> {netPos, avgPrice}
    this.seenTrades = new Set();
    this.orderAccounts = new Map(); // orderId -> accountId
  }

  // ------------------------------------------------------------- lifecycle

  async connect() {
    if (!this.username || !this.apiKey) {
      throw new Error('ProjectX needs a username and API key (from your firm\'s dashboard).');
    }
    this.closed = false;
    this._setState('connecting');

    await this._login();
    await this._loadAccounts();
    await this._openHub();

    this._setState('connected');
  }

  async disconnect() {
    this.closed = true;
    if (this.hub) { this.hub.close(); this.hub = null; }
    this.token = null;
    this._setState('disconnected');
  }

  async _login() {
    const res = await fetch(`${this.apiUrl}/Auth/loginKey`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ userName: this.username, apiKey: this.apiKey }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.token) {
      throw new Error(`ProjectX auth failed: ${data.errorMessage || data.error || `HTTP ${res.status}`}`);
    }
    this.token = data.token;
    this.tokenExpiry = this._expiryFromJwt(data.token);
    this.emit('log', { level: 'info', message: `ProjectX authenticated at ${new URL(this.apiUrl).host}` });
  }

  _expiryFromJwt(token) {
    try {
      const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
      return payload.exp ? payload.exp * 1000 : Date.now() + 12 * 3600_000;
    } catch (_) {
      return Date.now() + 12 * 3600_000;
    }
  }

  async _ensureToken() {
    // Tokens last ~24h; renew a few minutes early rather than eat a 401 mid-order.
    if (!this.token || Date.now() > this.tokenExpiry - 5 * 60_000) await this._login();
  }

  async _rest(path, body, { retryOn401 = true } = {}) {
    await this._ensureToken();
    const res = await fetch(`${this.apiUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify(body || {}),
    });

    if (res.status === 401 && retryOn401) {
      this.token = null;
      return this._rest(path, body, { retryOn401: false });
    }

    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { raw: text }; }
    if (!res.ok) throw new Error(`ProjectX ${path} -> ${res.status}: ${data.errorMessage || text}`);
    if (data.success === false) {
      throw new Error(`ProjectX ${path}: ${data.errorMessage || `errorCode ${data.errorCode}`}`);
    }
    return data;
  }

  // ----------------------------------------------------------- discovery

  async _loadAccounts() {
    const data = await this._rest('/Account/search', { onlyActiveAccounts: true });
    this.accounts = (data.accounts || [])
      .filter((a) => a.canTrade !== false)
      .map((a) => ({
        id: a.id,
        name: a.name || `Account ${a.id}`,
        // ProjectX marks evaluation/sim accounts; everything else is funded.
        live: a.simulated === false,
      }));
    return this.accounts;
  }

  async listAccounts() {
    if (!this.accounts.length) await this._loadAccounts();
    return this.accounts;
  }

  async _openHub() {
    const hub = new SignalRClient(`${this.rtcUrl}/user`, () => this.token);
    this.hub = hub;

    hub.on('GatewayUserTrade', (args) => this._onTrade(args));
    hub.on('GatewayUserPosition', (args) => this._onPosition(args));
    hub.on('GatewayUserOrder', (args) => this._onOrder(args));
    hub.on('error', (err) => this.emit('log', { level: 'warn', message: `ProjectX hub: ${err.message}` }));
    hub.on('close', () => {
      if (!this.closed) this._setState('connecting', 'ProjectX hub reconnecting');
    });
    hub.onReconnected = async () => {
      await this._ensureToken();
      this._subscribeAll();
      this._setState('connected');
    };

    await hub.connect();
    this._subscribeAll();
  }

  _subscribeAll() {
    try {
      this.hub.invoke('SubscribeAccounts');
      for (const acct of this.accounts) {
        this.hub.invoke('SubscribeOrders', acct.id);
        this.hub.invoke('SubscribePositions', acct.id);
        this.hub.invoke('SubscribeTrades', acct.id);
      }
    } catch (err) {
      this.emit('log', { level: 'warn', message: `ProjectX subscribe failed: ${err.message}` });
    }
  }

  // ------------------------------------------------------------- symbols

  /**
   * Turn a canonical root (+ optional expiry) into a ProjectX contractId such
   * as `CON.F.US.MNQ.U26`.
   *
   * The engine passes the bare root for ProjectX (see server/symbols.js); we
   * search the firm's contract list and pick the matching expiry, falling back
   * to whichever contract the firm flags as active.
   */
  async _resolveContractId(order) {
    const root = String(order.symbol || '').toUpperCase();
    const wantExpiry = order.month && order.year
      ? `${order.month}${String(order.year % 100).padStart(2, '0')}`
      : null;
    const cacheKey = `${root}:${wantExpiry || 'front'}`;
    if (this.contractCache.has(cacheKey)) return this.contractCache.get(cacheKey);

    const live = this.accounts.some((a) => a.live);
    const data = await this._rest('/Contract/search', { searchText: root, live });
    const contracts = data.contracts || [];
    if (!contracts.length) throw new Error(`ProjectX has no contract matching '${root}'`);

    const rootMatches = contracts.filter((c) => {
      const parts = String(c.id).split('.');
      return parts.length >= 4 ? parts[3] === root : true;
    });
    const pool = rootMatches.length ? rootMatches : contracts;

    let chosen = null;
    if (wantExpiry) {
      chosen = pool.find((c) => String(c.id).toUpperCase().endsWith(`.${wantExpiry}`));
      if (!chosen) {
        throw new Error(
          `ProjectX has no ${root} contract expiring ${wantExpiry} ` +
          `(available: ${pool.map((c) => String(c.id).split('.').pop()).join(', ') || 'none'})`
        );
      }
    } else {
      chosen = pool.find((c) => c.activeContract) || this._earliestExpiry(pool) || pool[0];
    }

    this.contractCache.set(cacheKey, chosen.id);
    return chosen.id;
  }

  /** Front month = smallest (year, month-code) among the listed contracts. */
  _earliestExpiry(contracts) {
    const scored = contracts
      .map((c) => {
        const tail = String(c.id).split('.').pop() || '';
        const m = /^([FGHJKMNQUVXZ])(\d{2})$/.exec(tail);
        return m ? { c, key: Number(m[2]) * 100 + MONTH_CODES.indexOf(m[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.key - b.key);
    return scored.length ? scored[0].c : null;
  }

  // -------------------------------------------------------------- trading

  async placeOrder(accountId, order) {
    try {
      const contractId = await this._resolveContractId(order);
      const payload = {
        accountId: Number(accountId),
        contractId,
        type: ORDER_TYPE[order.orderType] ?? ORDER_TYPE.Market,
        side: SIDE[order.action] ?? SIDE.Buy,
        size: order.qty,
        limitPrice: order.price != null && order.price !== '' ? Number(order.price) : null,
        stopPrice: order.stopPrice != null && order.stopPrice !== '' ? Number(order.stopPrice) : null,
        trailPrice: null,
        linkedOrderId: null,
      };
      const data = await this._rest('/Order/place', payload);
      if (data.orderId != null) this.orderAccounts.set(data.orderId, Number(accountId));
      return { ok: true, orderId: data.orderId };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async cancelAllOrders(accountId) {
    const data = await this._rest('/Order/searchOpen', { accountId: Number(accountId) });
    const open = data.orders || [];
    const results = await Promise.allSettled(
      open.map((o) => this._rest('/Order/cancel', { accountId: Number(accountId), orderId: o.id }))
    );
    return { canceled: results.filter((r) => r.status === 'fulfilled').length, of: open.length };
  }

  async flatten(accountId) {
    const data = await this._rest('/Position/searchOpen', { accountId: Number(accountId) });
    const open = (data.positions || []).filter((p) => p.size !== 0);
    const results = await Promise.allSettled(
      open.map((p) =>
        this._rest('/Position/closeContract', { accountId: Number(accountId), contractId: p.contractId })
      )
    );
    return { flattened: results.filter((r) => r.status === 'fulfilled').length, of: open.length };
  }

  async getPositions(accountId) {
    const data = await this._rest('/Position/searchOpen', { accountId: Number(accountId) });
    return (data.positions || [])
      .filter((p) => p.size !== 0)
      .map((p) => ({
        accountId,
        symbol: this._shortSymbol(p.contractId),
        netPos: p.type === POSITION_TYPE.SHORT ? -Math.abs(p.size) : Math.abs(p.size),
        avgPrice: p.averagePrice ?? null,
      }));
  }

  /** CON.F.US.MNQ.U26 -> MNQU26 */
  _shortSymbol(contractId) {
    const parts = String(contractId).split('.');
    return parts.length >= 5 ? `${parts[3]}${parts[4]}` : String(contractId);
  }

  // ------------------------------------------------------- stream handlers

  _onTrade(args) {
    for (const t of flattenPayload(args)) {
      if (t.price == null || t.size == null) continue;
      const tradeId = `px-${t.id}`;
      if (this.seenTrades.has(tradeId)) continue;
      this.seenTrades.add(tradeId);
      if (this.seenTrades.size > 5000) {
        this.seenTrades = new Set([...this.seenTrades].slice(-2000));
      }
      if (t.voided) continue;

      this.emit('fill', {
        accountId: t.accountId,
        fillId: tradeId,
        orderId: t.orderId,
        symbol: this._shortSymbol(t.contractId),
        action: t.side === SIDE.Sell ? 'Sell' : 'Buy',
        qty: Math.abs(t.size),
        price: t.price,
        timestamp: t.creationTimestamp || new Date().toISOString(),
      });
    }
  }

  _onPosition(args) {
    for (const p of flattenPayload(args)) {
      if (p.contractId == null) continue;
      const key = `${p.accountId}:${p.contractId}`;
      if (!p.size) { this.positions.delete(key); continue; }
      this.positions.set(key, {
        netPos: p.type === POSITION_TYPE.SHORT ? -Math.abs(p.size) : Math.abs(p.size),
        avgPrice: p.averagePrice ?? null,
        symbol: this._shortSymbol(p.contractId),
      });
    }
  }

  _onOrder(args) {
    for (const o of flattenPayload(args)) {
      if (o.id != null && o.accountId != null) this.orderAccounts.set(o.id, o.accountId);
    }
  }
}

module.exports = { ProjectXAdapter, FIRM_PRESETS };
