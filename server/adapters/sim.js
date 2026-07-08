'use strict';

const { BrokerAdapter } = require('./base');

let simCounter = 0;

/**
 * Simulator adapter — two fake accounts with instant fills.
 * Lets you exercise the whole copier (fan-out, mirroring, flatten, activity
 * log, mobile UI) without touching a real broker.
 */
class SimAdapter extends BrokerAdapter {
  constructor(opts) {
    super(opts);
    const n = ++simCounter;
    this.accounts = [
      { id: `sim${n}-A`, name: `SIM-${n}A`, live: false },
      { id: `sim${n}-B`, name: `SIM-${n}B`, live: false },
    ];
    this.positions = new Map(); // accountId -> Map(symbol -> {netPos, avgPrice})
    this.fillSeq = 0;
  }

  async connect() {
    this._setState('connecting');
    await new Promise((r) => setTimeout(r, 150));
    this._setState('connected');
  }

  async disconnect() { this._setState('disconnected'); }

  async listAccounts() { return this.accounts; }

  _book(accountId) {
    if (!this.positions.has(accountId)) this.positions.set(accountId, new Map());
    return this.positions.get(accountId);
  }

  _fakePrice(symbol) {
    const base = { MNQ: 21500, NQ: 21500, MES: 6100, ES: 6100, MGC: 3350, GC: 3350, CL: 68, MCL: 68 };
    const root = Object.keys(base).find((k) => symbol.toUpperCase().startsWith(k));
    const p = root ? base[root] : 100;
    return +(p * (1 + (Math.random() - 0.5) * 0.0004)).toFixed(2);
  }

  async placeOrder(accountId, order) {
    const orderId = `simord-${Date.now()}-${++this.fillSeq}`;
    const price = order.orderType === 'Limit' && order.price ? Number(order.price) : this._fakePrice(order.symbol);
    const book = this._book(accountId);
    const pos = book.get(order.symbol) || { netPos: 0, avgPrice: 0 };
    const signed = order.action === 'Buy' ? order.qty : -order.qty;
    pos.netPos += signed;
    pos.avgPrice = price;
    if (pos.netPos === 0) book.delete(order.symbol); else book.set(order.symbol, pos);

    setTimeout(() => {
      this.emit('fill', {
        accountId,
        fillId: `simfill-${Date.now()}-${this.fillSeq}`,
        orderId,
        symbol: order.symbol,
        action: order.action,
        qty: order.qty,
        price,
        timestamp: new Date().toISOString(),
      });
    }, 120);
    return { ok: true, orderId };
  }

  async cancelAllOrders() { return { canceled: 0, of: 0 }; }

  async flatten(accountId) {
    const book = this._book(accountId);
    let n = 0;
    for (const [symbol, pos] of [...book.entries()]) {
      await this.placeOrder(accountId, {
        symbol,
        action: pos.netPos > 0 ? 'Sell' : 'Buy',
        qty: Math.abs(pos.netPos),
        orderType: 'Market',
      });
      n++;
    }
    return { flattened: n, of: n };
  }

  async getPositions(accountId) {
    const book = this._book(accountId);
    return [...book.entries()].map(([symbol, p]) => ({ accountId, symbol, netPos: p.netPos, avgPrice: p.avgPrice }));
  }
}

module.exports = { SimAdapter };
