'use strict';

const { EventEmitter } = require('events');
const crypto = require('crypto');
const { TradovateAdapter } = require('./adapters/tradovate');
const { CqgAdapter } = require('./adapters/cqg');
const { ProjectXAdapter } = require('./adapters/projectx');
const { RithmicAdapter } = require('./adapters/rithmic');
const { SimAdapter } = require('./adapters/sim');
const { toBrokerSymbol, fromBrokerSymbol, parseSymbol } = require('./symbols');

const ADAPTERS = {
  tradovate: TradovateAdapter,
  cqg: CqgAdapter,
  projectx: ProjectXAdapter,
  rithmic: RithmicAdapter,
  sim: SimAdapter,
};

/**
 * CopierEngine — the single "brain".
 *
 * Two ways trades reach the accounts:
 *  1. Brain mode: an order placed from the UI is fanned out in parallel to
 *     every enabled account, scaled by each account's multiplier.
 *  2. Leader mirroring (optional): mark one account as leader; fills that
 *     appear on it (e.g. you traded it directly from your normal platform)
 *     are replicated to every other enabled account. Fills caused by the
 *     copier's own fan-out are recognized by orderId and never re-copied.
 */
class CopierEngine extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.adapters = new Map(); // connectionId -> adapter instance
    this.ownOrderIds = new Set(); // orderIds we placed (do not mirror their fills)
    this.activity = []; // recent activity log entries (newest first)
  }

  // ---------- helpers ----------

  _log(entry) {
    const item = { id: crypto.randomUUID(), ts: new Date().toISOString(), ...entry };
    this.activity.unshift(item);
    if (this.activity.length > 300) this.activity.length = 300;
    this.emit('activity', item);
    return item;
  }

  _conn(connectionId) {
    return this.store.state.connections.find((c) => c.id === connectionId);
  }

  /** Every enabled account across all connected adapters. */
  _enabledTargets() {
    const targets = [];
    for (const conn of this.store.state.connections) {
      const adapter = this.adapters.get(conn.id);
      if (!adapter || adapter.state !== 'connected') continue;
      for (const acct of conn.accounts || []) {
        if (acct.enabled) targets.push({ conn, adapter, acct });
      }
    }
    return targets;
  }

  publicState() {
    return {
      connections: this.store.state.connections.map((c) => ({
        id: c.id,
        label: c.label,
        broker: c.broker,
        env: c.env,
        state: this.adapters.get(c.id)?.state || 'disconnected',
        accounts: c.accounts || [],
      })),
      risk: this.store.state.risk,
      symbols: this.store.state.symbols,
      webhook: { enabled: this.store.state.webhook.enabled },
      activity: this.activity.slice(0, 100),
    };
  }

  /**
   * Translate a canonical symbol into one broker's notation.
   * @returns {{symbol, root, month, year}} order fields the adapter needs
   */
  _symbolFor(broker, canonicalSymbol) {
    const { native, root, month, year } = toBrokerSymbol(
      broker, canonicalSymbol, this.store.state.symbols
    );
    return { symbol: native, root, month, year };
  }

  // ---------- connection management ----------

  async addConnection({ label, broker, env, credentials }) {
    if (!ADAPTERS[broker]) throw new Error(`unknown broker '${broker}'`);
    const conn = {
      id: `conn_${crypto.randomUUID().slice(0, 8)}`,
      label: label || broker,
      broker,
      env: env === 'live' ? 'live' : 'demo',
      credentialsEnc: this.store.encryptCredentials(credentials || {}),
      accounts: [],
    };
    this.store.state.connections.push(conn);
    this.store.save();
    await this.connectConnection(conn.id);
    return conn.id;
  }

  async connectConnection(connectionId) {
    const conn = this._conn(connectionId);
    if (!conn) throw new Error('connection not found');
    await this.disconnectConnection(connectionId).catch(() => {});

    const credentials = this.store.decryptCredentials(conn.credentialsEnc);
    const adapter = new ADAPTERS[conn.broker]({ env: conn.env, credentials, label: conn.label });
    this.adapters.set(connectionId, adapter);

    adapter.on('status', (s) => this.emit('state'));
    adapter.on('log', (l) => this._log({ type: 'log', level: l.level, message: `[${conn.label}] ${l.message}` }));
    adapter.on('fill', (fill) => this._onFill(conn, fill).catch((err) =>
      this._log({ type: 'error', message: `mirror error: ${err.message}` })
    ));

    await adapter.connect();

    // Merge freshly discovered accounts with saved per-account settings.
    const discovered = await adapter.listAccounts();
    const prev = new Map((conn.accounts || []).map((a) => [String(a.id), a]));
    conn.accounts = discovered.map((a) => ({
      id: a.id,
      name: a.name,
      live: !!a.live,
      enabled: prev.get(String(a.id))?.enabled ?? true,
      multiplier: prev.get(String(a.id))?.multiplier ?? 1,
      leader: prev.get(String(a.id))?.leader ?? false,
    }));
    this.store.save();
    this._log({ type: 'info', message: `Connected ${conn.label} (${conn.accounts.length} account${conn.accounts.length === 1 ? '' : 's'})` });
    this.emit('state');
  }

  async disconnectConnection(connectionId) {
    const adapter = this.adapters.get(connectionId);
    if (adapter) {
      await adapter.disconnect().catch(() => {});
      adapter.removeAllListeners();
      this.adapters.delete(connectionId);
      this.emit('state');
    }
  }

  async removeConnection(connectionId) {
    await this.disconnectConnection(connectionId);
    this.store.state.connections = this.store.state.connections.filter((c) => c.id !== connectionId);
    this.store.save();
    this.emit('state');
  }

  updateAccount(connectionId, accountId, patch) {
    const conn = this._conn(connectionId);
    if (!conn) throw new Error('connection not found');
    const acct = (conn.accounts || []).find((a) => String(a.id) === String(accountId));
    if (!acct) throw new Error('account not found');
    if (patch.enabled != null) acct.enabled = !!patch.enabled;
    if (patch.multiplier != null) {
      const m = Number(patch.multiplier);
      if (!Number.isFinite(m) || m < 0) throw new Error('invalid multiplier');
      acct.multiplier = m;
    }
    if (patch.leader != null) {
      // only one leader across everything
      if (patch.leader) {
        for (const c of this.store.state.connections) {
          for (const a of c.accounts || []) a.leader = false;
        }
      }
      acct.leader = !!patch.leader;
    }
    this.store.save();
    this.emit('state');
  }

  updateRisk(patch) {
    const r = this.store.state.risk;
    if (patch.tradingEnabled != null) r.tradingEnabled = !!patch.tradingEnabled;
    if (patch.maxOrderQty != null) r.maxOrderQty = Math.max(1, Math.floor(Number(patch.maxOrderQty) || 1));
    if (patch.maxAccountQty != null) r.maxAccountQty = Math.max(1, Math.floor(Number(patch.maxAccountQty) || 1));
    if (patch.confirmLive != null) r.confirmLive = !!patch.confirmLive;
    this.store.save();
    this.emit('state');
  }

  /**
   * Override how a canonical root is spelled on one broker, e.g.
   * `{ root: 'ZB', broker: 'cqg', native: 'ZBA' }`. Passing an empty `native`
   * clears the override and restores the built-in default.
   */
  updateSymbolMapping({ root, broker, native }) {
    const canonical = String(root || '').trim().toUpperCase();
    if (!canonical) throw new Error('root is required');
    if (!ADAPTERS[broker]) throw new Error(`unknown broker '${broker}'`);

    const map = this.store.state.symbols;
    const value = String(native || '').trim().toUpperCase();
    if (!value) {
      if (map[canonical]) {
        delete map[canonical][broker];
        if (Object.keys(map[canonical]).length === 0) delete map[canonical];
      }
    } else {
      map[canonical] = { ...(map[canonical] || {}), [broker]: value };
    }
    this.store.save();
    this.emit('state');
  }

  // ---------- the brain: fan-out ----------

  _checkRisk(qty) {
    const r = this.store.state.risk;
    if (!r.tradingEnabled) throw new Error('Trading is disabled (risk panel)');
    if (!Number.isInteger(qty) || qty < 1) throw new Error('Quantity must be a positive whole number');
    if (qty > r.maxOrderQty) throw new Error(`Quantity ${qty} exceeds max order size ${r.maxOrderQty}`);
  }

  /**
   * Place a master order on every enabled account simultaneously.
   * @returns per-account results
   */
  async placeMasterOrder(order) {
    const symbol = String(order.symbol || '').trim().toUpperCase();
    if (symbol) parseSymbol(symbol); // reject garbage before any account sees it
    const qty = Number(order.qty);
    const action = order.action === 'Sell' ? 'Sell' : 'Buy';
    const orderType = ['Market', 'Limit', 'Stop', 'StopLimit'].includes(order.orderType) ? order.orderType : 'Market';
    if (!symbol) throw new Error('Symbol is required');
    if ((orderType === 'Limit' || orderType === 'StopLimit') && !order.price) throw new Error('Limit price required');
    if ((orderType === 'Stop' || orderType === 'StopLimit') && !order.stopPrice) throw new Error('Stop price required');
    this._checkRisk(qty);

    const targets = this._enabledTargets();
    if (targets.length === 0) throw new Error('No enabled, connected accounts');

    const r = this.store.state.risk;
    const results = await Promise.all(
      targets.map(async ({ conn, adapter, acct }) => {
        const scaledQty = Math.max(0, Math.round(qty * (acct.multiplier ?? 1)));
        if (scaledQty === 0) return { conn: conn.label, account: acct.name, skipped: true, reason: 'multiplier rounds to 0' };
        if (scaledQty > r.maxAccountQty) {
          return { conn: conn.label, account: acct.name, ok: false, error: `scaled qty ${scaledQty} exceeds per-account max ${r.maxAccountQty}` };
        }
        // Each platform spells the contract differently — translate per broker.
        const sym = this._symbolFor(conn.broker, symbol);
        const res = await adapter.placeOrder(acct.id, {
          ...sym, action, qty: scaledQty, orderType, price: order.price, stopPrice: order.stopPrice,
        });
        if (res.ok && res.orderId != null) this.ownOrderIds.add(res.orderId);
        return { conn: conn.label, account: acct.name, qty: scaledQty, symbol: sym.symbol, ...res };
      })
    );

    this._log({
      type: 'order',
      message: `${action} ${qty} ${symbol} ${orderType}${order.price ? ' @' + order.price : ''} -> ${targets.length} account(s)`,
      results,
    });
    return results;
  }

  /** Kill switch: cancel all working orders and flatten every enabled account. */
  async flattenAll() {
    const targets = this._enabledTargets();
    const results = await Promise.all(
      targets.map(async ({ conn, adapter, acct }) => {
        try {
          const c = await adapter.cancelAllOrders(acct.id);
          const f = await adapter.flatten(acct.id);
          return { conn: conn.label, account: acct.name, ok: true, canceled: c.canceled, flattened: f.flattened };
        } catch (err) {
          return { conn: conn.label, account: acct.name, ok: false, error: err.message };
        }
      })
    );
    this._log({ type: 'flatten', message: `FLATTEN ALL -> ${targets.length} account(s)`, results });
    return results;
  }

  async allPositions() {
    const targets = this._enabledTargets();
    const lists = await Promise.all(
      targets.map(async ({ conn, adapter, acct }) => {
        try {
          const ps = await adapter.getPositions(acct.id);
          return ps.map((p) => ({ ...p, conn: conn.label, account: acct.name }));
        } catch (err) {
          return [{ conn: conn.label, account: acct.name, error: err.message }];
        }
      })
    );
    return lists.flat();
  }

  // ---------- leader mirroring ----------

  async _onFill(conn, fill) {
    this.emit('fill', { conn: conn.label, ...fill });

    // Never mirror fills produced by our own fan-out orders.
    if (fill.orderId != null && this.ownOrderIds.has(fill.orderId)) return;

    const acct = (conn.accounts || []).find((a) => String(a.id) === String(fill.accountId));
    if (!acct || !acct.leader) return;
    if (!this.store.state.risk.tradingEnabled) {
      this._log({ type: 'warn', message: `Leader fill on ${acct.name} NOT mirrored: trading disabled` });
      return;
    }

    const followers = this._enabledTargets().filter(
      (t) => !(t.conn.id === conn.id && String(t.acct.id) === String(fill.accountId))
    );
    if (followers.length === 0) return;

    // The fill is spelled the leader's way; canonicalise before re-spelling it
    // for each follower's platform.
    const canonical = fromBrokerSymbol(conn.broker, fill.symbol, this.store.state.symbols);

    const r = this.store.state.risk;
    const results = await Promise.all(
      followers.map(async ({ conn: fc, adapter, acct: fa }) => {
        const scaledQty = Math.max(0, Math.round(fill.qty * (fa.multiplier ?? 1)));
        if (scaledQty === 0) return { conn: fc.label, account: fa.name, skipped: true };
        if (scaledQty > r.maxAccountQty) return { conn: fc.label, account: fa.name, ok: false, error: `qty ${scaledQty} > per-account max` };
        const sym = this._symbolFor(fc.broker, canonical);
        const res = await adapter.placeOrder(fa.id, {
          ...sym, action: fill.action, qty: scaledQty, orderType: 'Market',
        });
        if (res.ok && res.orderId != null) this.ownOrderIds.add(res.orderId);
        return { conn: fc.label, account: fa.name, qty: scaledQty, symbol: sym.symbol, ...res };
      })
    );
    this._log({
      type: 'mirror',
      message: `Mirrored leader ${acct.name}: ${fill.action} ${fill.qty} ${canonical} @ ${fill.price} -> ${followers.length} follower(s)`,
      results,
    });
  }

  // ---------- webhook intake (TradingView & friends) ----------

  /**
   * Parse an alert body into a copier action.
   *
   * Accepts JSON — `{"action":"buy","symbol":"MNQU6","qty":2}` — or the plain
   * one-liner TradingView sends when you don't feel like writing JSON:
   *
   *   BUY 2 MNQU6
   *   SELL 1 ESU6 LIMIT 6100.25
   *   FLATTEN
   */
  static parseWebhook(body) {
    let payload = body;
    if (typeof payload === 'string') {
      const text = payload.trim();
      try {
        payload = JSON.parse(text);
      } catch (_) {
        const words = text.split(/\s+/);
        const verb = (words[0] || '').toLowerCase();
        if (['flatten', 'close', 'exit', 'closeall'].includes(verb)) return { action: 'flatten' };
        payload = {
          action: verb,
          qty: words[1],
          symbol: words[2],
          orderType: words[3],
          price: words[4],
        };
      }
    }
    if (!payload || typeof payload !== 'object') throw new Error('unreadable webhook body');

    const rawAction = String(payload.action ?? payload.side ?? payload.direction ?? '')
      .trim().toLowerCase();
    if (['flatten', 'close', 'exit', 'flat', 'closeall'].includes(rawAction)) {
      return { action: 'flatten' };
    }
    if (!['buy', 'long', 'sell', 'short'].includes(rawAction)) {
      throw new Error(`unknown webhook action '${rawAction}'`);
    }

    const orderType = String(payload.orderType ?? payload.type ?? 'Market').trim().toLowerCase();
    const normalizedType = { market: 'Market', limit: 'Limit', stop: 'Stop', stoplimit: 'StopLimit' }[orderType]
      || 'Market';

    return {
      action: ['buy', 'long'].includes(rawAction) ? 'Buy' : 'Sell',
      symbol: String(payload.symbol ?? payload.ticker ?? '').trim().toUpperCase(),
      qty: Number(payload.qty ?? payload.quantity ?? payload.size ?? payload.contracts ?? 1),
      orderType: normalizedType,
      price: payload.price ?? payload.limitPrice,
      stopPrice: payload.stopPrice ?? payload.stop,
    };
  }

  /** Run a parsed webhook through the same brain path as the UI. */
  async handleWebhook(body) {
    let parsed;
    try {
      parsed = CopierEngine.parseWebhook(body);
    } catch (err) {
      // Surface bad alerts in the activity feed — otherwise a malformed
      // TradingView message just looks like the copier ignoring you.
      this._log({ type: 'error', message: `Webhook rejected: ${err.message}` });
      throw err;
    }
    if (parsed.action === 'flatten') {
      this._log({ type: 'info', message: 'Webhook: FLATTEN ALL' });
      return { action: 'flatten', results: await this.flattenAll() };
    }
    this._log({
      type: 'info',
      message: `Webhook: ${parsed.action} ${parsed.qty} ${parsed.symbol} ${parsed.orderType}`,
    });
    return { action: 'order', results: await this.placeMasterOrder(parsed) };
  }

  /** Reconnect every saved connection on boot (best effort). */
  async connectAll() {
    for (const conn of this.store.state.connections) {
      try {
        await this.connectConnection(conn.id);
      } catch (err) {
        this._log({ type: 'error', message: `Auto-connect ${conn.label} failed: ${err.message}` });
      }
    }
  }
}

module.exports = { CopierEngine };
