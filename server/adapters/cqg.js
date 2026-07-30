'use strict';

const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const protobuf = require('protobufjs');
const { BrokerAdapter } = require('./base');

/**
 * CQG Web API adapter — the route most Lucid Trading accounts run on.
 *
 * Protocol: Protocol Buffers over secure WebSocket. Every frame is one
 * `ClientMsg` (out) or `ServerMsg` (in); see cqg.proto for the subset we
 * speak. Flow is:
 *
 *   Logon -> LogonResult
 *   InformationRequest{accounts_request} -> InformationReport{accounts_report}
 *   TradeSubscription{ORDERS, POSITIONS} -> OrderStatus / PositionStatus stream
 *   OrderRequest{new_order | cancel_all_orders | go_flat} -> Ack / Reject
 *
 * Credentials: { username, password, clientAppId, gateway? }
 *
 * `clientAppId` is issued by CQG when they enable API access on your login —
 * ask Lucid (or whoever your FCM is) to request one; it identifies this app to
 * the CQG gateway and logon is refused without it.
 */

const DEFAULT_GATEWAYS = {
  demo: 'wss://demo.cqg.com:443',
  live: 'wss://api.cqg.com:443',
};

// From the CQG protocol header: version 2.230.
const PROTOCOL_VERSION_MAJOR = 2;
const PROTOCOL_VERSION_MINOR = 230;

const LOGON_RESULT = {
  SUCCESS: 0,
  FAILURE: 101,
  NO_ONETIME_PASSWORD: 103,
  PASSWORD_EXPIRED: 104,
  CONCURRENT_SESSION: 105,
  REDIRECTED: 106,
  ROUTINE_ERROR: 107,
  ACCESS_TOKEN_EXPIRED: 108,
};

const INFO_STATUS = { SUCCESS: 0, SUBSCRIBED: 1, DROPPED: 2, UPDATE: 3, DISCONNECTED: 4 };

const SIDE = { Buy: 1, Sell: 2 };
const ORDER_TYPE = { Market: 1, Limit: 2, Stop: 3, StopLimit: 4 };
const DURATION_DAY = 1;
const SUBSCRIPTION_SCOPE = { ORDERS: 1, POSITIONS: 2 };
const TRANSACTION_FILL = 11;
const TRANSACTION_FILL_CORRECT = 13;
const ORDER_STATUS_WORKING = 3;

let rootPromise = null;
/**
 * Compile cqg.proto once per process.
 *
 * `keepCase` matters: without it protobufjs camelCases every field, and the
 * snake_case names used throughout this adapter (and in CQG's own docs) would
 * silently encode to empty messages.
 */
function loadProto() {
  if (!rootPromise) {
    rootPromise = new protobuf.Root().load(path.join(__dirname, 'cqg.proto'), { keepCase: true });
  }
  return rootPromise;
}

/** protobufjs hands back Long objects for 64-bit fields. */
function num(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v.toNumber === 'function') return v.toNumber();
  return Number(v);
}

/** cqg.Decimal -> JS number */
function decimalToNumber(d) {
  if (!d) return 0;
  return num(d.significand) * Math.pow(10, num(d.exponent) || 0);
}

/** JS number -> cqg.Decimal (quantities are whole contracts) */
function numberToDecimal(n) {
  return { significand: Math.round(n), exponent: 0 };
}

function nowTimestamp() {
  const ms = Date.now();
  return { seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1e6 };
}

function textOf(t) {
  if (!t) return '';
  if (typeof t === 'string') return t;
  return t.text || t.key || '';
}

class CqgAdapter extends BrokerAdapter {
  constructor(opts) {
    super(opts);
    const c = opts.credentials || {};
    this.gateway = c.gateway
      || process.env.CQG_GATEWAY
      || DEFAULT_GATEWAYS[opts.env === 'live' ? 'live' : 'demo'];
    this.clientAppId = c.clientAppId || process.env.CQG_CLIENT_APP_ID || '';

    this.ws = null;
    this.closed = false;
    this.root = null;
    this.ClientMsg = null;
    this.ServerMsg = null;

    this.nextRequestId = 1;
    this.pending = new Map();       // request id -> {resolve, reject, timer, parts}
    this.accounts = [];             // discovered CQG accounts
    this.contractsById = new Map(); // contract_id -> metadata
    this.contractsBySymbol = new Map(); // native symbol -> metadata
    this.positions = new Map();     // `${accountId}:${contractId}` -> {netPos, avgPrice}
    this.workingOrders = new Map(); // order_id -> accountId
    this.seenTrades = new Set();
    this.pingTimer = null;
    this.reconnectDelay = 1000;
    this.redirectHops = 0;
  }

  // ------------------------------------------------------------- lifecycle

  async connect() {
    if (!this.clientAppId) {
      throw new Error(
        'CQG needs a client_app_id. Ask your broker/prop firm to have CQG enable API access ' +
        'for your login, then set CQG_CLIENT_APP_ID in .env or enter it on the connection.'
      );
    }
    this.closed = false;
    this.redirectHops = 0;
    this._setState('connecting');

    this.root = await loadProto();
    this.ClientMsg = this.root.lookupType('cqgcopier.ClientMsg');
    this.ServerMsg = this.root.lookupType('cqgcopier.ServerMsg');

    await this._openAndLogon(this.gateway);
    await this._loadAccounts();
    await this._subscribeTrades();

    this._setState('connected');
  }

  async disconnect() {
    this.closed = true;
    clearInterval(this.pingTimer);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this._send({ logoff: { text_message: 'copier shutdown' } }); } catch (_) {}
    }
    if (this.ws) { try { this.ws.close(); } catch (_) {} this.ws = null; }
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('disconnected')); }
    this.pending.clear();
    this._setState('disconnected');
  }

  _openAndLogon(url) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        err ? reject(err) : resolve();
      };

      const ws = new WebSocket(url, { handshakeTimeout: 20_000 });
      ws.binaryType = 'nodebuffer';
      this.ws = ws;

      const logonTimer = setTimeout(() => finish(new Error('CQG logon timed out')), 30_000);

      ws.on('open', () => {
        this._send({
          logon: {
            user_name: this.opts.credentials.username,
            password: this.opts.credentials.password,
            client_app_id: this.clientAppId,
            client_version: 'LucidCopier/1.1',
            drop_concurrent_session: true,
            protocol_version_major: PROTOCOL_VERSION_MAJOR,
            protocol_version_minor: PROTOCOL_VERSION_MINOR,
          },
        });
      });

      ws.on('message', (data) => {
        let msg;
        try {
          msg = this.ServerMsg.toObject(this.ServerMsg.decode(new Uint8Array(data)), {
            defaults: true,
          });
        } catch (err) {
          this.emit('log', { level: 'warn', message: `CQG decode error: ${err.message}` });
          return;
        }

        if (msg.logon_result) {
          clearTimeout(logonTimer);
          this._handleLogonResult(msg.logon_result, finish);
          return;
        }
        this._handleServerMsg(msg);
      });

      ws.on('close', () => {
        clearTimeout(logonTimer);
        clearInterval(this.pingTimer);
        finish(new Error('CQG socket closed before logon completed'));
        this._onSocketClosed();
      });

      ws.on('error', (err) => {
        clearTimeout(logonTimer);
        this.emit('log', { level: 'warn', message: `CQG socket error: ${err.message}` });
        finish(err);
      });
    });
  }

  _handleLogonResult(result, finish) {
    const code = result.result_code;

    if (code === LOGON_RESULT.REDIRECTED && result.redirect_url) {
      // CQG load-balances by telling you which gateway to actually use.
      if (this.redirectHops >= 3) return finish(new Error('CQG redirected too many times'));
      this.redirectHops += 1;
      const target = result.redirect_url;
      this.emit('log', { level: 'info', message: `CQG redirecting to ${target}` });
      try { this.ws.removeAllListeners(); this.ws.close(); } catch (_) {}
      this._openAndLogon(target).then(() => finish(), finish);
      return;
    }

    if (code !== LOGON_RESULT.SUCCESS) {
      const reasons = {
        [LOGON_RESULT.FAILURE]: 'bad username/password or client_app_id not authorized',
        [LOGON_RESULT.NO_ONETIME_PASSWORD]: 'account requires a one-time password',
        [LOGON_RESULT.PASSWORD_EXPIRED]: 'password expired — reset it in CQG first',
        [LOGON_RESULT.CONCURRENT_SESSION]: 'another session is already logged in',
        [LOGON_RESULT.ACCESS_TOKEN_EXPIRED]: 'access token expired',
      };
      const detail = result.text_message || reasons[code] || `result_code ${code}`;
      return finish(new Error(`CQG logon failed: ${detail}`));
    }

    this.sessionToken = result.session_token;
    this.userId = result.user_id;
    this._startPing(result.inactivity_timeout);
    this.reconnectDelay = 1000;
    this.emit('log', { level: 'info', message: `CQG logged on (user ${result.user_id})` });
    finish();
  }

  _startPing(inactivityTimeoutSec) {
    clearInterval(this.pingTimer);
    // Stay comfortably inside the server's inactivity window.
    const everyMs = Math.max(10_000, Math.min(30_000, ((inactivityTimeoutSec || 60) * 1000) / 2));
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this._send({ ping: { ping_utc_time: Date.now() } });
      }
    }, everyMs);
    if (this.pingTimer.unref) this.pingTimer.unref();
  }

  _onSocketClosed() {
    if (this.closed) return;
    this._setState('connecting', 'CQG reconnecting');
    setTimeout(async () => {
      if (this.closed) return;
      try {
        await this._openAndLogon(this.gateway);
        await this._loadAccounts();
        await this._subscribeTrades();
        this._setState('connected');
      } catch (err) {
        this._setState('error', err.message);
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60_000);
        this._onSocketClosed();
      }
    }, this.reconnectDelay);
  }

  // ------------------------------------------------------------- messaging

  _send(payload) {
    const err = this.ClientMsg.verify(payload);
    if (err) throw new Error(`CQG message invalid: ${err}`);
    const buf = this.ClientMsg.encode(this.ClientMsg.create(payload)).finish();
    this.ws.send(buf);
  }

  /** Fire an InformationRequest and wait for its (possibly multi-part) report. */
  _information(request, timeoutMs = 20_000) {
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CQG request timed out'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, parts: [] });
      try {
        this._send({ information_requests: [{ id, ...request }] });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** Fire an OrderRequest and wait for the server's ack or reject. */
  _orderRequest(request, timeoutMs = 20_000) {
    const requestId = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('CQG order request timed out'));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer, parts: [] });
      try {
        this._send({ order_requests: [{ request_id: requestId, is_automated: true, ...request }] });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(err);
      }
    });
  }

  _settle(id, err, value) {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    err ? p.reject(err) : p.resolve(value);
  }

  _handleServerMsg(msg) {
    if (msg.ping) {
      this._send({ pong: { token: msg.ping.token, ping_utc_time: num(msg.ping.ping_utc_time), pong_utc_time: Date.now() } });
    }

    for (const um of msg.user_messages || []) {
      const level = um.message_type === 1 ? 'error' : um.message_type === 2 ? 'warn' : 'info';
      this.emit('log', { level, message: `CQG: ${um.subject ? um.subject + ' — ' : ''}${um.text}` });
    }

    if (msg.logged_off) {
      const reason = msg.logged_off.text_message || `reason ${msg.logged_off.logoff_reason}`;
      this.emit('log', { level: 'warn', message: `CQG logged us off: ${reason}` });
    }

    for (const report of msg.information_reports || []) {
      this._handleInformationReport(report);
    }

    for (const ack of msg.order_request_acks || []) {
      this._settle(ack.request_id, null, { ok: true });
    }

    for (const rej of msg.order_request_rejects || []) {
      const detail = rej.text_message || textOf(rej.details) || `reject code ${rej.reject_code}`;
      this._settle(rej.request_id, new Error(detail));
    }

    for (const st of msg.trade_subscription_statuses || []) {
      if (st.status_code !== 0 && st.status_code !== 1) {
        this.emit('log', {
          level: 'warn',
          message: `CQG trade subscription ${st.id} status ${st.status_code}: ${st.text_message || textOf(st.details)}`,
        });
      }
    }

    for (const gf of msg.go_flat_statuses || []) {
      if (gf.status_code !== 0) {
        this.emit('log', {
          level: 'warn',
          message: `CQG go-flat on account ${gf.account_id} status ${gf.status_code}: ${textOf(gf.details)}`,
        });
      }
    }

    for (const os of msg.order_statuses || []) this._handleOrderStatus(os);
    for (const ps of msg.position_statuses || []) this._handlePositionStatus(ps);
  }

  _handleInformationReport(report) {
    const p = this.pending.get(report.id);
    if (!p) return; // unsolicited subscription update we don't track

    if (report.status_code >= 100) {
      this._settle(report.id, new Error(report.text_message || `CQG request failed (${report.status_code})`));
      return;
    }

    p.parts.push(report);
    if (report.is_report_complete !== false) {
      this._settle(report.id, null, p.parts);
    }
  }

  _cacheContract(meta) {
    if (!meta || meta.contract_id == null) return;
    const existing = this.contractsById.get(meta.contract_id) || {};
    const merged = { ...existing, ...meta };
    this.contractsById.set(meta.contract_id, merged);
    if (merged.contract_symbol) this.contractsBySymbol.set(merged.contract_symbol, merged);
  }

  _symbolFor(contractId) {
    const meta = this.contractsById.get(contractId);
    return meta?.contract_symbol || `#${contractId}`;
  }

  // ----------------------------------------------------------- discovery

  async _loadAccounts() {
    const parts = await this._information({ accounts_request: {} });
    const accounts = [];
    for (const part of parts) {
      for (const brokerage of part.accounts_report?.brokerages || []) {
        const isDemo = brokerage.type === 2 || brokerage.type === 3;
        for (const series of brokerage.sales_series || []) {
          for (const acct of series.accounts || []) {
            if (acct.is_unauthorized) continue;
            accounts.push({
              id: acct.account_id,
              name: acct.name || acct.brokerage_account_number || `CQG ${acct.account_id}`,
              live: !isDemo && this.opts.env === 'live',
              viewOnly: !!acct.is_view_only,
            });
          }
        }
      }
    }
    this.accounts = accounts;
    return accounts;
  }

  async _subscribeTrades() {
    const accountIds = this.accounts.filter((a) => !a.viewOnly).map((a) => a.id);
    if (accountIds.length === 0) return;
    this.tradeSubscriptionId = this.nextRequestId++;
    this._send({
      trade_subscriptions: [{
        id: this.tradeSubscriptionId,
        subscription_scopes: [SUBSCRIPTION_SCOPE.ORDERS, SUBSCRIPTION_SCOPE.POSITIONS],
        account_ids: accountIds,
        subscribe: true,
      }],
    });
  }

  async listAccounts() {
    if (!this.accounts.length) await this._loadAccounts();
    return this.accounts.map((a) => ({ id: a.id, name: a.name, live: a.live }));
  }

  /** Resolve a CQG symbol (e.g. F.US.MNQU26) to its contract metadata. */
  async _resolveContract(symbol) {
    const cached = this.contractsBySymbol.get(symbol);
    if (cached) return cached;

    const parts = await this._information({ symbol_resolution_request: { symbol } });
    const meta = parts.map((p) => p.symbol_resolution_report?.contract_metadata).find(Boolean);
    if (!meta) throw new Error(`CQG could not resolve symbol '${symbol}'`);
    this._cacheContract(meta);
    return this.contractsById.get(meta.contract_id);
  }

  _scalePrice(meta, price) {
    const scale = meta.correct_price_scale || 0.01;
    return Math.round(Number(price) / scale);
  }

  // -------------------------------------------------------------- trading

  async placeOrder(accountId, order) {
    try {
      const meta = await this._resolveContract(order.symbol);
      const clOrderId = `lc-${crypto.randomUUID().slice(0, 18)}`;

      const cqgOrder = {
        account_id: Number(accountId),
        contract_id: meta.contract_id,
        cl_order_id: clOrderId,
        order_type: ORDER_TYPE[order.orderType] || ORDER_TYPE.Market,
        duration: DURATION_DAY,
        side: SIDE[order.action] || SIDE.Buy,
        qty: numberToDecimal(order.qty),
        when_utc_timestamp: nowTimestamp(),
      };
      if (order.price != null && order.price !== '') {
        cqgOrder.scaled_limit_price = this._scalePrice(meta, order.price);
      }
      if (order.stopPrice != null && order.stopPrice !== '') {
        cqgOrder.scaled_stop_price = this._scalePrice(meta, order.stopPrice);
      }

      await this._orderRequest({ new_order: { order: cqgOrder } });
      return { ok: true, orderId: clOrderId };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async cancelAllOrders(accountId) {
    const before = [...this.workingOrders.values()].filter((a) => a === Number(accountId)).length;
    await this._orderRequest({
      cancel_all_orders: {
        account_order_filters: [{ account_id: Number(accountId), mine: true }],
        when_utc_timestamp: nowTimestamp(),
      },
    });
    return { canceled: before, of: before };
  }

  async flatten(accountId) {
    // GoFlat cancels working orders and market-outs open positions in one call.
    const open = this._openContractsFor(accountId).length;
    await this._orderRequest({
      go_flat: { account_ids: [Number(accountId)], when_utc_timestamp: nowTimestamp() },
    });
    return { flattened: open, of: open };
  }

  _openContractsFor(accountId) {
    const prefix = `${Number(accountId)}:`;
    return [...this.positions.entries()]
      .filter(([key, p]) => key.startsWith(prefix) && p.netPos !== 0);
  }

  async getPositions(accountId) {
    return this._openContractsFor(accountId).map(([key, p]) => ({
      accountId,
      symbol: p.symbol || this._symbolFor(Number(key.split(':')[1])),
      netPos: p.netPos,
      avgPrice: p.avgPrice,
    }));
  }

  // ------------------------------------------------------- stream handlers

  _handleOrderStatus(os) {
    for (const meta of os.contract_metadata || []) this._cacheContract(meta);

    const accountId = os.account_id || os.order?.account_id;
    const orderId = os.order?.cl_order_id || os.order_id;

    if (os.status === ORDER_STATUS_WORKING) {
      if (os.order_id) this.workingOrders.set(os.order_id, Number(accountId));
    } else if (os.order_id) {
      this.workingOrders.delete(os.order_id);
    }

    // A snapshot replays history — cache its fills so they are never mirrored.
    const isSnapshot = !!os.is_snapshot;

    for (const tx of os.transaction_statuses || []) {
      if (tx.status !== TRANSACTION_FILL && tx.status !== TRANSACTION_FILL_CORRECT) continue;
      for (const trade of tx.trades || []) {
        const tradeId = trade.trade_id || `${tx.trans_id}-${trade.contract_id}`;
        if (this.seenTrades.has(tradeId)) continue;
        this.seenTrades.add(tradeId);
        if (this.seenTrades.size > 5000) {
          this.seenTrades = new Set([...this.seenTrades].slice(-2000));
        }
        if (isSnapshot) continue;

        const meta = this.contractsById.get(trade.contract_id);
        const price = trade.price_correct
          || num(trade.scaled_price) * (meta?.correct_price_scale || 0.01);

        this.emit('fill', {
          accountId,
          fillId: `cqg-${tradeId}`,
          orderId: tx.cl_order_id || orderId,
          symbol: this._symbolFor(trade.contract_id),
          action: trade.side === SIDE.Sell ? 'Sell' : 'Buy',
          qty: decimalToNumber(trade.qty),
          price,
          timestamp: trade.trade_utc_timestamp
            ? new Date(num(trade.trade_utc_timestamp.seconds) * 1000).toISOString()
            : new Date().toISOString(),
        });
      }
    }
  }

  _handlePositionStatus(ps) {
    if (ps.contract_metadata) this._cacheContract(ps.contract_metadata);

    let netPos = 0;
    let notional = 0;
    for (const lot of ps.open_positions || []) {
      const qty = decimalToNumber(lot.qty);
      const short = lot.is_short ?? ps.is_short_open_position;
      netPos += short ? -qty : qty;
      notional += qty * (lot.price_correct || 0);
    }

    const key = `${ps.account_id}:${ps.contract_id}`;
    if (netPos === 0) {
      this.positions.delete(key);
      return;
    }
    const totalQty = (ps.open_positions || []).reduce((s, l) => s + decimalToNumber(l.qty), 0);
    this.positions.set(key, {
      netPos,
      avgPrice: totalQty ? +(notional / totalQty).toFixed(6) : null,
      symbol: this._symbolFor(ps.contract_id),
    });
  }
}

module.exports = { CqgAdapter };
