# ⚡ Lucid Trade Copier

One brain, every account. A self-hosted trade copier for your prop accounts:
link your Lucid Trading **CQG** logins alongside Tradovate and ProjectX-powered
firms, and fire the same trade on all of them **simultaneously** from a
mobile-friendly web app you can add to your phone's home screen.

Same idea as Tradesyncer or Tradovex — except you run it, you hold the
credentials, and there's no monthly fee or per-account limit.

## What it does

- **Brain mode** — place an order once from the Trade tab and it fans out in
  parallel to every enabled account, scaled by each account's multiplier.
- **Leader mirroring** — optionally star (★) one account as the leader. Trade
  it from your normal platform; the copier watches its fills in real time and
  replicates them to every other enabled account. Fills produced by the
  copier's own orders are never re-copied (no feedback loops).
- **Cross-platform symbol translation** — you type `MNQU6` once; the copier
  sends `F.US.MNQU26` to CQG, `MNQU6` to Tradovate and `CON.F.US.MNQ.U26` to
  ProjectX. Every mapping is editable from the Symbols tab.
- **Alert webhook** — point TradingView (or any bot) at your private webhook
  URL and let alerts drive the brain. Accepts JSON or one-liners like
  `BUY 2 MNQU6` / `FLATTEN`.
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
cp .env.example .env      # set UI_PASSCODE (and your broker keys)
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

### CQG — Lucid Trading and most CQG-routed prop firms

The adapter speaks CQG's Web API directly: Protocol Buffers over a secure
WebSocket, the same interface CQG's own desktop and web front-ends use. Logon,
account discovery, symbol resolution, order entry, cancel-all and go-flat are
all implemented, and fills stream back live for leader mirroring.

You need three things:

1. **Your CQG username and password** — the same ones you use to trade.
2. **A `client_app_id`** — CQG issues this when API access is enabled on your
   login. Ask Lucid (or whichever FCM/prop firm holds the account) to have CQG
   turn on Web API access; they'll give you the id. Put it in `.env` as
   `CQG_CLIENT_APP_ID` or type it on the connection.
3. **The right gateway.** Defaults are `wss://demo.cqg.com:443` for demo and
   `wss://api.cqg.com:443` for live. If your firm routes through a dedicated
   gateway, enter it in the Gateway URL field (or `CQG_GATEWAY`). CQG may also
   redirect you to a different gateway at logon — the adapter follows that
   automatically.

Every account visible to the login is discovered, so a firm giving you ten
evaluation accounts shows all ten, each with its own on/off switch and
multiplier.

### ProjectX — TopstepX and friends

TopstepX, The Futures Desk, Alpha Futures, Blusky, TickTickTrader and other
ProjectX-powered firms all expose the same gateway API, so one adapter covers
them. Enter the **firm slug** (`topstepx`, `thefuturesdesk`, …), your username,
and an **API key** from that firm's dashboard. Hostnames are derived as
`api.<slug>.projectx.com`; override them with the Custom API URL field if your
firm differs. Fills arrive over the firm's SignalR user hub.

### Tradovate

1. In Tradovate's web trader: **Application Settings → API Access** → create
   an API key. That gives you a `cid` and `secret`.
2. Put them in `.env` (`TRADOVATE_CID`, `TRADOVATE_SECRET`) or enter them per
   connection in the UI.
3. Add a connection with your Tradovate username/password. Every sub-account
   under the login is discovered automatically.

Note: Tradovate requires a funded account (or their API add-on) for API access.

### Rithmic

Rithmic order routing is **not** a public API — it's their R|API / R Protocol
and requires a signed developer agreement, Rithmic-issued system credentials,
and a conformance test. `server/adapters/rithmic.js` documents which Rithmic
request implements each interface method, so that one file is all you need to
fill in once Rithmic grants access.

**Start every connection on `demo` and verify fills before switching to
`live`.**

## Symbols across platforms

Different platforms spell the same contract differently, which is the usual
reason a naive copier fires on some accounts and errors on others:

| You type | CQG | Tradovate | ProjectX |
|---|---|---|---|
| `MNQU6` | `F.US.MNQU26` | `MNQU6` | `CON.F.US.MNQ.U26` |
| `ESU6` | `F.US.EPU26` | `ESU6` | `CON.F.US.EP.U26` |

The **Symbols** tab shows the built-in table and lets you override any cell —
useful for products whose CQG root you know differs from the default (blank
restores the default). Unknown roots pass through unchanged rather than
failing. If an order is rejected on one platform only, that tab is the first
place to look.

A one-digit year (`U6`) resolves to the nearest contract year that isn't in the
past; write `U26` if you want to be explicit.

## Driving it from TradingView

Enable **Accept webhook alerts** on the Risk tab and copy the URL shown. In a
TradingView alert, paste it as the webhook URL and put either JSON or a
one-liner in the message body:

```
BUY 2 MNQU6
SELL 1 ESU6 LIMIT 6100.25
FLATTEN
```
```json
{"action": "buy", "symbol": "MNQU6", "qty": 2}
```

`action` also accepts `long`/`short`/`close`, and `symbol` may be spelled
`ticker`. Webhook orders go through exactly the same risk checks as the
buttons, so the kill switch and size caps still apply.

The secret in the URL *is* the credential — TradingView can't send an
authorization header. Serve it over HTTPS only, and use **Rotate secret** if it
ever leaks.

## Architecture

```
public/                 mobile-first PWA (vanilla JS, no build step)
server/index.js         Express + WebSocket server, passcode auth, webhook
server/copier.js        the "brain": fan-out, leader mirroring, risk checks
server/symbols.js       canonical <-> per-broker symbol translation
server/signalr.js       minimal SignalR client (JSON protocol over WebSocket)
server/store.js         config persistence, AES-256-GCM credential encryption
server/adapters/
  base.js               BrokerAdapter contract (connect / placeOrder / flatten / 'fill' events)
  cqg.js + cqg.proto    CQG Web API over protobuf/WebSocket
  projectx.js           ProjectX gateway REST + SignalR (TopstepX et al.)
  tradovate.js          Tradovate REST + user-sync WebSocket
  rithmic.js            documented plug-in point for Rithmic R|API
  sim.js                fake broker for safe end-to-end testing
```

The engine only talks to the `BrokerAdapter` interface, so adding another
platform is one new file in `server/adapters/` plus a row in `ADAPTERS`.

`cqg.proto` is a hand-written, wire-compatible subset of CQG's published
protocol — only the messages a copier needs, with CQG's exact field numbers.

## API (for automation)

All endpoints except the webhook need `Authorization: Bearer <token>` from
`POST /api/login`.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/order` | `{symbol, action, qty, orderType, price?, stopPrice?}` → fan out |
| POST | `/api/flatten` | kill switch |
| GET | `/api/state` | connections, risk, symbols, activity |
| GET | `/api/positions` | open positions across accounts |
| POST | `/api/connections` | add a broker connection |
| PATCH | `/api/connections/:id/accounts/:acctId` | `{enabled, multiplier, leader}` |
| PATCH | `/api/risk` | risk settings |
| GET/PATCH | `/api/symbols` | symbol map; `{root, broker, native}` to override |
| GET/PATCH | `/api/webhook` | `{enabled}` / `{rotate: true}` |
| POST | `/api/hook/:secret` | inbound alerts (no bearer token) |

## Disclaimers

- Copied orders are separate orders per account: fills can differ slightly in
  price and, in fast markets, in quantity. Always verify with **demo** first.
- Check your prop firm's rules on trade copiers across accounts. Lucid permits
  copying between your own accounts at the time of writing, and most firms cap
  how many accounts you may copy into or require identical sizing — rules
  change, so confirm yours yourself.
- This software places real orders. Use at your own risk.
