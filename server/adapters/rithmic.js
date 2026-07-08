'use strict';

const { BrokerAdapter } = require('./base');

/**
 * Rithmic adapter — plug-in point.
 *
 * Lucid Trading accounts run on Rithmic. Rithmic's order-routing API
 * (R | Protocol API / R|API+) is NOT a public REST API: it is a
 * protobuf-over-WebSocket protocol that requires
 *
 *   1. a signed Rithmic developer/market-data agreement,
 *   2. Rithmic-issued system credentials (system name, app name/version key),
 *   3. passing Rithmic's conformance test before production access.
 *
 * Request access at https://yyy3.rithmic.com/ (R | Protocol API) or via
 * Rithmic support. Once you have credentials and the .proto files, implement
 * the methods below (the copier engine only depends on this interface):
 *
 *   connect()        -> login to the Order Plant (rti.RequestLogin)
 *   listAccounts()   -> rti.RequestAccountList
 *   placeOrder()     -> rti.RequestNewOrder
 *   cancelAllOrders()-> rti.RequestCancelAllOrders
 *   flatten()        -> rti.RequestExitPosition
 *   getPositions()   -> rti.RequestShowOrders / PnL plant subscription
 *   emit('fill', …)  -> from rti.ExchangeOrderNotification (fill events)
 *
 * Until then this adapter refuses to connect with a clear message, so the
 * rest of the app keeps working. Tip: Lucid also offers accounts you can
 * route through brokers with Tradovate connectivity — those work today via
 * the Tradovate adapter.
 */
class RithmicAdapter extends BrokerAdapter {
  async connect() {
    this._setState('error', 'Rithmic R|API credentials required');
    throw new Error(
      'Rithmic support requires R|API credentials from Rithmic (signed agreement + conformance). ' +
      'See server/adapters/rithmic.js for exactly what to implement once you have them.'
    );
  }

  async disconnect() { this._setState('disconnected'); }
  async listAccounts() { return []; }
  async placeOrder() { return { ok: false, error: 'Rithmic adapter not configured' }; }
  async cancelAllOrders() { return { canceled: 0, of: 0 }; }
  async flatten() { return { flattened: 0, of: 0 }; }
  async getPositions() { return []; }
}

module.exports = { RithmicAdapter };
