'use strict';

/* Lucid Copier — mobile-first client */

const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('lc_token') || '';
let state = { connections: [], risk: {}, activity: [] };
let ws = null;

// ---------- api ----------

async function api(method, path, body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') { showLogin(); throw new Error('session expired'); }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---------- login ----------

function showLogin() {
  token = '';
  sessionStorage.removeItem('lc_token');
  $('login').classList.remove('hidden');
  $('app').classList.add('hidden');
}

async function login() {
  $('loginErr').textContent = '';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: $('passcode').value }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'login failed');
    token = data.token;
    sessionStorage.setItem('lc_token', token);
    enterApp();
  } catch (err) {
    $('loginErr').textContent = err.message;
  }
}

async function enterApp() {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  await refreshState();
  openSocket();
  loadPositions();
  loadSymbols().catch(() => {});
  loadWebhook().catch(() => {});
}

// ---------- live updates ----------

function openSocket() {
  if (ws) { try { ws.close(); } catch (_) {} }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?token=${token}`);
  ws.onmessage = (ev) => {
    const { type, data } = JSON.parse(ev.data);
    if (type === 'state') { state = data; renderAll(); }
    if (type === 'activity') { state.activity.unshift(data); renderActivity(); }
  };
  ws.onclose = () => { if (token) setTimeout(openSocket, 2500); };
}

async function refreshState() {
  state = await api('GET', '/state');
  renderAll();
}

// ---------- render ----------

function renderAll() { renderBadge(); renderConnections(); renderActivity(); renderRisk(); }

function enabledCount() {
  let n = 0;
  for (const c of state.connections) {
    if (c.state !== 'connected') continue;
    n += (c.accounts || []).filter((a) => a.enabled).length;
  }
  return n;
}

function renderBadge() {
  const n = enabledCount();
  const b = $('connBadge');
  b.textContent = `${n} account${n === 1 ? '' : 's'} armed`;
  b.classList.toggle('on', n > 0);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderConnections() {
  const root = $('connections');
  if (!state.connections.length) {
    root.innerHTML = '<div class="card"><p class="muted">No connections yet. Add one below — try the Simulator first to see the copier in action.</p></div>';
    return;
  }
  root.innerHTML = state.connections.map((c) => `
    <div class="card conn-card" data-conn="${esc(c.id)}">
      <div class="conn-title">
        <span class="dot ${esc(c.state)}"></span>
        <b>${esc(c.label)}</b>
        <span class="muted">· ${esc(c.broker)} · ${esc(c.env)}</span>
      </div>
      ${(c.accounts || []).map((a) => `
        <div class="acct-row" data-acct="${esc(a.id)}">
          <button class="star ${a.leader ? 'on' : ''}" data-act="leader" title="leader">★</button>
          <div class="name">${esc(a.name)} ${a.live ? '<span class="tag-live">LIVE</span>' : ''}
            <small>×${esc(a.multiplier)}</small>
          </div>
          <input class="mult" data-act="mult" type="number" inputmode="decimal" step="0.5" min="0" value="${esc(a.multiplier)}" />
          <label class="switch"><input data-act="enabled" type="checkbox" ${a.enabled ? 'checked' : ''} /><i></i></label>
        </div>`).join('')}
      <div class="conn-actions">
        ${c.state === 'connected'
          ? '<button class="btn ghost sm" data-act="disconnect">Disconnect</button>'
          : '<button class="btn ghost sm" data-act="connect">Reconnect</button>'}
        <button class="btn ghost sm" data-act="remove">Remove</button>
      </div>
    </div>`).join('');
}

$('connections').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const connId = btn.closest('[data-conn]').dataset.conn;
  const acctId = btn.closest('[data-acct]')?.dataset.acct;
  try {
    if (act === 'leader') {
      const isOn = btn.classList.contains('on');
      await api('PATCH', `/connections/${connId}/accounts/${encodeURIComponent(acctId)}`, { leader: !isOn });
    }
    if (act === 'connect') await api('POST', `/connections/${connId}/connect`);
    if (act === 'disconnect') await api('POST', `/connections/${connId}/disconnect`);
    if (act === 'remove' && confirm('Remove this connection?')) await api('DELETE', `/connections/${connId}`);
  } catch (err) { alert(err.message); }
});

$('connections').addEventListener('change', async (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const connId = el.closest('[data-conn]').dataset.conn;
  const acctId = el.closest('[data-acct]')?.dataset.acct;
  try {
    if (el.dataset.act === 'enabled') {
      await api('PATCH', `/connections/${connId}/accounts/${encodeURIComponent(acctId)}`, { enabled: el.checked });
    }
    if (el.dataset.act === 'mult') {
      await api('PATCH', `/connections/${connId}/accounts/${encodeURIComponent(acctId)}`, { multiplier: el.value });
    }
  } catch (err) { alert(err.message); }
});

function renderActivity() {
  const root = $('activity');
  if (!state.activity.length) { root.innerHTML = '<p class="muted">Nothing yet.</p>'; return; }
  root.innerHTML = state.activity.slice(0, 80).map((a) => {
    const results = (a.results || []).map((r) => {
      const status = r.skipped ? '⏭' : r.ok ? '✅' : '❌';
      const detail = r.error ? ` — ${esc(r.error)}` : r.qty ? ` — ${r.qty} filled to order` : '';
      return `<div class="sub">${status} ${esc(r.conn)} / ${esc(r.account)}${detail}</div>`;
    }).join('');
    const cls = a.type === 'error' ? 'bad' : (a.results && a.results.every((r) => r.ok || r.skipped)) ? 'ok' : '';
    return `<div class="item ${cls}">
      <div>${esc(a.message)}</div>
      <div class="sub">${new Date(a.ts).toLocaleTimeString()}</div>
      ${results}
    </div>`;
  }).join('');
}

function renderRisk() {
  const r = state.risk || {};
  $('rTrading').checked = !!r.tradingEnabled;
  $('rMaxOrder').value = r.maxOrderQty ?? '';
  $('rMaxAccount').value = r.maxAccountQty ?? '';
  $('rConfirm').checked = !!r.confirmLive;
}

// ---------- trade tab ----------

function currentOrder(action) {
  return {
    symbol: $('symbol').value.trim().toUpperCase(),
    action,
    qty: Number($('qty').value),
    orderType: $('orderType').value,
    price: $('price').value || undefined,
    stopPrice: $('stopPrice').value || undefined,
  };
}

function anyLiveArmed() {
  return state.connections.some((c) =>
    c.state === 'connected' && (c.accounts || []).some((a) => a.enabled && a.live));
}

async function placeOrder(action) {
  const order = currentOrder(action);
  const msg = $('tradeMsg');
  msg.className = 'msg';
  if (!order.symbol) { msg.className = 'msg bad'; msg.textContent = 'Enter a symbol first.'; return; }
  const n = enabledCount();
  const liveNote = anyLiveArmed() ? ' ⚠ LIVE accounts included!' : '';
  if (state.risk.confirmLive || anyLiveArmed()) {
    if (!confirm(`${action} ${order.qty} ${order.symbol} (${order.orderType}) on ${n} account(s)?${liveNote}`)) return;
  }
  $('buyBtn').disabled = $('sellBtn').disabled = true;
  try {
    const res = await api('POST', '/order', order);
    const ok = res.results.filter((r) => r.ok).length;
    const bad = res.results.filter((r) => r.ok === false).length;
    msg.className = bad ? 'msg bad' : 'msg ok';
    msg.textContent = `${ok}/${res.results.length} accounts accepted${bad ? ` — ${bad} failed (see Activity)` : ''}`;
    setTimeout(loadPositions, 900);
  } catch (err) {
    msg.className = 'msg bad';
    msg.textContent = err.message;
  } finally {
    $('buyBtn').disabled = $('sellBtn').disabled = false;
  }
}

$('buyBtn').onclick = () => placeOrder('Buy');
$('sellBtn').onclick = () => placeOrder('Sell');

$('flattenBtn').onclick = async () => {
  if (!confirm('Cancel all working orders and FLATTEN every enabled account?')) return;
  $('flattenBtn').disabled = true;
  try {
    await api('POST', '/flatten');
    setTimeout(loadPositions, 900);
  } catch (err) { alert(err.message); }
  finally { $('flattenBtn').disabled = false; }
};

$('orderType').onchange = () => {
  const t = $('orderType').value;
  const needLimit = t === 'Limit' || t === 'StopLimit';
  const needStop = t === 'Stop' || t === 'StopLimit';
  $('priceRow').classList.toggle('hidden', !needLimit && !needStop);
  $('limitCol').classList.toggle('hidden', !needLimit);
  $('stopCol').classList.toggle('hidden', !needStop);
};

$('qtyPlus').onclick = () => { $('qty').value = Math.max(1, Number($('qty').value) + 1); };
$('qtyMinus').onclick = () => { $('qty').value = Math.max(1, Number($('qty').value) - 1); };

$('symbolChips').addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-sym]');
  if (b) { $('symbol').value = b.dataset.sym; $('symbol').focus(); }
});

async function loadPositions() {
  try {
    const ps = await api('GET', '/positions');
    const root = $('positions');
    const open = ps.filter((p) => !p.error);
    if (!open.length) { root.innerHTML = '<p class="muted">Flat everywhere.</p>'; return; }
    root.innerHTML = open.map((p) => `
      <div class="item ${p.netPos > 0 ? 'ok' : 'bad'}">
        <div><b>${esc(p.symbol)}</b> ${p.netPos > 0 ? '+' : ''}${p.netPos} @ ${p.avgPrice ?? '—'}</div>
        <div class="sub">${esc(p.conn)} / ${esc(p.account)}</div>
      </div>`).join('');
  } catch (_) { /* not fatal */ }
}
$('refreshPos').onclick = loadPositions;

// ---------- accounts tab ----------

/**
 * What each platform needs to log in. `key` is the credential name the adapter
 * reads; `env` names the .env fallback so the hint can mention it.
 */
const BROKER_FORMS = {
  cqg: {
    hint: 'Your CQG login, plus the client_app_id CQG issues when your broker enables API access.',
    fields: [
      { key: 'username', label: 'CQG username', type: 'text' },
      { key: 'password', label: 'CQG password', type: 'password' },
      { key: 'clientAppId', label: 'client_app_id', type: 'text', env: 'CQG_CLIENT_APP_ID' },
      { key: 'gateway', label: 'Gateway URL', type: 'text', optional: true,
        placeholder: 'wss://demo.cqg.com:443' },
    ],
  },
  tradovate: {
    hint: 'Tradovate web trader → Application Settings → API Access gives you the cid/secret.',
    fields: [
      { key: 'username', label: 'Username', type: 'text' },
      { key: 'password', label: 'Password', type: 'password' },
      { key: 'cid', label: 'API cid', type: 'text', env: 'TRADOVATE_CID' },
      { key: 'secret', label: 'API secret', type: 'password', env: 'TRADOVATE_SECRET' },
    ],
  },
  projectx: {
    hint: 'Covers every ProjectX-powered firm. Generate the API key in your firm\'s dashboard.',
    fields: [
      { key: 'firm', label: 'Firm slug', type: 'text', placeholder: 'topstepx' },
      { key: 'username', label: 'Username', type: 'text' },
      { key: 'apiKey', label: 'API key', type: 'password' },
      { key: 'apiUrl', label: 'Custom API URL', type: 'text', optional: true,
        placeholder: 'https://api.<firm>.projectx.com/api' },
    ],
  },
  rithmic: {
    hint: 'Needs R|API credentials from Rithmic (signed agreement + conformance test).',
    fields: [
      { key: 'username', label: 'Username', type: 'text' },
      { key: 'password', label: 'Password', type: 'password' },
    ],
  },
  sim: { hint: 'Two fake accounts with instant fills — no credentials, no risk.', fields: [] },
};

function renderCredFields() {
  const broker = $('cBroker').value;
  const form = BROKER_FORMS[broker] || { hint: '', fields: [] };
  $('brokerHint').textContent = form.hint;
  $('credFields').innerHTML = form.fields.map((f) => {
    const note = f.env
      ? ` <span class="muted">(blank = use ${f.env})</span>`
      : f.optional ? ' <span class="muted">(optional)</span>' : '';
    return `<label class="lbl">${esc(f.label)}${note}</label>
      <input data-cred="${esc(f.key)}" type="${f.type}" autocomplete="off"
        placeholder="${esc(f.placeholder || '')}" />`;
  }).join('');
}

$('cBroker').onchange = renderCredFields;
renderCredFields();

$('addConnBtn').onclick = async () => {
  const msg = $('connMsg');
  msg.className = 'msg';
  msg.textContent = 'Connecting…';
  $('addConnBtn').disabled = true;
  try {
    const credentials = {};
    for (const input of document.querySelectorAll('#credFields [data-cred]')) {
      const v = input.value.trim();
      if (v) credentials[input.dataset.cred] = v;
    }
    await api('POST', '/connections', {
      label: $('cLabel').value.trim() || $('cBroker').value,
      broker: $('cBroker').value,
      env: $('cEnv').value,
      credentials,
    });
    msg.className = 'msg ok';
    msg.textContent = 'Connected ✔';
    $('cLabel').value = '';
    renderCredFields();
  } catch (err) {
    msg.className = 'msg bad';
    msg.textContent = err.message;
  } finally {
    $('addConnBtn').disabled = false;
  }
};

// ---------- symbols tab ----------

let symbolInfo = { brokers: [], defaults: {}, overrides: {} };

async function loadSymbols() {
  symbolInfo = await api('GET', '/symbols');
  renderSymbolMap();
}

function renderSymbolMap() {
  const { brokers, defaults, overrides } = symbolInfo;
  const roots = [...new Set([...Object.keys(defaults), ...Object.keys(overrides)])].sort();
  const head = `<div class="symrow head"><span>Root</span>${
    brokers.map((b) => `<span>${esc(b)}</span>`).join('')}</div>`;

  $('symbolMap').innerHTML = head + roots.map((root) => {
    const cells = brokers.map((b) => {
      const override = overrides[root]?.[b];
      const fallback = defaults[root]?.[b] || root;
      return `<input data-root="${esc(root)}" data-broker="${esc(b)}"
        class="${override ? 'overridden' : ''}"
        value="${esc(override || '')}" placeholder="${esc(fallback)}"
        autocapitalize="characters" />`;
    }).join('');
    return `<div class="symrow"><span class="symroot">${esc(root)}</span>${cells}</div>`;
  }).join('');
}

$('symbolMap').addEventListener('change', async (ev) => {
  const el = ev.target.closest('[data-root]');
  if (!el) return;
  try {
    await api('PATCH', '/symbols', {
      root: el.dataset.root, broker: el.dataset.broker, native: el.value.trim(),
    });
    await loadSymbols();
  } catch (err) { alert(err.message); }
});

$('addSymBtn').onclick = async () => {
  const msg = $('symMsg');
  msg.className = 'msg';
  try {
    await api('PATCH', '/symbols', {
      root: $('sRoot').value.trim(),
      broker: $('sBroker').value,
      native: $('sNative').value.trim(),
    });
    $('sRoot').value = $('sNative').value = '';
    msg.className = 'msg ok';
    msg.textContent = 'Saved ✔';
    await loadSymbols();
  } catch (err) {
    msg.className = 'msg bad';
    msg.textContent = err.message;
  }
};

// ---------- webhook ----------

async function loadWebhook() {
  const w = await api('GET', '/webhook');
  $('wEnabled').checked = !!w.enabled;
  $('wUrl').value = location.origin + w.path;
}

$('wEnabled').onchange = async () => {
  try {
    const w = await api('PATCH', '/webhook', { enabled: $('wEnabled').checked });
    $('wUrl').value = location.origin + w.path;
  } catch (err) { alert(err.message); }
};

$('wRotate').onclick = async () => {
  if (!confirm('Rotate the webhook secret? The old URL stops working immediately.')) return;
  try {
    const w = await api('PATCH', '/webhook', { rotate: true });
    $('wUrl').value = location.origin + w.path;
  } catch (err) { alert(err.message); }
};

$('wCopy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('wUrl').value);
    $('wCopy').textContent = 'Copied ✔';
    setTimeout(() => { $('wCopy').textContent = 'Copy'; }, 1500);
  } catch (_) {
    $('wUrl').select();
  }
};

// ---------- risk tab ----------

$('rTrading').onchange = () => api('PATCH', '/risk', { tradingEnabled: $('rTrading').checked }).catch((e) => alert(e.message));
$('rConfirm').onchange = () => api('PATCH', '/risk', { confirmLive: $('rConfirm').checked }).catch((e) => alert(e.message));
$('rMaxOrder').onchange = () => api('PATCH', '/risk', { maxOrderQty: $('rMaxOrder').value }).catch((e) => alert(e.message));
$('rMaxAccount').onchange = () => api('PATCH', '/risk', { maxAccountQty: $('rMaxAccount').value }).catch((e) => alert(e.message));

// ---------- tabs ----------

document.querySelectorAll('nav button').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab').forEach((t) => t.classList.add('hidden'));
    $(`tab-${b.dataset.tab}`).classList.remove('hidden');
    if (b.dataset.tab === 'trade') loadPositions();
    if (b.dataset.tab === 'symbols') loadSymbols().catch(() => {});
    if (b.dataset.tab === 'risk') loadWebhook().catch(() => {});
  };
});

// ---------- boot ----------

$('loginBtn').onclick = login;
$('passcode').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

if (token) {
  api('GET', '/state')
    .then((s) => {
      state = s;
      $('login').classList.add('hidden');
      $('app').classList.remove('hidden');
      renderAll();
      openSocket();
      loadPositions();
      loadSymbols().catch(() => {});
      loadWebhook().catch(() => {});
    })
    .catch(() => showLogin());
} else {
  showLogin();
}
