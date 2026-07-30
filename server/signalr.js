'use strict';

const { EventEmitter } = require('events');
const WebSocket = require('ws');

/**
 * Minimal ASP.NET Core SignalR client (JSON protocol, WebSocket transport).
 *
 * ProjectX-based prop firms push fills over SignalR hubs. The official
 * @microsoft/signalr package drags in a browser-oriented dependency tree for
 * what is, over a raw WebSocket, a very small protocol:
 *
 *   - every frame is JSON terminated by the record separator 0x1E
 *   - first frame out is the handshake {"protocol":"json","version":1}
 *   - server replies {} on success, {"error": "..."} on failure
 *   - type 1 = invocation, 3 = completion, 6 = ping, 7 = close
 *
 * We connect straight to the hub with `?access_token=`, which is what
 * skipNegotiation does in the browser client, so there is no negotiate POST.
 *
 * Events: 'open', 'close', 'error', 'message' ({target, args}), and one named
 * event per hub target (e.g. 'GatewayUserTrade').
 */

const RS = '\x1e';

const MSG = {
  INVOCATION: 1,
  STREAM_ITEM: 2,
  COMPLETION: 3,
  STREAM_INVOCATION: 4,
  CANCEL_INVOCATION: 5,
  PING: 6,
  CLOSE: 7,
};

class SignalRClient extends EventEmitter {
  /**
   * @param {string} hubUrl  e.g. https://rtc.topstepx.com/hubs/user
   * @param {() => string} tokenProvider  returns the current JWT
   */
  constructor(hubUrl, tokenProvider) {
    super();
    this.hubUrl = hubUrl;
    this.tokenProvider = tokenProvider;
    this.ws = null;
    this.closed = false;
    this.handshakeDone = false;
    this.pingTimer = null;
    this.reconnectDelay = 1000;
    this.onReconnected = null; // set by the owner to re-issue subscriptions
  }

  _wsUrl() {
    const url = new URL(this.hubUrl);
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
    url.searchParams.set('access_token', this.tokenProvider());
    return url.toString();
  }

  connect() {
    this.closed = false;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        err ? reject(err) : resolve();
      };

      const ws = new WebSocket(this._wsUrl(), { handshakeTimeout: 20_000 });
      this.ws = ws;
      this.handshakeDone = false;

      const timer = setTimeout(() => finish(new Error('SignalR handshake timed out')), 25_000);

      ws.on('open', () => {
        ws.send(JSON.stringify({ protocol: 'json', version: 1 }) + RS);
      });

      ws.on('message', (raw) => {
        for (const frame of String(raw).split(RS)) {
          if (!frame) continue;
          let msg;
          try { msg = JSON.parse(frame); } catch (_) { continue; }

          if (!this.handshakeDone) {
            clearTimeout(timer);
            if (msg.error) return finish(new Error(`SignalR handshake rejected: ${msg.error}`));
            this.handshakeDone = true;
            this._startPing();
            this.reconnectDelay = 1000;
            this.emit('open');
            finish();
            continue;
          }

          this._handle(msg);
        }
      });

      ws.on('close', () => {
        clearTimeout(timer);
        clearInterval(this.pingTimer);
        finish(new Error('SignalR socket closed during handshake'));
        this.emit('close');
        this._scheduleReconnect();
      });

      ws.on('error', (err) => {
        clearTimeout(timer);
        this.emit('error', err);
        finish(err);
      });
    });
  }

  _handle(msg) {
    switch (msg.type) {
      case MSG.PING:
        return;
      case MSG.CLOSE:
        this.emit('error', new Error(msg.error || 'server closed the hub connection'));
        return;
      case MSG.INVOCATION:
        this.emit('message', { target: msg.target, args: msg.arguments || [] });
        this.emit(msg.target, msg.arguments || []);
        return;
      default:
        return; // completions/stream items aren't used by these hubs
    }
  }

  _startPing() {
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: MSG.PING }) + RS);
      }
    }, 15_000);
    if (this.pingTimer.unref) this.pingTimer.unref();
  }

  _scheduleReconnect() {
    if (this.closed) return;
    setTimeout(async () => {
      if (this.closed) return;
      try {
        await this.connect();
        if (this.onReconnected) await this.onReconnected();
      } catch (_) {
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60_000);
        this._scheduleReconnect();
      }
    }, this.reconnectDelay);
  }

  /** Fire-and-forget hub method call. */
  invoke(target, ...args) {
    if (this.ws?.readyState !== WebSocket.OPEN || !this.handshakeDone) {
      throw new Error('SignalR not connected');
    }
    this.ws.send(JSON.stringify({ type: MSG.INVOCATION, target, arguments: args }) + RS);
  }

  close() {
    this.closed = true;
    clearInterval(this.pingTimer);
    if (this.ws) { try { this.ws.close(); } catch (_) {} this.ws = null; }
  }
}

module.exports = { SignalRClient };
