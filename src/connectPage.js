'use strict'

/**
 * PIN-protected Connect page for remote deployments.
 *
 *   /connect               page (PIN login, live connection state, pairing code)
 *   /connect/login         POST pin -> signed cookie
 *   /connect/logout        POST -> clear cookie
 *   /connect/api/status    GET  live connection + pairing + snapshot status
 *   /connect/api/pair      POST { phone } -> generate a pairing code
 *   /connect/api/reconnect POST -> close the socket and reconnect
 */

const crypto = require('crypto')

const COOKIE = 'wa_connect'
const SESSION_SECONDS = 12 * 60 * 60
const MAX_BODY_BYTES = 16 * 1024
const LOGIN_WINDOW_MS = 10 * 60 * 1000
const LOGIN_MAX_FAILURES = 5

const ACTIVE_STATUSES = ['starting', 'waiting', 'linked', 'saving']

function e(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function b64url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromB64url(value) {
  const padded = String(value || '').replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(value || '').length + 3) % 4)
  return Buffer.from(padded, 'base64')
}

function sameBytes(a, b) {
  const left = Buffer.from(String(a || ''))
  const right = Buffer.from(String(b || ''))
  if (left.length !== right.length) return false
  return crypto.timingSafeEqual(left, right)
}

function seedCompare(a, b) {
  const left = crypto.createHash('sha256').update(String(a || '')).digest()
  const right = crypto.createHash('sha256').update(String(b || '')).digest()
  return crypto.timingSafeEqual(left, right)
}

function parseCookies(req) {
  const out = {}
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const key = part.slice(0, index).trim()
    if (!key) continue
    try {
      out[key] = decodeURIComponent(part.slice(index + 1).trim())
    } catch (_) {
      out[key] = part.slice(index + 1).trim()
    }
  }
  return out
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body is too large.'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function parseBody(req) {
  const raw = await readBody(req)
  const type = String(req.headers['content-type'] || '').toLowerCase()
  if (type.includes('application/json')) {
    try {
      const data = JSON.parse(raw || '{}')
      return data && typeof data === 'object' ? data : {}
    } catch (_) {
      return {}
    }
  }
  const out = {}
  for (const [key, value] of new URLSearchParams(raw)) out[key] = value
  return out
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendHtml(res, status, html, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    ...headers,
    'Content-Length': Buffer.byteLength(html),
  })
  res.end(html)
}

function redirect(res, location, headers = {}) {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', ...headers })
  res.end()
}

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
  return forwarded || (req.socket && req.socket.remoteAddress) || 'unknown'
}

function isHttps(req) {
  if (req.socket && req.socket.encrypted) return true
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https'
}

function connectDescription(info) {
  switch (info && info.state) {
    case 'connected':
      return 'Open and receiving WhatsApp messages.'
    case 'logged_out':
      return 'WhatsApp logged this device out. A fresh pairing code is generated here automatically; tap Connect to replace it.'
    case 'conflict':
      return 'Another connection used the same session. Close any other copy of the bot, then reconnect.'
    case 'connecting':
      return 'Opening the WhatsApp connection.'
    case 'disconnected':
      return 'The socket closed. Use Reconnect to reopen it.'
    default:
      return 'No WhatsApp session is loaded yet.'
  }
}

const BASE_CSS = `
:root{--bg:#0f1115;--card:#171a21;--line:#262b36;--text:#e8ecf3;--muted:#8d98ab;--ok:#3fb950;--amber:#d29922;--red:#f85149;--accent:#4c8dff}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
.wrap{max-width:720px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:20px;margin:0 0 4px}
h2{font-size:16px;margin:0}
p{margin:0 0 10px}
.muted{color:var(--muted);font-size:13px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:14px 0}
.head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px}
.badge{display:inline-block;padding:2px 9px;border-radius:999px;font-size:12px;font-weight:600;border:1px solid var(--line);color:var(--muted)}
.badge.ok{color:var(--ok);border-color:rgba(63,185,80,.45)}
.badge.amber{color:var(--amber);border-color:rgba(210,153,34,.45)}
.badge.off{color:var(--muted)}
.meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px 14px;margin:12px 0}
.meta .k{display:block;color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.08em}
.meta .v{display:block;font-size:13px;word-break:break-word}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end}
label{display:block;color:var(--muted);font-size:12px;margin-bottom:4px}
input,select{width:100%;padding:10px 12px;border-radius:9px;border:1px solid var(--line);background:#0d1015;color:var(--text);font-size:15px}
button{padding:10px 14px;border-radius:9px;border:1px solid var(--accent);background:var(--accent);color:#fff;font-size:14px;font-weight:600;cursor:pointer}
button.sm{padding:7px 11px;font-size:13px}
button.ghost{background:transparent;color:var(--text);border-color:var(--line)}
button:disabled{opacity:.45;cursor:not-allowed}
.actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:12px}
.conn{border-left:4px solid var(--line)}
.conn.online{border-left-color:var(--ok)}
.conn.warn{border-left-color:var(--amber)}
.conn.offline{border-left-color:var(--muted)}
.pair-box{display:none;background:#0d1015;border:1px solid var(--line);border-radius:10px;padding:12px;margin:12px 0}
.pair-box.show{display:block}
.pair-code{font-size:30px;font-weight:700;letter-spacing:.14em;text-align:center;padding:10px 0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.msg{min-height:20px;font-size:13px;margin-top:8px;color:var(--muted)}
.msg.ok{color:var(--ok)}
.msg.bad{color:var(--red)}
.steps{background:#0d1015;border:1px solid var(--line);border-radius:10px;padding:10px 12px;font-size:13px;color:var(--muted);margin-top:10px}
.login{max-width:380px;margin:10vh auto 0}
.error{color:var(--red);font-size:13px;min-height:18px}
a{color:var(--accent)}
`;

function loginPage(error = '') {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect - WhatsApp AI Agent</title><style>${BASE_CSS}</style></head>
<body><div class="wrap"><div class="card login">
<h1>Connect</h1>
<p class="muted">Enter the dashboard PIN to see the connection state and generate a pairing code.</p>
<form method="post" action="/connect/login" autocomplete="off">
<label for="pin">PIN</label>
<input id="pin" name="pin" type="password" inputmode="numeric" autofocus required>
<p class="error" id="err">${e(error)}</p>
<button type="submit" style="width:100%">Unlock</button>
</form>
</div></div></body></html>`
}

function connectPageHtml(csrf) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="csrf" content="${e(csrf)}">
<title>Connect - WhatsApp AI Agent</title><style>${BASE_CSS}</style></head>
<body><div class="wrap">
<div class="head"><div><h1>Connect and reconnect</h1><p class="muted">WhatsApp device status and pairing codes</p></div><span class="badge off" id="overall">loading</span></div>

<div class="card conn" id="conn-card">
<div class="head"><h2>WhatsApp connection</h2><span class="badge off" id="conn-badge">Loading</span></div>
<p class="muted" id="conn-desc">Reading connection state...</p>
<div class="meta">
<div><span class="k">Account</span><span class="v" id="conn-user">-</span></div>
<div><span class="k">State</span><span class="v" id="conn-state">-</span></div>
<div><span class="k">Connected for</span><span class="v" id="conn-up">-</span></div>
<div><span class="k">Down for</span><span class="v" id="conn-down">-</span></div>
<div><span class="k">Last close</span><span class="v" id="conn-last">-</span></div>
<div><span class="k">Conflicts</span><span class="v" id="conn-conflicts">0</span></div>
</div>
<div class="actions">
<button type="button" class="ghost sm" id="reconnect-btn">Reconnect</button>
<span class="muted" id="reconnect-note">Use after a normal drop or conflict, not after a logout.</span>
</div>
</div>

<div class="card">
<div class="head"><h2>Pairing code</h2><span class="badge off" id="pair-badge">Idle</span></div>
<p class="muted">A code is generated automatically when the connection logs out. Tap Connect to generate a fresh code for the saved number, or enter another allowed number below.</p>
<div class="pair-box" id="pair-box">
<div class="muted" style="font-size:11px;text-transform:uppercase;letter-spacing:.1em">Code for <span id="pair-phone">-</span> <span id="pair-left"></span></div>
<div class="pair-code" id="pair-code">--------</div>
<button type="button" class="ghost sm" id="copy-code">Copy code</button>
</div>
<p class="msg" id="pair-msg"></p>
<div class="steps">On the phone: WhatsApp -> <b>Linked devices</b> -> <b>Link a device</b> -> <b>Link with phone number instead</b> -> enter the code. Once linked, the bot saves the new session and reconnects automatically.</div>
<div class="actions">
<button type="button" class="sm" id="pair-saved-btn">Get code for saved number</button>
</div>
<form id="pair-form" style="margin-top:12px">
<label for="phone">Use a different phone number</label>
<div class="row">
<div style="flex:1;min-width:180px"><input id="phone" name="phone" inputmode="numeric" autocomplete="tel" list="numbers" placeholder="234..." required></div>
<button type="submit" id="pair-btn">Get pairing code</button>
</div>
<datalist id="numbers"></datalist>
<p class="muted" id="allowed-note" style="margin-top:8px"></p>
</form>
</div>

<div class="card">
<div class="head"><h2>Session snapshot</h2><span class="badge off" id="snap-badge">-</span></div>
<p class="muted" id="snap-text">-</p>
<p class="msg bad" id="snap-error"></p>
</div>

<div class="actions"><button type="button" class="ghost sm" id="logout-btn">Log out of this page</button></div>
</div>
<script>
(function () {
  var csrfMeta = document.querySelector('meta[name="csrf"]').getAttribute('content');
  var preferredNumber = '';
  var labels = { connected:'Connected', logged_out:'Logged out', conflict:'Conflict', connecting:'Connecting', disconnected:'Disconnected', unpaired:'Not paired' };
  var activeStatuses = ['starting','waiting','linked','saving'];
  function el(id) { return document.getElementById(id); }
  function ago(ms) {
    if (!ms) return '';
    var diff = Math.max(0, Date.now() - Number(ms));
    if (diff < 5000) return 'just now';
    if (diff < 60000) return Math.floor(diff / 1000) + 's ago';
    if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
    if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
    return Math.floor(diff / 86400000) + 'd ago';
  }
  function duration(seconds) {
    var s = Math.max(0, Number(seconds) || 0);
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
    return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
  }
  function describe(info) {
    if (info.state === 'connected') return 'Open and receiving WhatsApp messages.';
    if (info.state === 'logged_out') return 'WhatsApp logged this device out. A fresh pairing code is created here automatically; tap Connect to replace it.';
    if (info.state === 'conflict') return 'Another connection used the same session. Close any other copy of the bot, then reconnect.';
    if (info.state === 'connecting') return 'Opening the WhatsApp connection.';
    if (info.state === 'disconnected') return 'The socket closed. Use Reconnect to reopen it.';
    return 'No WhatsApp session is loaded yet.';
  }
  function setText(id, text) { var node = el(id); if (node) node.textContent = text; }
  function render(data) {
    if (!data || !data.ok) return;
    var c = data.connection || {};
    var p = data.pairing || {};
    var s = data.snapshot || {};
    var online = c.state === 'connected';
    var warn = c.state === 'logged_out' || c.state === 'conflict';
    var active = activeStatuses.indexOf(p.status) >= 0;
    el('overall').textContent = online ? 'online' : 'offline';
    el('overall').className = 'badge ' + (online ? 'ok' : 'amber');
    el('conn-card').className = 'card conn ' + (online ? 'online' : (warn ? 'warn' : 'offline'));
    el('conn-badge').textContent = labels[c.state] || c.state || '-';
    el('conn-badge').className = 'badge ' + (online ? 'ok' : (warn ? 'amber' : 'off'));
    setText('conn-desc', describe(c));
    setText('conn-user', c.user || 'not linked');
    setText('conn-state', c.state || '-');
    var now = Date.now();
    setText('conn-up', online && c.connectedAt ? duration(Math.round((now - c.connectedAt) / 1000)) : '-');
    setText('conn-down', online ? '0s' : (c.downSince ? duration(c.downSeconds) : '-'));
    setText('conn-last', c.lastClose ? (c.lastClose.statusCode || '?') + ' ' + (c.lastClose.error || 'no error') + ' - ' + ago(c.lastClose.at) : 'none');
    setText('conn-conflicts', c.conflictCount ? c.conflictCount + (c.lastConflictAt ? ' (last ' + ago(c.lastConflictAt) + ')' : '') : '0');
    el('reconnect-btn').disabled = active || c.state === 'logged_out' || false;
    var pairBadge = el('pair-badge');
    pairBadge.textContent = p.status || 'idle';
    pairBadge.className = 'badge ' + (p.status === 'done' ? 'ok' : (p.status === 'error' ? 'amber' : (active ? 'amber' : 'off')));
    var showCode = Boolean(p.code && active);
    el('pair-box').className = 'pair-box' + (showCode ? ' show' : '');
    setText('pair-code', p.code || '--------');
    setText('pair-phone', p.phone || '-');
    var left = '';
    if (showCode && p.expiresAt) {
      var secs = Math.max(0, Math.round((p.expiresAt - now) / 1000));
      left = secs > 0 ? '(' + Math.floor(secs / 60) + 'm ' + (secs % 60) + 's left)' : '(expired)';
    }
    setText('pair-left', left);
    var msg = el('pair-msg');
    msg.textContent = p.message || '';
    msg.className = 'msg' + (p.status === 'done' ? ' ok' : (p.status === 'error' ? ' bad' : ''));
    el('pair-btn').disabled = active;
    el('pair-saved-btn').disabled = active || !p.preferredNumber;
    el('pair-saved-btn').textContent = p.preferredNumber ? 'Get code for ' + p.preferredNumber : 'Get code for saved number';
    preferredNumber = p.preferredNumber || '';
    var list = el('numbers');
    list.innerHTML = '';
    (p.allowedNumbers || []).forEach(function (n) { var o = document.createElement('option'); o.value = n; list.appendChild(o); });
    setText('allowed-note', (p.allowedNumbers && p.allowedNumbers.length) ? 'Allowed numbers: ' + p.allowedNumbers.join(', ') : 'Any valid WhatsApp number can be paired.');
    var phoneInput = el('phone');
    if (!phoneInput.value && p.preferredNumber) phoneInput.value = p.preferredNumber;
    if (!phoneInput.placeholder) phoneInput.placeholder = p.preferredNumber || '234...';
    el('snap-badge').textContent = s.enabled ? 'auto-save on' : 'off';
    el('snap-badge').className = 'badge ' + (s.enabled ? 'ok' : 'off');
    setText('snap-text', s.enabled ? ('Saves ' + (s.archive || 'session.tgz') + ' at most every ' + (s.intervalMinutes || 15) + ' min while connected' + (s.lastAt ? ' - last saved ' + ago(s.lastAt) : '')) : 'Session snapshots are off (SESSION_SNAPSHOT=off).');
    setText('snap-error', s.lastError || '');
  }
  function refresh() {
    fetch('/connect/api/status', { cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (res) { if (res.status === 401) { location.reload(); return null; } return res.ok ? res.json() : null; })
      .then(function (data) { if (data && data.ok) render(data); })
      .catch(function () {});
  }
  function post(url, body) {
    return fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF': csrfMeta },
      body: JSON.stringify(body || {})
    }).then(function (res) { return res.json().catch(function () { return { ok: false, error: 'Unexpected response.' }; }); });
  }
  function startPair(phone) {
    el('pair-btn').disabled = true;
    el('pair-saved-btn').disabled = true;
    post('/connect/api/pair', { phone: phone })
      .then(function (data) {
        if (!data.ok) {
          var msg = el('pair-msg');
          msg.textContent = data.error || 'Could not start pairing.';
          msg.className = 'msg bad';
          el('pair-btn').disabled = false;
          return;
        }
        el('pair-msg').textContent = 'Opening the WhatsApp connection...';
        el('pair-msg').className = 'msg';
        setTimeout(refresh, 600);
      })
      .catch(function () {
        el('pair-msg').textContent = 'Network error. Try again.';
        el('pair-msg').className = 'msg bad';
        el('pair-btn').disabled = false;
      });
  }
  el('pair-form').addEventListener('submit', function (event) {
    event.preventDefault();
    startPair(el('phone').value);
  });
  el('pair-saved-btn').addEventListener('click', function () {
    startPair(preferredNumber);
  });
  el('reconnect-btn').addEventListener('click', function () {
    el('reconnect-btn').disabled = true;
    post('/connect/api/reconnect', {})
      .then(function (data) {
        var note = el('reconnect-note');
        note.textContent = data.ok ? (data.message || 'Reconnect requested.') : (data.error || 'Could not reconnect.');
        note.style.color = data.ok ? 'var(--ok)' : 'var(--red)';
        if (data.ok) setTimeout(refresh, 1200); else el('reconnect-btn').disabled = false;
      })
      .catch(function () {
        el('reconnect-note').textContent = 'Network error. Try again.';
        el('reconnect-note').style.color = 'var(--red)';
        el('reconnect-btn').disabled = false;
      });
  });
  el('logout-btn').addEventListener('click', function () {
    post('/connect/logout', {}).then(function () { location.href = '/connect'; }).catch(function () { location.href = '/connect'; });
  });
  var copy = el('copy-code');
  if (copy) copy.addEventListener('click', function () {
    var text = el('pair-code').textContent || '';
    function done() { copy.textContent = 'Copied'; setTimeout(function () { copy.textContent = 'Copy code'; }, 1500); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () {});
    }
  });
  refresh();
  setInterval(refresh, 2000);
})();
</script>
</body></html>`
}

function createConnectPage({ config, manager, pairing, snapshot, log = console.log }) {
  const pin = String((config.connect && config.connect.pin) || '').trim()
  const enabled = Boolean(pin)
  const secret = crypto.createHash('sha256').update(`connect:${pin}`).digest()
  const loginFailures = new Map()

  function sign(value) {
    return b64url(crypto.createHmac('sha256', secret).update(value).digest())
  }

  function makeSession(now = Date.now()) {
    const payload = b64url(JSON.stringify({
      exp: now + SESSION_SECONDS * 1000,
      csrf: crypto.randomBytes(16).toString('hex'),
    }))
    return { token: `${payload}.${sign(payload)}`, csrf: JSON.parse(fromB64url(payload).toString('utf8')).csrf }
  }

  function readSession(req) {
    const raw = parseCookies(req)[COOKIE]
    if (!raw) return null
    const index = raw.lastIndexOf('.')
    if (index < 0) return null
    const payload = raw.slice(0, index)
    const signature = raw.slice(index + 1)
    if (!sameBytes(signature, sign(payload))) return null
    try {
      const data = JSON.parse(fromB64url(payload).toString('utf8'))
      if (!data || !data.exp || data.exp <= Date.now() || !data.csrf) return null
      return { token: raw, csrf: data.csrf }
    } catch (_) {
      return null
    }
  }

  function cookieHeader(req, value, maxAge) {
    const parts = [
      `${COOKIE}=${encodeURIComponent(value)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAge}`,
    ]
    if (isHttps(req)) parts.push('Secure')
    return parts.join('; ')
  }

  function blocked(ip) {
    const now = Date.now()
    const entry = loginFailures.get(ip)
    if (!entry) return false
    if (entry.resetAt <= now) {
      loginFailures.delete(ip)
      return false
    }
    return entry.count >= LOGIN_MAX_FAILURES
  }

  function noteFailure(ip) {
    const now = Date.now()
    const entry = loginFailures.get(ip)
    if (!entry || entry.resetAt <= now) loginFailures.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS })
    else entry.count += 1
  }

  function checkCsrf(req, session, body) {
    const supplied = String((body && (body._csrf || body.csrf)) || req.headers['x-csrf'] || '')
    return Boolean(session && supplied) && sameBytes(supplied, session.csrf)
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const pathname = url.pathname.replace(/\/+$/, '') || '/'
    if (!enabled) return false
    const method = String(req.method || 'GET').toUpperCase()

    if (pathname === '/connect' && method === 'GET') {
      const session = readSession(req)
      if (!session) return sendHtml(res, 200, loginPage(''))
      return sendHtml(res, 200, connectPageHtml(session.csrf))
    }

    if (pathname === '/connect/login' && method === 'POST') {
      const ip = clientIp(req)
      if (blocked(ip)) {
        return sendHtml(res, 429, loginPage('Too many attempts. Wait 10 minutes.'))
      }
      let body
      try {
        body = await parseBody(req)
      } catch (_) {
        return sendHtml(res, 400, loginPage('Bad request.'))
      }
      if (!seedCompare(body.pin, pin)) {
        noteFailure(ip)
        log('[connect] failed PIN attempt')
        return sendHtml(res, 401, loginPage('Wrong PIN.'))
      }
      loginFailures.delete(ip)
      const session = makeSession()
      return redirect(res, '/connect', { 'Set-Cookie': cookieHeader(req, session.token, SESSION_SECONDS) })
    }

    if (pathname === '/connect/logout' && method === 'POST') {
      const session = readSession(req)
      if (!session) return redirect(res, '/connect')
      let body = {}
      try { body = await parseBody(req) } catch (_) {}
      if (!checkCsrf(req, session, body)) return sendJson(res, 403, { ok: false, error: 'Invalid session token. Reload the page.' })
      return redirect(res, '/connect', { 'Set-Cookie': cookieHeader(req, '', 0) })
    }

    if (pathname === '/connect/api/status' && method === 'GET') {
      const session = readSession(req)
      if (!session) return sendJson(res, 401, { ok: false, error: 'Login required.' })
      return sendJson(res, 200, {
        ok: true,
        connection: manager.getStatus(),
        pairing: pairing.statusPayload(),
        snapshot: snapshot.status(),
      })
    }

    if (pathname === '/connect/api/pair' && method === 'POST') {
      const session = readSession(req)
      if (!session) return sendJson(res, 401, { ok: false, error: 'Login required.' })
      let body
      try {
        body = await parseBody(req)
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message })
      }
      if (!checkCsrf(req, session, body)) return sendJson(res, 403, { ok: false, error: 'Invalid session token. Reload the page.' })
      const result = await pairing.startPairing(body.phone || body.number || '')
      if (!result.ok) return sendJson(res, 400, { ok: false, error: result.error || 'Could not start pairing.' })
      return sendJson(res, 200, { ok: true, message: 'Pairing started.', status: pairing.statusPayload() })
    }

    if (pathname === '/connect/api/reconnect' && method === 'POST') {
      const session = readSession(req)
      if (!session) return sendJson(res, 401, { ok: false, error: 'Login required.' })
      let body = {}
      try { body = await parseBody(req) } catch (_) {}
      if (!checkCsrf(req, session, body)) return sendJson(res, 403, { ok: false, error: 'Invalid session token. Reload the page.' })
      const result = manager.reconnect('dashboard reconnect')
      return sendJson(res, result.ok ? 200 : 400, result)
    }

    return false
  }

  return { enabled, handle, _makeSession: makeSession }
}

module.exports = {
  createConnectPage,
  connectDescription,
  connectPageHtml,
  loginPage,
  _internal: { b64url, fromB64url, sameBytes, seedCompare },
}
