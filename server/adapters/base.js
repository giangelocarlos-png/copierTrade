'use strict';

const { EventEmitter } = require('events');

/**
 * BrokerAdapter — the contract every broker plug-in implements.
 *
 * Lifecycle:  connect() -> listAccounts() -> placeOrder()/flatten()/... -> disconnect()
 *
 * Events emitted:
 *   'status'  {state: 'connecting'|'connected'|'disconnected'|'error', detail?}
 *   'fill'    {accountId, fillId, orderId, symbol, action: 'Buy'|'Sell', qty, price, timestamp}
 *   'log'     {level, message}
 */
class BrokerAdapter extends EventEmitter {
  /**
   * @param {object} opts { env: 'demo'|'live', credentials: {...}, label }
   */
  constructor(opts) {
    super();
    this.opts = opts;
    this.state = 'disconnected';
  }

  _setState(state, detail) {
    this.state = state;
    this.emit('status', { state, detail });
  }

  /** Establish session with the broker. Must resolve once orders can be placed. */
  async connect() { throw new Error('not implemented'); }

  async disconnect() { throw new Error('not implemented'); }

  /** @returns {Promise<Array<{id:string|number, name:string, live:boolean}>>} */
  async listAccounts() { throw new Error('not implemented'); }

  /**
   * @param {string|number} accountId
   * @param {object} order {symbol, action:'Buy'|'Sell', qty, orderType:'Market'|'Limit'|'Stop'|'StopLimit', price?, stopPrice?}
   * @returns {Promise<{ok:boolean, orderId?, error?}>}
   */
  async placeOrder(accountId, order) { throw new Error('not implemented'); }

  /** Cancel all working orders on the account. */
  async cancelAllOrders(accountId) { throw new Error('not implemented'); }

  /** Market-out every open position on the account. */
  async flatten(accountId) { throw new Error('not implemented'); }

  /** @returns {Promise<Array<{accountId, symbol, netPos, avgPrice}>>} */
  async getPositions(accountId) { throw new Error('not implemented'); }
}

module.exports = { BrokerAdapter };
