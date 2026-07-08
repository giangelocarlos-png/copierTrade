# ⚡ Lucid Trade Copier

One brain, every account. A self-hosted trade copier for your Lucid Trading
(prop) accounts: connect your Tradovate / Rithmic logins and fire the same
trade on all of them **simultaneously**, from a mobile-friendly web app you
can add to your phone's home screen.

## What it does

- **Brain mode** — place an order once from the Trade tab and it fans out in
  parallel to every enabled account, scaled by each account's multiplier.
- **Leader mirroring** — optionally star (★) one account as the leader. Trade
  it from your normal platform; the copier watches its fills in real time and
  replicates them to every other enabled account. Fills produced by the
  copier's own orders are never re-copied (no feedback loops).
- **Risk controls** — global trading on/off, max qty per master order, max qty
  per account after multiplier, live-order confirmation, and a one-tap
  **FLATTEN ALL** kill switch (cancels working orders + market-outs every
  position on every enabled account).
- **Mobile PWA** — dark, thumb-friendly interface with big BUY/SELL buttons,
  bottom-tab navigation, and a web-app manifest so you can install it via
  *Share → Add to Home Screen* (iOS) or *Install app* (Android).
- **Encrypted credential storage** — broker passwords are AES-256-GCM
  encrypted at rest (`data/config.json`), keyed by `COPIER_SECRET`.
- **Simulator broker** — a built-in fake broker with two accounts and instant
  fills so you can rehearse the whole workflow with zero risk.

## Quick start

```bash
npm install
cp .env.example .env      # set UI_PASSCODE (and Tradovate cid/secret)
npm start                 # http://localhost:8420
```

Open the app, unlock with your passcode, go to **Accounts**, and add a
**Simulator** connection first — place a trade on the Trade tab and watch it
copy to both sim accounts in the Activity tab.

### Using it from your phone

The server runs on your PC/VPS; your phone just opens the web page.

- Same Wi-Fi: browse to `http://<your-pc-ip>:8420`.
- Anywhere: put it behind a [Tailscale](https://tailscale.com) tailnet or an
  HTTPS reverse proxy. **Don't port-forward it raw to the internet** — it's a
  trading control panel; treat it like one. HTTPS is also required for the
  full PWA install experience.

## Connecting real accounts

### Tradovate

1. In Tradovate's web trader: **Application Settings → API Access** → create
   an API key. That gives you a `cid` and `secret`.
2. Put them in `.env` (`TRADOVATE_CID`, `TRADOVATE_SECRET`) or enter them per
   connection in the UI.
3. Add a connection on the Accounts tab with your Tradovate username/password.
   Every sub-account under the login is discovered automatically — toggle each
   one on/off and set its size multiplier.
4. **Start on the `demo` environment** and verify fills before switching a
   connection to `live`.

Note: Tradovate requires a funded account (or their API add-on) for API
access, and order symbols are full contract names (e.g. `MNQU6`, not `MNQ`).

### Rithmic (many Lucid accounts)

Rithmic order routing is **not** a public REST API — it's their R|API /
R Protocol (protobuf over WebSocket) and requires a signed developer
agreement, Rithmic-issued system credentials, and a conformance test. The
adapter interface is ready at `server/adapters/rithmic.js` with a method-by-
method map of which Rithmic requests implement each function; once Rithmic
grants you API access, that one file is all you need to fill in. Until then,
Lucid accounts that can be routed through Tradovate-connected brokers work
today via the Tradovate adapter.

## Architecture

```
public/                 mobile-first PWA (vanilla JS, no build step)
server/index.js         Express + WebSocket server, passcode auth
server/copier.js        the "brain": fan-out, leader mirroring, risk checks
server/store.js         config persistence, AES-256-GCM credential encryption
server/adapters/
  base.js               BrokerAdapter contract (connect / placeOrder / flatten / 'fill' events)
  tradovate.js          full Tradovate REST + user-sync WebSocket implementation
  rithmic.js            documented plug-in point for Rithmic R|API
  sim.js                fake broker for safe end-to-end testing
```

The engine only talks to the `BrokerAdapter` interface, so adding another
broker (NinjaTrader, ProjectX, etc.) is one new file in `server/adapters/`.

## API (for automation)

All endpoints need `Authorization: Bearer <token>` from `POST /api/login`.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/order` | `{symbol, action, qty, orderType, price?, stopPrice?}` → fan out |
| POST | `/api/flatten` | kill switch |
| GET | `/api/state` | connections, risk, activity |
| GET | `/api/positions` | open positions across accounts |
| POST | `/api/connections` | add a broker connection |
| PATCH | `/api/connections/:id/accounts/:acctId` | `{enabled, multiplier, leader}` |
| PATCH | `/api/risk` | risk settings |

## Disclaimers

- Copied orders are separate orders per account: fills can differ slightly in
  price and, in fast markets, in quantity. Always verify with **demo** first.
- Check your prop firm's rules on trade copiers across accounts — Lucid
  permits copying between your own accounts at the time of writing, but rules
  change; confirm limits (e.g. max copied accounts) yourself.
- This software places real orders. Use at your own risk.
